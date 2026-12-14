import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { OAClientError } from "../src/oa-client.mjs";
import { getTicket, insertTicket, updateTicket } from "../src/store.mjs";
import { identityCode } from "../src/trust.mjs";
import { createOAWorkflowToolFactory } from "../src/tool.mjs";
import { createTestStore } from "./helpers.mjs";

function parse(result) {
  return JSON.parse(result.content[0].text);
}

function context(sender = "wecom-user-1", session = "room-1") {
  return { messageChannel: "wecom", requesterSenderId: sender, sessionKey: session };
}

let seq = 0;
async function seedTicket(store, { sender = "wecom-user-1", requestId, oaRequesterId = "13437", status = "withdrawn" }) {
  seq += 1;
  const confirmationId = `OA-TESTDELETE-${String(seq).padStart(4, "0")}`;
  await insertTicket(store, {
    confirmationId,
    identity: identityCode(sender),
    session: identityCode("room-1"),
    oaRequesterId,
    draft: { externalTicketId: `IT-20261214-1600${String(seq).padStart(2, "0")}-DL${seq}`, summary: "电脑死机" },
    staged: [],
    expiresAt: Date.now() + 3_600_000,
  });
  await updateTicket(store, confirmationId, { status, requestId });
  return confirmationId;
}

async function setup(t, { active = true, withdrawEnabled = true, withdrawRequest, deleteRequest } = {}) {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "xa-oa-delete-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const store = createTestStore();
  const withdrawCalls = [];
  const deleteCalls = [];
  const factory = createOAWorkflowToolFactory({
    stateDir,
    stateStore: store,
    dependencies: {
      loadConfig: async () => ({ active, withdrawEnabled, pendingTtlHours: 24, identity: { adapter: "on" } }),
      clientFactory: () => ({
        withdrawRequest: async (requestId, options) => {
          withdrawCalls.push({ requestId, options });
          if (withdrawRequest) return withdrawRequest(requestId, options);
          return { requestId };
        },
        deleteRequest: async (requestId, options) => {
          deleteCalls.push({ requestId, options });
          if (deleteRequest) return deleteRequest(requestId, options);
          return { requestId };
        },
      }),
    },
  });
  const exec = async (params, ctx = context()) => parse(await factory(ctx).execute("call", params));
  const runDelete = (params = {}, ctx = context()) => exec({ action: "delete", ...params }, ctx);
  const runWithdraw = (params = {}, ctx = context()) => exec({ action: "withdraw", ...params }, ctx);
  return { store, withdrawCalls, deleteCalls, exec, runDelete, runWithdraw };
}

test("硬边界：未撤回（submitted）工单严禁直接删除，不调 OA 且状态保持 submitted", async (t) => {
  const { store, deleteCalls, runDelete } = await setup(t);
  const id = await seedTicket(store, { requestId: "1700001", status: "submitted" });

  // 指定单号直接删：必须被拦截
  const direct = await runDelete({ requestId: "1700001" });
  assert.equal(direct.ok, false);
  assert.equal(direct.code, "DELETE_REQUIRES_WITHDRAW");
  assert.equal(direct.requestId, "1700001");
  assert.match(direct.replyZh, /必须先撤回[\s\S]*撤回 1700001/);
  assert.equal(deleteCalls.length, 0);
  assert.equal((await getTicket(store, id)).status, "submitted");

  // 不带单号直接删：有已提交但无已撤回，必须被拦截并提示先撤回
  const noId = await runDelete({});
  assert.equal(noId.ok, false);
  assert.equal(noId.code, "DELETE_REQUIRES_WITHDRAW");
  assert.equal(noId.withdrawableCount, 1);
  assert.match(noId.replyZh, /必须先撤回[\s\S]*1700001/);
  assert.equal(deleteCalls.length, 0);
  assert.equal((await getTicket(store, id)).status, "submitted");
});

test("完整两步流程：先撤回（withdrawn）后删除（deleted），仅用申请人身份且不可重复操作", async (t) => {
  const { store, withdrawCalls, deleteCalls, exec, runWithdraw, runDelete } = await setup(t);
  const id = await seedTicket(store, { requestId: "1700002", status: "submitted" });

  // 1. 先撤回
  const withdrawn = await runWithdraw({ requestId: "1700002" });
  assert.equal(withdrawn.code, "WITHDRAWN");
  assert.equal(withdrawCalls.length, 1);
  assert.equal((await getTicket(store, id)).status, "withdrawn");

  // 2. 撤回成功后删除
  const deleted = await runDelete({ requestId: "1700002" });
  assert.equal(deleted.ok, true);
  assert.equal(deleted.code, "DELETED");
  assert.equal(deleted.requestId, "1700002");
  assert.deepEqual(deleteCalls, [{ requestId: "1700002", options: { operatorUserId: "13437" } }]);
  assert.equal(deleted.replyZh, "🗑️ **已删除**\n🎫 工单号：1700002\n\n这张单已从 OA 中删除，不可恢复。");
  assert.equal((await getTicket(store, id)).status, "deleted");

  // 3. 幂等：再次删除或撤回都直接回 ALREADY_DELETED，不再调 OA
  const againDelete = await runDelete({ requestId: "1700002" });
  assert.equal(againDelete.code, "ALREADY_DELETED");
  const againWithdraw = await runWithdraw({ requestId: "1700002" });
  assert.equal(againWithdraw.code, "ALREADY_DELETED");
  assert.equal(deleteCalls.length, 1);
  assert.equal(withdrawCalls.length, 1);

  // 4. 按 confirmationId 查状态为 DELETED
  const st = await exec({ action: "status", confirmationId: id });
  assert.equal(st.code, "DELETED");
});

test("只有一张已撤回的单：不报单号直接删除；删完后再删返回 NOTHING_TO_DELETE", async (t) => {
  const { store, deleteCalls, runDelete } = await setup(t);
  await seedTicket(store, { requestId: "1700003", status: "withdrawn" });
  // 同时有一张未撤回的单：不报单号时只认已撤回的那张
  await seedTicket(store, { requestId: "1700004", status: "submitted" });

  const deleted = await runDelete({});
  assert.equal(deleted.code, "DELETED");
  assert.equal(deleted.requestId, "1700003");
  assert.equal(deleteCalls.length, 1);

  // 已撤回的删完，只剩 submitted -> 拦截提示先撤回
  const next = await runDelete({});
  assert.equal(next.code, "DELETE_REQUIRES_WITHDRAW");
  assert.equal(deleteCalls.length, 1);
});

test("多张已撤回且没报单号：只列出已撤回的单请员工选，不调 OA", async (t) => {
  const { store, deleteCalls, runDelete } = await setup(t);
  await seedTicket(store, { requestId: "1700005", status: "withdrawn" });
  await seedTicket(store, { requestId: "1700006", status: "withdrawn" });
  await seedTicket(store, { requestId: "1700007", status: "submitted" });

  const choose = await runDelete({});
  assert.equal(choose.code, "DELETE_CHOOSE");
  assert.equal(choose.deletableCount, 2);
  assert.equal(deleteCalls.length, 0);
  assert.match(choose.replyZh, /🎫 工单号：1700005/);
  assert.match(choose.replyZh, /🎫 工单号：1700006/);
  assert.doesNotMatch(choose.replyZh, /1700007/);

  const picked = await runDelete({ requestId: " 1700006 " });
  assert.equal(picked.code, "DELETED");
  assert.equal(deleteCalls[0].requestId, "1700006");
});

test("只能删除自己的单：别人的已撤回单、没经小A提交的单、非法单号都拒绝且不调 OA", async (t) => {
  const { store, deleteCalls, runDelete } = await setup(t);
  await seedTicket(store, { sender: "wecom-user-2", requestId: "1700009", status: "withdrawn" });
  assert.equal((await runDelete({ requestId: "1700009" })).code, "DELETE_NOT_FOUND");
  assert.equal((await runDelete({ requestId: "1234567" })).code, "DELETE_NOT_FOUND");
  assert.equal((await runDelete({})).code, "NOTHING_TO_DELETE");
  assert.equal((await runDelete({ requestId: "abc" })).code, "INVALID_REQUEST_ID");
  assert.equal(deleteCalls.length, 0);
});

test("OA 拒绝删除：NO_PERMISSION 提示确认，结果不明提示再试，本地仍是 withdrawn", async (t) => {
  let next = new OAClientError("denied", { code: "NO_PERMISSION" });
  const { store, runDelete } = await setup(t, { deleteRequest: async () => { throw next; } });
  const id = await seedTicket(store, { requestId: "1700010", status: "withdrawn" });

  const denied = await runDelete({});
  assert.equal(denied.code, "DELETE_DENIED");
  assert.match(denied.replyZh, /删除不了[\s\S]*1700010/);
  assert.equal((await getTicket(store, id)).status, "withdrawn");

  next = new OAClientError("unknown", { code: "NETWORK_OUTCOME_UNKNOWN", ambiguous: true });
  const unknown = await runDelete({});
  assert.equal(unknown.code, "DELETE_OUTCOME_UNKNOWN");
  assert.match(unknown.replyZh, /删除结果不确定/);

  next = new OAClientError("bad", { code: "PARAM_ERROR" });
  const rejected = await runDelete({});
  assert.equal(rejected.code, "DELETE_REJECTED");
  assert.equal((await getTicket(store, id)).status, "withdrawn");
});

test("开关关闭或桥接未激活时不调 OA deleteRequest", async (t) => {
  const disabled = await setup(t, { active: true, withdrawEnabled: false });
  await seedTicket(disabled.store, { requestId: "1700011", status: "withdrawn" });
  const r1 = await disabled.runDelete({});
  assert.equal(r1.code, "OA_DELETE_DISABLED");
  assert.equal(disabled.deleteCalls.length, 0);

  const inactive = await setup(t, { active: false, withdrawEnabled: true });
  await seedTicket(inactive.store, { requestId: "1700012", status: "withdrawn" });
  const r2 = await inactive.runDelete({});
  assert.equal(r2.code, "OA_BRIDGE_INACTIVE");
  assert.equal(inactive.deleteCalls.length, 0);
});

test("同一张已撤回的单并发删除只打一次 OA", async (t) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { store, deleteCalls, runDelete } = await setup(t, {
    deleteRequest: async (requestId) => { await gate; return { requestId }; },
  });
  await seedTicket(store, { requestId: "1700013", status: "withdrawn" });
  const first = runDelete({});
  await new Promise((resolve) => setTimeout(resolve, 20));
  const second = await runDelete({});
  assert.equal(second.code, "DELETING");
  release();
  assert.equal((await first).code, "DELETED");
  assert.equal(deleteCalls.length, 1);
});
