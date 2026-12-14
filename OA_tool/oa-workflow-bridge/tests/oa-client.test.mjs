import assert from "node:assert/strict";
import { constants, generateKeyPairSync, privateDecrypt } from "node:crypto";
import test from "node:test";
import { encryptCredential, getSharedOAClient, OAClient, readOaCredentials, resetSharedOAClients } from "../src/oa-client.mjs";
import { lookupRequesterProfile } from "../src/hrm-profile.mjs";

function keys() {
  const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return {
    privateKey: pair.privateKey,
    spki: pair.publicKey.export({ type: "spki", format: "der" }).toString("base64"),
  };
}

function decryptHeader(value, privateKey) {
  return privateDecrypt(
    { key: privateKey, padding: constants.RSA_PKCS1_PADDING },
    Buffer.from(value, "base64"),
  ).toString("utf8");
}

function config(spki) {
  return {
    baseUrl: "https://adtekoa.com",
    appId: "oa-develop",
    workflowId: 602,
    publicKeySpkiBase64: spki,
  };
}

const resolver = async () => ({ apiUserId: "10001", appSecret: "TEST_ONLY_NOT_A_CREDENTIAL" });

test("OA 凭据只从环境变量 OA_API_USER_ID / OA_APP_SECRET 读取，未配置时为空", () => {
  assert.deepEqual(readOaCredentials({ OA_API_USER_ID: " 1001 ", OA_APP_SECRET: "rotated-secret" }), {
    apiUserId: "1001",
    appSecret: "rotated-secret",
  });
  assert.deepEqual(readOaCredentials({}), { apiUserId: "", appSecret: "" });
});

test("未配置凭据时拒绝换 token，记 NOT_CONFIGURED", async () => {
  const client = new OAClient({ config: config("x"), credentials: async () => ({ apiUserId: "", appSecret: "" }) });
  await assert.rejects(client.getToken(), (error) => error.code === "NOT_CONFIGURED");
});

test("OA凭据生成2048位随机填充的RSA密文", () => {
  const { spki } = keys();
  const first = Buffer.from(encryptCredential("sensitive-value", spki), "base64");
  const second = Buffer.from(encryptCredential("sensitive-value", spki), "base64");
  assert.equal(first.length, 256);
  assert.equal(second.length, 256);
  assert.notDeepEqual(first, second);
});

test("OA创建只接受SUCCESS和数字requestid，且不强制Content-Length", async () => {
  const { spki } = keys();
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    if (url.endsWith("/applytoken")) {
      return new Response(JSON.stringify({ status: true, code: "0", token: "token-value" }), { status: 200 });
    }
    return new Response(JSON.stringify({ code: "SUCCESS", data: { requestid: 778899 } }), { status: 200 });
  };
  const client = new OAClient({ config: config(spki), credentials: resolver, fetchImpl });
  const result = await client.createRequest(
    { workflowId: 602, requestName: "test", mainData: [] },
    { requesterUserId: "13437" },
  );
  assert.equal(result.requestId, "778899");
  assert.equal(calls.length, 2);
  assert.equal(Object.keys(calls[1].options.headers).some((name) => name.toLowerCase() === "content-length"), false);
  assert.equal(JSON.parse(calls[1].options.body).workflowId, 602);
});

test("创建流程 Header userid 使用加密后的申请人人员 id，不是接口账号", async () => {
  const { privateKey, spki } = keys();
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    if (url.endsWith("/applytoken")) {
      return new Response(JSON.stringify({ status: true, code: "0", token: "token-value" }), { status: 200 });
    }
    return new Response(JSON.stringify({ code: "SUCCESS", data: { requestid: 778899 } }), { status: 200 });
  };
  const client = new OAClient({ config: config(spki), credentials: resolver, fetchImpl });
  await client.createRequest(
    { workflowId: 602, requestName: "test", mainData: [{ fieldName: "xqsqr", fieldValue: "13437" }] },
    { requesterUserId: "13437" },
  );
  assert.equal(calls[0].url.endsWith("/applytoken"), true);
  assert.equal("userid" in (calls[0].options.headers || {}), false);
  assert.equal(decryptHeader(calls[1].options.headers.userid, privateKey), "13437");
  assert.notEqual(decryptHeader(calls[1].options.headers.userid, privateKey), "10001");
});

test("创建流程缺少申请人人员 id 时拒绝调用", async () => {
  const { spki } = keys();
  const client = new OAClient({
    config: config(spki),
    credentials: resolver,
    fetchImpl: async () => {
      throw new Error("createRequest must not call OA without requesterUserId");
    },
  });
  await assert.rejects(
    client.createRequest({ workflowId: 602, requestName: "test", mainData: [] }),
    (error) => error.code === "INVALID_CONFIGURATION",
  );
});

test("资料现查使用 applytoken 与申请人 Header，不把接口账号写入 userid", async () => {
  const { privateKey, spki } = keys();
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    if (String(url).endsWith("/applytoken")) {
      return new Response(JSON.stringify({ status: true, code: "0", token: "token-value" }), { status: 200 });
    }
    return new Response(JSON.stringify({
      simpleInfo: {
        id: "13437",
        departmentid: "714",
        jobtitle: "636",
        locationid: "3",
        lastname: "测试人员",
      },
    }), { status: 200 });
  };
  const client = new OAClient({ config: config(spki), credentials: resolver, fetchImpl });
  const profile = await lookupRequesterProfile({ oaUserId: "13437", client });
  assert.deepEqual(profile, { departmentId: "714", jobTitleId: "636", locationId: "3" });
  assert.equal(calls[0].url.endsWith("/applytoken"), true);
  assert.equal("userid" in (calls[0].options.headers || {}), false);
  assert.equal(calls[1].options.method, "GET");
  assert.match(String(calls[1].url), /\/api\/hrm\/simpleinfo\/getHrmSimpleInfo\?userid=13437$/);
  assert.equal(decryptHeader(calls[1].options.headers.userid, privateKey), "13437");
  assert.notEqual(decryptHeader(calls[1].options.headers.userid, privateKey), "10001");
  assert.equal(JSON.stringify(profile).includes("测试人员"), false);
});

test("资料现查 status false / 002 记 OA_PROFILE_LOOKUP_FAILED，不标 unknown", async () => {
  const { spki } = keys();
  const client = new OAClient({
    config: config(spki),
    credentials: resolver,
    fetchImpl: async (url) => {
      if (String(url).endsWith("/applytoken")) {
        return new Response(JSON.stringify({ status: true, code: "0", token: "token-value" }), { status: 200 });
      }
      return new Response(JSON.stringify({ status: false, errorCode: "002", msg: "用户未登录" }), { status: 200 });
    },
  });
  await assert.rejects(
    lookupRequesterProfile({ oaUserId: "13437", client }),
    (error) => error.code === "OA_PROFILE_LOOKUP_FAILED" && error.ambiguous !== true,
  );
});

test("OA创建请求网络中断标记为结果未知", async () => {
  const { spki } = keys();
  let requestNumber = 0;
  const client = new OAClient({
    config: config(spki),
    credentials: resolver,
    fetchImpl: async () => {
      requestNumber += 1;
      if (requestNumber === 1) {
        return new Response(JSON.stringify({ status: true, code: "0", token: "token-value" }), { status: 200 });
      }
      throw new Error("simulated network loss");
    },
  });
  await assert.rejects(
    client.createRequest(
      { workflowId: 602, requestName: "test", mainData: [] },
      { requesterUserId: "13437" },
    ),
    (error) => error.code === "NETWORK_OUTCOME_UNKNOWN" && error.ambiguous === true,
  );
});

test("创建失败时记录脱敏后的 OA errMsg，不把附件正文打进日志", async () => {
  const { spki } = keys();
  const lines = [];
  const originalLog = console.log;
  console.log = (...args) => {
    lines.push(args.map(String).join(" "));
  };
  try {
    const client = new OAClient({
      config: config(spki),
      credentials: resolver,
      fetchImpl: async (url) => {
        if (String(url).endsWith("/applytoken")) {
          return new Response(JSON.stringify({ status: true, code: "0", token: "token-value" }), { status: 200 });
        }
        return new Response(JSON.stringify({
          code: "PARAM_ERROR",
          errMsg: { scfj: "生成附件失败,fileValue:[{\"filePath\":\"JVBERi0xLjQK\",\"fileName\":\"报销单.pdf\"}]" },
        }), { status: 200 });
      },
    });
    await assert.rejects(
      client.createRequest({ workflowId: 602, requestName: "test", mainData: [] }, { requesterUserId: "13437" }),
      (error) => error.code === "PARAM_ERROR",
    );
    const rejected = lines.find((line) => line.includes("OA_CREATE_REJECTED"));
    assert.ok(rejected);
    assert.ok(rejected.includes("PARAM_ERROR"));
    assert.ok(rejected.includes("生成附件失败"));
    assert.ok(!rejected.includes("JVBERi0"));
    assert.ok(!rejected.includes("报销单"));
  } finally {
    console.log = originalLog;
  }
});

test("同一 OAClient 资料现查后再建单只 applytoken 一次", async () => {
  const { spki } = keys();
  let tokenCalls = 0;
  const fetchImpl = async (url) => {
    if (String(url).endsWith("/applytoken")) {
      tokenCalls += 1;
      return new Response(JSON.stringify({ status: true, code: "0", token: "token-value" }), { status: 200 });
    }
    if (String(url).includes("getHrmSimpleInfo")) {
      return new Response(JSON.stringify({
        simpleInfo: { id: "13437", departmentid: "714", jobtitle: "636", locationid: "3" },
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ code: "SUCCESS", data: { requestid: 778899 } }), { status: 200 });
  };
  const client = new OAClient({ config: config(spki), credentials: resolver, fetchImpl });
  await lookupRequesterProfile({ oaUserId: "13437", client });
  const created = await client.createRequest(
    { workflowId: 602, requestName: "test", mainData: [] },
    { requesterUserId: "13437" },
  );
  assert.equal(created.requestId, "778899");
  assert.equal(tokenCalls, 1);
});

test("并发 getToken 只打一次 applytoken", async () => {
  const { spki } = keys();
  let tokenCalls = 0;
  const fetchImpl = async (url) => {
    if (String(url).endsWith("/applytoken")) {
      await new Promise((resolve) => setTimeout(resolve, 40));
      tokenCalls += 1;
      return new Response(JSON.stringify({ status: true, code: "0", token: "token-value" }), { status: 200 });
    }
    return new Response(JSON.stringify({
      simpleInfo: { id: "13437", departmentid: "714", jobtitle: "636", locationid: "3" },
    }), { status: 200 });
  };
  const client = new OAClient({ config: config(spki), credentials: resolver, fetchImpl });
  await Promise.all([
    lookupRequesterProfile({ oaUserId: "13437", client }),
    client.authenticatedRequest("/api/hrm/simpleinfo/getHrmSimpleInfo?userid=13437", {
      method: "GET",
      headerUserId: "13437",
    }),
  ]);
  assert.equal(tokenCalls, 1);
});

test("getSharedOAClient 跨两次提交复用 token 缓存", async (t) => {
  t.after(resetSharedOAClients);
  resetSharedOAClients();
  const { spki } = keys();
  let tokenCalls = 0;
  const fetchImpl = async (url) => {
    if (String(url).endsWith("/applytoken")) {
      tokenCalls += 1;
      return new Response(JSON.stringify({ status: true, code: "0", token: "token-value" }), { status: 200 });
    }
    return new Response(JSON.stringify({ code: "SUCCESS", data: { requestid: 778899 } }), { status: 200 });
  };
  const cfg = config(spki);
  const first = getSharedOAClient({ config: cfg, credentials: resolver, fetchImpl });
  const second = getSharedOAClient({ config: cfg, credentials: resolver, fetchImpl });
  assert.equal(first, second);
  await first.createRequest({ workflowId: 602, requestName: "a", mainData: [] }, { requesterUserId: "13437" });
  await second.createRequest({ workflowId: 602, requestName: "b", mainData: [] }, { requesterUserId: "13437" });
  assert.equal(tokenCalls, 1);
});

test("明文 OA 日志默认关闭，仅 OA_LOG_REQUEST_PLAINTEXT=1 打开", async () => {
  const { oaRequestPlaintextEnabled } = await import("../src/oa-client.mjs");
  const prev = process.env.OA_LOG_REQUEST_PLAINTEXT;
  const prevCtx = process.env.NODE_TEST_CONTEXT;
  try {
    delete process.env.OA_LOG_REQUEST_PLAINTEXT;
    delete process.env.NODE_TEST_CONTEXT;
    assert.equal(oaRequestPlaintextEnabled(), false);
    process.env.OA_LOG_REQUEST_PLAINTEXT = "1";
    assert.equal(oaRequestPlaintextEnabled(), true);
    process.env.OA_LOG_REQUEST_PLAINTEXT = "0";
    assert.equal(oaRequestPlaintextEnabled(), false);
  } finally {
    if (prev === undefined) delete process.env.OA_LOG_REQUEST_PLAINTEXT;
    else process.env.OA_LOG_REQUEST_PLAINTEXT = prev;
    if (prevCtx === undefined) delete process.env.NODE_TEST_CONTEXT;
    else process.env.NODE_TEST_CONTEXT = prevCtx;
  }
});

function drawBackFetch(calls, body = { code: "SUCCESS", errMsg: {} }) {
  return async (url, options) => {
    calls.push({ url, options });
    if (String(url).endsWith("/applytoken")) {
      return new Response(JSON.stringify({ status: true, code: "0", token: "token-value" }), { status: 200 });
    }
    return new Response(JSON.stringify(body), { status: 200 });
  };
}

test("撤回以申请人身份调 doForceDrawBack：只传 requestId，不传监控权限参数", async () => {
  const { privateKey, spki } = keys();
  const calls = [];
  const client = new OAClient({ config: config(spki), credentials: resolver, fetchImpl: drawBackFetch(calls) });
  const result = await client.withdrawRequest("778899", { operatorUserId: "13437" });
  assert.equal(result.requestId, "778899");
  assert.equal(calls[1].url, "https://adtekoa.com/api/workflow/paService/doForceDrawBack");
  assert.equal(calls[1].options.method, "POST");
  assert.deepEqual(JSON.parse(calls[1].options.body), { requestId: "778899" });
  assert.equal(decryptHeader(calls[1].options.headers.userid, privateKey), "13437");
});

test("撤回：非数字单号或缺申请人时不调 OA", async () => {
  const { spki } = keys();
  const client = new OAClient({
    config: config(spki),
    credentials: resolver,
    fetchImpl: async () => { throw new Error("must not call OA"); },
  });
  await assert.rejects(client.withdrawRequest("12a", { operatorUserId: "13437" }), (error) => error.code === "INVALID_REQUEST_ID");
  await assert.rejects(client.withdrawRequest("778899", {}), (error) => error.code === "INVALID_CONFIGURATION");
});

test("撤回：NO_PERMISSION 与 errMsg.result=noright 是明确拒绝，其它 SYSTEM_INNER_ERROR 记结果不确定", async () => {
  const { spki } = keys();
  const originalLog = console.log;
  console.log = () => {};
  try {
    const denied = new OAClient({ config: config(spki), credentials: resolver, fetchImpl: drawBackFetch([], { code: "NO_PERMISSION", errMsg: {} }) });
    await assert.rejects(denied.withdrawRequest("778899", { operatorUserId: "13437" }), (error) => error.code === "NO_PERMISSION" && !error.ambiguous);
    const noright = new OAClient({
      config: config(spki),
      credentials: resolver,
      fetchImpl: drawBackFetch([], { code: "SYSTEM_INNER_ERROR", errMsg: { result: "noright", msg: "暂无权限" } }),
    });
    await assert.rejects(noright.withdrawRequest("778899", { operatorUserId: "13437" }), (error) => error.code === "NO_PERMISSION" && !error.ambiguous);
    const inner = new OAClient({ config: config(spki), credentials: resolver, fetchImpl: drawBackFetch([], { code: "SYSTEM_INNER_ERROR", errMsg: {} }) });
    await assert.rejects(inner.withdrawRequest("778899", { operatorUserId: "13437" }), (error) => error.code === "SYSTEM_INNER_ERROR" && error.ambiguous);
  } finally {
    console.log = originalLog;
  }
});

test("删除以申请人身份调 deleteRequest：只传 requestId，不传 ismonitor", async () => {
  const { privateKey, spki } = keys();
  const calls = [];
  const client = new OAClient({ config: config(spki), credentials: resolver, fetchImpl: drawBackFetch(calls) });
  const result = await client.deleteRequest("778899", { operatorUserId: "13437" });
  assert.equal(result.requestId, "778899");
  assert.equal(calls[1].url, "https://adtekoa.com/api/workflow/paService/deleteRequest");
  assert.equal(calls[1].options.method, "POST");
  assert.deepEqual(JSON.parse(calls[1].options.body), { requestId: "778899" });
  assert.equal(decryptHeader(calls[1].options.headers.userid, privateKey), "13437");
});

test("删除：非数字单号或缺申请人时不调 OA，noright 归类 NO_PERMISSION，其它 SYSTEM_INNER_ERROR 记结果不确定", async () => {
  const { spki } = keys();
  const guardClient = new OAClient({
    config: config(spki),
    credentials: resolver,
    fetchImpl: async () => { throw new Error("must not call OA"); },
  });
  await assert.rejects(guardClient.deleteRequest("12a", { operatorUserId: "13437" }), (error) => error.code === "INVALID_REQUEST_ID");
  await assert.rejects(guardClient.deleteRequest("778899", {}), (error) => error.code === "INVALID_CONFIGURATION");

  const originalLog = console.log;
  console.log = () => {};
  try {
    const denied = new OAClient({ config: config(spki), credentials: resolver, fetchImpl: drawBackFetch([], { code: "NO_PERMISSION", errMsg: {} }) });
    await assert.rejects(denied.deleteRequest("778899", { operatorUserId: "13437" }), (error) => error.code === "NO_PERMISSION" && !error.ambiguous);
    const noright = new OAClient({
      config: config(spki),
      credentials: resolver,
      fetchImpl: drawBackFetch([], { code: "SYSTEM_INNER_ERROR", errMsg: { result: "noright", msg: "暂无权限" } }),
    });
    await assert.rejects(noright.deleteRequest("778899", { operatorUserId: "13437" }), (error) => error.code === "NO_PERMISSION" && !error.ambiguous);
    const inner = new OAClient({ config: config(spki), credentials: resolver, fetchImpl: drawBackFetch([], { code: "SYSTEM_INNER_ERROR", errMsg: {} }) });
    await assert.rejects(inner.deleteRequest("778899", { operatorUserId: "13437" }), (error) => error.code === "SYSTEM_INNER_ERROR" && error.ambiguous);
  } finally {
    console.log = originalLog;
  }
});

test("OA 返回 401/403、002 或 TOKEN_EXPIRED 时清空 token 缓存，下次调用重新 applytoken", async () => {
  const { spki } = keys();
  let tokenCalls = 0;
  let step = 0;
  const fetchImpl = async (url) => {
    if (String(url).endsWith("/applytoken")) {
      tokenCalls += 1;
      return new Response(JSON.stringify({ status: true, code: "0", token: `token-${tokenCalls}` }), { status: 200 });
    }
    step += 1;
    if (step === 1) return new Response("unauthorized", { status: 401 });
    if (step === 2) return new Response(JSON.stringify({ status: false, errorCode: "002", msg: "用户未登录" }), { status: 200 });
    if (step === 3) return new Response(JSON.stringify({ code: "TOKEN_EXPIRED", errMsg: "expired" }), { status: 200 });
    return new Response(JSON.stringify({ code: "SUCCESS", data: { requestid: 889900 } }), { status: 200 });
  };
  const originalLog = console.log;
  console.log = () => {};
  try {
    const client = new OAClient({ config: config(spki), credentials: resolver, fetchImpl });
    await assert.rejects(
      client.createRequest({ workflowId: 602, requestName: "a", mainData: [] }, { requesterUserId: "13437" }),
      (error) => error.code === "INVALID_RESPONSE" || error.code === "HTTP_401",
    );
    assert.equal(tokenCalls, 1);

    await assert.rejects(
      lookupRequesterProfile({ oaUserId: "13437", client }),
      (error) => error.code === "OA_PROFILE_LOOKUP_FAILED",
    );
    assert.equal(tokenCalls, 2);

    await assert.rejects(
      client.createRequest({ workflowId: 602, requestName: "b", mainData: [] }, { requesterUserId: "13437" }),
      (error) => error.code === "TOKEN_EXPIRED",
    );
    assert.equal(tokenCalls, 3);

    const created = await client.createRequest({ workflowId: 602, requestName: "c", mainData: [] }, { requesterUserId: "13437" });
    assert.equal(created.requestId, "889900");
    assert.equal(tokenCalls, 4);
  } finally {
    console.log = originalLog;
  }
});

test("普通业务拒绝（如 PARAM_ERROR / NO_PERMISSION）不清空 token 缓存", async () => {
  const { spki } = keys();
  let tokenCalls = 0;
  let step = 0;
  const fetchImpl = async (url) => {
    if (String(url).endsWith("/applytoken")) {
      tokenCalls += 1;
      return new Response(JSON.stringify({ status: true, code: "0", token: `token-${tokenCalls}` }), { status: 200 });
    }
    step += 1;
    if (step === 1) return new Response(JSON.stringify({ code: "PARAM_ERROR", errMsg: "bad" }), { status: 200 });
    return new Response(JSON.stringify({ code: "NO_PERMISSION", errMsg: {} }), { status: 200 });
  };
  const originalLog = console.log;
  console.log = () => {};
  try {
    const client = new OAClient({ config: config(spki), credentials: resolver, fetchImpl });
    await assert.rejects(
      client.createRequest({ workflowId: 602, requestName: "a", mainData: [] }, { requesterUserId: "13437" }),
      (error) => error.code === "PARAM_ERROR",
    );
    await assert.rejects(
      client.withdrawRequest("778899", { operatorUserId: "13437" }),
      (error) => error.code === "NO_PERMISSION",
    );
    assert.equal(tokenCalls, 1);
  } finally {
    console.log = originalLog;
  }
});
