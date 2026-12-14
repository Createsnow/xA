import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { checkSchema, ensureSchema } from "../src/db.mjs";
import { OAClientError } from "../src/oa-client.mjs";
import {
  exportReconcileCsv,
  parseOaRequestIds,
  reconcileWithOaIds,
  resolveReconcileWindow,
} from "../src/reconcile.mjs";
import { collectStats, resolveStatsWindow } from "../src/stats.mjs";
import { cleanupExpired, createStore, getTicket } from "../src/store.mjs";
import { createOAWorkflowToolFactory } from "../src/tool.mjs";
import { chatTypeOf } from "../src/trust.mjs";
import { createSqliteDb, createTestStore, toSqliteDdl } from "./helpers.mjs";

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=",
  "base64",
);

function parse(result) {
  return JSON.parse(result.content[0].text);
}

function makeConfig(overrides = {}) {
  return {
    active: true,
    withdrawEnabled: true,
    workflowId: 602,
    isnextflow: "1",
    attachmentFieldName: "scfj",
    pendingTtlHours: 24,
    inboxTtlMinutes: 30,
    maxAttachmentBytes: 2 * 1024 * 1024,
    maxTotalAttachmentBytes: 5 * 1024 * 1024,
    identity: { adapter: "on" },
    ...overrides,
  };
}

function createLegacySqliteDb() {
  const sqlite = new DatabaseSync(":memory:");
  // 模拟升级前的老版 3 张表（无新增复盘列、无 oa_event）。
  const legacyDdl = [
    `CREATE TABLE IF NOT EXISTS oa_ticket (
      confirmation_id    VARCHAR(64)  NOT NULL,
      external_ticket_id VARCHAR(32)  NOT NULL,
      sender_code        CHAR(24)     NOT NULL,
      session_code       CHAR(24)     NOT NULL,
      status             VARCHAR(24)  NOT NULL,
      active_sender      CHAR(24)     NULL,
      oa_requester_id    VARCHAR(18)  NULL,
      ticket_type        VARCHAR(16)  NULL,
      system_name        VARCHAR(80)  NULL,
      location           VARCHAR(8)   NULL,
      draft_json         MEDIUMTEXT   NULL,
      staged_json        TEXT         NULL,
      request_id         VARCHAR(32)  NULL,
      error_code         VARCHAR(64)  NULL,
      submitted_at       BIGINT       NULL,
      expires_at         BIGINT       NOT NULL,
      created_at         BIGINT       NOT NULL,
      updated_at         BIGINT       NOT NULL,
      PRIMARY KEY (confirmation_id),
      UNIQUE KEY uk_active_sender (active_sender)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
    `CREATE TABLE IF NOT EXISTS oa_inbox (
      sender_code   CHAR(24) NOT NULL,
      session_codes TEXT     NOT NULL,
      state_json    TEXT     NOT NULL,
      expires_at    BIGINT   NOT NULL,
      updated_at    BIGINT   NOT NULL,
      PRIMARY KEY (sender_code)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
    `CREATE TABLE IF NOT EXISTS oa_identity (
      mapping_code   CHAR(24)    NOT NULL,
      oa_user_id     VARCHAR(18) NULL,
      miss_code      VARCHAR(64) NULL,
      default_campus VARCHAR(16) NULL,
      default_region VARCHAR(8)  NULL,
      expires_at     BIGINT      NOT NULL,
      PRIMARY KEY (mapping_code)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  ];
  for (const ddl of legacyDdl) sqlite.exec(toSqliteDdl(ddl));
  return {
    sqlite,
    async query(sql, params = []) {
      return sqlite.prepare(sql).all(...params);
    },
    async run(sql, params = []) {
      if (/^\s*CREATE TABLE/i.test(sql)) {
        sqlite.exec(toSqliteDdl(sql));
        return 0;
      }
      return Number(sqlite.prepare(sql).run(...params).changes);
    },
    async close() {
      sqlite.close();
    },
  };
}

test("chatTypeOf：准确识别私聊、群聊与未知上下文", () => {
  assert.equal(chatTypeOf({ sessionKey: "agent:it:wecom:direct:user1" }), "direct");
  assert.equal(chatTypeOf({ sessionKey: "agent:it:wecom:dm:user1" }), "direct");
  assert.equal(chatTypeOf({ sessionKey: "agent:it:wecom:group:chat99" }), "group");
  assert.equal(chatTypeOf({ chatType: "group", sessionKey: "opaque" }), "group");
  assert.equal(chatTypeOf({ conversationType: "dm", sessionKey: "opaque" }), "direct");
  assert.equal(chatTypeOf({ isGroup: true, sessionKey: "opaque" }), "group");
  assert.equal(chatTypeOf({ isGroup: false, sessionKey: "opaque" }), "direct");
  assert.equal(chatTypeOf({ sessionKey: "room-opaque" }), "unknown");
});

test("ensureSchema：对既有老库幂等补齐全部复盘统计列与 oa_event，不丢失旧行", async () => {
  const db = createLegacySqliteDb();
  const created = Date.parse("2026-12-10T09:00:00+08:00");
  await db.run(
    `INSERT INTO oa_ticket (confirmation_id, external_ticket_id, sender_code, session_code, status, active_sender,
       oa_requester_id, ticket_type, system_name, location, request_id, submitted_at, expires_at, created_at, updated_at)
     VALUES ('OA-LEGACY-01', 'IT-20261210-080000-AA11', ?, ?, 'submitted', NULL, '1001', '运维支持', 'OA系统', NULL, '900001', ?, ?, ?, ?)`,
    ["a".repeat(24), "b".repeat(24), created + 10_000, created + 86_400_000, created, created + 10_000],
  );
  // 升级前 checkSchema 应报错（缺 oa_event 及新增列）。
  await assert.rejects(() => checkSchema(db));

  // 连续执行两次 ensureSchema 均成功且幂等。
  await ensureSchema(db);
  await ensureSchema(db);
  await checkSchema(db);

  const store = createStore(db);
  const legacy = await getTicket(store, "OA-LEGACY-01");
  assert.equal(legacy.requestId, "900001");
  assert.equal(legacy.status, "submitted");
  assert.equal(legacy.imageCount, 0);
  assert.equal(legacy.documentCount, 0);
  assert.equal(legacy.closeReason, null);
  assert.equal(legacy.systemForced, false);

  await db.close();
});

test("全链路复盘字段落库、终态保留、oa_event 漏斗记录与 collectStats 完整输出", async (t) => {
  let clock = Date.parse("2026-12-14T00:30:00+08:00"); // 对应 UTC 12-13 16:30，检验北京时间落日
  const db = createSqliteDb();
  t.after(() => db.close());
  const store = createStore(db, { now: () => clock });

  const stateDir = await mkdtemp(path.join(os.tmpdir(), "xa-stats-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const inbound = path.join(stateDir, "media", "inbound");
  await mkdir(inbound, { recursive: true });
  const imgFile = path.join(inbound, "shot.png");
  const docFile = path.join(inbound, "spec.pdf");
  await writeFile(imgFile, PNG_1X1);
  await writeFile(docFile, Buffer.from("%PDF-1.4 sample"));

  let seq = 1700000;
  let rejectNextCreate = false;
  let denyNextWithdraw = false;

  const factory = createOAWorkflowToolFactory({
    stateDir,
    stateStore: store,
    dependencies: {
      loadConfig: async () => makeConfig(),
      clientFactory: () => ({
        createRequest: async () => {
          if (rejectNextCreate) {
            rejectNextCreate = false;
            throw new OAClientError("OA rejected", { code: "PARAM_ERROR" });
          }
          seq += 1;
          return { requestId: String(seq) };
        },
        withdrawRequest: async () => {
          if (denyNextWithdraw) {
            denyNextWithdraw = false;
            throw new OAClientError("Already handled", { code: "NO_PERMISSION" });
          }
          return { ok: true };
        },
        deleteRequest: async () => ({ ok: true }),
      }),
      lookupRequesterProfile: async ({ oaUserId }) => ({
        departmentId: oaUserId === "1001" ? "714" : "820",
        jobTitleId: "636",
        locationId: "5",
      }),
      identityAdapter: {
        resolve: async (senderId) => {
          if (senderId === "u-fail") {
            throw new OAClientError("Not found", { code: "OA_IDENTITY_NOT_FOUND" });
          }
          if (senderId === "u-group") {
            return { oaUserId: "1002", defaultCampus: "大磡", defaultRegion: "国内", departmentId: "820" };
          }
          return { oaUserId: "1001", defaultCampus: "智园", defaultRegion: "国内", departmentId: "714" };
        },
      },
    },
  });

  const ctxDirect = (sender, extra = {}) => ({
    messageChannel: "wecom",
    requesterSenderId: sender,
    sessionKey: `agent:itservicedeskagent:wecom:direct:${sender}`,
    sessionId: `sess-${sender}-1`,
    ...extra,
  });
  const ctxGroup = (sender, extra = {}) => ({
    messageChannel: "wecom",
    requesterSenderId: sender,
    sessionKey: "agent:itservicedeskagent:wecom:group:grp-ops",
    sessionId: "sess-grp-1",
    ...extra,
  });

  // 1) u-fail 触发身份失败（不进 oa_ticket，但进 oa_event，计入 usersActiveInEvents 与 usersWithoutSubmit）
  const idFail = parse(await factory(ctxDirect("u-fail")).execute("e1", {
    action: "prepare",
    draft: { ticketType: "运维支持", problemDescription: "电脑蓝屏了" },
  }));
  assert.equal(idFail.code, "OA_IDENTITY_NOT_FOUND");

  // 2) u1 触发预分诊追问（裸“忘记密码” → NEED_SYSTEM_CLARIFICATION）
  const clarify = parse(await factory(ctxDirect("u1")).execute("e2", {
    action: "prepare",
    draft: { ticketType: "运维支持", problemDescription: "忘记密码了" },
  }));
  assert.equal(clarify.code, "NEED_SYSTEM_CLARIFICATION");

  // 3) u1 私聊建待确认单（命中人事默认园区 profile），随后同会话改稿（replaced_edit），再加附件并确认提交（confirm）
  const p1 = parse(await factory(ctxDirect("u1", { messageId: "MSG1001" })).execute("e3", {
    action: "prepare",
    draft: { ticketType: "运维支持", systemName: "电脑/打印机/网络问题", problemDescription: "电脑连不上WiFi" },
  }));
  assert.equal(p1.code, "AWAITING_CONFIRMATION");
  clock += 5_000;
  const p2 = parse(await factory(ctxDirect("u1", { messageId: "MSG1002" })).execute("e4", {
    action: "prepare",
    forceSystem: true,
    draft: { ticketType: "运维支持", systemName: "电脑/打印机/网络问题", problemDescription: "电脑连不上WiFi，换网线也不行" },
  }));
  assert.equal(p2.code, "AWAITING_CONFIRMATION");
  const t1 = await getTicket(store, p1.confirmationId);
  assert.equal(t1.status, "cancelled");
  assert.equal(t1.closeReason, "replaced_edit");

  const attRes = parse(await factory(ctxDirect("u1", { mediaPaths: [imgFile, docFile] })).execute("e5", { action: "attach" }));
  assert.equal(attRes.code, "ATTACHED");

  // 员工确认前发了一句含糊回复（status context=unclear_reply）
  const unclear = parse(await factory(ctxDirect("u1")).execute("e5b", { action: "status", context: "unclear_reply" }));
  assert.equal(unclear.code, "PERSON_STATUS");

  clock += 15_000;
  const sub1 = parse(await factory(ctxDirect("u1")).execute("e6", { action: "submit_confirmed", confirmationId: p2.confirmationId }));
  assert.equal(sub1.code, "SUBMITTED");
  const t2 = await getTicket(store, p2.confirmationId);
  assert.equal(t2.status, "submitted");
  assert.equal(t2.chatType, "direct");
  assert.equal(t2.requesterDeptId, "714");
  assert.equal(t2.locationSource, "profile");
  assert.equal(t2.systemSource, "forced");
  assert.equal(t2.systemForced, true);
  assert.equal(t2.submitMode, "confirm");
  assert.equal(t2.imageCount, 1);
  assert.equal(t2.documentCount, 1);
  assert.equal(t2.draft, null);
  assert.deepEqual(t2.staged, []);

  // 4) u1 再报一条 IT 需求并一步直提（submitNow: true），验证 demandType / monthlyHours / submit_mode 保留
  clock += 10_000;
  const sub2 = parse(await factory(ctxDirect("u1", { messageId: "MSG1003" })).execute("e7", {
    action: "prepare",
    submitNow: true,
    draft: {
      ticketType: "IT需求",
      systemName: "OA系统",
      demandType: "OA流程优化",
      monthlyHours: 12.5,
      problemDescription: "希望OA报销流程自动校验发票号",
    },
  }));
  assert.equal(sub2.code, "SUBMITTED");
  const itRows = await db.query("SELECT * FROM oa_ticket WHERE request_id = ?", [sub2.requestId]);
  assert.equal(itRows[0].demand_type, "OA流程优化");
  assert.equal(Number(itRows[0].monthly_hours), 12.5);
  assert.equal(itRows[0].submit_mode, "submit_now");

  // 5) u-group 群聊提单 → 先撤回被拒（WITHDRAW_DENIED 进 oa_event）→ 再次撤回成功 → 未撤回直接删校验不触发，已撤回删单成功（withdrawn_at & deleted_at 均记录）
  clock += 10_000;
  const pg1 = parse(await factory(ctxGroup("u-group", { messageId: "GRP1001" })).execute("e8", {
    action: "prepare",
    draft: { ticketType: "运维支持", problemDescription: "需要协助处理一下临时事务" },
  }));
  assert.equal(pg1.code, "AWAITING_CONFIRMATION");
  clock += 20_000;
  const subG1 = parse(await factory(ctxGroup("u-group")).execute("e9", { action: "submit_confirmed", confirmationId: pg1.confirmationId }));
  assert.equal(subG1.code, "SUBMITTED");

  // 尝试未撤回直接删单（记录 DELETE_REQUIRES_WITHDRAW）
  const delBlocked = parse(await factory(ctxGroup("u-group")).execute("e10", { action: "delete", requestId: subG1.requestId }));
  assert.equal(delBlocked.code, "DELETE_REQUIRES_WITHDRAW");

  // 第一次撤回被拒（记录 WITHDRAW_DENIED + oaCode=NO_PERMISSION）
  denyNextWithdraw = true;
  const wdDenied = parse(await factory(ctxGroup("u-group")).execute("e11", { action: "withdraw", requestId: subG1.requestId }));
  assert.equal(wdDenied.code, "WITHDRAW_DENIED");

  // 第二次撤回成功 → 删除成功
  clock += 30_000;
  const wdOk = parse(await factory(ctxGroup("u-group")).execute("e12", { action: "withdraw", requestId: subG1.requestId }));
  assert.equal(wdOk.code, "WITHDRAWN");
  const withdrawnTime = clock;
  clock += 10_000;
  const delOk = parse(await factory(ctxGroup("u-group")).execute("e13", { action: "delete", requestId: subG1.requestId }));
  assert.equal(delOk.code, "DELETED");
  const tg1 = await getTicket(store, pg1.confirmationId);
  assert.equal(tg1.status, "deleted");
  assert.equal(tg1.chatType, "group");
  assert.equal(tg1.requesterDeptId, "820");
  assert.equal(tg1.withdrawnAt, withdrawnTime);
  assert.equal(tg1.deletedAt, clock);

  // 6) 明确取消（user_cancel）、跨会话替换（replaced_new_session）、OA 明确拒绝（oa_rejected）、24h 过期（expired）
  const pc1 = parse(await factory(ctxDirect("u-cancel", { messageId: "CAN1" })).execute("e14", {
    action: "prepare",
    draft: { ticketType: "运维支持", systemName: "OA系统", problemDescription: "OA 打不开" },
  }));
  const canRes = parse(await factory(ctxDirect("u-cancel")).execute("e15", { action: "cancel", confirmationId: pc1.confirmationId }));
  assert.equal(canRes.code, "CANCELLED");
  assert.equal((await getTicket(store, pc1.confirmationId)).closeReason, "user_cancel");

  const ps1 = parse(await factory(ctxDirect("u-swap", { messageId: "SWP1", sessionId: "sess-a" })).execute("e16", {
    action: "prepare",
    draft: { ticketType: "运维支持", systemName: "OA系统", problemDescription: "问题A" },
  }));
  const ps2 = parse(await factory(ctxDirect("u-swap", { messageId: "SWP2", sessionId: "sess-b" })).execute("e17", {
    action: "prepare",
    draft: { ticketType: "运维支持", systemName: "OA系统", problemDescription: "问题B" },
  }));
  assert.equal((await getTicket(store, ps1.confirmationId)).closeReason, "replaced_new_session");
  rejectNextCreate = true;
  const rejRes = parse(await factory(ctxDirect("u-swap", { sessionId: "sess-b" })).execute("e18", {
    action: "submit_confirmed",
    confirmationId: ps2.confirmationId,
  }));
  assert.equal(rejRes.code, "PARAM_ERROR");
  assert.equal((await getTicket(store, ps2.confirmationId)).closeReason, "oa_rejected");

  const pExp = parse(await factory(ctxDirect("u-exp", { messageId: "EXP1" })).execute("e19", {
    action: "prepare",
    draft: { ticketType: "运维支持", systemName: "OA系统", problemDescription: "待过期的单" },
  }));
  const expNow = clock + 25 * 60 * 60 * 1000;
  await cleanupExpired(store, stateDir, expNow);
  assert.equal((await getTicket(store, pExp.confirmationId)).status, "expired");
  assert.equal((await getTicket(store, pExp.confirmationId)).closeReason, "expired");

  // 7) 校验 oa_event 无任何员工明文身份 / 正文泄露
  const allEventsDump = JSON.stringify(await db.query("SELECT * FROM oa_event"));
  assert.equal(allEventsDump.includes("u-fail"), false);
  assert.equal(allEventsDump.includes("u-group"), false);
  assert.equal(allEventsDump.includes("忘记密码"), false);
  assert.equal(allEventsDump.includes("shot.png"), false);

  // 8) 运行 collectStats（按北京时间 2026-12-14 单日切窗）并逐项断言复盘指标
  const report = await collectStats(db, { since: "2026-12-14", until: "2026-12-14", now: clock + 60_000 });
  assert.equal(report.window.days, 1);
  assert.equal(report.perDay.length, 1);
  assert.equal(report.perDay[0].day, "2026-12-14");
  assert.equal(report.perDay[0].prepared, 8);
  assert.equal(report.perDay[0].submitted, 3);
  assert.equal(report.perDay[0].netSubmitted, 2);

  assert.deepEqual(report.submittedSummary, {
    historicalSubmitted: 3,
    netActiveSubmitted: 2,
    withdrawn: 0,
    deleted: 1,
  });

  // 取消原因精准拆开，不再混在一起
  assert.equal(report.closeReasons.user_cancel, 1);
  assert.equal(report.closeReasons.replaced_edit, 1);
  assert.equal(report.closeReasons.replaced_new_session, 1);
  assert.equal(report.closeReasons.oa_rejected, 1);
  assert.equal(report.closeReasons.expired, 1);

  // 用户漏斗：oa_ticket 有 5 人（u1, u-group, u-cancel, u-swap, u-exp），oa_event 另有 u-fail 共 6 人
  assert.equal(report.users, 5);
  assert.equal(report.usersWithSubmitted, 2);
  assert.equal(report.usersWithNetSubmitted, 1);
  assert.equal(report.usersActiveInEvents, 6);
  assert.equal(report.usersWithoutSubmit, 4);

  // 渠道与提单模式
  const chatMap = Object.fromEntries(report.byChatType.map((x) => [x.name, x]));
  assert.equal(chatMap.direct.prepared, 7);
  assert.equal(chatMap.group.prepared, 1);
  assert.equal(chatMap.group.submitted, 1);
  assert.equal(chatMap.group.netSubmitted, 0);

  const modeMap = Object.fromEntries(report.bySubmitMode.map((x) => [x.name, x]));
  assert.equal(modeMap.submit_now.submitted, 1);
  assert.equal(modeMap.confirm.submitted, 2);

  // 部门分布
  const deptMap = Object.fromEntries(report.byDepartment.map((x) => [x.departmentId, x]));
  assert.equal(deptMap["714"].submitted, 2);
  assert.equal(deptMap["820"].submitted, 1);

  // 附件统计（终态清空 staged_json 后仍精准保留）
  assert.equal(report.attachments.ticketsWithAttachments, 1);
  assert.equal(report.attachments.submittedWithAttachments, 1);
  assert.equal(report.attachments.submittedImages, 1);
  assert.equal(report.attachments.submittedDocuments, 1);

  // IT 需求与 ROI 月节约工时
  assert.equal(report.itDemands.submitted, 1);
  assert.equal(report.itDemands.totalMonthlyHoursSubmitted, 12.5);
  assert.equal(report.itDemands.totalMonthlyHoursNetSubmitted, 12.5);
  assert.equal(report.itDemands.byDemandType[0].name, "OA流程优化");

  // 智能分类与默认园区统计
  assert.equal(report.classification.forcedSystemCount, 1);
  assert.equal(report.classification.fallbackOtherCount, 1);
  const locSrcMap = Object.fromEntries(report.classification.byLocationSource.map((x) => [x.name, x]));
  assert.equal(locSrcMap.profile.submitted, 1);

  // 确认耗时统计（submit_confirmed 2 单耗时分别为 15s 和 20s；submit_now 1 单耗时 0s）
  assert.equal(report.confirmLatencySec.sampleCount, 3);
  assert.equal(report.confirmLatencySec.max, 20);
  assert.equal(report.confirmLatencySec.buckets.le10s, 1);
  assert.equal(report.confirmLatencySec.buckets.s10to30, 2);
  assert.equal(report.confirmLatencySec.confirmOnly.sampleCount, 2);
  assert.equal(report.confirmLatencySec.confirmOnly.avg, 17.5);
  assert.equal(report.confirmLatencySec.confirmOnly.max, 20);
  assert.equal(report.confirmLatencySec.confirmOnly.buckets.s10to30, 2);

  // 超大样本防 OOM：当 sampleCount > latencyExactLimit 时跳过明细拉取，仍由 SQL 给出精确 avg/max/buckets
  const capped = await collectStats(db, {
    since: "2026-12-14",
    until: "2026-12-14",
    now: clock + 60_000,
    latencyExactLimit: 1,
  });
  assert.equal(capped.confirmLatencySec.percentileSkipped, true);
  assert.equal(capped.confirmLatencySec.p50, null);
  assert.equal(capped.confirmLatencySec.p95, null);
  assert.equal(capped.confirmLatencySec.max, 20);
  assert.equal(capped.confirmLatencySec.buckets.le10s, 1);
  assert.equal(capped.confirmLatencySec.buckets.s10to30, 2);
  assert.equal(capped.confirmLatencySec.confirmOnly.avg, 17.5);
  assert.equal(capped.confirmLatencySec.confirmOnly.percentileSkipped, true);

  // 漏斗事件统计
  assert.equal(report.funnelEvents.identityErrors.OA_IDENTITY_NOT_FOUND, 1);
  assert.equal(report.funnelEvents.clarifications.NEED_SYSTEM_CLARIFICATION, 1);
  assert.equal(report.funnelEvents.withdrawEvents.WITHDRAW_DENIED, 1);
  assert.equal(report.funnelEvents.withdrawEvents.WITHDRAWN, 1);
  assert.equal(report.funnelEvents.deleteEvents.DELETE_REQUIRES_WITHDRAW, 1);
  assert.equal(report.funnelEvents.deleteEvents.DELETED, 1);
  assert.equal(report.funnelEvents.statusContexts.unclear_reply, 1);
});

test("resolveStatsWindow：校验 --since / --until 参数格式与切窗边界", () => {
  const win = resolveStatsWindow({ since: "2026-12-01", until: "2026-12-14" });
  assert.equal(win.days, 14);
  assert.equal(win.since, "2026-12-01T00:00:00+08:00");
  assert.equal(win.until, "2026-12-15T00:00:00+08:00");
  assert.throws(() => resolveStatsWindow({ since: "2026/12/01" }), /Invalid --since/);
  assert.throws(() => resolveStatsWindow({ since: "2026-12-15", until: "2026-12-14" }), /invalid/i);
});

test("ensureSchema：migrate=false 时跳过老表 ALTER TABLE（适配大表 DBA 离线变更）", async () => {
  const db = createLegacySqliteDb();
  await ensureSchema(db, undefined, { migrate: false });
  // 建出了 oa_event，但未修改老 oa_ticket 表结构，因此 checkSchema 仍应报缺列
  await assert.rejects(() => checkSchema(db));
  await ensureSchema(db, undefined, { migrate: true });
  await checkSchema(db);
  await db.close();
});

test("reconcile：游标分批流式导出 CSV、北京时间切窗与 OA 单号逐批核对", async (t) => {
  const db = createSqliteDb();
  t.after(() => db.close());

  const insertRow = async ({ cid, rid, status, subIso, updIso, sys = "OA系统" }) => {
    const subMs = subIso ? Date.parse(subIso) : null;
    const updMs = Date.parse(updIso);
    const createdMs = (subMs || updMs) - 5_000;
    await db.run(
      `INSERT INTO oa_ticket (confirmation_id, external_ticket_id, sender_code, session_code, chat_type, status, active_sender,
         oa_requester_id, requester_dept_id, ticket_type, system_name, request_id, submitted_at, expires_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'direct', ?, ?, '1001', '714', '运维支持', ?, ?, ?, ?, ?, ?)`,
      [
        cid,
        `IT-20261214-000000-${cid.slice(-4)}`,
        "a".repeat(24),
        "b".repeat(24),
        status,
        status === "unknown" ? "a".repeat(24) : null,
        sys,
        rid,
        subMs,
        createdMs + 86_400_000,
        createdMs,
        updMs,
      ],
    );
  };

  // 窗口外（12-10）的 1 单
  await insertRow({ cid: "OA-REC-0001", rid: "1800001", status: "submitted", subIso: "2026-12-10T10:00:00+08:00", updIso: "2026-12-10T10:00:00+08:00" });
  // 窗口内（12-14）的 5 单，其中两单故意同 updated_at 测试游标 (updated_at, confirmation_id) 稳定性
  await insertRow({ cid: "OA-REC-0002", rid: "1800002", status: "submitted", subIso: "2026-12-14T09:00:00+08:00", updIso: "2026-12-14T09:00:00+08:00" });
  await insertRow({ cid: "OA-REC-0003", rid: "1800003", status: "submitted", subIso: "2026-12-14T09:00:00+08:00", updIso: "2026-12-14T09:00:00+08:00", sys: "ERP（金蝶）系统" });
  await insertRow({ cid: "OA-REC-0004", rid: "1800004", status: "withdrawn", subIso: "2026-12-14T10:00:00+08:00", updIso: "2026-12-14T10:05:00+08:00" });
  await insertRow({ cid: "OA-REC-0005", rid: "1800005", status: "deleted", subIso: "2026-12-14T11:00:00+08:00", updIso: "2026-12-14T11:10:00+08:00" });
  await insertRow({ cid: "OA-REC-0006", rid: "1800006", status: "unknown", subIso: null, updIso: "2026-12-14T12:00:00+08:00" });

  assert.equal(resolveReconcileWindow({}), null);
  const win = resolveReconcileWindow({ since: "2026-12-14", until: "2026-12-14" });
  assert.equal(win.days, 1);

  // batchSize=2 跨越 3 批，不应漏行或重复行
  const lines = [];
  const exported = await exportReconcileCsv(db, {
    window: win,
    batchSize: 2,
    writeLine: (line) => lines.push(line),
  });
  assert.equal(exported.exportedRows, 5);
  assert.equal(lines.length, 6); // 1 header + 5 rows
  assert.equal(lines.some((line) => line.startsWith("1800001,")), false);
  assert.equal(lines.some((line) => line.startsWith("1800002,")), true);
  assert.equal(lines.some((line) => line.startsWith("1800003,")), true);
  assert.equal(lines.some((line) => line.startsWith("1800006,")), true);

  const oaIds = parseOaRequestIds("requestid\n1800002\n1800004\n1800006\n");
  const diff = await reconcileWithOaIds(db, oaIds, { window: win, batchSize: 2 });
  assert.equal(diff.scannedRows, 5);
  assert.equal(diff.submittedByXa, 2);
  assert.equal(diff.foundInOa, 1);
  assert.deepEqual(diff.missingInOa, [{ requestId: "1800003", ticketType: "运维支持", systemName: "ERP（金蝶）系统" }]);
  assert.deepEqual(diff.withdrawnByEmployee, ["1800004"]);
  assert.deepEqual(diff.deletedByEmployee, ["1800005"]);
  assert.deepEqual(diff.notMarkedSubmitted, [{
    requestId: "1800006",
    status: "unknown",
    ticketType: "运维支持",
    systemName: "OA系统",
    inOa: true,
  }]);
});
