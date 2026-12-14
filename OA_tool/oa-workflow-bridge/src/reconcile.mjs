/**
 * OA 逐号对账与台账导出（只读）。
 * 大表防雷设计：
 * - 支持按北京时间 `--since YYYY-MM-DD` / `--until YYYY-MM-DD` / `--days N` 切窗过滤；
 * - 使用基于 `(updated_at, confirmation_id)` 的 keyset 游标分批读取（默认每批 2,000 行），
 *   CSV 导出逐批流式写出，`--oa` 核对逐批流式比对，杜绝十万～百万行全量加载导致 OOM。
 */
import { resolveStatsWindow } from "./stats.mjs";

export const DEFAULT_RECONCILE_BATCH_SIZE = 2000;

export const RECONCILE_CSV_HEADERS = Object.freeze([
  "requestId",
  "externalTicketId",
  "ticketType",
  "systemName",
  "location",
  "status",
  "submittedAt",
  "updatedAt",
  "chatType",
  "requesterDeptId",
  "demandType",
  "monthlyHours",
  "submitMode",
  "imageCount",
  "documentCount",
  "closeReason",
  "withdrawnAt",
  "deletedAt",
]);

/** 按 CSV 规则转义：含逗号 / 引号 / 换行时加引号。 */
export function csvCell(value) {
  const text = String(value ?? "");
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export function formatReconcileCsvRow(row) {
  return [
    row.request_id,
    row.external_ticket_id,
    csvCell(row.ticket_type),
    csvCell(row.system_name),
    csvCell(row.location),
    row.status,
    row.submitted_at ? new Date(Number(row.submitted_at)).toISOString() : "",
    new Date(Number(row.updated_at)).toISOString(),
    csvCell(row.chat_type),
    csvCell(row.requester_dept_id),
    csvCell(row.demand_type),
    row.monthly_hours !== null && row.monthly_hours !== undefined ? String(row.monthly_hours) : "",
    csvCell(row.submit_mode),
    String(Number(row.image_count || 0)),
    String(Number(row.document_count || 0)),
    csvCell(row.close_reason),
    row.withdrawn_at ? new Date(Number(row.withdrawn_at)).toISOString() : "",
    row.deleted_at ? new Date(Number(row.deleted_at)).toISOString() : "",
  ].join(",");
}

export function parseOaRequestIds(text) {
  const oaIds = new Set();
  for (const line of String(text || "").split(/\r?\n/)) {
    const match = /\d{4,}/.exec(line);
    if (match) oaIds.add(match[0]);
  }
  return oaIds;
}

/**
 * 若传入 since / until / days 则生成时间切窗；均未传时返回 null（全量分批扫描）。
 */
export function resolveReconcileWindow({ days, since, until, now = Date.now() } = {}) {
  const hasFilter = Boolean(
    String(since || "").trim()
    || String(until || "").trim()
    || (days !== undefined && days !== null && String(days).trim() !== ""),
  );
  if (!hasFilter) return null;
  return resolveStatsWindow({ days: days ? Number(days) : 30, since, until, now });
}

/**
 * 游标分批迭代带 OA 单号的台账行（按 `updated_at ASC, confirmation_id ASC` 严格递增）。
 * 切窗同时覆盖已落 `submitted_at` 的单以及 `submitted_at IS NULL`（如 `unknown` 待对账）的单。
 */
export async function* iterateReconcileRows(db, { window = null, batchSize = DEFAULT_RECONCILE_BATCH_SIZE } = {}) {
  const limit = Math.max(1, Math.trunc(Number(batchSize) || DEFAULT_RECONCILE_BATCH_SIZE));
  let cursorUpdatedAt = -1;
  let cursorConfirmationId = "";

  while (true) {
    const clauses = [
      "request_id IS NOT NULL",
      "request_id <> ''",
      "(updated_at > ? OR (updated_at = ? AND confirmation_id > ?))",
    ];
    const params = [cursorUpdatedAt, cursorUpdatedAt, cursorConfirmationId];
    if (window) {
      clauses.push(
        "((submitted_at IS NOT NULL AND submitted_at >= ? AND submitted_at < ?) OR (submitted_at IS NULL AND updated_at >= ? AND updated_at < ?))",
      );
      params.push(window.sinceMs, window.untilMs, window.sinceMs, window.untilMs);
    }
    params.push(limit);

    const rows = await db.query(
      `SELECT confirmation_id, request_id, external_ticket_id, ticket_type, system_name, location, status,
              submitted_at, updated_at, chat_type, requester_dept_id, demand_type, monthly_hours,
              submit_mode, image_count, document_count, close_reason, withdrawn_at, deleted_at
         FROM oa_ticket
        WHERE ${clauses.join(" AND ")}
        ORDER BY updated_at ASC, confirmation_id ASC
        LIMIT ?`,
      params,
    );
    if (!rows.length) break;
    yield rows;
    const last = rows[rows.length - 1];
    cursorUpdatedAt = Number(last.updated_at);
    cursorConfirmationId = String(last.confirmation_id);
    if (rows.length < limit) break;
  }
}

/**
 * 流式导出 CSV（按批调用 `writeLine`，内存恒定 O(batchSize)）。
 */
export async function exportReconcileCsv(db, { window = null, batchSize = DEFAULT_RECONCILE_BATCH_SIZE, writeLine = console.log } = {}) {
  writeLine(RECONCILE_CSV_HEADERS.join(","));
  let count = 0;
  for await (const batch of iterateReconcileRows(db, { window, batchSize })) {
    for (const row of batch) {
      writeLine(formatReconcileCsvRow(row));
      count += 1;
    }
  }
  return { exportedRows: count };
}

/**
 * 流式与 OA 导出单号清单比对。
 * 同一个 `request_id` 若极罕见出现多行，因按 `updated_at ASC` 遍历，后出现的最新状态覆盖旧状态。
 */
export async function reconcileWithOaIds(db, oaIds, { window = null, batchSize = DEFAULT_RECONCILE_BATCH_SIZE } = {}) {
  const latestStateByRid = new Map();
  let scannedRows = 0;

  for await (const batch of iterateReconcileRows(db, { window, batchSize })) {
    for (const row of batch) {
      scannedRows += 1;
      latestStateByRid.set(String(row.request_id), {
        status: row.status,
        ticketType: row.ticket_type || null,
        systemName: row.system_name || null,
      });
    }
  }

  let submittedByXa = 0;
  let foundInOa = 0;
  const missingInOa = [];
  const withdrawnByEmployee = [];
  const deletedByEmployee = [];
  const notMarkedSubmitted = [];

  for (const [id, info] of latestStateByRid.entries()) {
    if (info.status === "submitted") {
      submittedByXa += 1;
      if (oaIds.has(id)) {
        foundInOa += 1;
      } else {
        missingInOa.push({ requestId: id, ticketType: info.ticketType, systemName: info.systemName });
      }
    } else if (info.status === "withdrawn") {
      withdrawnByEmployee.push(id);
    } else if (info.status === "deleted") {
      deletedByEmployee.push(id);
    } else {
      notMarkedSubmitted.push({
        requestId: id,
        status: info.status,
        ticketType: info.ticketType,
        systemName: info.systemName,
        inOa: oaIds.has(id),
      });
    }
  }

  return {
    ...(window ? { window: { days: window.days, since: window.since, until: window.until } } : {}),
    scannedRows,
    submittedByXa,
    foundInOa,
    missingInOa,
    withdrawnByEmployee,
    deletedByEmployee,
    notMarkedSubmitted,
  };
}
