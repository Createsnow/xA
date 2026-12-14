import { constants, publicEncrypt } from "node:crypto";
import { redactPayload } from "./log-redact.mjs";

export class OAClientError extends Error {
  constructor(message, { code = "OA_ERROR", ambiguous = false, details = null } = {}) {
    super(message);
    this.name = "OAClientError";
    this.code = code;
    this.ambiguous = ambiguous;
    /** 失败回执要带的额外字段（如 confirmationId / sameSession），由 safeError 合并。 */
    this.details = details;
  }
}

/** OA 凭据只从环境变量读：OA_API_USER_ID / OA_APP_SECRET（compose 从 .env 注入）。 */
export function readOaCredentials(env = process.env) {
  return {
    apiUserId: String(env.OA_API_USER_ID || "").trim(),
    appSecret: String(env.OA_APP_SECRET || "").trim(),
  };
}

export function toPemPublicKey(spkiBase64) {
  const lines = String(spkiBase64).replace(/\s+/g, "").match(/.{1,64}/g) || [];
  return `-----BEGIN PUBLIC KEY-----\n${lines.join("\n")}\n-----END PUBLIC KEY-----\n`;
}

export function encryptCredential(value, spkiBase64) {
  return publicEncrypt(
    { key: toPemPublicKey(spkiBase64), padding: constants.RSA_PKCS1_PADDING },
    Buffer.from(String(value), "utf8"),
  ).toString("base64");
}

export function oaRequestPlaintextEnabled() {
  return process.env.OA_LOG_REQUEST_PLAINTEXT === "1";
}

function shouldLogPlaintext() {
  if (!oaRequestPlaintextEnabled()) return false;
  if (process.env.NODE_TEST_CONTEXT) return false;
  return true;
}

function logPlaintextRequest({ url, method, appId, useridPlain, body }) {
  if (!shouldLogPlaintext()) return;
  console.log(`[OA_REQUEST_PLAINTEXT] ${JSON.stringify({
    url,
    method,
    headers: {
      appid: appId,
      userid: useridPlain,
      token: "[redacted]",
    },
    body: body === undefined ? null : redactPayload(body),
  })}`);
}

async function readJsonResponse(response, ambiguousOnServerError = false) {
  let body;
  try {
    body = JSON.parse(await response.text());
  } catch {
    throw new OAClientError("OA returned an invalid JSON response", {
      code: "INVALID_RESPONSE",
      ambiguous: ambiguousOnServerError && response.status >= 500,
    });
  }
  if (!response.ok) {
    throw new OAClientError("OA HTTP request failed", {
      code: `HTTP_${response.status}`,
      ambiguous: ambiguousOnServerError && response.status >= 500,
    });
  }
  return body;
}

const TOKEN_TTL_MS = 25 * 60 * 1000;
const AUTH_HTTP_STATUSES = new Set([401, 403]);
const AUTH_BODY_CODES = new Set([
  "002", "401", "403", "INVALID_TOKEN", "TOKEN_INVALID", "TOKEN_EXPIRED", "TOKEN_ERROR",
  "NO_LOGIN", "NOT_LOGIN", "UNAUTHORIZED",
]);
const sharedClients = new Map();

function isTokenErrorBody(body) {
  if (!body || typeof body !== "object") return false;
  const code = String(body.code ?? "").trim().toUpperCase();
  if (code && AUTH_BODY_CODES.has(code)) return true;
  if (body.status === false) {
    const errorCode = String(body.errorCode ?? body.errcode ?? body.code ?? "").trim().toUpperCase();
    if (errorCode && AUTH_BODY_CODES.has(errorCode)) return true;
  }
  return false;
}

function sharedClientKey(config) {
  return `${config?.baseUrl || ""}|${config?.appId || ""}|${config?.publicKeySpkiBase64 || ""}`;
}

/** 测试隔离用。生产路径不要调。 */
export function resetSharedOAClients() {
  sharedClients.clear();
}

/**
 * 进程内复用 OAClient，让 applytoken 的 25 分钟缓存真正跨提交命中。
 * 每次 submit_confirmed 都 `new OAClient` 时 tokenCache 永远是空的。
 */
export function getSharedOAClient(opts) {
  const key = sharedClientKey(opts?.config);
  const existing = sharedClients.get(key);
  if (existing) {
    existing.config = opts.config;
    if (opts.credentials) existing.credentials = opts.credentials;
    return existing;
  }
  const client = new OAClient(opts);
  sharedClients.set(key, client);
  return client;
}

function logTokenTiming({ cached, elapsedMs }) {
  if (process.env.NODE_TEST_CONTEXT) return;
  console.log(`[oa-workflow-bridge] applytoken cached=${cached} elapsedMs=${elapsedMs}`);
}

function parseOaActionError(result, fallbackCode) {
  const rawCode = typeof result?.code === "string" && result.code ? result.code : fallbackCode;
  const errMsg = result?.errMsg ?? result?.msg ?? result?.message ?? null;
  const errResult = typeof errMsg === "object" && errMsg !== null
    ? String(errMsg.result ?? "").trim().toLowerCase()
    : "";
  const code = rawCode === "SYSTEM_INNER_ERROR" && errResult === "noright" ? "NO_PERMISSION" : rawCode;
  return { code, rawCode, errMsg };
}

export class OAClient {
  constructor({ config, credentials = readOaCredentials, fetchImpl = globalThis.fetch, now = () => Date.now() }) {
    this.config = config;
    this.credentials = credentials;
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.tokenCache = null;
    this.tokenInflight = null;
  }

  async getCoreCredentials() {
    const { apiUserId, appSecret } = await this.credentials();
    if (!apiUserId || !appSecret) {
      throw new OAClientError("OA credentials are not configured", { code: "NOT_CONFIGURED" });
    }
    if (!/^\d{1,18}$/.test(apiUserId)) {
      throw new OAClientError("OA API user ID is invalid", { code: "INVALID_CONFIGURATION" });
    }
    return { apiUserId, appSecret };
  }

  async getToken() {
    if (this.tokenCache && this.tokenCache.expiresAt > this.now()) {
      logTokenTiming({ cached: true, elapsedMs: 0 });
      return this.tokenCache.token;
    }
    if (!this.tokenInflight) {
      this.tokenInflight = this.fetchAndCacheToken().finally(() => {
        this.tokenInflight = null;
      });
    }
    return this.tokenInflight;
  }

  async fetchAndCacheToken() {
    const started = this.now();
    const { appSecret } = await this.getCoreCredentials();
    const encryptedSecret = encryptCredential(appSecret, this.config.publicKeySpkiBase64);
    let response;
    try {
      response = await this.fetchImpl(`${this.config.baseUrl}/api/ec/dev/auth/applytoken`, {
        method: "POST",
        headers: { appid: this.config.appId, secret: encryptedSecret },
        signal: AbortSignal.timeout(20000),
      });
    } catch {
      throw new OAClientError("OA token request failed", { code: "TOKEN_NETWORK_ERROR" });
    }
    const body = await readJsonResponse(response, false);
    if (body?.status !== true || String(body?.code) !== "0" || typeof body?.token !== "string" || !body.token.trim()) {
      throw new OAClientError("OA token authentication was rejected", { code: "TOKEN_REJECTED" });
    }
    const token = body.token.trim();
    this.tokenCache = { token, expiresAt: this.now() + TOKEN_TTL_MS };
    logTokenTiming({ cached: false, elapsedMs: this.now() - started });
    return token;
  }

  invalidateToken(token) {
    if (this.tokenCache && (!token || this.tokenCache.token === token)) {
      this.tokenCache = null;
    }
  }

  async authenticatedRequest(pathname, { method = "POST", body, ambiguousOnServerError = false, headerUserId } = {}) {
    const token = await this.getToken();
    const { apiUserId } = await this.getCoreCredentials();
    const rawUserId = headerUserId == null || headerUserId === "" ? apiUserId : String(headerUserId).trim();
    if (!/^\d{1,18}$/.test(rawUserId)) {
      throw new OAClientError("OA user ID is invalid", { code: "INVALID_CONFIGURATION" });
    }
    const encryptedUserId = encryptCredential(rawUserId, this.config.publicKeySpkiBase64);
    const headers = { token, appid: this.config.appId, userid: encryptedUserId };
    if (body !== undefined) headers["content-type"] = "application/json";
    const url = `${this.config.baseUrl}${pathname}`;
    logPlaintextRequest({
      url,
      method,
      appId: this.config.appId,
      useridPlain: rawUserId,
      body,
    });
    let response;
    try {
      response = await this.fetchImpl(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(30000),
      });
    } catch {
      throw new OAClientError("OA request outcome is unknown", {
        code: "NETWORK_OUTCOME_UNKNOWN",
        ambiguous: ambiguousOnServerError,
      });
    }
    if (AUTH_HTTP_STATUSES.has(response.status)) {
      this.invalidateToken(token);
    }
    const parsed = await readJsonResponse(response, ambiguousOnServerError);
    if (isTokenErrorBody(parsed)) {
      this.invalidateToken(token);
    }
    return parsed;
  }

  async getCreateWorkflowList() {
    const result = await this.authenticatedRequest("/api/workflow/paService/getCreateWorkflowList", {
      body: { conditions: { wfIds: String(this.config.workflowId) } },
    });
    const rows = Array.isArray(result) ? result : Array.isArray(result?.data) ? result.data : [];
    return rows;
  }

  async createRequest(payload, { requesterUserId } = {}) {
    const headerUserId = String(requesterUserId || "").trim();
    if (!/^\d{1,18}$/.test(headerUserId)) {
      throw new OAClientError("OA requester user ID is invalid", { code: "INVALID_CONFIGURATION" });
    }
    const result = await this.authenticatedRequest("/api/workflow/paService/doCreateRequest", {
      body: payload,
      ambiguousOnServerError: true,
      headerUserId,
    });
    if (result?.code !== "SUCCESS") {
      const code = typeof result?.code === "string" ? result.code : "OA_CREATE_REJECTED";
      console.log(`[OA_CREATE_REJECTED] ${JSON.stringify(redactPayload({
        code,
        errMsg: result?.errMsg ?? result?.msg ?? result?.message ?? null,
      }))}`);
      throw new OAClientError("OA rejected the workflow request", {
        code,
        ambiguous: code === "SYSTEM_INNER_ERROR",
      });
    }
    const requestId = result?.data?.requestid ?? result?.data?.requestId ?? result?.data;
    if (!/^\d+$/.test(String(requestId ?? ""))) {
      throw new OAClientError("OA success response did not include requestid", {
        code: "MISSING_REQUEST_ID",
        ambiguous: true,
      });
    }
    return { requestId: String(requestId) };
  }

  /**
   * 撤回（强制收回）已提交的流程（doForceDrawBack），员工「撤回 / 撤销工单」用。流程退回申请人待办，不删除。
   * Header userid = 申请人（不传 otherParams.ismonitor，默认按申请人的流程权限收回）；
   * OA 流程 602（现网活动版本 647）启用的是「强制收回」而非「流程撤回（withdrawRequest）」。
   * 若 OA 在 SYSTEM_INNER_ERROR 的 errMsg 中返回 result=noright，归类为 NO_PERMISSION（明确拒绝，非结果不明）；
   * 只有网络中断 / 5xx / 其它 SYSTEM_INNER_ERROR 标 ambiguous，调用方据此提示「结果不确定」。
   */
  async withdrawRequest(requestId, { operatorUserId } = {}) {
    const id = String(requestId ?? "").trim();
    if (!/^\d{1,18}$/.test(id)) {
      throw new OAClientError("OA request ID is invalid", { code: "INVALID_REQUEST_ID" });
    }
    const headerUserId = String(operatorUserId || "").trim();
    if (!/^\d{1,18}$/.test(headerUserId)) {
      throw new OAClientError("OA operator user ID is invalid", { code: "INVALID_CONFIGURATION" });
    }
    const body = { requestId: id };
    const result = await this.authenticatedRequest("/api/workflow/paService/doForceDrawBack", {
      body,
      ambiguousOnServerError: true,
      headerUserId,
    });
    if (result?.code !== "SUCCESS") {
      const { code, rawCode, errMsg } = parseOaActionError(result, "OA_WITHDRAW_REJECTED");
      console.log(`[OA_WITHDRAW_REJECTED] ${JSON.stringify(redactPayload({
        code,
        ...(code !== rawCode ? { rawCode } : {}),
        requestId: id,
        errMsg,
      }))}`);
      throw new OAClientError("OA rejected the request withdrawal", {
        code,
        ambiguous: code === "SYSTEM_INNER_ERROR",
      });
    }
    return { requestId: id };
  }

  /**
   * 删除已撤回的流程（deleteRequest），员工「删除工单」用。删除后 OA 里不再有这张单，不可恢复。
   * 仅以申请人自身权限删除（Header userid = 申请人，不传 otherParams.ismonitor）；
   * 调用方必须先硬性校验该单已撤回（status=withdrawn），严禁对未撤回工单直接调本接口。
   * 若 OA 在 SYSTEM_INNER_ERROR 的 errMsg 中返回 result=noright，归类为 NO_PERMISSION（明确拒绝）；
   * 只有网络中断 / 5xx / 其它 SYSTEM_INNER_ERROR 标 ambiguous，调用方据此提示「结果不确定」。
   */
  async deleteRequest(requestId, { operatorUserId } = {}) {
    const id = String(requestId ?? "").trim();
    if (!/^\d{1,18}$/.test(id)) {
      throw new OAClientError("OA request ID is invalid", { code: "INVALID_REQUEST_ID" });
    }
    const headerUserId = String(operatorUserId || "").trim();
    if (!/^\d{1,18}$/.test(headerUserId)) {
      throw new OAClientError("OA operator user ID is invalid", { code: "INVALID_CONFIGURATION" });
    }
    const result = await this.authenticatedRequest("/api/workflow/paService/deleteRequest", {
      body: { requestId: id },
      ambiguousOnServerError: true,
      headerUserId,
    });
    if (result?.code !== "SUCCESS") {
      const { code, rawCode, errMsg } = parseOaActionError(result, "OA_DELETE_REJECTED");
      console.log(`[OA_DELETE_REJECTED] ${JSON.stringify(redactPayload({
        code,
        ...(code !== rawCode ? { rawCode } : {}),
        requestId: id,
        errMsg,
      }))}`);
      throw new OAClientError("OA rejected the request deletion", {
        code,
        ambiguous: code === "SYSTEM_INNER_ERROR",
      });
    }
    return { requestId: id };
  }
}
