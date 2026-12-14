import { randomBytes } from "node:crypto";
import { limitExceeded, MAX_STAGED_ATTACHMENTS, moveStagedFiles, stagedBytes, summarizeStaged } from "../attachments.mjs";
import { classifyDraft } from "../classifier.mjs";
import { clearInboxItems, moveInboxToTicket } from "../inbox.mjs";
import { hintZhFor } from "../hints.mjs";
import { maskFileNames } from "../log-redact.mjs";
import { allocateExternalTicketId, DEFAULT_DEMAND_TYPES, normalizeDraft, summarize } from "../mapping.mjs";
import { OAClientError } from "../oa-client.mjs";
import { clarifyCard, confirmCard, INBOX_EXPIRED, reconcileCard, replacedOtherPrefix } from "../reply.mjs";
import {
  expireTicket,
  getActiveTicket,
  getLatestTicketByExternalId,
  insertTicket,
  removeStagingDirectory,
  storeNow,
  updateTicket,
  withSenderLock,
} from "../store.mjs";
import { captureToolMedia, fail, handlerNamesOf, ignoreErrors, isExpired, isSameSession, maybeCleanup } from "./common.mjs";
import { submitConfirmed } from "./submit.mjs";

function newConfirmationId() {
  return `OA-${Date.now().toString(36).toUpperCase()}-${randomBytes(8).toString("hex").toUpperCase()}`;
}

/** 同一内部幂等号已提交、或在提交中 / 待对账，不能再 prepare。仍在待确认的会被新单替换。 */
async function assertExternalIdReusable(store, externalTicketId) {
  const ticket = await getLatestTicketByExternalId(store, externalTicketId);
  if (ticket?.status === "submitted") fail("ALREADY_SUBMITTED", "This ticket was already submitted to OA");
  if (ticket?.status === "submitting" || ticket?.status === "unknown") {
    fail("RECONCILIATION_REQUIRED", "This ticket requires OA reconciliation before retry");
  }
}

function reconcilePayload(ticket) {
  return {
    ok: false,
    code: "RECONCILIATION_REQUIRED",
    confirmationId: ticket.confirmationId,
    replyZh: reconcileCard({ requestId: ticket.requestId, handlerNames: handlerNamesOf(ticket) }),
  };
}

function identityAdapterOn(config) {
  return (config.identity?.adapter || "on") === "on";
}

async function resolveOaIdentity({ store, config, ctx, deps }) {
  if (!identityAdapterOn(config)) return { oaUserId: "", defaultCampus: "", defaultRegion: "", departmentId: "" };
  const adapter = await deps.identityAdapter(store, config);
  if (!adapter?.resolve) return { oaUserId: "", defaultCampus: "", defaultRegion: "", departmentId: "" };
  try {
    const result = await adapter.resolve(ctx.requesterSenderId);
    const oaUserId = /^\d{1,18}$/.test(String(result?.oaUserId || "")) ? String(result.oaUserId) : "";
    const departmentId = /^\d{1,18}$/.test(String(result?.departmentId || "")) ? String(result.departmentId) : "";
    return {
      oaUserId,
      defaultCampus: String(result?.defaultCampus || "").trim(),
      defaultRegion: String(result?.defaultRegion || "").trim(),
      departmentId,
    };
  } catch (error) {
    if (error instanceof OAClientError) throw error;
    throw new OAClientError(error?.message || "OA identity lookup failed", {
      code: error?.code || "OA_IDENTITY_LOOKUP_FAILED",
    });
  }
}

/**
 * prepare：生成一张待确认单。
 * - 先经插件预分诊（泛用规则 + HRM 默认园区画像）；缺系统 / 缺地点 / 缺需求必填项时返回精准追问卡，不写待确认单；
 * - 此人已有待确认单：作废它，由新单替换。同一对话里是改稿（旧单附件带到新单）；
 *   另一个对话里是报新问题（旧单附件随旧单清掉）。提交中 / 待对账的单仍挡住。
 * - 本轮与 inbox 里的附件全部认领进新单。
 * - `submitNow`：员工原话已要求直接提交，建单后立刻提交，回执是提交结果。
 */
export async function prepare(env) {
  const { store, stateDir, config, ctx, trust, params, logger, deps } = env;
  const now = storeNow(store);
  const externalTicketId = allocateExternalTicketId(ctx, now);
  await assertExternalIdReusable(store, externalTicketId);
  // 先拦对账中的单再查身份：被拦下的员工不必打企微 / 人事接口。
  const blocking = await getActiveTicket(store, trust.identity);
  if (blocking && !isExpired(blocking, now) && blocking.status !== "awaiting_confirmation") return reconcilePayload(blocking);

  const [systems, demandTypes, taxonomy, campusMap] = await Promise.all([
    deps.loadSystems(),
    deps.loadDemandTypes ? deps.loadDemandTypes() : Promise.resolve(null),
    deps.loadTaxonomy ? deps.loadTaxonomy() : Promise.resolve(null),
    deps.loadCampusMap ? deps.loadCampusMap() : Promise.resolve(null),
  ]);

  const identity = await resolveOaIdentity({ store, config, ctx, deps });
  const oaRequesterId = identity.oaUserId;
  if (!oaRequesterId) {
    return {
      ok: false,
      code: identityAdapterOn(config) ? "OA_IDENTITY_NOT_FOUND" : "OA_IDENTITY_MAPPING_REQUIRED",
      message: "The verified WeCom sender is not mapped to an OA resource ID.",
    };
  }

  const classified = classifyDraft(params.draft || {}, {
    systems,
    taxonomy,
    demandTypes: demandTypes || DEFAULT_DEMAND_TYPES,
    userProfile: identity,
    campusMap: campusMap || undefined,
    forceSystem: Boolean(params.forceSystem),
  });
  if (classified.clarification) {
    const summary = summarize(params.draft?.problemDescription || "");
    return {
      ok: true,
      code: classified.clarification.code,
      clarification: classified.clarification,
      replyZh: clarifyCard({ summary, ...classified.clarification }),
    };
  }

  const draft = normalizeDraft({
    ...classified.draft,
    externalTicketId,
  }, {
    ...systems,
    demandTypes: demandTypes || DEFAULT_DEMAND_TYPES,
  });

  const confirmationId = newConfirmationId();
  const expiresAt = now + config.pendingTtlHours * 60 * 60 * 1000;
  let staged = [];
  let replaced = null;
  let expiredNotice = false;
  let committed = false;
  try {
    await withSenderLock(trust.identity, async () => {
      const { inbox, notices } = await captureToolMedia(env);
      expiredNotice = notices.expired;
      if (notices.rejected) throw limitExceeded();

      let previous = await getActiveTicket(store, trust.identity);
      if (previous && isExpired(previous, now)) {
        await expireTicket(store, stateDir, previous, now);
        previous = null;
      }
      if (previous && previous.status !== "awaiting_confirmation") {
        fail("RECONCILIATION_REQUIRED", "This ticket requires OA reconciliation before retry");
      }
      const carry = previous && isSameSession(previous, trust) ? previous.staged : [];
      // 先算上限再动任何东西：超限时旧单、inbox 都保持原样。
      if (carry.length + inbox.items.length > MAX_STAGED_ATTACHMENTS
        || stagedBytes(carry) + stagedBytes(inbox.items) > config.maxTotalAttachmentBytes) {
        throw limitExceeded();
      }
      logger?.info?.(
        `[oa-workflow-bridge] prepare carry=${carry.length} inbox=${inbox.items.length}: ${maskFileNames(inbox.items)}`,
      );
      if (previous) {
        const sameSession = isSameSession(previous, trust);
        const sameMessage = previous.externalTicketId === draft.externalTicketId;
        const closeReason = sameMessage
          ? "replaced_same_message"
          : (sameSession ? "replaced_edit" : "replaced_new_session");
        staged = await moveStagedFiles(stateDir, previous.confirmationId, confirmationId, carry);
        await updateTicket(store, previous.confirmationId, { status: "cancelled", closeReason });
        await ignoreErrors(removeStagingDirectory(stateDir, previous.confirmationId));
        replaced = {
          summary: previous.draft?.summary,
          sameSession,
          sameMessage,
        };
      }
      const adopted = await moveInboxToTicket({ store, stateDir, config, identity: trust.identity, inbox, confirmationId, staged });
      staged = [...staged, ...adopted];
      const stagedCounts = summarizeStaged(staged);
      const systemSource = params.forceSystem
        ? "forced"
        : (classified.meta?.systemSource || (params.draft?.systemName ? "model" : "fallback"));
      await insertTicket(store, {
        confirmationId,
        identity: trust.identity,
        session: trust.session,
        chatType: trust.chatType,
        oaRequesterId,
        requesterDeptId: identity.departmentId,
        draft,
        staged,
        systemSource,
        systemForced: Boolean(params.forceSystem),
        submitMode: params.submitNow ? "submit_now" : "confirm",
        imageCount: stagedCounts.imageCount,
        documentCount: stagedCounts.documentCount,
        expiresAt,
      });
      committed = true;
      try {
        await clearInboxItems(store, trust.identity, inbox, config);
      } catch (cleanupError) {
        logger?.warn?.(`[oa-workflow-bridge] ticket saved but inbox cleanup failed: ${cleanupError?.message || cleanupError}`);
      }
    });
  } catch (error) {
    if (!committed) await ignoreErrors(removeStagingDirectory(stateDir, confirmationId));
    throw error;
  }
  logger?.info?.(`[oa-workflow-bridge] prepare staged ${staged.length} attachment(s)${replaced ? " (replaced previous)" : ""}`);
  await maybeCleanup(store, stateDir, now);

  const card = {
    summary: draft.summary,
    ticketType: draft.ticketType,
    systemName: draft.systemName,
    demandType: draft.demandType || "",
    monthlyHours: draft.monthlyHours || "",
    handlerNames: draft.handlerNames,
    location: draft.location,
    locationSource: draft.locationSource,
    ...summarizeStaged(staged),
  };
  let prefix = "";
  if (replaced && !replaced.sameMessage) {
    prefix = replaced.sameSession ? "📝 已补充描述\n\n" : replacedOtherPrefix(replaced.summary);
  }
  const expiredLine = expiredNotice ? `${INBOX_EXPIRED}\n\n` : "";

  if (params.submitNow) {
    const submitted = await submitConfirmed({ ...env, params: { action: "submit_confirmed", confirmationId } });
    const otherPrefix = replaced && !replaced.sameSession && !replaced.sameMessage ? prefix : "";
    return { ...submitted, replyZh: `${expiredLine}${otherPrefix}${submitted.replyZh || hintZhFor(submitted)}` };
  }
  return {
    ok: true,
    code: "AWAITING_CONFIRMATION",
    confirmationId,
    expiresAt: new Date(expiresAt).toISOString(),
    retentionHours: config.pendingTtlHours,
    sameSession: true,
    location: draft.location || null,
    replacedPrevious: Boolean(replaced && !replaced.sameMessage),
    summary: {
      externalTicketId: draft.externalTicketId,
      ticketType: draft.ticketType,
      systemName: draft.systemName,
      ...(draft.demandType ? { demandType: draft.demandType } : {}),
      ...(draft.monthlyHours !== "" ? { monthlyHours: draft.monthlyHours } : {}),
      handlerNames: draft.handlerNames || "",
      location: draft.location || null,
      locationSource: draft.locationSource || null,
      problemSummary: draft.summary,
      ...summarizeStaged(staged),
    },
    replyZh: `${expiredLine}${prefix}${confirmCard(card)}`,
  };
}
