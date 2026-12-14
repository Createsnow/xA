import { createHash } from "node:crypto";
import { OAClientError } from "./oa-client.mjs";

function digest(value) {
  return createHash("sha256").update(String(value), "utf8").digest("hex").slice(0, 24);
}

/**
 * 发送人码（工单 sender_code、身份缓存 mapping_code）。按小写算：单聊 hook 有时只能从
 * sessionKey 尾部拿到小写的发送人，必须和工具 ctx 的原始大小写对上。原始 SenderId 不落库。
 */
export function identityCode(senderId) {
  return digest(String(senderId).trim().toLowerCase());
}

/**
 * 会话码。优先 sessionId，这样 `/new` 或空闲自动新会话不会把建单前附件认领进下一轮；
 * 没有 sessionId 时才退回稳定的 sessionKey。
 */
export function sessionCode(ctx) {
  return digest(String(ctx?.sessionId || ctx?.SessionId || ctx?.sessionKey || ctx?.SessionKey || "").trim());
}

/**
 * 会话码拆成两种：id（OpenClaw sessionId，`/new` 后会变）与 key（sessionKey，单聊长期不变）。
 * hook 常常只有 key，工具 ctx 两个都有。判断是不是同一个对话时 id 优先，见 inbox.mjs。
 */
export function sessionCodes(ctx) {
  const id = String(ctx?.sessionId || ctx?.SessionId || "").trim();
  const key = String(ctx?.sessionKey || ctx?.SessionKey || "").trim();
  return { id: id ? digest(id) : "", key: key ? digest(key) : "" };
}

/**
 * 识别私聊 / 群聊场景（无敏感信息，仅枚举值 direct / group / unknown）。
 */
export function chatTypeOf(ctx) {
  if (!ctx || typeof ctx !== "object") return "unknown";
  const explicit = String(ctx.chatType || ctx.conversationType || ctx.chatKind || "").trim().toLowerCase();
  if (explicit === "direct" || explicit === "dm" || explicit === "private" || explicit === "single") return "direct";
  if (explicit === "group" || explicit === "chat" || explicit === "room") return "group";
  if (ctx.isGroup === true) return "group";
  if (ctx.isGroup === false) return "direct";
  const key = String(ctx.sessionKey || ctx.SessionKey || "").trim().toLowerCase();
  if (/(?:^|:)(?:direct|dm)(?::|$)/.test(key)) return "direct";
  if (/(?:^|:)group(?::|$)/.test(key)) return "group";
  return "unknown";
}

export function requireTrustedContext(ctx) {
  if (ctx.messageChannel !== "wecom" || !ctx.requesterSenderId || (!ctx.sessionKey && !ctx.sessionId)) {
    throw new OAClientError("OA submission requires a trusted WeCom sender context", { code: "UNTRUSTED_CONTEXT" });
  }
  return {
    identity: identityCode(ctx.requesterSenderId),
    session: sessionCode(ctx),
    chatType: chatTypeOf(ctx),
  };
}
