#!/usr/bin/env node
/**
 * 与 OA 逐号对账（只读，游标分批防大表 OOM）。
 *   node scripts/reconcile.mjs [--days 30 | --since YYYY-MM-DD --until YYYY-MM-DD]
 *   node scripts/reconcile.mjs --oa oa-export.csv [--days 30 | --since YYYY-MM-DD --until YYYY-MM-DD]
 * OA 导出文件：CSV / 纯文本均可，取每行里第一串 4 位以上的数字当 requestId。
 * 数据库连接取自环境变量 OA_MYSQL_*（容器里已注入），独立使用小连接池（connectionLimit=2）。
 */
import { readFile } from "node:fs/promises";
import { loadBridgeConfig } from "../src/config.mjs";
import { createMysqlDb } from "../src/db.mjs";
import {
  exportReconcileCsv,
  parseOaRequestIds,
  reconcileWithOaIds,
  resolveReconcileWindow,
} from "../src/reconcile.mjs";

function readArg(flag) {
  const idx = process.argv.indexOf(flag);
  return idx > 0 ? process.argv[idx + 1] : "";
}

const oaFile = readArg("--oa");
const window = resolveReconcileWindow({
  days: readArg("--days"),
  since: readArg("--since"),
  until: readArg("--until"),
});

const db = await createMysqlDb((await loadBridgeConfig()).mysql, { connectionLimit: 2 });
try {
  if (!oaFile) {
    await exportReconcileCsv(db, { window });
    process.exit(0);
  }
  const oaIds = parseOaRequestIds(await readFile(oaFile, "utf8"));
  const result = await reconcileWithOaIds(db, oaIds, { window });
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.missingInOa.length ? 1 : 0;
} finally {
  await db.close();
}
