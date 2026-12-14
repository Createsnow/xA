#!/usr/bin/env node
/**
 * 只读复盘使用统计：直接查 oa_ticket 与 oa_event，不解析会话库。
 *   node scripts/stats.mjs [--days 30] [--since YYYY-MM-DD] [--until YYYY-MM-DD]
 * 数据库连接取自环境变量 OA_MYSQL_*（容器里已注入），独立使用小连接池（connectionLimit=2）避免挤占线上建单。
 * 输出 JSON（不含任何员工身份）。
 */
import { loadBridgeConfig } from "../src/config.mjs";
import { createMysqlDb } from "../src/db.mjs";
import { collectStats } from "../src/stats.mjs";

function readArg(flag) {
  const idx = process.argv.indexOf(flag);
  return idx > 0 ? process.argv[idx + 1] : "";
}

const daysRaw = readArg("--days");
const days = daysRaw ? Number(daysRaw) : 30;
const since = readArg("--since");
const until = readArg("--until");

const db = await createMysqlDb((await loadBridgeConfig()).mysql, { connectionLimit: 2 });
try {
  const report = await collectStats(db, { days, since, until });
  console.log(JSON.stringify(report, null, 2));
} finally {
  await db.close();
}
