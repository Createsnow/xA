/**
 * 员工在企微里看到的整段回复（replyZh）。插件按回执拼好，模型原样转发，不再自己套模板。
 * 格式要点（企微 Markdown）：状态 emoji 与 `**` 之间留空格；`---` 前后各空一行，否则上一行会被放大成标题。
 */

const SEP = "\n\n---\n\n";

export function attachmentText({ imageCount = 0, documentCount = 0 } = {}) {
  const parts = [];
  if (Number(imageCount) > 0) parts.push(`${Number(imageCount)}份图片`);
  if (Number(documentCount) > 0) parts.push(`${Number(documentCount)}份文档`);
  return parts.join("、");
}

function ticketLines({
  summary,
  ticketType,
  systemName,
  demandType,
  monthlyHours,
  handlerNames,
  location,
  imageCount,
  documentCount,
  includeHandler = true,
}) {
  const attachments = attachmentText({ imageCount, documentCount });
  const hasMonthlyHours = monthlyHours !== undefined && monthlyHours !== null && String(monthlyHours).trim() !== "";
  return [
    `💬 问题：${summary || ""}`,
    ticketType ? `📂 类型：${ticketType}` : "",
    systemName ? `🖥️ 系统：${systemName}` : "",
    demandType ? `🏷️ 需求类型：${demandType}` : "",
    hasMonthlyHours ? `⏱️ 月节约工时：${monthlyHours} 小时` : "",
    location ? `📍 地点：${location}` : "",
    includeHandler && handlerNames ? `👤 处理人：${handlerNames}` : "",
    attachments ? `📎 附件：${attachments}` : "",
  ].filter(Boolean);
}

const CHOICES = ["**请回复**", "1. 确认提交", "2. 取消"].join("\n");

/** 本会话确认卡（显性展示类型、系统与处理人，便于员工提交前一句纠偏）。 */
export function confirmCard(card) {
  const guide = "如需修改或补充，直接回复文字、图片或文件即可。";
  return ["📋 **当前工单**", "", ...ticketLines(card), "", guide].join("\n") + SEP + CHOICES;
}

/** 需要补充系统 / 地点 / 需求必填项时的精准追问卡。 */
export function clarifyCard({ summary = "", question = "", options = [] } = {}) {
  return [
    summary ? `📝 已记下：${summary}` : "",
    "",
    question,
    ...(Array.isArray(options) ? options : []),
  ].filter((line, index) => line || (index === 1 && summary)).join("\n");
}

/** 在另一个对话里留下的待确认单（私聊 ↔ 群聊、`/new` 之后）。 */
export function otherSessionCard(card) {
  return [
    "🔍 你有一张未提交的确认单（在另一个对话里建的）。",
    "",
    ...ticketLines(card),
  ].join("\n") + SEP + CHOICES + SEP + [
    "> 在这里发的图片、文件不会补到这张单上。",
    "> 直接说新问题，会作废这张、按新问题建单。",
    "> 24 小时内未确认或取消，这张会自动清除。",
  ].join("\n");
}

export function submittedCard({ summary, ticketType, systemName, demandType, monthlyHours, location, imageCount, documentCount, requestId, handlerNames }) {
  return [
    "✅ **已提交到 OA**",
    "",
    ...ticketLines({ summary, ticketType, systemName, demandType, monthlyHours, location, imageCount, documentCount, includeHandler: false }),
    /^\d+$/.test(String(requestId || "")) ? `🎫 工单号：${requestId}` : "",
    handlerNames ? `👤 处理人：${handlerNames}` : "",
  ].filter((line, index) => line || index === 1).join("\n");
}

export function inactiveCard({ handlerNames } = {}) {
  return [
    "ℹ️ **已确认，但还不能创建 OA 工单**",
    "🎫 工单号：待提交 OA",
    handlerNames ? `👤 处理人：${handlerNames}` : "",
  ].filter(Boolean).join("\n");
}

export function reconcileCard({ requestId, handlerNames } = {}) {
  return [
    "⚠️ **OA 需要人工核对**",
    /^\d+$/.test(String(requestId || "")) ? `🎫 工单号：${requestId}` : "",
    handlerNames ? `👤 处理人：${handlerNames}` : "",
  ].filter(Boolean).join("\n");
}

// ---------- 撤回已提交的 OA 工单（withdraw → OA doForceDrawBack，流程退回申请人待办） ----------

function requestLine(requestId) {
  return /^\d+$/.test(String(requestId || "")) ? `🎫 工单号：${requestId}` : "";
}

export function withdrawnCard({ requestId } = {}) {
  const id = /^\d+$/.test(String(requestId || "")) ? String(requestId) : "";
  const nextStep = id
    ? `要修改后重新提交请到 OA 里操作；如需彻底删除，可回复「删除 ${id}」。`
    : "要修改后重新提交请到 OA 里操作；如需彻底删除，可回复「删除」。";
  return [
    "↩️ **已撤回**",
    requestLine(requestId),
    "",
    "这张单已从处理人那里撤回，退回到你的 OA 待办。",
    nextStep,
  ].filter((line, index) => line || index === 2).join("\n");
}

export function alreadyWithdrawnCard({ requestId } = {}) {
  return ["↩️ **这张单之前已经撤回过**", requestLine(requestId)].filter(Boolean).join("\n");
}

export function withdrawDeniedCard({ requestId } = {}) {
  return [
    "❌ **这张单撤回不了**",
    requestLine(requestId),
    "> 原因：处理人可能已经在办理，或流程不允许撤回。请直接联系处理人。",
  ].filter(Boolean).join("\n");
}

export function withdrawFailedCard({ requestId } = {}) {
  return [
    "❌ **撤回失败**",
    requestLine(requestId),
    "> 原因：OA 拒绝了撤回，请联系管理员。",
  ].filter(Boolean).join("\n");
}

export function withdrawUnknownCard({ requestId } = {}) {
  return [
    "⚠️ **撤回结果不确定**",
    requestLine(requestId),
    "> 请先到 OA 里看这张单是否已回到你的待办；没有的话再说一次「撤回」。",
  ].filter(Boolean).join("\n");
}

export function withdrawChooseCard({ total = 0, requestIds = [] } = {}) {
  const heading = total > requestIds.length
    ? `你已提交 ${total} 张工单，最近 ${requestIds.length} 张：`
    : `你已提交 ${total} 张工单：`;
  return [
    "↩️ 要撤回哪一张？",
    heading,
    ...requestIds.map((id) => `🎫 工单号：${id}`),
    "",
    "请回复要撤回的工单号。",
  ].join("\n");
}

export const WITHDRAW_NOTHING = "🔍 没有找到可以撤回的已提交工单。\n还没提交的确认单请回「取消」。";

export const WITHDRAW_NOT_FOUND = "🔍 没有找到这张工单。\n只能撤回你自己通过我提交的工单，请核对工单号。";

export const WITHDRAW_DISABLED = "ℹ️ 暂不支持通过小A撤回已提交的工单，请直接在 OA 里操作或联系处理人。";

export const WITHDRAW_INACTIVE = "ℹ️ 暂时不能撤回 OA 工单，请联系管理员。";

export const WITHDRAWING = "⏳ 这张单正在撤回，请稍候再查看。";

// ---------- 删除已撤回的 OA 工单（delete → OA deleteRequest，必须先撤回才能删除） ----------

export function deletedCard({ requestId } = {}) {
  return [
    "🗑️ **已删除**",
    requestLine(requestId),
    "",
    "这张单已从 OA 中删除，不可恢复。",
  ].filter((line, index) => line || index === 2).join("\n");
}

export function alreadyDeletedCard({ requestId } = {}) {
  return ["🗑️ **这张单之前已经删除过**", requestLine(requestId)].filter(Boolean).join("\n");
}

export function deleteRequiresWithdrawCard({ requestId } = {}) {
  const id = /^\d+$/.test(String(requestId || "")) ? String(requestId) : "";
  const guide = id
    ? `> 原因：必须先撤回工单，退回 OA 待办后才能删除。请先回复「撤回 ${id}」，撤回成功后再删除。`
    : "> 原因：必须先撤回工单，退回 OA 待办后才能删除。请先回复「撤回」，撤回成功后再删除。";
  return [
    "❌ **这张单还不能直接删除**",
    requestLine(requestId),
    guide,
  ].filter(Boolean).join("\n");
}

export function deleteRequiresWithdrawListCard({ total = 0, requestIds = [] } = {}) {
  const heading = total > requestIds.length
    ? `你当前有 ${total} 张已提交的工单，最近 ${requestIds.length} 张：`
    : `你当前有 ${total} 张已提交的工单：`;
  return [
    "❌ **还没有已撤回可删除的工单**",
    "> 必须先撤回工单，退回 OA 待办后才能删除（仅在工单未被第一个节点处理时可撤回）。",
    "",
    heading,
    ...requestIds.map((id) => `🎫 工单号：${id}`),
    "",
    "请先回复「撤回」或「撤回 工单号」，撤回成功后再删除。",
  ].join("\n");
}

export function deleteDeniedCard({ requestId } = {}) {
  return [
    "❌ **这张单删除不了**",
    requestLine(requestId),
    "> 原因：OA 提示无删除权限，或工单已在 OA 里被重新提交/删除。请到 OA 里确认。",
  ].filter(Boolean).join("\n");
}

export function deleteFailedCard({ requestId } = {}) {
  return [
    "❌ **删除失败**",
    requestLine(requestId),
    "> 原因：OA 拒绝了删除，请联系管理员。",
  ].filter(Boolean).join("\n");
}

export function deleteUnknownCard({ requestId } = {}) {
  return [
    "⚠️ **删除结果不确定**",
    requestLine(requestId),
    "> 请先到 OA 里看这张单是否已被删除；还在的话再说一次「删除」。",
  ].filter(Boolean).join("\n");
}

export function deleteChooseCard({ total = 0, requestIds = [] } = {}) {
  const heading = total > requestIds.length
    ? `你已撤回 ${total} 张工单，最近 ${requestIds.length} 张：`
    : `你已撤回 ${total} 张工单：`;
  return [
    "🗑️ 要删除哪一张已撤回的工单？",
    heading,
    ...requestIds.map((id) => `🎫 工单号：${id}`),
    "",
    "请回复要删除的工单号（删除后不可恢复）。",
  ].join("\n");
}

export const DELETE_NOTHING = "🔍 没有找到已撤回可删除的工单。\n还没提交的确认单请回「取消」；已提交的工单必须先撤回才能删除。";

export const DELETE_NOT_FOUND = "🔍 没有找到这张已撤回的工单。\n只能删除你自己通过我提交并已撤回的工单，请核对工单号。";

export const DELETE_DISABLED = "ℹ️ 暂不支持通过小A删除 OA 工单，请直接在 OA 里操作。";

export const DELETE_INACTIVE = "ℹ️ 暂时不能删除 OA 工单，请联系管理员。";

export const DELETING = "⏳ 这张单正在删除，请稍候再查看。";

export const CANCELLED = "🗑️ 好的，这张单已取消。\n有新问题直接发给我。";

export const INBOX_EXPIRED = "⏳ 刚才的图片或文件已过期，请重新发送。";

export const NUDGE = [
  "还没有提交哦。",
  "想交请回「1」或「确认提交」，想作废请回「2」或「取消」。",
  "「不用了」我分不清你是想交还是想取消。",
].join("\n");

export const NO_QUERY_BY_NUMBER = "目前还不能按工单号查询处理进度。";

export function replacedOtherPrefix(previousSummary) {
  return `🗑️ **上一张已取消**（${previousSummary || "未提交的确认单"}）${SEP}`;
}

/** 依次拼接非空段落，段落之间空一行。 */
export function joinBlocks(...blocks) {
  return blocks.filter((block) => block && String(block).trim()).join("\n\n");
}
