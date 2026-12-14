import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import { readdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { ACTIVE_TICKET_STATUSES } from "./db.mjs";
import { senderIdOf } from "./inbound-media.mjs";
import { identityCode } from "./trust.mjs";

/**
 * 工单状态、建单前 inbox、身份缓存都在 MySQL；图片 / 文档字节在本机 staging，不进库。
 * store 形如 `{ db, now }`：db 见 db.mjs，now 用于工单 / inbox / 身份缓存的时间戳与到期判断（测试可替换）。
 */
export function createStore(db, { now = () => Date.now() } = {}) {
  return { db, now };
}

export function storeNow(store) {
  return typeof store?.now === "function" ? store.now() : Date.now();
}

export { ACTIVE_TICKET_STATUSES };
const ACTIVE = new Set(ACTIVE_TICKET_STATUSES);
/** 进入这些状态后清掉描述与附件清单，只留台账（单号、类型、系统、地点、状态、时间）。 */
const TERMINAL = new Set(["submitted", "cancelled", "expired", "failed", "withdrawn", "deleted"]);
/** 查进度「最近记录」列出的状态与条数。 */
const RECENT_STATUSES = ["submitted", "cancelled", "expired", "failed", "unknown", "withdrawn", "deleted"];
/** withdraw 不指定单号时最多列出几张可撤回的单。 */
const WITHDRAWABLE_LIMIT = 5;
const RECENT_LIMIT = 20;

/**
 * prepare 先把附件拷进 staging，再写工单行。这中间目录在磁盘上但库里查不到，
 * 并发的另一次 GC 不能把它当孤儿删掉，所以新目录一律先放过。
 */
const STAGING_ORPHAN_GRACE_MS = 10 * 60 * 1000;
/** 过期 inbox 保留多久等员工回来（之后定时回收直接删）。 */
const INBOX_STALE_MS = 24 * 60 * 60 * 1000;
const CONFIRMATION_DIR_RE = /^OA-[A-Z0-9-]{12,80}$/;
const INBOX_DIR_RE = /^inbox-([0-9a-f]{24})$/;

export function isActiveTicket(ticket) {
  return Boolean(ticket && ACTIVE.has(ticket.status));
}

function parseJson(value, fallback) {
  if (value === null || value === undefined || value === "") return fallback;
  try {
    return JSON.parse(value);
  } catch {
    throw new Error("OA ticket record is unreadable");
  }
}

function numericIdOrNull(value) {
  const text = String(value ?? "").trim();
  return /^\d{1,18}$/.test(text) ? text : null;
}

function hashCodeOrNull(value) {
  const text = String(value ?? "").trim();
  return /^[a-f0-9]{24}$/.test(text) ? text : null;
}

const VALID_TICKET_TYPES = new Set(["运维支持", "权限申请", "IT需求"]);
const VALID_CHAT_TYPES = new Set(["direct", "group", "unknown"]);

function rowToTicket(row) {
  if (!row) return null;
  return {
    confirmationId: row.confirmation_id,
    externalTicketId: row.external_ticket_id,
    identity: row.sender_code,
    session: row.session_code,
    chatType: row.chat_type || null,
    status: row.status,
    oaRequesterId: row.oa_requester_id || "",
    requesterDeptId: row.requester_dept_id || "",
    ticketType: row.ticket_type || null,
    systemName: row.system_name || null,
    location: row.location || null,
    demandType: row.demand_type || null,
    monthlyHours: row.monthly_hours !== null && row.monthly_hours !== undefined && row.monthly_hours !== ""
      ? Number(row.monthly_hours)
      : null,
    locationSource: row.location_source || null,
    systemSource: row.system_source || null,
    systemForced: Boolean(Number(row.system_forced || 0)),
    submitMode: row.submit_mode || null,
    imageCount: Number(row.image_count || 0),
    documentCount: Number(row.document_count || 0),
    draft: parseJson(row.draft_json, null),
    staged: parseJson(row.staged_json, []),
    requestId: row.request_id || null,
    errorCode: row.error_code || null,
    closeReason: row.close_reason || null,
    submittedAt: row.submitted_at ? Number(row.submitted_at) : null,
    withdrawnAt: row.withdrawn_at ? Number(row.withdrawn_at) : null,
    deletedAt: row.deleted_at ? Number(row.deleted_at) : null,
    expiresAt: Number(row.expires_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

// ---------- 工单 ----------

export async function getTicket(store, confirmationId) {
  if (!confirmationId) return null;
  const rows = await store.db.query("SELECT * FROM oa_ticket WHERE confirmation_id = ?", [String(confirmationId)]);
  return rowToTicket(rows[0]);
}

/** 同一内部幂等号最近的一张单（同号取消 / 过期后允许重新 prepare，所以可能有多行）。 */
export async function getLatestTicketByExternalId(store, externalTicketId) {
  if (!externalTicketId) return null;
  const rows = await store.db.query(
    "SELECT * FROM oa_ticket WHERE external_ticket_id = ? ORDER BY created_at DESC LIMIT 1",
    [externalTicketId],
  );
  return rowToTicket(rows[0]);
}

/** 此人当前占着「全局一张待确认」名额的单（待确认 / 提交中 / 待对账）。 */
export async function getActiveTicket(store, identity) {
  if (!identity) return null;
  const rows = await store.db.query("SELECT * FROM oa_ticket WHERE active_sender = ?", [identity]);
  return rowToTicket(rows[0]);
}

export async function listRecentTickets(store, identity) {
  if (!identity) return [];
  const rows = await store.db.query(
    `SELECT confirmation_id, status, request_id, updated_at FROM oa_ticket
      WHERE sender_code = ? AND status IN (${RECENT_STATUSES.map(() => "?").join(",")})
      ORDER BY updated_at DESC LIMIT ${RECENT_LIMIT}`,
    [identity, ...RECENT_STATUSES],
  );
  return rows.map((row) => ({
    confirmationId: row.confirmation_id,
    status: row.status,
    requestId: row.request_id || null,
    updatedAt: new Date(Number(row.updated_at)).toISOString(),
  }));
}

/** 此人在 xA 里建过、带这个 OA 单号的单（任意状态，取最近一张）。别人的单查不到。 */
export async function getTicketByRequestId(store, identity, requestId) {
  if (!identity || !/^\d{1,18}$/.test(String(requestId || ""))) return null;
  const rows = await store.db.query(
    "SELECT * FROM oa_ticket WHERE sender_code = ? AND request_id = ? ORDER BY updated_at DESC LIMIT 1",
    [identity, String(requestId)],
  );
  return rowToTicket(rows[0]);
}

/** 此人已提交到 OA、还能尝试撤回的单（最近的在前，最多 WITHDRAWABLE_LIMIT 张）与总数。 */
export async function listWithdrawableTickets(store, identity) {
  if (!identity) return { total: 0, tickets: [] };
  const where = "WHERE sender_code = ? AND status = 'submitted' AND request_id IS NOT NULL AND request_id <> ''";
  const [countRow] = await store.db.query(`SELECT COUNT(*) AS n FROM oa_ticket ${where}`, [identity]);
  const rows = await store.db.query(
    `SELECT * FROM oa_ticket ${where} ORDER BY updated_at DESC LIMIT ${WITHDRAWABLE_LIMIT}`,
    [identity],
  );
  return { total: Number(countRow?.n || 0), tickets: rows.map(rowToTicket) };
}

/** 此人已撤回、允许彻底删除的单（最近的在前，最多 WITHDRAWABLE_LIMIT 张）与总数。只认 status=withdrawn。 */
export async function listDeletableTickets(store, identity) {
  if (!identity) return { total: 0, tickets: [] };
  const where = "WHERE sender_code = ? AND status = 'withdrawn' AND request_id IS NOT NULL AND request_id <> ''";
  const [countRow] = await store.db.query(`SELECT COUNT(*) AS n FROM oa_ticket ${where}`, [identity]);
  const rows = await store.db.query(
    `SELECT * FROM oa_ticket ${where} ORDER BY updated_at DESC LIMIT ${WITHDRAWABLE_LIMIT}`,
    [identity],
  );
  return { total: Number(countRow?.n || 0), tickets: rows.map(rowToTicket) };
}

export async function insertTicket(store, ticket) {
  const now = storeNow(store);
  const rawHours = ticket.draft?.monthlyHours;
  const monthlyHours = (rawHours !== undefined && rawHours !== null && rawHours !== "" && Number.isFinite(Number(rawHours)))
    ? Number(rawHours)
    : null;
  const imageCount = Number.isFinite(Number(ticket.imageCount)) ? Math.max(0, Math.trunc(Number(ticket.imageCount))) : 0;
  const documentCount = Number.isFinite(Number(ticket.documentCount)) ? Math.max(0, Math.trunc(Number(ticket.documentCount))) : 0;
  await store.db.run(
    `INSERT INTO oa_ticket (confirmation_id, external_ticket_id, sender_code, session_code, chat_type, status, active_sender,
      oa_requester_id, requester_dept_id, ticket_type, system_name, location, demand_type, monthly_hours,
      location_source, system_source, system_forced, submit_mode, image_count, document_count,
      draft_json, staged_json, expires_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'awaiting_confirmation', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      ticket.confirmationId,
      ticket.draft.externalTicketId,
      ticket.identity,
      ticket.session,
      VALID_CHAT_TYPES.has(ticket.chatType) ? ticket.chatType : "unknown",
      ticket.identity,
      ticket.oaRequesterId,
      numericIdOrNull(ticket.requesterDeptId),
      ticket.draft.ticketType || null,
      ticket.draft.systemName || null,
      ticket.draft.location || null,
      ticket.draft.demandType ? String(ticket.draft.demandType).slice(0, 80) : null,
      monthlyHours,
      ticket.draft.locationSource ? String(ticket.draft.locationSource).slice(0, 16) : null,
      ticket.systemSource ? String(ticket.systemSource).slice(0, 32) : null,
      ticket.systemForced ? 1 : 0,
      ticket.submitMode === "submit_now" ? "submit_now" : "confirm",
      imageCount,
      documentCount,
      JSON.stringify(ticket.draft),
      JSON.stringify(ticket.staged || []),
      ticket.expiresAt,
      now,
      now,
    ],
  );
}

/**
 * 改一张单的状态 / 附件清单 / OA 结果。进入终态时清空描述与附件清单，但保留脱敏统计列。
 * `expectStatus` 给了就只在当前状态匹配时才改，返回是否改到。
 */
export async function updateTicket(
  store,
  confirmationId,
  {
    status,
    staged,
    requestId,
    errorCode,
    closeReason,
    requesterDeptId,
    imageCount,
    documentCount,
    expectStatus,
  } = {},
) {
  const now = storeNow(store);
  const sets = ["updated_at = ?"];
  const params = [now];
  if (status) {
    sets.push("status = ?", ACTIVE.has(status) ? "active_sender = sender_code" : "active_sender = NULL");
    params.push(status);
    if (TERMINAL.has(status)) sets.push("draft_json = NULL", "staged_json = NULL");
    if (status === "submitted") {
      sets.push("submitted_at = COALESCE(submitted_at, ?)", "submit_mode = COALESCE(submit_mode, 'confirm')");
      params.push(now);
    }
    if (status === "withdrawn") {
      sets.push("withdrawn_at = COALESCE(withdrawn_at, ?)");
      params.push(now);
    }
    if (status === "deleted") {
      sets.push("deleted_at = COALESCE(deleted_at, ?)");
      params.push(now);
    }
  }
  if (staged && !TERMINAL.has(status)) {
    sets.push("staged_json = ?");
    params.push(JSON.stringify(staged));
  }
  if (requestId) {
    sets.push("request_id = ?");
    params.push(String(requestId));
  }
  if (errorCode) {
    sets.push("error_code = ?");
    params.push(String(errorCode).slice(0, 64));
  }
  if (closeReason) {
    sets.push("close_reason = ?");
    params.push(String(closeReason).slice(0, 32));
  }
  const deptId = numericIdOrNull(requesterDeptId);
  if (deptId) {
    sets.push("requester_dept_id = ?");
    params.push(deptId);
  }
  if (imageCount !== undefined && imageCount !== null && Number.isFinite(Number(imageCount))) {
    sets.push("image_count = ?");
    params.push(Math.max(0, Math.trunc(Number(imageCount))));
  }
  if (documentCount !== undefined && documentCount !== null && Number.isFinite(Number(documentCount))) {
    sets.push("document_count = ?");
    params.push(Math.max(0, Math.trunc(Number(documentCount))));
  }
  let sql = `UPDATE oa_ticket SET ${sets.join(", ")} WHERE confirmation_id = ?`;
  params.push(confirmationId);
  if (expectStatus) {
    sql += " AND status = ?";
    params.push(expectStatus);
  }
  return (await store.db.run(sql, params)) > 0;
}

// ---------- inbox（每人一行：收到但还没进工单的附件） ----------

/**
 * 读此人的 inbox。`expired` 表示已过 30 分钟未动；调用方决定是否清掉并提示员工。
 * 结构：sessions（{ ids, keys } 会话码）、items（已落盘附件）、seen（本会话见过的去重键）、
 * rejected（超限未收的件数，待回执）、expiredNotice（上一批已过期，待提示）。
 */
export async function readInbox(store, identity) {
  if (!identity) return null;
  const rows = await store.db.query(
    "SELECT session_codes, state_json, expires_at FROM oa_inbox WHERE sender_code = ?",
    [identity],
  );
  if (!rows[0]) return null;
  const state = parseJson(rows[0].state_json, {});
  const sessions = parseJson(rows[0].session_codes, {});
  return {
    sessions: { ids: Array.isArray(sessions.ids) ? sessions.ids : [], keys: Array.isArray(sessions.keys) ? sessions.keys : [] },
    items: Array.isArray(state.items) ? state.items : [],
    seen: Array.isArray(state.seen) ? state.seen : [],
    rejected: Number(state.rejected || 0),
    expiredNotice: Boolean(state.expiredNotice),
    expired: Number(rows[0].expires_at) <= store.now(),
  };
}

export async function writeInbox(store, identity, inbox, ttlMs) {
  const now = store.now();
  const state = { items: inbox.items, seen: inbox.seen, rejected: inbox.rejected, expiredNotice: inbox.expiredNotice };
  await store.db.run(
    "REPLACE INTO oa_inbox (sender_code, session_codes, state_json, expires_at, updated_at) VALUES (?, ?, ?, ?, ?)",
    [identity, JSON.stringify(inbox.sessions), JSON.stringify(state), now + Math.max(1000, Math.ceil(ttlMs)), now],
  );
}

/** 删此人的 inbox（记录 + 目录）。 */
export async function deleteInbox(store, stateDir, identity) {
  if (!identity) return;
  await store.db.run("DELETE FROM oa_inbox WHERE sender_code = ?", [identity]);
  await removeStagingDir(stateDir, inboxDirName(identity)).catch(() => {});
}

/** 只在 inbox 属于这个会话时删（取消 / 过期一张单时，清掉同一会话里还没进单的附件）。 */
export async function deleteSessionInbox(store, stateDir, identity, session) {
  const inbox = await readInbox(store, identity);
  if (inbox && (inbox.sessions.ids.includes(session) || inbox.sessions.keys.includes(session))) {
    await deleteInbox(store, stateDir, identity);
  }
}

/**
 * `/new`、群聊 session_end：丢掉此人还没进工单的附件。不碰已建的待确认单（那张仍按人留 24 小时）。
 */
export async function discardUnpreparedInbox({ store, stateDir, source, logger }) {
  const sender = senderIdOf(source);
  if (!sender || !store) return { wiped: false };
  const identity = identityCode(sender);
  return withSenderLock(identity, async () => {
    const existed = Boolean(await readInbox(store, identity));
    await deleteInbox(store, stateDir, identity);
    if (existed) logger?.info?.("[oa-workflow-bridge] discarded unprepared inbox");
    return { wiped: existed };
  });
}

// ---------- 身份缓存 ----------

export async function getIdentityCache(store, mappingCode) {
  if (!/^[a-f0-9]{24}$/.test(String(mappingCode))) return { oaUserId: "", missCode: "" };
  const rows = await store.db.query(
    "SELECT oa_user_id, miss_code, default_campus, default_region, department_id FROM oa_identity WHERE mapping_code = ? AND expires_at > ?",
    [mappingCode, store.now()],
  );
  const row = rows[0];
  const result = { oaUserId: row?.oa_user_id || "", missCode: row?.miss_code || "" };
  if (row?.default_campus) result.defaultCampus = row.default_campus;
  if (row?.default_region) result.defaultRegion = row.default_region;
  if (row?.department_id) result.departmentId = row.department_id;
  return result;
}

export async function setIdentityCache(
  store,
  mappingCode,
  { oaUserId = null, missCode = null, defaultCampus = null, defaultRegion = null, departmentId = null },
  ttlMs,
) {
  if (!/^[a-f0-9]{24}$/.test(String(mappingCode))) return;
  const expiresAt = store.now() + ttlMs;
  await store.db.run(
    "REPLACE INTO oa_identity (mapping_code, oa_user_id, miss_code, default_campus, default_region, department_id, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    [
      mappingCode,
      oaUserId,
      missCode,
      defaultCampus || null,
      defaultRegion || null,
      numericIdOrNull(departmentId),
      expiresAt,
    ],
  );
}

// ---------- 复盘漏斗审计事件（不含任何员工明文身份或工单正文） ----------

export async function recordEvent(store, event = {}) {
  if (!store?.db) return;
  const now = storeNow(store);
  const eventId = `EV-${now.toString(36).toUpperCase()}-${randomBytes(6).toString("hex").toUpperCase()}`;
  const ticketType = VALID_TICKET_TYPES.has(event.ticketType) ? event.ticketType : null;
  const chatType = VALID_CHAT_TYPES.has(event.chatType) ? event.chatType : null;
  await store.db.run(
    `INSERT INTO oa_event (event_id, event_type, action, code, sender_code, session_code, chat_type,
      confirmation_id, request_id, ticket_type, system_name, detail_code, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      eventId,
      String(event.eventType || "other").slice(0, 32),
      String(event.action || "unknown").slice(0, 24),
      String(event.code || "UNKNOWN").slice(0, 64),
      hashCodeOrNull(event.senderCode),
      hashCodeOrNull(event.sessionCode),
      chatType,
      event.confirmationId ? String(event.confirmationId).slice(0, 64) : null,
      numericIdOrNull(event.requestId),
      ticketType,
      event.systemName ? String(event.systemName).slice(0, 80) : null,
      event.detailCode ? String(event.detailCode).slice(0, 64) : null,
      now,
    ],
  );
}

// ---------- 进程内锁（单 Gateway，按人） ----------

/** 每个发送人一条队列：同一人的收附件 / 建单 / 确认 / 取消串行，不同的人互不等待。 */
const senderQueues = new Map();
const heldSenderLocks = new AsyncLocalStorage();

/**
 * 以发送人码（sender_code）为键的进程内互斥锁，可重入。
 * 「同一人全局一张待确认」另有库层唯一约束兜底；跨人的数据（孤儿 staging 回收）靠宽限期，不靠锁。
 */
export async function withSenderLock(identity, callback) {
  const key = String(identity || "");
  if (!key) throw new Error("withSenderLock requires a sender code");
  const held = heldSenderLocks.getStore();
  if (held?.has(key)) return callback();
  const previous = senderQueues.get(key) || Promise.resolve();
  let release;
  const current = new Promise((resolve) => { release = resolve; });
  senderQueues.set(key, current);
  await previous;
  try {
    return await heldSenderLocks.run(new Set([...(held || []), key]), callback);
  } finally {
    release();
    if (senderQueues.get(key) === current) senderQueues.delete(key);
  }
}

// ---------- 本机 staging ----------

export function stagingPaths(stateDir) {
  const root = path.join(stateDir, "oa-workflow-bridge");
  return { root, stagingRoot: path.join(root, "staging") };
}

/** inbox 附件落盘目录，和 `staging/{confirmationId}/` 同级。 */
export function inboxDirName(identity) {
  if (!/^[0-9a-f]{24}$/.test(String(identity))) throw new Error("Invalid OA inbox owner");
  return `inbox-${identity}`;
}

async function removeStagingDir(stateDir, name) {
  const { stagingRoot } = stagingPaths(stateDir);
  const resolvedRoot = path.resolve(stagingRoot);
  const resolvedTarget = path.resolve(stagingRoot, name);
  if (!resolvedTarget.startsWith(`${resolvedRoot}${path.sep}`)) throw new Error("Invalid staging path");
  await rm(resolvedTarget, { recursive: true, force: true });
}

export async function removeStagingDirectory(stateDir, confirmationId) {
  if (!CONFIRMATION_DIR_RE.test(String(confirmationId))) return;
  await removeStagingDir(stateDir, confirmationId);
}

// ---------- 到期回收 ----------

/** 待确认窗口到期：工单记 expired（清描述 / 附件清单），删该会话 inbox 与本单 staging。 */
export async function expireTicket(store, stateDir, ticket, now = storeNow(store)) {
  const expired = await withSenderLock(ticket.identity, async () => {
    const current = await getTicket(store, ticket.confirmationId);
    if (!isActiveTicket(current) || current.expiresAt > now) return false;
    await updateTicket(store, current.confirmationId, { status: "expired", closeReason: "expired" });
    await deleteSessionInbox(store, stateDir, current.identity, current.session);
    return true;
  });
  await removeStagingDirectory(stateDir, ticket.confirmationId).catch(() => {});
  return expired;
}

/**
 * 定时与工具调用后顺带执行：到期待确认单记 expired、删过期 inbox / 身份缓存、回收孤儿 staging 目录。
 * 提交中 / 待对账的单不在这里过期，留给人工对账。
 */
export async function cleanupExpired(store, stateDir, now = storeNow(store)) {
  const overdue = await store.db.query(
    "SELECT * FROM oa_ticket WHERE status = 'awaiting_confirmation' AND expires_at <= ?",
    [now],
  );
  for (const row of overdue) await expireTicket(store, stateDir, rowToTicket(row), now);
  // 过期的 inbox 先留着：员工下一次找机器人时要提示「刚才的图片已过期」（由 inbox.mjs 处理并删除）。
  // 一天都没人再来的才在这里直接删；拿到这个人的锁后再确认一次，免得删掉刚续上的 inbox。
  const clockNow = storeNow(store);
  const staleBefore = clockNow - INBOX_STALE_MS;
  const stale = await store.db.query("SELECT sender_code FROM oa_inbox WHERE expires_at <= ?", [staleBefore]);
  for (const row of stale) {
    await withSenderLock(row.sender_code, async () => {
      const still = await store.db.query(
        "SELECT 1 FROM oa_inbox WHERE sender_code = ? AND expires_at <= ?",
        [row.sender_code, staleBefore],
      );
      if (still.length) await deleteInbox(store, stateDir, row.sender_code);
    });
  }
  await store.db.run("DELETE FROM oa_identity WHERE expires_at <= ?", [clockNow]);
  return overdue.length + await cleanupStagingDirs(store, stateDir, now);
}

async function cleanupStagingDirs(store, stateDir, now) {
  const { stagingRoot } = stagingPaths(stateDir);
  let names;
  try {
    names = await readdir(stagingRoot);
  } catch (error) {
    if (error?.code === "ENOENT") return 0;
    throw error;
  }
  let removed = 0;
  for (const name of names) {
    const inboxOwner = INBOX_DIR_RE.exec(name);
    let keep;
    if (inboxOwner) {
      keep = Boolean(await readInbox(store, inboxOwner[1]));
    } else if (CONFIRMATION_DIR_RE.test(name)) {
      const ticket = await getTicket(store, name);
      keep = isActiveTicket(ticket) && (ticket.expiresAt > now || ticket.status !== "awaiting_confirmation");
    } else {
      continue;
    }
    if (keep || await isFreshDir(path.join(stagingRoot, name), now)) continue;
    await removeStagingDir(stateDir, name);
    removed += 1;
  }
  return removed;
}

async function isFreshDir(dir, now) {
  try {
    return now - (await stat(dir)).mtimeMs < STAGING_ORPHAN_GRACE_MS;
  } catch {
    return false;
  }
}
