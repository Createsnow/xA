import { OAClientError } from "../oa-client.mjs";
import {
  alreadyDeletedCard,
  DELETE_DISABLED,
  DELETE_INACTIVE,
  DELETE_NOT_FOUND,
  DELETE_NOTHING,
  deleteChooseCard,
  deletedCard,
  deleteDeniedCard,
  deleteFailedCard,
  deleteRequiresWithdrawCard,
  deleteRequiresWithdrawListCard,
  deleteUnknownCard,
  DELETING,
} from "../reply.mjs";
import {
  getTicketByRequestId,
  listDeletableTickets,
  listWithdrawableTickets,
  updateTicket,
  withSenderLock,
} from "../store.mjs";
import { fail, maybeCleanup } from "./common.mjs";

/** 同进程里正在删除的单：并发的第二次删除直接回「正在删除」，不再打 OA。 */
const inflightDeletions = new Set();

/** OA 明确说没权限：多半是在 OA 中已被重新提交/删除，或当前节点无删除权限。 */
const DENIED_CODES = new Set(["NO_PERMISSION"]);

function normalizeRequestId(value) {
  if (value === undefined || value === null || value === "") return "";
  const text = String(value).replace(/\s+/g, "");
  if (!/^\d{1,18}$/.test(text)) fail("INVALID_REQUEST_ID", "requestId must be the digits of an OA request number");
  return text;
}

/**
 * 找要删除的那张单。不可逾越的边界：只允许删除本人经小A提交且本地状态已是 withdrawn 的单；
 * 状态为 submitted（尚未撤回）的单直接拒绝并提示先撤回，绝不调 OA deleteRequest。
 */
async function pickTicketForDelete(store, identity, requestId) {
  if (requestId) {
    const ticket = await getTicketByRequestId(store, identity, requestId);
    if (!ticket) return { reply: { ok: false, code: "DELETE_NOT_FOUND", requestId, replyZh: DELETE_NOT_FOUND } };
    if (ticket.status === "deleted") {
      return { reply: { ok: true, code: "ALREADY_DELETED", requestId, replyZh: alreadyDeletedCard({ requestId }) } };
    }
    if (ticket.status === "submitted") {
      return {
        reply: {
          ok: false,
          code: "DELETE_REQUIRES_WITHDRAW",
          requestId,
          replyZh: deleteRequiresWithdrawCard({ requestId }),
        },
      };
    }
    if (ticket.status !== "withdrawn") {
      return { reply: { ok: false, code: "DELETE_NOT_FOUND", requestId, replyZh: DELETE_NOT_FOUND } };
    }
    return { ticket };
  }

  const { total, tickets } = await listDeletableTickets(store, identity);
  if (!total) {
    const submitted = await listWithdrawableTickets(store, identity);
    if (submitted.total > 0) {
      const requestIds = submitted.tickets.map((ticket) => ticket.requestId);
      return {
        reply: {
          ok: false,
          code: "DELETE_REQUIRES_WITHDRAW",
          withdrawableCount: submitted.total,
          withdrawable: requestIds.map((id) => ({ requestId: id })),
          replyZh: deleteRequiresWithdrawListCard({ total: submitted.total, requestIds }),
        },
      };
    }
    return { reply: { ok: false, code: "NOTHING_TO_DELETE", replyZh: DELETE_NOTHING } };
  }
  if (total > 1) {
    const requestIds = tickets.map((ticket) => ticket.requestId);
    return {
      reply: {
        ok: false,
        code: "DELETE_CHOOSE",
        deletableCount: total,
        deletable: requestIds.map((id) => ({ requestId: id })),
        replyZh: deleteChooseCard({ total, requestIds }),
      },
    };
  }
  return { ticket: tickets[0] };
}

function failurePayload(error, requestId) {
  const code = error instanceof OAClientError ? error.code : "OA_ERROR";
  if (error?.ambiguous || /^HTTP_5\d\d$/.test(code) || code === "INVALID_RESPONSE") {
    return { ok: false, code: "DELETE_OUTCOME_UNKNOWN", oaCode: code, requestId, replyZh: deleteUnknownCard({ requestId }) };
  }
  if (DENIED_CODES.has(code)) {
    return { ok: false, code: "DELETE_DENIED", oaCode: code, requestId, replyZh: deleteDeniedCard({ requestId }) };
  }
  return { ok: false, code: "DELETE_REJECTED", oaCode: code, requestId, replyZh: deleteFailedCard({ requestId }) };
}

/**
 * 删除此人已撤回的 OA 工单：调 OA deleteRequest 彻底删除该流程（不可恢复）。
 * 硬边界：必须先撤回（status === "withdrawn"）才允许删除，未撤回（submitted）直接拒绝。
 * - 带 requestId：只认此人自己经小A提交且已撤回的单。
 * - 不带：只有一张已撤回的单就删那张；多张则列出最近几张请员工回单号。
 * 仅以申请人身份删除（Header userid = 申请人，不传监控权限参数）。
 * 删除失败不改本地状态（仍是 withdrawn），员工可再试；只有 OA 回 SUCCESS 才记 deleted。
 */
export async function deleteTicket({ store, stateDir, config, trust, params, logger, deps }) {
  if (!config.withdrawEnabled) {
    return { ok: false, code: "OA_DELETE_DISABLED", replyZh: DELETE_DISABLED };
  }
  const requestedId = normalizeRequestId(params.requestId);
  const picked = await withSenderLock(trust.identity, () => pickTicketForDelete(store, trust.identity, requestedId));
  if (picked.reply) return picked.reply;

  const { ticket } = picked;
  const requestId = ticket.requestId;
  // 纵深防御：调用 OA 前再次硬校验，必须已是 withdrawn 状态。
  if (ticket.status !== "withdrawn") {
    return { ok: false, code: "DELETE_REQUIRES_WITHDRAW", requestId, replyZh: deleteRequiresWithdrawCard({ requestId }) };
  }
  if (!config.active) {
    return { ok: false, code: "OA_BRIDGE_INACTIVE", requestId, replyZh: DELETE_INACTIVE };
  }
  if (inflightDeletions.has(ticket.confirmationId)) {
    return { ok: false, code: "DELETING", requestId, replyZh: DELETING };
  }

  inflightDeletions.add(ticket.confirmationId);
  try {
    const client = deps.clientFactory(config);
    try {
      const started = Date.now();
      await client.deleteRequest(requestId, {
        operatorUserId: ticket.oaRequesterId,
      });
      logger?.info?.(`[oa-workflow-bridge] delete deleteRequest elapsedMs=${Date.now() - started} requestId=${requestId}`);
    } catch (error) {
      logger?.warn?.(`[oa-workflow-bridge] delete failed requestId=${requestId} code=${error?.code || "UNKNOWN"}`);
      return failurePayload(error, requestId);
    }
    try {
      await withSenderLock(trust.identity, () => updateTicket(store, ticket.confirmationId, {
        status: "deleted",
        expectStatus: "withdrawn",
      }));
    } catch (error) {
      // OA 已删除，本地没记上：仍按成功回员工，台账留 withdrawn，对账时以 OA 为准。
      logger?.warn?.(`[oa-workflow-bridge] OA deleted requestId=${requestId} but local persist failed: ${error?.message || error}`);
    }
  } finally {
    inflightDeletions.delete(ticket.confirmationId);
  }
  await maybeCleanup(store, stateDir);
  return { ok: true, code: "DELETED", requestId, replyZh: deletedCard({ requestId }) };
}
