import { ignoreErrors } from "./actions/common.mjs";
import { attach } from "./actions/attach.mjs";
import { cancel } from "./actions/cancel.mjs";
import { deleteTicket } from "./actions/delete.mjs";
import { prepare } from "./actions/prepare.mjs";
import { status } from "./actions/status.mjs";
import { submitConfirmed } from "./actions/submit.mjs";
import { withdraw } from "./actions/withdraw.mjs";
import { loadBridgeConfig, loadCampusMap, loadDemandTypes, loadSystems, loadTaxonomy } from "./config.mjs";
import { withHintZh } from "./hints.mjs";
import { lookupRequesterProfile } from "./hrm-profile.mjs";
import { getSharedOAClient, OAClientError } from "./oa-client.mjs";
import { recordEvent, removeStagingDirectory } from "./store.mjs";
import { chatTypeOf, identityCode, requireTrustedContext } from "./trust.mjs";

const ACTIONS = {
  prepare,
  attach,
  status,
  cancel,
  submit_confirmed: submitConfirmed,
  withdraw,
  delete: deleteTicket,
};

/** 需要 confirmationId 的动作。 */
const NEEDS_CONFIRMATION_ID = new Set(["cancel", "submit_confirmed"]);

const DB_ERROR_CODES = new Set([
  "DB_UNAVAILABLE", "ECONNREFUSED", "ENOTFOUND", "ECONNRESET", "EPIPE", "ETIMEDOUT", "EHOSTUNREACH",
  "PROTOCOL_CONNECTION_LOST", "ER_ACCESS_DENIED_ERROR", "ER_BAD_DB_ERROR", "ER_NO_SUCH_TABLE", "ER_CON_COUNT_ERROR",
]);

/** 每个回执都带 replyZh（员工可见整段回复）：动作没拼专门卡片时用 hintZh 兜底。 */
function textResult(data) {
  const withHint = withHintZh(data);
  const replyZh = withHint.replyZh || withHint.hintZh;
  return { content: [{ type: "text", text: JSON.stringify(replyZh ? { ...withHint, replyZh } : withHint, null, 2) }] };
}

function errorCodeFor(error) {
  if (error instanceof OAClientError) return error.code;
  if (DB_ERROR_CODES.has(String(error?.code || "")) || error?.sqlState || error?.fatal) return "DB_UNAVAILABLE";
  return "VALIDATION_ERROR";
}

function safeError(error) {
  return textResult({
    ok: false,
    code: errorCodeFor(error),
    message: error?.message || "OA workflow operation failed",
    ...(error instanceof OAClientError && error.details ? error.details : {}),
  });
}

const PARAMETERS = {
  type: "object",
  additionalProperties: false,
  properties: {
    action: {
      type: "string",
      enum: ["prepare", "attach", "submit_confirmed", "status", "cancel", "withdraw", "delete"],
      description: "prepare 建待确认（已有待确认单会被替换）；attach 只收图片/文件；submit_confirmed 确认后建 OA；status 按人查当前待确认和最近已提交；cancel 作废待确认；withdraw 撤回已提交到 OA 的单（流程退回申请人，不删除）；delete 删除已撤回的 OA 单（不可恢复；硬性要求必须先撤回才能删除）。",
    },
    confirmationId: {
      type: "string",
      description: "内部确认号。员工确认/取消/补附件时传入；查进度不要传。禁止展示给员工。",
    },
    requestId: {
      type: "string",
      description: "仅 withdraw / delete：员工自己报了要撤回或删除的 OA 工单号才传，只抄数字；没报就不传（插件会找此人唯一一张可操作的单，或列出来让员工选）。其它 action 不要传。",
    },
    supplement: {
      type: "string",
      description: "确认提交时的一次性补充。改稿不要用这个字段，直接再 prepare。",
    },
    submitNow: {
      type: "boolean",
      description: "仅 prepare：员工原话已要求直接提交（帮我提交 / 立刻提交等）且事实已齐时传 true，建单后立刻提交。",
    },
    forceSystem: {
      type: "boolean",
      description: "仅 prepare 改稿时使用：只有当员工在确认卡上明确回复「改MES / 改OA / 改ERP」等主动纠正所属系统时才传 true；首次提单禁止传。",
    },
    context: {
      type: "string",
      enum: ["unclear_reply", "asked_oa_number"],
      description: "仅 status：unclear_reply = 员工在确认卡上回了「好的 / 不用了」等含糊话；asked_oa_number = 员工报了 OA 工单号问进度。",
    },
    attachments: {
      type: "array",
      maxItems: 10,
      description: "一般不必传。企微 inbound 由插件自动暂存。",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          localPath: { type: "string", description: "仅 inbound 目录内的本地路径。" },
          fileName: { type: "string", description: "可选文件名。" },
        },
        required: ["localPath"],
      },
    },
    draft: {
      type: "object",
      additionalProperties: false,
      description: "prepare 的业务底稿。不要传 OA 字段名、人员 id、工单号。",
      properties: {
        externalTicketId: { type: "string", description: "不要传。内部幂等号由插件生成，传入也会被忽略。" },
        ticketType: { type: "string", enum: ["运维支持", "权限申请", "IT需求"], description: "工单类型（必填）。未识别到权限申请 / IT需求 时默认必传运维支持。" },
        systemName: { type: "string", description: "所属系统。电脑/打印机/网络问题、邮箱系统、文件管理系统、MES系统 这 4 类带地点系统一律只传不带括号的系统大类（地址默认由插件从员工人事档案读取）；其余系统传精确系统名，不确定时省略由插件预分诊或兜底。" },
        location: { type: "string", description: "故障园区或大区。默认留空（由插件从员工人事档案自动带出）。仅当员工本单明确提到园区/厂区/大区，或回复改地点时传入中文标准名：智园 / 大磡 / 深汕 / 光明 / 泗洪 / 越南(含A-D部) / 国内。禁止传单字母 A–F，禁止把楼栋/楼层/车间/区域编号（如 A栋、B栋四楼、C区）填进 location。不要写进 problemDescription。" },
        problemDescription: { type: "string", description: "只抄员工文字（中文或越南语原话）。短句短抄；长文或断续多轮按顺序合并。不要写提交口令、见图、未说明。" },
        impactScope: { type: "string", description: "可选。员工没说就不要传。" },
        occurredAt: { type: "string", description: "可选。员工没说就不要传。" },
        attemptedMeasures: { type: "string", description: "可选。员工没说就不要传。" },
        demandType: { type: "string", description: "仅 IT 需求必填：OA流程新建 / OA流程优化 / ERP流程新建/优化 / 数据处理 / 集成对接 / 功能优化 / 硬件相关需求 / AI应用场景评估(需要提供业务使用量、ROI分析等数据)，也支持按字母 A–H 传入。多个流程需求请分多个工单提交。" },
        monthlyHours: { type: "number", minimum: 0, description: "仅 IT 需求必填，月节约工时，≥0。" },
      },
      required: ["ticketType", "problemDescription"],
    },
  },
  required: ["action"],
};

const DESCRIPTION = "IT 工单：整理员工报的问题成待确认单，员工确认后提交到 OA 流程。图片 / 文件由插件自动收下，不必传路径。每个回执都有 replyZh：那就是要发给员工的整段回复，原样输出，不要改写、不要再加别的话（只有 BUFFERED 之后可以再追问一句缺的信息）。不要传 URL、凭据、流程 ID、OA 字段名或人员 id；工单号只在 withdraw / delete 时按员工原话传 requestId；删除工单必须先撤回，不要自动连调 withdraw 和 delete。";

/**
 * dependencies（测试注入）：loadConfig、loadSystems、clientFactory、lookupRequesterProfile、
 * identityAdapter（`{ resolve }` 或 `async (store, config) => ({ resolve })`）、removeStagingDirectory。
 */
function isIdentityErrorCode(code) {
  return /^(OA_IDENTITY_|WECOM_IDENTITY_|WECOM_OPENUSERID_)/.test(String(code || ""));
}

function classifyOutcomeEvent(action, params, payload) {
  const code = String(payload?.code || "UNKNOWN");
  if (payload?.clarification) {
    return { eventType: "clarification", detailCode: payload.clarification.code || null };
  }
  if (isIdentityErrorCode(code)) {
    return { eventType: "identity_error", detailCode: null };
  }
  if (code === "SUBMITTED") {
    return { eventType: "submit_success", detailCode: params?.submitNow ? "submit_now" : "confirm" };
  }
  if (action === "prepare") {
    if (code === "AWAITING_CONFIRMATION") {
      return { eventType: "prepare_ready", detailCode: payload?.replacedPrevious ? "replaced" : "new" };
    }
    if (params?.submitNow) {
      return { eventType: payload?.ok ? "submit_success" : "submit_error", detailCode: "submit_now" };
    }
    return { eventType: payload?.ok ? "prepare_ready" : "prepare_error", detailCode: null };
  }
  if (action === "submit_confirmed") {
    return { eventType: payload?.ok ? "submit_success" : "submit_error", detailCode: "confirm" };
  }
  if (action === "attach") return { eventType: "attachment", detailCode: null };
  if (action === "cancel") return { eventType: "cancel", detailCode: null };
  if (action === "withdraw") return { eventType: "withdraw", detailCode: payload?.oaCode || null };
  if (action === "delete") return { eventType: "delete", detailCode: payload?.oaCode || null };
  if (action === "status") return { eventType: "status", detailCode: params?.context || null };
  return { eventType: payload?.ok ? "other" : "error", detailCode: null };
}

function classifyThrownEvent(action, params, code) {
  if (isIdentityErrorCode(code)) return { eventType: "identity_error", detailCode: null };
  if (action === "submit_confirmed" || (action === "prepare" && params?.submitNow)) {
    return { eventType: "submit_error", detailCode: params?.submitNow ? "submit_now" : "confirm" };
  }
  if (action === "prepare") return { eventType: "prepare_error", detailCode: null };
  if (action === "attach") return { eventType: "attachment", detailCode: null };
  if (action === "cancel") return { eventType: "cancel", detailCode: null };
  if (action === "withdraw") return { eventType: "withdraw", detailCode: null };
  if (action === "delete") return { eventType: "delete", detailCode: null };
  if (action === "status") return { eventType: "status", detailCode: params?.context || null };
  return { eventType: "error", detailCode: null };
}

export function createOAWorkflowToolFactory({ stateDir, stateStore, resolveStateStore, logger, dependencies = {} }) {
  const adapter = dependencies.identityAdapter;
  const deps = {
    loadConfig: dependencies.loadConfig || loadBridgeConfig,
    loadSystems: dependencies.loadSystems || loadSystems,
    loadDemandTypes: dependencies.loadDemandTypes || loadDemandTypes,
    loadTaxonomy: dependencies.loadTaxonomy || loadTaxonomy,
    loadCampusMap: dependencies.loadCampusMap || loadCampusMap,
    clientFactory: dependencies.clientFactory || ((config) => getSharedOAClient({ config })),
    lookupProfile: dependencies.lookupRequesterProfile || lookupRequesterProfile,
    identityAdapter: typeof adapter === "function" ? adapter : async () => adapter || null,
    removeSubmittedStaging: dependencies.removeStagingDirectory || removeStagingDirectory,
  };

  async function store() {
    if (stateStore) return stateStore;
    if (resolveStateStore) return resolveStateStore();
    throw new OAClientError("OA bridge state store is not configured", { code: "DB_UNAVAILABLE" });
  }

  return (ctx) => ({
    name: "oa_workflow",
    label: "xA OA 工单流程",
    description: DESCRIPTION,
    parameters: PARAMETERS,
    async execute(_toolCallId, params) {
      let activeStore = null;
      let trust = null;
      const action = typeof params?.action === "string" && params.action in ACTIONS ? params.action : "unknown";
      try {
        const handler = ACTIONS[params?.action];
        if (!handler) throw new OAClientError("Unsupported OA workflow action", { code: "VALIDATION_ERROR" });
        activeStore = await store();
        trust = requireTrustedContext(ctx);
        const config = await deps.loadConfig();
        if (NEEDS_CONFIRMATION_ID.has(params.action) && (!params.confirmationId || typeof params.confirmationId !== "string")) {
          throw new OAClientError("confirmationId is required", { code: "MISSING_CONFIRMATION_ID" });
        }
        const payload = await handler({ store: activeStore, stateDir, config, ctx, trust, params, logger, deps });
        const { eventType, detailCode } = classifyOutcomeEvent(action, params, payload);
        await ignoreErrors(recordEvent(activeStore, {
          eventType,
          action,
          code: payload?.code || "UNKNOWN",
          senderCode: trust.identity,
          sessionCode: trust.session,
          chatType: trust.chatType,
          confirmationId: payload?.confirmationId || params?.confirmationId || null,
          requestId: payload?.requestId || params?.requestId || null,
          ticketType: payload?.ticketType || payload?.summary?.ticketType || params?.draft?.ticketType || null,
          systemName: payload?.systemName || payload?.summary?.systemName || null,
          detailCode,
        }));
        return textResult(payload);
      } catch (error) {
        logger?.warn?.(`[oa-workflow-bridge] ${params?.action || "oa_workflow"} failed: ${error?.message || error}`);
        const code = errorCodeFor(error);
        if (activeStore && code !== "DB_UNAVAILABLE") {
          const { eventType, detailCode } = classifyThrownEvent(action, params, code);
          await ignoreErrors(recordEvent(activeStore, {
            eventType,
            action,
            code,
            senderCode: trust?.identity || (ctx?.requesterSenderId ? identityCode(ctx.requesterSenderId) : null),
            sessionCode: trust?.session || null,
            chatType: trust?.chatType || chatTypeOf(ctx),
            confirmationId: params?.confirmationId || null,
            requestId: params?.requestId || null,
            ticketType: params?.draft?.ticketType || null,
            systemName: null,
            detailCode,
          }));
        }
        return safeError(error);
      }
    },
  });
}
