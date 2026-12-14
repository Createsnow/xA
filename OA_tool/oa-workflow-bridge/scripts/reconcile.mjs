#!/usr/bin/env node
/**
 * 与 OA 逐号对账（只读）。
 *   node scripts/reconcile.mjs                    导出小A成功提交的 OA 单号（CSV）
 *   node scripts/reconcile.mjs --oa oa-export.csv 与 OA 导出的单号清单比对
 * OA 导出文件：CSV / 纯文本均可，取每行里第一串 4 位以上的数字当 requestId。
 * 数据库连接取自环境变量 OA_MYSQL_*（容器里已注入）。
 */
import { readFile } from "node:fs/promises";
import { loadBridgeConfig } from "../src/config.mjs";
import { createMysqlDb } from "../src/db.mjs";

/** 按 CSV 规则转义：含逗号 / 引号 / 换行时加引号。 */
const csvCell = (value) => {
  const text = String(value ?? "");
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
};

const oaArg = process.argv.indexOf("--oa");
const oaFile = oaArg > 0 ? process.argv[oaArg + 1] : "";

const db = await createMysqlDb((await loadBridgeConfig()).mysql);
let rows;
try {
  rows = await db.query(
    `SELECT request_id, external_ticket_id, ticket_type, system_name, location, status, submitted_at, updated_at,
            chat_type, requester_dept_id, demand_type, monthly_hours, submit_mode,
            image_count, document_count, close_reason, withdrawn_at, deleted_at
       FROM oa_ticket
      WHERE request_id IS NOT NULL ORDER BY updated_at`,
  );
} finally {
  await db.close();
}

const ours = new Map(rows.map((row) => [String(row.request_id), row]));
if (!oaFile) {
  console.log([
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
  ].join(","));
  for (const row of rows) {
    console.log([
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
    ].join(","));
  }
  process.exit(0);
}

const oaIds = new Set();
for (const line of (await readFile(oaFile, "utf8")).split(/\r?\n/)) {
  const match = /\d{4,}/.exec(line);
  if (match) oaIds.add(match[0]);
}
const submitted = [...ours.values()].filter((row) => row.status === "submitted").map((row) => String(row.request_id));
const missingInOa = submitted.filter((id) => !oaIds.has(id)).map((id) => {
  const row = ours.get(id);
  return { requestId: id, ticketType: row.ticket_type || null, systemName: row.system_name || null };
});
// withdrawn：员工经小A撤回，OA 里仍有这张单（退回申请人待办），不算异常。
const withdrawn = [...ours.values()].filter((row) => row.status === "withdrawn").map((row) => String(row.request_id));
// deleted：员工先撤回后经小A彻底删除，OA 里不再有这张单，不算异常。
const deleted = [...ours.values()].filter((row) => row.status === "deleted").map((row) => String(row.request_id));
const unknownWithId = [...ours.values()]
  .filter((row) => row.status !== "submitted" && row.status !== "withdrawn" && row.status !== "deleted")
  .map((row) => ({
    requestId: String(row.request_id),
    status: row.status,
    ticketType: row.ticket_type || null,
    systemName: row.system_name || null,
    inOa: oaIds.has(String(row.request_id)),
  }));
console.log(JSON.stringify({
  submittedByXa: submitted.length,
  foundInOa: submitted.length - missingInOa.length,
  missingInOa,
  withdrawnByEmployee: withdrawn,
  deletedByEmployee: deleted,
  notMarkedSubmitted: unknownWithId,
}, null, 2));
process.exitCode = missingInOa.length ? 1 : 0;
