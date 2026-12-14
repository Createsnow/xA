import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import test from "node:test";
import { loadCampusMap } from "../src/config.mjs";
import { MYSQL_SCHEMA } from "../src/db.mjs";
import {
  DEFAULT_CAMPUS_MAP,
  mesSiteOfCampus,
  regionOfCampus,
  resolveCampusFromHrm,
  sanitizeCampus,
  sanitizeRegion,
} from "../src/identity/campus-map.mjs";
import { OaHrmClient } from "../src/identity/oa-hrm.mjs";
import { createIdentityResolver } from "../src/identity/resolve.mjs";
import { identityCode } from "../src/trust.mjs";
import { createTestStore } from "./helpers.mjs";

test("campus-map：白名单过滤非合法值，部门映射优先于办公地点映射", () => {
  const customMap = {
    ...DEFAULT_CAMPUS_MAP,
    locationIdToCampus: { "101": "智园", "202": "越南", "999": "非法明文部门名" },
    departmentIdToCampus: { "501": "越南B部" },
  };
  assert.deepEqual(
    resolveCampusFromHrm({ locationId: "202", departmentId: "501" }, customMap),
    { defaultCampus: "越南B部", defaultRegion: "越南" },
  );
  assert.deepEqual(
    resolveCampusFromHrm({ locationId: "101", departmentId: "888" }, customMap),
    { defaultCampus: "智园", defaultRegion: "国内" },
  );
  assert.deepEqual(
    resolveCampusFromHrm({ locationId: "999", departmentId: "" }, customMap),
    { defaultCampus: "", defaultRegion: "" },
  );
  assert.equal(sanitizeCampus("张三的办公室"), "");
  assert.equal(sanitizeRegion("海外"), "");
  assert.equal(regionOfCampus("泗洪"), "国内");
  assert.equal(regionOfCampus("越南C部"), "越南");
  assert.equal(mesSiteOfCampus("大磡"), "大磡");
  assert.equal(mesSiteOfCampus("智园"), "");
});

test("OaHrmClient.lookupIdentityByWorkcode：仅返回数字 id/locationId/departmentId，不返回姓名/手机/身份证", async () => {
  const client = new OaHrmClient({
    baseUrl: "https://oa.example.test",
    fetchImpl: async () => new Response(JSON.stringify({
      code: "1",
      data: {
        totalSize: 1,
        dataList: [{
          id: "30538",
          lastname: "张三敏感姓名",
          mobile: "13800001111",
          certificatenum: "440300199001011234",
          status: "1",
          accounttype: "0",
          locationid: "12",
          departmentid: "456",
        }],
      },
    }), { status: 200 }),
  });

  const record = await client.lookupIdentityByWorkcode("57999");
  assert.deepEqual(record, { oaUserId: "30538", locationId: "12", departmentId: "456" });
  const serialized = JSON.stringify(record);
  assert.doesNotMatch(serialized, /张三|13800001111|4403001990/);
});

test("createIdentityResolver：缓存并复用非敏感 defaultCampus / defaultRegion，0 次额外外部 HTTP", async () => {
  const store = createTestStore();
  let hrmCalls = 0;
  const resolver = createIdentityResolver({
    store,
    campusMap: {
      ...DEFAULT_CAMPUS_MAP,
      locationIdToCampus: { "12": "大磡" },
      departmentIdToCampus: {},
    },
    wecomClient: {
      lookupUserid: async () => ({ userid: "10086", extattrJobNumber: "10086" }),
    },
    hrmClient: {
      lookupIdentityByWorkcode: async () => {
        hrmCalls += 1;
        return { oaUserId: "30538", locationId: "12", departmentId: "99" };
      },
    },
  });

  const first = await resolver.resolve("enc-sender-001");
  assert.equal(first.oaUserId, "30538");
  assert.equal(first.defaultCampus, "大磡");
  assert.equal(first.defaultRegion, "国内");
  assert.equal(first.departmentId, "99");
  assert.equal(hrmCalls, 1);

  const second = await resolver.resolve("enc-sender-001");
  assert.deepEqual(second, first);
  assert.equal(hrmCalls, 1);

  const rows = await store.db.query("SELECT * FROM oa_identity WHERE mapping_code = ?", [identityCode("enc-sender-001")]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].default_campus, "大磡");
  assert.equal(rows[0].default_region, "国内");
  assert.equal(rows[0].department_id, "99");
});

test("sql 目录保持单一独立建表文件，oa_identity 一次性包含全部字段（无增量迁移 SQL）", async () => {
  const sqlDir = new URL("../sql/", import.meta.url);
  const files = (await readdir(sqlDir)).filter((name) => name.endsWith(".sql"));
  assert.deepEqual(files, ["schema.sql"]);
  const identityDdl = MYSQL_SCHEMA.find((stmt) => stmt.includes("oa_identity"));
  assert.match(identityDdl, /default_campus\s+VARCHAR\(16\)/);
  assert.match(identityDdl, /default_region\s+VARCHAR\(8\)/);
});

test("生产 campus-map.json 加载与真实 OA locationid 映射校验", async () => {
  const map = await loadCampusMap();
  const expected = [
    ["1", "大磡", "国内", "大磡"],
    ["2", "泗洪", "国内", ""],
    ["3", "越南B部", "越南", "越南B部"],
    ["4", "深汕", "国内", "深汕"],
    ["5", "智园", "国内", ""],
    ["7", "光明", "国内", ""],
    ["8", "越南A部", "越南", ""],
    ["9", "越南C部", "越南", "越南C部"],
  ];
  for (const [locId, campus, region, mesSite] of expected) {
    assert.deepEqual(
      resolveCampusFromHrm({ locationId: locId }, map),
      { defaultCampus: campus, defaultRegion: region },
      `locationid=${locId}`,
    );
    assert.equal(mesSiteOfCampus(campus, map), mesSite, `mesSite(${campus})`);
  }
});
