import { createHash, randomBytes } from "node:crypto";
import { requireIsnextflow } from "./config.mjs";
import { requireRequesterProfile } from "./hrm-profile.mjs";
import { OAClientError } from "./oa-client.mjs";

function fail(code, message) {
  throw new OAClientError(message, { code });
}

function readIsnextflow(config) {
  try {
    return requireIsnextflow(config?.isnextflow);
  } catch (error) {
    fail("INVALID_CONFIGURATION", error.message);
  }
}

const BANGKOK_OFFSET_MS = 7 * 60 * 60 * 1000;

const TICKET_TYPES = Object.freeze({
  "运维支持": { value: "0", systemField: "wtlx" },
  "权限申请": { value: "1", systemField: "szxt" },
  "IT需求": { value: "2", systemField: "szxtxq" },
});

export const DEFAULT_DEMAND_TYPES = Object.freeze({
  "OA流程新建": "0",
  "OA流程优化": "1",
  "ERP流程新建/优化": "5",
  "数据处理": "2",
  "集成对接": "3",
  "功能优化": "4",
  "硬件相关需求": "6",
  "AI应用场景评估(需要提供业务使用量、ROI分析等数据)": "7",
});

function normalizeDemandKey(text) {
  return String(text ?? "")
    .trim()
    .replace(/（/g, "(")
    .replace(/）/g, ")")
    .replace(/\s*\/\s*/g, "/")
    .replace(/\s+/g, " ")
    .toLowerCase();
}

/**
 * 将模型或员工传入的需求类型归一化到 demandTypes 中的标准键名：
 * - 精确匹配；
 * - 按字母（A–Z）或「A. OA流程新建」匹配展示顺序；
 * - 兼容全/半角括号与斜杠前后空白；
 * - 兼容省略括号说明的唯一简称（如「AI应用场景评估」）。
 */
export function lookupCanonicalDemandType(rawValue, allowedDemands = DEFAULT_DEMAND_TYPES) {
  const trimmed = String(rawValue ?? "").trim();
  if (!trimmed || !allowedDemands || typeof allowedDemands !== "object") return trimmed;
  if (Object.prototype.hasOwnProperty.call(allowedDemands, trimmed)) return trimmed;

  const keys = Object.keys(allowedDemands);
  const singleLetter = /^[A-Z]$/i.exec(trimmed);
  if (singleLetter) {
    const idx = singleLetter[0].toUpperCase().charCodeAt(0) - 65;
    if (idx >= 0 && idx < keys.length) return keys[idx];
  }
  const letterPrefix = /^([A-Z])[.、\s]+(.+)$/i.exec(trimmed);
  if (letterPrefix) {
    const rest = letterPrefix[2].trim();
    const resolvedRest = lookupCanonicalDemandType(rest, allowedDemands);
    if (Object.prototype.hasOwnProperty.call(allowedDemands, resolvedRest)) return resolvedRest;
    const idx = letterPrefix[1].toUpperCase().charCodeAt(0) - 65;
    if (idx >= 0 && idx < keys.length) return keys[idx];
  }

  const norm = normalizeDemandKey(trimmed);
  for (const key of keys) {
    if (normalizeDemandKey(key) === norm) return key;
  }
  const baseMatches = keys.filter((key) => normalizeDemandKey(key.replace(/[（(][^）)]*[）)]\s*$/, "")) === norm);
  if (baseMatches.length === 1) return baseMatches[0];
  return trimmed;
}

/** 员工选择的故障园区。支持国内五园与越南（含分拆后的 A/B/C/D 部）。 */
export const FAULT_LOCATIONS = Object.freeze([
  "智园",
  "大磡",
  "深汕",
  "越南",
  "越南A部",
  "越南B部",
  "越南C部",
  "越南D部",
  "光明",
  "泗洪",
]);

/** 问地点时员工回字母（A–F）：插件翻译成园区名。数字只留给确认 / 取消。 */
const LOCATION_LETTERS = Object.freeze({ A: "智园", B: "大磡", C: "深汕", D: "越南", E: "光明", F: "泗洪" });

const LOCATION_ALIASES = Object.freeze({
  "宿迁": "泗洪",
  "越南一厂": "越南A部",
  "越南1厂": "越南A部",
  "一厂": "越南A部",
  "1厂": "越南A部",
  "VT1": "越南A部",
  "越南二厂": "越南B部",
  "越南2厂": "越南B部",
  "二厂": "越南B部",
  "2厂": "越南B部",
  "VT2": "越南B部",
  "越南三厂": "越南C部",
  "越南3厂": "越南C部",
  "三厂": "越南C部",
  "3厂": "越南C部",
  "VT3": "越南C部",
  "越南四厂": "越南D部",
  "越南4厂": "越南D部",
  "四厂": "越南D部",
  "4厂": "越南D部",
  "VT4": "越南D部",
});

export function locationFromInput(value) {
  const text = String(value ?? "").trim();
  if (!text) return "";
  const upper = text.toUpperCase();
  if (LOCATION_LETTERS[upper]) return LOCATION_LETTERS[upper];
  // 兼容「A、智园」「A. 智园」等回复
  const letterPrefix = /^([A-F])[.、\s]+(.+)$/i.exec(text);
  if (letterPrefix && LOCATION_LETTERS[letterPrefix[1].toUpperCase()]) {
    const rest = letterPrefix[2].trim();
    if (FAULT_LOCATIONS.includes(rest)) return rest;
    if (LOCATION_ALIASES[rest] || LOCATION_ALIASES[rest.toUpperCase()]) {
      return LOCATION_ALIASES[rest] || LOCATION_ALIASES[rest.toUpperCase()];
    }
    return LOCATION_LETTERS[letterPrefix[1].toUpperCase()];
  }
  return LOCATION_ALIASES[text] || LOCATION_ALIASES[upper] || text;
}

const SUMMARY_MAX = 20;

/**
 * 确认卡上的问题预览，由插件从员工原话（problemDescription）截取：全文 ≤20 字原样；
 * 否则取到第一个句读（≤20 字）再加「...」；第一句也太长就硬截 20 字加「...」。
 */
export function summarize(problemDescription) {
  const text = String(problemDescription ?? "").replace(/\s+/g, " ").trim();
  const bare = text.replace(/[。．.！!？?；;，,\s]+$/u, "");
  if ([...bare].length <= SUMMARY_MAX) return bare;
  const first = /^(.+?)[。．！!？?；;，,]/u.exec(text)?.[1]?.trim() || "";
  if (first && [...first].length <= SUMMARY_MAX) return `${first}...`;
  return `${[...bare].slice(0, SUMMARY_MAX).join("")}...`;
}

export function campusFromSystemName(systemName) {
  const normalized = String(systemName ?? "").trim().replace(/\(/g, "（").replace(/\)/g, "）");
  if (!normalized.startsWith("电脑/打印机/网络问题")) return "";
  const match = normalized.match(/（([^）]+)）\s*$/);
  const campus = match?.[1] || "";
  return FAULT_LOCATIONS.includes(campus) ? campus : "";
}

/**
 * 确认卡 / 拦截卡用的故障地点。优先用 draft.location；缺省时从
 * `电脑/打印机/网络问题（智园）` 这类系统名兑底。邮箱（国内）、MES（越南B部）不兑底。
 */
export function normalizeFaultLocation({ location, systemName } = {}) {
  const explicit = locationFromInput(location);
  const fromName = campusFromSystemName(systemName);
  if (explicit) {
    if (!FAULT_LOCATIONS.includes(explicit)) {
      fail("INVALID_LOCATION", "location must be A–F or one of 智园 / 大磡 / 深汕 / 越南(含A-D部) / 光明 / 泗洪");
    }
    // 越南 A/B/C/D 部与旧选项「越南」平滑兼容，其余园区必须严格一致
    const vietnamCompatible = (fromName === "越南" && explicit.startsWith("越南"))
      || (explicit === "越南" && fromName.startsWith("越南"));
    if (fromName && fromName !== explicit && !vietnamCompatible) {
      fail("LOCATION_MISMATCH", "location does not match systemName");
    }
    if (fromName && vietnamCompatible) {
      return explicit.length >= fromName.length ? explicit : fromName;
    }
    return explicit;
  }
  return fromName;
}

/** 回执用的故障地点：draft.location 优先，缺省从 systemName 括号兑底。 */
export function pendingFaultLocation(ticket) {
  try {
    return normalizeFaultLocation({
      location: ticket?.draft?.location,
      systemName: ticket?.draft?.systemName,
    });
  } catch {
    return campusFromSystemName(ticket?.draft?.systemName);
  }
}

function requireText(value, label, maxLength) {
  const text = String(value ?? "").trim();
  if (!text || text.length > maxLength) fail("DRAFT_INVALID", `${label} is required and must be <= ${maxLength} characters`);
  return text;
}

function optionalText(value, maxLength) {
  const text = String(value ?? "").trim();
  if (text.length > maxLength) fail("DRAFT_INVALID", `Optional text must be <= ${maxLength} characters`);
  return text;
}

function requireHandlerIds(value) {
  const text = String(value ?? "").trim();
  if (!/^[1-9]\d{0,17}(,[1-9]\d{0,17})*$/.test(text)) {
    fail("HANDLER_NOT_CONFIGURED", "OA handler IDs are not configured for this system");
  }
  return text;
}

export function validateExternalTicketId(value) {
  const text = String(value ?? "").trim();
  if (!/^IT-\d{8}-\d{6}-[A-Z0-9]{4}$/.test(text)) throw new Error("Invalid external ticket ID");
  return text;
}

function pad2(value) {
  return String(value).padStart(2, "0");
}

function bangkokStampFromUtcMs(utcMs) {
  const date = new Date(utcMs + BANGKOK_OFFSET_MS);
  return `${date.getUTCFullYear()}${pad2(date.getUTCMonth() + 1)}${pad2(date.getUTCDate())}${pad2(date.getUTCHours())}${pad2(date.getUTCMinutes())}${pad2(date.getUTCSeconds())}`;
}

function stampFromReceivedAt(value, now) {
  const text = String(value ?? "").trim();
  if (!text) return bangkokStampFromUtcMs(now);
  const wall = text.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/);
  if (wall && !/[zZ]|[+-]\d{2}:?\d{2}$/.test(text)) {
    return `${wall[1]}${wall[2]}${wall[3]}${wall[4]}${wall[5]}${wall[6]}`;
  }
  const parsed = Date.parse(text);
  if (Number.isFinite(parsed)) return bangkokStampFromUtcMs(parsed);
  return bangkokStampFromUtcMs(now);
}

function messageIdSuffix(messageId, fallbackSeed) {
  const raw = String(messageId ?? "").replace(/[^0-9a-zA-Z]/g, "").toUpperCase();
  if (raw.length >= 4) return raw.slice(0, 4);
  const hash = createHash("sha256")
    .update(String(fallbackSeed))
    .update(randomBytes(16))
    .digest("hex")
    .toUpperCase();
  return `${raw}${hash}`.slice(0, 4);
}

function ctxMessageId(ctx) {
  return ctx?.messageId || ctx?.MessageId || ctx?.message_id || "";
}

function ctxReceivedAt(ctx) {
  return ctx?.WeComReceivedAt || ctx?.wecomReceivedAt || ctx?.receivedAt || "";
}

/**
 * xA 内部幂等号。模型传入的 draft.externalTicketId 一律忽略。
 * 时间用 WeComReceivedAt（无则当前时间，Asia/Bangkok）；XXXX 用 message_id 前 4 位。
 * 无 message_id 时后缀混入随机熵，避免同秒第二次 prepare 撞上上一张 unknown 单的 ledger。
 */
export function allocateExternalTicketId(ctx = {}, now = Date.now()) {
  const stamp = stampFromReceivedAt(ctxReceivedAt(ctx), now);
  const seed = `${ctx?.requesterSenderId || ""}|${ctx?.sessionKey || ctx?.sessionId || ""}|${now}`;
  return validateExternalTicketId(`IT-${stamp.slice(0, 8)}-${stamp.slice(8)}-${messageIdSuffix(ctxMessageId(ctx), seed)}`);
}

/** 规则未命中时的兜底：类型未命中按运维支持；类型已定但系统未命中按「其他」。 */
export const FALLBACK_TICKET_TYPE = "运维支持";
export const FALLBACK_SYSTEM_NAME = "其他";

function lookupCanonicalOption(rawName, options) {
  const trimmed = String(rawName ?? "").trim();
  if (!trimmed) return FALLBACK_SYSTEM_NAME;
  if (options?.has(trimmed)) return trimmed;
  const fullWidth = trimmed.replace(/\(/g, "（").replace(/\)/g, "）");
  if (options?.has(fullWidth)) return fullWidth;
  if (options) {
    for (const key of options.keys()) {
      if (key.replace(/\(/g, "（").replace(/\)/g, "）") === fullWidth) return key;
    }
  }
  return trimmed;
}

export function normalizeDraft(raw, { options, typeSystems, handlers, names, demandTypes = DEFAULT_DEMAND_TYPES }) {
  const ticketType = String(raw?.ticketType ?? "").trim() || FALLBACK_TICKET_TYPE;
  const typeConfig = TICKET_TYPES[ticketType];
  if (!typeConfig) fail("INVALID_TICKET_TYPE", "Unsupported ticket type");
  const systemName = lookupCanonicalOption(raw?.systemName, options);
  if (systemName.length > 80) fail("DRAFT_INVALID", "systemName must be <= 80 characters");
  if (!typeSystems.get(ticketType)?.has(systemName)) {
    fail("SYSTEM_NOT_ALLOWED", "System name is not allowed for this ticket type");
  }
  const systemOptionId = options.get(systemName);
  if (!systemOptionId) fail("SYSTEM_UNMAPPED", "System name is not mapped to an OA option ID");
  const locationSource = ["explicit", "text", "profile"].includes(String(raw?.locationSource || ""))
    ? String(raw.locationSource)
    : "";
  const normalized = {
    externalTicketId: validateExternalTicketId(raw?.externalTicketId),
    ticketType,
    ticketTypeValue: typeConfig.value,
    systemName,
    location: normalizeFaultLocation({ location: raw?.location, systemName }),
    locationSource,
    systemField: typeConfig.systemField,
    systemOptionId,
    problemDescription: requireText(raw?.problemDescription, "problemDescription", 6000),
    impactScope: optionalText(raw?.impactScope, 200),
    occurredAt: optionalText(raw?.occurredAt, 200),
    attemptedMeasures: optionalText(raw?.attemptedMeasures, 1000),
    demandType: "",
    demandTypeValue: "",
    monthlyHours: "",
    handlerIds: requireHandlerIds(handlers.get(systemName)),
    handlerNames: names?.get(systemName) || "",
  };
  normalized.summary = summarize(normalized.problemDescription);
  if (ticketType === "IT需求") {
    const allowedDemands = demandTypes && typeof demandTypes === "object" ? demandTypes : DEFAULT_DEMAND_TYPES;
    const candidateDemand = requireText(raw?.demandType, "demandType", 80);
    const canonicalDemand = lookupCanonicalDemandType(candidateDemand, allowedDemands);
    normalized.demandType = canonicalDemand;
    normalized.demandTypeValue = Object.prototype.hasOwnProperty.call(allowedDemands, canonicalDemand)
      ? String(allowedDemands[canonicalDemand])
      : undefined;
    if (normalized.demandTypeValue === undefined) fail("INVALID_DEMAND_TYPE", "Unsupported demand type");
    const hoursRaw = raw?.monthlyHours;
    if (hoursRaw === "" || hoursRaw === null || hoursRaw === undefined || typeof hoursRaw === "boolean") {
      fail("INVALID_MONTHLY_HOURS", "monthlyHours must be a non-negative number");
    }
    const hours = Number(hoursRaw);
    if (!Number.isFinite(hours) || hours < 0 || hours > 100000) fail("INVALID_MONTHLY_HOURS", "monthlyHours must be a non-negative number");
    normalized.monthlyHours = String(hours);
  }
  return normalized;
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[ch]));
}

function metaLines(draft, supplement) {
  return [
    draft.impactScope ? `影响范围：${draft.impactScope}` : "",
    draft.occurredAt ? `发生时间：${draft.occurredAt}` : "",
    draft.attemptedMeasures ? `已尝试措施：${draft.attemptedMeasures}` : "",
    supplement ? `最终补充：${supplement}` : "",
  ].filter(Boolean);
}

/**
 * `wtxqmskftp` 按 HTML 渲染（图片就是靠内嵌 `<img>` 显示的），所以员工原文一律转义，
 * 换行也必须写成 `<br/>`，否则 HTML 会把 `\n` 折叠掉。无图时 imgHtml 为空串被滤除。
 */
export function buildDescription(draft, supplement = "", images = []) {
  const imgHtml = images
    .map((image) => `<img src="${image.dataUri}" alt="${escapeHtml(image.fileName)}" />`)
    .join("<br/>");
  return [
    escapeHtml(draft.problemDescription).replace(/\n/g, "<br/>"),
    imgHtml,
    ...metaLines(draft, supplement).map((line) => escapeHtml(line)),
  ].filter(Boolean).join("<br/>");
}

export function buildCreatePayload({ config, draft, oaRequesterId, profile, attachments = [], images = [], supplement = "" } = {}) {
  const requesterProfile = requireRequesterProfile(profile);
  const handlerIds = requireHandlerIds(draft.handlerIds);
  const mainData = [
    { fieldName: "xqsqr", fieldValue: String(oaRequesterId) },
    { fieldName: "xqsqbm", fieldValue: requesterProfile.departmentId },
    { fieldName: "gw", fieldValue: requesterProfile.jobTitleId },
    { fieldName: "bgdd", fieldValue: requesterProfile.locationId },
    { fieldName: "sqlx", fieldValue: draft.ticketTypeValue },
    { fieldName: draft.systemField, fieldValue: String(draft.systemOptionId) },
    { fieldName: "wtxqmskftp", fieldValue: buildDescription(draft, supplement, images) },
    { fieldName: "clry", fieldValue: handlerIds },
  ];
  if (draft.ticketType === "IT需求") {
    mainData.push(
      { fieldName: "xqlx1", fieldValue: draft.demandTypeValue },
      { fieldName: "yjygsh", fieldValue: draft.monthlyHours },
    );
  }
  if (attachments.length) {
    if (!config.attachmentFieldName) fail("ATTACHMENT_FIELD_NOT_CONFIGURED", "OA attachment field is not configured");
    // OA：scfj 内容是 [{ filePath, fileName }] 数组；HTTP 上 fieldValue 必须是该数组的 JSON 字符串。
    // filePath 用 Ecology 附件约定 `base64:<裸base64>`，不要发 native 数组或裸 base64（现网都会 PARAM_ERROR）。
    mainData.push({ fieldName: config.attachmentFieldName, fieldValue: JSON.stringify(attachments) });
  }
  const requestName = `[${draft.externalTicketId}] ${draft.summary}`.slice(0, 120);
  return {
    workflowId: config.workflowId,
    requestName,
    // isnextflow 来自环境变量 OA_ISNEXTFLOW；"1" 建单后自动流转，"0" 停在申请人节点。
    // delReqFlowFaild / isVerifyPer 是 Ecology 协议常量，不做成可配项。
    otherParams: {
      isnextflow: readIsnextflow(config),
      delReqFlowFaild: "1",
      isVerifyPer: "1",
    },
    mainData,
  };
}

export function sanitizeSupplement(value) {
  const text = String(value ?? "").trim();
  if (text.length > 2000) fail("SUPPLEMENT_TOO_LONG", "Final supplement must be <= 2000 characters");
  return text;
}
