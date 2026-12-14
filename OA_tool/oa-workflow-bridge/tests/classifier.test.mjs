import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { classifyDraft, normalizeSystemPunctuation, resolveCanonicalSystemName } from "../src/classifier.mjs";
import { loadDemandTypes, loadSystems, loadTaxonomy } from "../src/config.mjs";
import { createOAWorkflowToolFactory } from "../src/tool.mjs";
import { createTestStore } from "./helpers.mjs";

const parse = (r) => JSON.parse(r.content[0].text);

test("三类默认模型：未识别出 IT 需求 / 权限申请时一律默认运维支持", async () => {
  const [systems, taxonomy] = await Promise.all([loadSystems(), loadTaxonomy()]);
  const cases = [
    "OA里的费用报销流程需要退回上一个节点",
    "ERP里这张入库单帮忙反审核一下",
    "智园电脑蓝屏无法开机",
    "我的ERP密码忘记了，麻烦重置密码",
    "邮箱账号被锁定了，请帮忙解锁",
    "大磡产线3D测试工站报工失败",
  ];
  for (const problemDescription of cases) {
    const res = classifyDraft({ problemDescription }, { systems, taxonomy });
    assert.equal(res.draft.ticketType, "运维支持", `期望运维支持: ${problemDescription}`);
  }
});

test("三类精准识别：IT 需求即使背景包含故障词也不误判为运维支持", async () => {
  const [systems, taxonomy] = await Promise.all([loadSystems(), loadTaxonomy()]);
  const cases = [
    "目前报销审批流转很慢且无法自动带出预算，希望优化流程新增字段并自动校验",
    "因为现有人手工核对经常出错，需要新增一张ERP生产日报报表并支持自动同步",
    "申请在OA新建一个外协加工审批流程",
    "ERP系统需要新增一个成品仓库和对应的库位",
  ];
  for (const problemDescription of cases) {
    const res = classifyDraft({ problemDescription, demandType: "OA流程优化", monthlyHours: 8 }, { systems, taxonomy });
    assert.equal(res.draft.ticketType, "IT需求", `期望IT需求: ${problemDescription}`);
  }
});

test("三类精准识别：IT 需求缺必填项时主动返回 8 项 NEED_DEMAND_FIELDS 追问（含显式 ticketType 与单缺场景）", async () => {
  const [systems, taxonomy, demandTypes] = await Promise.all([loadSystems(), loadTaxonomy(), loadDemandTypes()]);
  const inferred = classifyDraft(
    { problemDescription: "OA报销流程希望新增一个成本中心字段" },
    { systems, taxonomy, demandTypes },
  );
  assert.equal(inferred.draft.ticketType, "IT需求");
  assert.equal(inferred.clarification?.code, "NEED_DEMAND_FIELDS");
  assert.ok(inferred.clarification.options.some((line) => line.includes("A. OA流程新建")));
  assert.ok(inferred.clarification.options.some((line) => line.includes("C. ERP流程新建/优化")));
  assert.ok(inferred.clarification.options.some((line) => line.includes("F. 功能优化")));
  assert.ok(inferred.clarification.options.some((line) => line.includes("G. 硬件相关需求")));
  assert.ok(inferred.clarification.options.some((line) => line.includes("H. AI应用场景评估(需要提供业务使用量、ROI分析等数据)")));
  assert.ok(inferred.clarification.options.some((line) => line.includes("多个流程需求请分多个工单提交")));

  const explicitType = classifyDraft(
    { ticketType: "IT需求", problemDescription: "想加一个新硬件需求" },
    { systems, taxonomy, demandTypes },
  );
  assert.equal(explicitType.clarification?.code, "NEED_DEMAND_FIELDS");
  assert.match(explicitType.clarification.question, /需求类型.*月节约工时/);

  const onlyMissingHours = classifyDraft(
    { ticketType: "IT需求", demandType: "硬件相关需求", problemDescription: "申请新增一台扫码枪用于产线" },
    { systems, taxonomy, demandTypes },
  );
  assert.equal(onlyMissingHours.clarification?.code, "NEED_DEMAND_FIELDS");
  assert.match(onlyMissingHours.clarification.question, /月节约工时/);
  assert.deepEqual(onlyMissingHours.clarification.options, []);
});

test("三类精准识别：权限申请（新账号/权限增减/审批人变更），与密码重置/解锁严格区分", async () => {
  const [systems, taxonomy] = await Promise.all([loadSystems(), loadTaxonomy()]);
  const permCases = [
    "帮新入职同事开通OA账号和审批权限",
    "需要开通ERP采购订单导出权限",
    "请帮忙开通文件管理系统权限，允许读写研发共享文件夹",
    "请在报销审批节点增加审批人",
    "智园研发同事需要开通外网访问权限",
  ];
  for (const problemDescription of permCases) {
    const res = classifyDraft({ problemDescription }, { systems, taxonomy });
    assert.equal(res.draft.ticketType, "权限申请", `期望权限申请: ${problemDescription}`);
  }
});

test("系统边界消歧 1：企微工作台入口操作 OA 业务本体归 OA系统，企微本体故障归企业微信", async () => {
  const [systems, taxonomy] = await Promise.all([loadSystems(), loadTaxonomy()]);
  const oaInWecom = classifyDraft({ problemDescription: "企业微信工作台里找不到补卡流程和报销套打" }, { systems, taxonomy });
  assert.equal(oaInWecom.draft.systemName, "OA系统");

  const wecomCore = classifyDraft({ problemDescription: "新同事企业微信登不上，提示需要重新邀请实名认证" }, { systems, taxonomy });
  assert.equal(wecomCore.draft.systemName, "企业微信");
});

test("系统边界消歧 2：终端客户端安装/打不开归电脑运维，账号密码权限归业务系统", async () => {
  const [systems, taxonomy] = await Promise.all([loadSystems(), loadTaxonomy()]);
  const install = classifyDraft(
    { problemDescription: "智园同事电脑需要重新安装金蝶ERP客户端，桌面图标误删了" },
    { systems, taxonomy },
  );
  assert.equal(install.draft.systemName, "电脑/打印机/网络问题（智园）");

  const account = classifyDraft(
    { problemDescription: "智园同事ERP账号密码忘记，麻烦重置一下" },
    { systems, taxonomy },
  );
  assert.equal(account.draft.systemName, "ERP（金蝶）系统");
});

test("系统边界消歧 3：产线测试/过站归 MES，办公电脑/弱电监控归电脑运维", async () => {
  const [systems, taxonomy] = await Promise.all([loadSystems(), loadTaxonomy()]);
  const mes = classifyDraft(
    { problemDescription: "大磡产线3D干涉仪扫码过站失败，AdtekTools报错" },
    { systems, taxonomy },
  );
  assert.equal(mes.draft.systemName, "MES系统（大磡）");

  const infra = classifyDraft(
    { problemDescription: "深汕车间门口监控摄像头无画面，考勤机也连不上网" },
    { systems, taxonomy },
  );
  assert.equal(infra.draft.systemName, "电脑/打印机/网络问题（深汕）");
});

test("系统边界消歧 4：单据编号前缀高置信度命中 ERP / OA，邮箱+文件系统合并归邮箱", async () => {
  const [systems, taxonomy] = await Promise.all([loadSystems(), loadTaxonomy()]);
  const erpPrefix = classifyDraft({ problemDescription: "单号 CGDD2026110012 麻烦协助反审核" }, { systems, taxonomy });
  assert.equal(erpPrefix.draft.systemName, "ERP（金蝶）系统");

  const oaPrefix = classifyDraft({ problemDescription: "报销单 FYBX-20261108-0023 请退回修改" }, { systems, taxonomy });
  assert.equal(oaPrefix.draft.systemName, "OA系统");

  const mailAndFile = classifyDraft(
    { problemDescription: "帮智园新员工同时开通企业邮箱和文件管理系统账号" },
    { systems, taxonomy },
  );
  assert.equal(mailAndFile.draft.ticketType, "权限申请");
  assert.equal(mailAndFile.draft.systemName, "邮箱系统（国内）");
});

test("越南语与错别字容错：越语自动判越南大区，带画像直接落分部，宿迁自动映射泗洪", async () => {
  const [systems, taxonomy] = await Promise.all([loadSystems(), loadTaxonomy()]);
  const vnPcNoCampus = classifyDraft({ problemDescription: "Máy tính bị treo không mở được file" }, { systems, taxonomy });
  assert.equal(vnPcNoCampus.clarification?.code, "NEED_LOCATION");
  assert.match(vnPcNoCampus.clarification.question, /越南哪个部/);
  assert.ok(vnPcNoCampus.clarification.options.some((opt) => opt.includes("越南A部")));
  assert.ok(vnPcNoCampus.clarification.options.some((opt) => opt.includes("越南B部")));
  assert.ok(vnPcNoCampus.clarification.options.some((opt) => opt.includes("越南C部")));
  assert.ok(vnPcNoCampus.clarification.options.some((opt) => opt.includes("越南D部")));

  const vnPcWithProfile = classifyDraft(
    { problemDescription: "Máy tính bị treo không mở được file" },
    { systems, taxonomy, userProfile: { defaultCampus: "越南B部", defaultRegion: "越南" } },
  );
  assert.equal(vnPcWithProfile.clarification, null);
  assert.equal(vnPcWithProfile.draft.systemName, "电脑/打印机/网络问题（越南B部）");
  assert.equal(vnPcWithProfile.draft.location, "越南B部");

  const suqian = classifyDraft({ problemDescription: "宿迁厂区点脑开机司机，打不了印" }, { systems, taxonomy });
  assert.equal(suqian.draft.systemName, "电脑/打印机/网络问题（泗洪）");
  assert.equal(suqian.draft.location, "泗洪");
});

test("HRM 默认园区画像：正文没写园区时自动补全并标注 profile，正文明确写了其他园区时覆盖默认", async () => {
  const [systems, taxonomy] = await Promise.all([loadSystems(), loadTaxonomy()]);
  const fromProfile = classifyDraft(
    { problemDescription: "电脑蓝屏无法开机" },
    { systems, taxonomy, userProfile: { defaultCampus: "大磡", defaultRegion: "国内" } },
  );
  assert.equal(fromProfile.clarification, null);
  assert.equal(fromProfile.draft.systemName, "电脑/打印机/网络问题（大磡）");
  assert.equal(fromProfile.draft.location, "大磡");
  assert.equal(fromProfile.draft.locationSource, "profile");

  const overrideByText = classifyDraft(
    { problemDescription: "深汕园区打印机卡纸了" },
    { systems, taxonomy, userProfile: { defaultCampus: "大磡", defaultRegion: "国内" } },
  );
  assert.equal(overrideByText.draft.systemName, "电脑/打印机/网络问题（深汕）");
  assert.equal(overrideByText.draft.location, "深汕");
  assert.equal(overrideByText.draft.locationSource, "text");

  const noProfileNoText = classifyDraft(
    { problemDescription: "电脑蓝屏无法开机" },
    { systems, taxonomy, userProfile: null },
  );
  assert.equal(noProfileNoText.clarification?.code, "NEED_LOCATION");
  assert.ok(noProfileNoText.clarification.options.some((opt) => opt.includes("智园")));
});

test("高歧义零命中短句：裸「忘记密码」「开通权限」反问具体系统，不静默掉进其他", async () => {
  const [systems, taxonomy] = await Promise.all([loadSystems(), loadTaxonomy()]);
  const barePwd = classifyDraft({ problemDescription: "忘记密码了，麻烦帮忙重置一下" }, { systems, taxonomy });
  assert.equal(barePwd.clarification?.code, "NEED_SYSTEM_CLARIFICATION");

  const barePerm = classifyDraft({ problemDescription: "麻烦帮我开通一下权限" }, { systems, taxonomy });
  assert.equal(barePerm.clarification?.code, "NEED_SYSTEM_CLARIFICATION");
});

test("确认卡一句纠偏：模型显式传入精确系统时尊重模型选择", async () => {
  const [systems, taxonomy] = await Promise.all([loadSystems(), loadTaxonomy()]);
  const corrected = classifyDraft(
    { ticketType: "权限申请", systemName: "OA系统", problemDescription: "改OA权限申请：需要查看部门表单" },
    { systems, taxonomy },
  );
  assert.equal(corrected.clarification, null);
  assert.equal(corrected.draft.ticketType, "权限申请");
  assert.equal(corrected.draft.systemName, "OA系统");
});

test("越南分部、半角括号、workbuddy 与 AI 场景评估兼容：分拆后直接命中 A/B/C/D 部，未分拆 mock 仍平滑回退", async () => {
  const [systems, taxonomy] = await Promise.all([loadSystems(), loadTaxonomy()]);
  assert.equal(normalizeSystemPunctuation("文件管理系统(国内）"), "文件管理系统（国内）");
  assert.equal(resolveCanonicalSystemName("文件管理系统(国内）", systems), "文件管理系统（国内）");

  const legacySystems = {
    options: new Map([["电脑/打印机/网络问题（越南）", 13]]),
  };
  assert.equal(resolveCanonicalSystemName("电脑/打印机/网络问题（越南B部）", legacySystems), "电脑/打印机/网络问题（越南）");

  const vnA = classifyDraft({ problemDescription: "越南一厂电脑无法开机" }, { systems, taxonomy });
  assert.equal(vnA.draft.systemName, "电脑/打印机/网络问题（越南A部）");
  assert.equal(vnA.draft.location, "越南A部");

  const vnB = classifyDraft({ problemDescription: "越南二厂电脑无法开机" }, { systems, taxonomy });
  assert.equal(vnB.draft.systemName, "电脑/打印机/网络问题（越南B部）");
  assert.equal(vnB.draft.location, "越南B部");

  const vnC = classifyDraft({ problemDescription: "越南三厂打印机卡纸" }, { systems, taxonomy });
  assert.equal(vnC.draft.systemName, "电脑/打印机/网络问题（越南C部）");
  assert.equal(vnC.draft.location, "越南C部");

  const vnD = classifyDraft({ problemDescription: "越南四厂电脑蓝屏" }, { systems, taxonomy });
  assert.equal(vnD.draft.systemName, "电脑/打印机/网络问题（越南D部）");
  assert.equal(vnD.draft.location, "越南D部");

  const splitGeneric = classifyDraft({ problemDescription: "越南电脑无法开机" }, { systems, taxonomy });
  assert.equal(splitGeneric.clarification?.code, "NEED_LOCATION");
  assert.ok(splitGeneric.clarification.options.some((opt) => opt.includes("越南B部")));
  assert.ok(splitGeneric.clarification.options.some((opt) => opt.includes("越南D部")));

  // 模型偶发传入已拆分的旧系统名时，能结合地点或追问平滑处理而非报错
  const legacyModelInput = classifyDraft(
    { systemName: "电脑/打印机/网络问题（越南）", location: "越南三厂", problemDescription: "电脑蓝屏" },
    { systems, taxonomy },
  );
  assert.equal(legacyModelInput.clarification, null);
  assert.equal(legacyModelInput.draft.systemName, "电脑/打印机/网络问题（越南C部）");
  assert.equal(legacyModelInput.draft.location, "越南C部");

  // workbuddy账号开通（ID 25，周晓慧）与客户端安装/邮箱验证码消歧
  const wbOpen = classifyDraft({ problemDescription: "申请开通workbuddy账号" }, { systems, taxonomy });
  assert.equal(wbOpen.draft.ticketType, "权限申请");
  assert.equal(wbOpen.draft.systemName, "workbuddy账号开通");

  const wbInstall = classifyDraft({ problemDescription: "智园电脑workbuddy客户端打不开需要重装" }, { systems, taxonomy });
  assert.equal(wbInstall.draft.systemName, "电脑/打印机/网络问题（智园）");

  const wbCaptcha = classifyDraft({ problemDescription: "国内workbuddy登录收不到邮箱验证码" }, { systems, taxonomy });
  assert.equal(wbCaptcha.draft.systemName, "邮箱系统（国内）");

  // AI应用场景评估（ID 29，邓白石、白克勤、李金进1）与简称归一化
  const aiEval = classifyDraft(
    { problemDescription: "申请AI应用场景评估，提供月业务使用量与ROI分析", demandType: "H", monthlyHours: 20 },
    { systems, taxonomy },
  );
  assert.equal(aiEval.clarification, null);
  assert.equal(aiEval.draft.ticketType, "IT需求");
  assert.equal(aiEval.draft.systemName, "AI应用场景评估(需要提供业务使用量、ROI分析等数据)");

  const aiShort = classifyDraft(
    { ticketType: "IT需求", systemName: "AI应用场景评估", demandType: "H", monthlyHours: 10, problemDescription: "评估AI场景" },
    { systems, taxonomy },
  );
  assert.equal(aiShort.draft.systemName, "AI应用场景评估(需要提供业务使用量、ROI分析等数据)");
});

test("端到端 prepare：HRM 默认园区自动补全在确认卡直接展示园区名，不附冗余提示", async (t) => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "xa-oa-profile-card-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  await mkdir(path.join(stateDir, "media", "inbound"), { recursive: true });
  const factory = createOAWorkflowToolFactory({
    stateDir,
    stateStore: createTestStore(),
    dependencies: {
      loadConfig: async () => ({
        active: true,
        baseUrl: "https://adtekoa.com",
        workflowId: 602,
        isnextflow: "0",
        attachmentFieldName: "scfj",
        pendingTtlHours: 24,
        maxAttachmentBytes: 1024 * 1024,
        maxTotalAttachmentBytes: 2 * 1024 * 1024,
        inboxTtlMinutes: 30,
        identity: { adapter: "on" },
      }),
      identityAdapter: {
        resolve: async () => ({
          mappingCode: "map-profile-1",
          oaUserId: "30001",
          defaultCampus: "智园",
          defaultRegion: "国内",
        }),
      },
      clientFactory: () => ({ createRequest: async () => ({ requestId: "1700001" }) }),
    },
  });
  const ctx = { messageChannel: "wecom", requesterSenderId: "wecom-user-prof", sessionKey: "wecom:direct:p1", sessionId: "sess-p1" };
  const prepared = parse(await factory(ctx).execute("call-1", {
    action: "prepare",
    draft: { problemDescription: "打印机卡纸打不了印" },
  }));
  assert.equal(prepared.code, "AWAITING_CONFIRMATION");
  assert.equal(prepared.summary.ticketType, "运维支持");
  assert.equal(prepared.summary.systemName, "电脑/打印机/网络问题（智园）");
  assert.equal(prepared.summary.location, "智园");
  assert.equal(prepared.summary.locationSource, "profile");
  assert.match(prepared.replyZh, /📍 地点：智园\n/);
  assert.doesNotMatch(prepared.replyZh, /默认，不对请/);
  assert.match(prepared.replyZh, /📂 类型：运维支持/);
  assert.match(prepared.replyZh, /🖥️ 系统：电脑\/打印机\/网络问题（智园）/);
  assert.match(prepared.replyZh, /👤 处理人：郑鹏程/);
});

test("端到端 prepare：IT 需求确认卡展示需求类型与月节约工时，且字母 C 映射到 ERP流程新建/优化 (ID 5)", async (t) => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "xa-oa-demand-card-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  await mkdir(path.join(stateDir, "media", "inbound"), { recursive: true });
  let capturedPayload = null;
  const factory = createOAWorkflowToolFactory({
    stateDir,
    stateStore: createTestStore(),
    dependencies: {
      loadConfig: async () => ({
        active: true,
        baseUrl: "https://adtekoa.com",
        workflowId: 602,
        isnextflow: "0",
        attachmentFieldName: "scfj",
        pendingTtlHours: 24,
        maxAttachmentBytes: 1024 * 1024,
        maxTotalAttachmentBytes: 2 * 1024 * 1024,
        inboxTtlMinutes: 30,
        identity: { adapter: "on" },
      }),
      identityAdapter: {
        resolve: async () => ({
          mappingCode: "map-demand-1",
          oaUserId: "30002",
          defaultCampus: "智园",
          defaultRegion: "国内",
        }),
      },
      lookupRequesterProfile: async () => ({ departmentId: "714", jobTitleId: "636", locationId: "3" }),
      clientFactory: () => ({
        createRequest: async (payload) => {
          capturedPayload = payload;
          return { requestId: "1700002" };
        },
      }),
    },
  });
  const ctx = { messageChannel: "wecom", requesterSenderId: "wecom-user-demand", sessionKey: "wecom:direct:d1", sessionId: "sess-d1" };
  const prepared = parse(await factory(ctx).execute("call-1", {
    action: "prepare",
    draft: {
      ticketType: "IT需求",
      systemName: "ERP（金蝶）系统",
      demandType: "C",
      monthlyHours: 6,
      problemDescription: "希望优化ERP采购审批流程，减少重复核对",
    },
  }));
  assert.equal(prepared.code, "AWAITING_CONFIRMATION");
  assert.equal(prepared.summary.demandType, "ERP流程新建/优化");
  assert.equal(prepared.summary.monthlyHours, "6");
  assert.match(prepared.replyZh, /🏷️ 需求类型：ERP流程新建\/优化/);
  assert.match(prepared.replyZh, /⏱️ 月节约工时：6 小时/);

  const submitted = parse(await factory(ctx).execute("call-2", {
    action: "submit_confirmed",
    confirmationId: prepared.confirmationId,
  }));
  assert.equal(submitted.code, "SUBMITTED");
  assert.equal(capturedPayload.mainData.find((f) => f.fieldName === "xqlx1")?.fieldValue, "5");
  assert.equal(capturedPayload.mainData.find((f) => f.fieldName === "yjygsh")?.fieldValue, "6");
  assert.match(submitted.replyZh, /🏷️ 需求类型：ERP流程新建\/优化/);
  assert.match(submitted.replyZh, /⏱️ 月节约工时：6 小时/);
});

test("按大区过滤地点追问：国内员工 MES/桌面追问不抛出越南选项，正文显式跨区仍可覆盖", async () => {
  const [systems, taxonomy] = await Promise.all([loadSystems(), loadTaxonomy()]);

  // 1. 国内智园画像报 MES（无厂区）→ 只列国内大磡/深汕，不出现越南
  const domesticMes = classifyDraft(
    { problemDescription: "MES报工失败，麻烦看下" },
    { systems, taxonomy, userProfile: { defaultCampus: "智园", defaultRegion: "国内" } },
  );
  assert.equal(domesticMes.clarification?.code, "NEED_LOCATION");
  assert.match(domesticMes.clarification.question, /国内哪个厂区的 MES/);
  assert.deepEqual(domesticMes.clarification.options, ["- MES系统（大磡）", "- MES系统（深汕）"]);

  // 2. 国内员工正文明确提到越南 MES → 覆盖为越南大区，只列越南B部/C部（按 OA 真实选项）
  const domesticAsksVnMes = classifyDraft(
    { problemDescription: "越南MES报工失败，请排查" },
    { systems, taxonomy, userProfile: { defaultCampus: "智园", defaultRegion: "国内" } },
  );
  assert.equal(domesticAsksVnMes.clarification?.code, "NEED_LOCATION");
  assert.match(domesticAsksVnMes.clarification.question, /越南哪个部的 MES/);
  assert.deepEqual(domesticAsksVnMes.clarification.options, ["- MES系统（越南B部）", "- MES系统（越南C部）"]);

  // 3. 国内员工显式指定越南B部 → 直接落地 MES系统（越南B部）
  const domesticExplicitVnB = classifyDraft(
    { problemDescription: "越南B部MES报工失败" },
    { systems, taxonomy, userProfile: { defaultCampus: "智园", defaultRegion: "国内" } },
  );
  assert.equal(domesticExplicitVnB.clarification, null);
  assert.equal(domesticExplicitVnB.draft.systemName, "MES系统（越南B部）");

  // 4. 越南A部（无 MES 选项）员工报 MES → 只列越南B部/C部，不出现国内
  const vnAMes = classifyDraft(
    { problemDescription: "MES报工失败" },
    { systems, taxonomy, userProfile: { defaultCampus: "越南A部", defaultRegion: "越南" } },
  );
  assert.equal(vnAMes.clarification?.code, "NEED_LOCATION");
  assert.deepEqual(vnAMes.clarification.options, ["- MES系统（越南B部）", "- MES系统（越南C部）"]);

  // 5. 无画像且正文无地点报 MES → 展示全部 4 个 OA 真实 MES 厂区
  const unknownRegionMes = classifyDraft(
    { problemDescription: "MES报工失败" },
    { systems, taxonomy, userProfile: null },
  );
  assert.equal(unknownRegionMes.clarification?.code, "NEED_LOCATION");
  assert.deepEqual(unknownRegionMes.clarification.options, [
    "- MES系统（大磡）",
    "- MES系统（深汕）",
    "- MES系统（越南B部）",
    "- MES系统（越南C部）",
  ]);

  // 6. 桌面/网络：已知国内大区但未定具体园区（或越南画像替国内提单）→ 只列国内五园，不被越南画像劫持
  const domesticDesktopOnly = classifyDraft(
    { problemDescription: "国内办公室电脑蓝屏开不了机" },
    { systems, taxonomy, userProfile: { defaultCampus: "越南B部", defaultRegion: "越南" } },
  );
  assert.equal(domesticDesktopOnly.clarification?.code, "NEED_LOCATION");
  assert.match(domesticDesktopOnly.clarification.question, /国内哪个园区/);
  assert.deepEqual(domesticDesktopOnly.clarification.options, ["- 智园", "- 大磡", "- 深汕", "- 光明", "- 泗洪"]);

  // 7. 桌面/网络：国内画像写越南语 → 不被国内默认园区劫持，追问越南 A-D 部
  const domesticWritesVn = classifyDraft(
    { problemDescription: "Máy tính bị treo không mở được file" },
    { systems, taxonomy, userProfile: { defaultCampus: "大磡", defaultRegion: "国内" } },
  );
  assert.equal(domesticWritesVn.clarification?.code, "NEED_LOCATION");
  assert.match(domesticWritesVn.clarification.question, /越南哪个部/);
  assert.ok(domesticWritesVn.clarification.options.every((opt) => opt.includes("越南")));

  // 8. 仅提「看板 / 生产助理 / 培训」未提 MES → 走默认运维支持兜底，不强弹 MES 厂区追问；显式纠偏改 MES 仍生效且只列国内
  const kanbanFallback = classifyDraft(
    { problemDescription: "培训LCA生产助理将员工数据上传至看板" },
    { systems, taxonomy, userProfile: { defaultCampus: "智园", defaultRegion: "国内" } },
  );
  assert.equal(kanbanFallback.clarification, null);
  assert.equal(kanbanFallback.draft.ticketType, "运维支持");
  assert.equal(kanbanFallback.meta.systemSource, "fallback");

  const explicitFixToMes = classifyDraft(
    { problemDescription: "培训LCA生产助理将员工数据上传至看板", systemName: "MES系统" },
    { systems, taxonomy, userProfile: { defaultCampus: "智园", defaultRegion: "国内" } },
  );
  assert.equal(explicitFixToMes.clarification?.code, "NEED_LOCATION");
  assert.deepEqual(explicitFixToMes.clarification.options, ["- MES系统（大磡）", "- MES系统（深汕）"]);
});

test("车间/通用打印口语表达归电脑打印类，不误判为 MES 或账号密码问题", async () => {
  const [systems, taxonomy] = await Promise.all([loadSystems(), loadTaxonomy()]);

  const gluePrintWithProfile = classifyDraft(
    { problemDescription: "B栋四楼353ND胶水打印不了有效期，胶水过期没有音响提示！" },
    { systems, taxonomy, userProfile: { defaultCampus: "智园", defaultRegion: "国内" } },
  );
  assert.equal(gluePrintWithProfile.clarification, null);
  assert.equal(gluePrintWithProfile.draft.ticketType, "运维支持");
  assert.equal(gluePrintWithProfile.draft.systemName, "电脑/打印机/网络问题（智园）");
  assert.equal(gluePrintWithProfile.draft.location, "智园");
  assert.equal(gluePrintWithProfile.draft.locationSource, "profile");

  const phrases = [
    "大磡车间有效期打印不了",
    "大磡这台设备不能打印",
    "大磡文档打不出",
    "大磡打印失败请看下",
    "大磡打印异常",
    "大磡点击打印没反应",
  ];
  for (const problemDescription of phrases) {
    const res = classifyDraft({ problemDescription }, { systems, taxonomy });
    assert.equal(res.clarification, null, `不应触发追问: ${problemDescription}`);
    assert.equal(res.draft.ticketType, "运维支持", `期望运维支持: ${problemDescription}`);
    assert.equal(res.draft.systemName, "电脑/打印机/网络问题（大磡）", `期望大磡电脑打印类: ${problemDescription}`);
  }

  // 含 MES/产线在线打标强特征时仍保持归 MES，不被通用打印词抢走
  const mesBarcodePrint = classifyDraft(
    { problemDescription: "大磡产线在线打印条码失败" },
    { systems, taxonomy },
  );
  assert.equal(mesBarcodePrint.draft.systemName, "MES系统（大磡）");
});

test("地址默认来自人事防呆：模型偷猜带括号园区时自动剥离回退到人事园区，仅用户改地点或原文写明时才覆盖", async (t) => {
  const [systems, taxonomy] = await Promise.all([loadSystems(), loadTaxonomy()]);
  const zhiyuanProfile = { defaultCampus: "智园", defaultRegion: "国内" };
  const vnProfile = { defaultCampus: "越南B部", defaultRegion: "越南" };

  // 1. 正常新口径：模型只传系统大类 + 不传 location → 默认取人事智园
  const cleanFamily = classifyDraft(
    { ticketType: "运维支持", systemName: "电脑/打印机/网络问题", problemDescription: "打印机卡纸了" },
    { systems, taxonomy, userProfile: zhiyuanProfile },
  );
  assert.equal(cleanFamily.clarification, null);
  assert.equal(cleanFamily.draft.systemName, "电脑/打印机/网络问题（智园）");
  assert.equal(cleanFamily.draft.location, "智园");
  assert.equal(cleanFamily.draft.locationSource, "profile");

  // 2. 关键防呆：智园员工未提地点，模型擅自猜了「大磡」→ 剥离后缀强制回退智园
  const guessedDakan = classifyDraft(
    { ticketType: "运维支持", systemName: "电脑/打印机/网络问题（大磡）", problemDescription: "打印机卡纸了" },
    { systems, taxonomy, userProfile: zhiyuanProfile },
  );
  assert.equal(guessedDakan.clarification, null);
  assert.equal(guessedDakan.draft.systemName, "电脑/打印机/网络问题（智园）");
  assert.equal(guessedDakan.draft.location, "智园");
  assert.equal(guessedDakan.draft.locationSource, "profile");

  // 3. 智园员工报 MES（智园无 MES 站点），模型擅自猜「MES系统（大磡）」→ 不盲落大磡，追问国内 MES 厂区
  const guessedMes = classifyDraft(
    { ticketType: "运维支持", systemName: "MES系统（大磡）", problemDescription: "MES报工失败" },
    { systems, taxonomy, userProfile: zhiyuanProfile },
  );
  assert.equal(guessedMes.clarification?.code, "NEED_LOCATION");
  assert.deepEqual(guessedMes.clarification.options, ["- MES系统（大磡）", "- MES系统（深汕）"]);

  // 4. 越南员工报邮箱未提地区，模型擅自猜「邮箱系统（国内）」→ 回退越南邮箱
  const guessedMail = classifyDraft(
    { ticketType: "运维支持", systemName: "邮箱系统（国内）", problemDescription: "收不到外部邮件" },
    { systems, taxonomy, userProfile: vnProfile },
  );
  assert.equal(guessedMail.clarification, null);
  assert.equal(guessedMail.draft.systemName, "邮箱系统（越南）");
  assert.equal(guessedMail.draft.locationSource, "profile");

  // 5. 用户明确说「改大磡」→ 传 location=大磡（无论系统传大类还是残留旧括号）都覆盖人事默认
  const changedByFamily = classifyDraft(
    { ticketType: "运维支持", systemName: "电脑/打印机/网络问题", location: "大磡", problemDescription: "打印机卡纸了" },
    { systems, taxonomy, userProfile: zhiyuanProfile },
  );
  assert.equal(changedByFamily.draft.systemName, "电脑/打印机/网络问题（大磡）");
  assert.equal(changedByFamily.draft.location, "大磡");
  assert.equal(changedByFamily.draft.locationSource, "explicit");

  const changedWithStaleSuffix = classifyDraft(
    { ticketType: "运维支持", systemName: "电脑/打印机/网络问题（智园）", location: "大磡", problemDescription: "打印机卡纸了" },
    { systems, taxonomy, userProfile: zhiyuanProfile },
  );
  assert.equal(changedWithStaleSuffix.draft.systemName, "电脑/打印机/网络问题（大磡）");
  assert.equal(changedWithStaleSuffix.draft.location, "大磡");
  assert.equal(changedWithStaleSuffix.draft.locationSource, "explicit");

  // 6. 智园员工首句原文写了「大磡」，即使模型误传「智园」也按原文大磡落地
  const textOverridesStaleModel = classifyDraft(
    { ticketType: "运维支持", systemName: "电脑/打印机/网络问题（智园）", problemDescription: "大磡车间打印机卡纸了" },
    { systems, taxonomy, userProfile: zhiyuanProfile },
  );
  assert.equal(textOverridesStaleModel.draft.systemName, "电脑/打印机/网络问题（大磡）");
  assert.equal(textOverridesStaleModel.draft.location, "大磡");
  assert.equal(textOverridesStaleModel.draft.locationSource, "text");

  // 7. 端到端 prepare：越南员工报邮箱改「国内」不报 INVALID_LOCATION；智园员工被模型猜大磡时确认卡显示智园（默认）；非法 location 仍拒单
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "xa-oa-loc-guard-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  await mkdir(path.join(stateDir, "media", "inbound"), { recursive: true });
  let currentProfile = zhiyuanProfile;
  const factory = createOAWorkflowToolFactory({
    stateDir,
    stateStore: createTestStore(),
    dependencies: {
      loadConfig: async () => ({
        active: true,
        baseUrl: "https://adtekoa.com",
        workflowId: 602,
        isnextflow: "0",
        attachmentFieldName: "scfj",
        pendingTtlHours: 24,
        maxAttachmentBytes: 1024 * 1024,
        maxTotalAttachmentBytes: 2 * 1024 * 1024,
        inboxTtlMinutes: 30,
        identity: { adapter: "on" },
      }),
      identityAdapter: {
        resolve: async () => ({
          mappingCode: "map-loc-guard",
          oaUserId: "30009",
          ...currentProfile,
        }),
      },
      clientFactory: () => ({ createRequest: async () => ({ requestId: "1700009" }) }),
    },
  });
  const ctx = { messageChannel: "wecom", requesterSenderId: "wecom-loc-guard", sessionKey: "wecom:direct:lg1", sessionId: "sess-lg1" };

  const guarded = parse(await factory(ctx).execute("call-1", {
    action: "prepare",
    draft: { ticketType: "运维支持", systemName: "电脑/打印机/网络问题（大磡）", problemDescription: "电脑连不上打印机" },
  }));
  assert.equal(guarded.code, "AWAITING_CONFIRMATION");
  assert.equal(guarded.summary.systemName, "电脑/打印机/网络问题（智园）");
  assert.equal(guarded.summary.location, "智园");
  assert.equal(guarded.summary.locationSource, "profile");
  assert.match(guarded.replyZh, /📍 地点：智园\n/);
  assert.doesNotMatch(guarded.replyZh, /默认，不对请/);

  const explicitOverride = parse(await factory(ctx).execute("call-2", {
    action: "prepare",
    draft: { ticketType: "运维支持", systemName: "电脑/打印机/网络问题", location: "大磡", problemDescription: "电脑连不上打印机" },
  }));
  assert.equal(explicitOverride.code, "AWAITING_CONFIRMATION");
  assert.equal(explicitOverride.summary.systemName, "电脑/打印机/网络问题（大磡）");
  assert.equal(explicitOverride.summary.location, "大磡");
  assert.match(explicitOverride.replyZh, /📍 地点：大磡\n/);

  const invalidLoc = parse(await factory(ctx).execute("call-3", {
    action: "prepare",
    draft: { ticketType: "运维支持", systemName: "电脑/打印机/网络问题", location: "深圳", problemDescription: "电脑连不上打印机" },
  }));
  assert.equal(invalidLoc.code, "INVALID_LOCATION");

  currentProfile = vnProfile;
  const mailToDomestic = parse(await factory(ctx).execute("call-4", {
    action: "prepare",
    draft: { ticketType: "运维支持", systemName: "邮箱系统", location: "国内", problemDescription: "邮箱发不出邮件" },
  }));
  assert.equal(mailToDomestic.code, "AWAITING_CONFIRMATION");
  assert.equal(mailToDomestic.summary.systemName, "邮箱系统（国内）");
  assert.equal(mailToDomestic.summary.location, null);
});

test("现网回归：B栋误抽 location=B 不错译大磡，无 MES 特征的打印/音响问题误猜 MES 时自动纠偏回电脑打印类并保留人事园区", async (t) => {
  const [systems, taxonomy] = await Promise.all([loadSystems(), loadTaxonomy()]);
  const zhiyuanProfile = { defaultCampus: "智园", defaultRegion: "国内" };
  const text = "B栋四楼353ND胶水打印不了有效期，胶水过期没有音响提示！";

  // 1. 复现现网精确入参：模型传 systemName="MES系统" + location="B" → 纠偏为 电脑/打印机/网络问题（智园）+ 智园(profile)
  const exactProdBug = classifyDraft(
    { ticketType: "运维支持", systemName: "MES系统", location: "B", problemDescription: text },
    { systems, taxonomy, userProfile: zhiyuanProfile },
  );
  assert.equal(exactProdBug.clarification, null);
  assert.equal(exactProdBug.draft.systemName, "电脑/打印机/网络问题（智园）");
  assert.equal(exactProdBug.draft.location, "智园");
  assert.equal(exactProdBug.draft.locationSource, "profile");
  assert.equal(exactProdBug.meta.systemSource, "classifier:mes_guard");

  // 2. 模型传带括号 MES系统（大磡）或楼栋字符串（B栋 / B栋四楼 / B 栋 / 四楼）同样回退电脑打印类 + 智园(profile)
  for (const loc of ["B", "B栋", "B栋四楼", "B 栋", "四楼"]) {
    const res = classifyDraft(
      { ticketType: "运维支持", systemName: "MES系统（大磡）", location: loc, problemDescription: text },
      { systems, taxonomy, userProfile: zhiyuanProfile },
    );
    assert.equal(res.clarification, null, `location=${loc} 不应追问`);
    assert.equal(res.draft.systemName, "电脑/打印机/网络问题（智园）", `location=${loc} 应归电脑打印(智园)`);
    assert.equal(res.draft.location, "智园");
    assert.equal(res.draft.locationSource, "profile");
  }

  // 3. 仅提音响提示（无「打印不了」）同样归电脑打印类，不被误猜成 MES
  const speakerOnly = classifyDraft(
    { ticketType: "运维支持", systemName: "MES系统", location: "B", problemDescription: "B栋四楼353ND胶水过期没有音响提示！" },
    { systems, taxonomy, userProfile: zhiyuanProfile },
  );
  assert.equal(speakerOnly.clarification, null);
  assert.equal(speakerOnly.draft.systemName, "电脑/打印机/网络问题（智园）");
  assert.equal(speakerOnly.draft.location, "智园");
  assert.equal(speakerOnly.draft.locationSource, "profile");

  // 4. 真正含 MES 特征的 B栋工单：忽略 B→大磡，但保留 MES 系统并按国内追问 MES 厂区
  const realMesInB = classifyDraft(
    { ticketType: "运维支持", systemName: "MES系统", location: "B", problemDescription: "B栋四楼产线3D扫码过站MES报工失败" },
    { systems, taxonomy, userProfile: zhiyuanProfile },
  );
  assert.equal(realMesInB.clarification?.code, "NEED_LOCATION");
  assert.deepEqual(realMesInB.clarification.options, ["- MES系统（大磡）", "- MES系统（深汕）"]);

  // 5. 邮箱/文件系统缺大区时不再用与 A–F 冲突的 A./B. 字母菜单
  const mailNoProfile = classifyDraft(
    { ticketType: "运维支持", systemName: "邮箱系统", problemDescription: "收不到外部邮件" },
    { systems, taxonomy, userProfile: null },
  );
  assert.equal(mailNoProfile.clarification?.code, "NEED_LOCATION");
  assert.doesNotMatch(mailNoProfile.clarification.question, /回字母/);
  assert.deepEqual(mailNoProfile.clarification.options, ["- 邮箱系统（国内）", "- 邮箱系统（越南）"]);

  // 6. 端到端 prepare：首次误传 MES + location=B 自动纠偏；用户明确「改大磡」或「改MES(forceSystem=true)」均正常生效
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "xa-oa-prod-regress-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  await mkdir(path.join(stateDir, "media", "inbound"), { recursive: true });
  const factory = createOAWorkflowToolFactory({
    stateDir,
    stateStore: createTestStore(),
    dependencies: {
      loadConfig: async () => ({
        active: true,
        baseUrl: "https://adtekoa.com",
        workflowId: 602,
        isnextflow: "0",
        attachmentFieldName: "scfj",
        pendingTtlHours: 24,
        maxAttachmentBytes: 1024 * 1024,
        maxTotalAttachmentBytes: 2 * 1024 * 1024,
        inboxTtlMinutes: 30,
        identity: { adapter: "on" },
      }),
      identityAdapter: {
        resolve: async () => ({
          mappingCode: "map-prod-regress",
          oaUserId: "30538",
          defaultCampus: "智园",
          defaultRegion: "国内",
        }),
      },
      clientFactory: () => ({ createRequest: async () => ({ requestId: "1700010" }) }),
    },
  });
  const ctx = { messageChannel: "wecom", requesterSenderId: "wecom-prod-regress", sessionKey: "wecom:direct:pr1", sessionId: "sess-pr1" };

  const first = parse(await factory(ctx).execute("call-1", {
    action: "prepare",
    draft: { ticketType: "运维支持", systemName: "MES系统", location: "B", problemDescription: text },
  }));
  assert.equal(first.code, "AWAITING_CONFIRMATION");
  assert.equal(first.summary.systemName, "电脑/打印机/网络问题（智园）");
  assert.equal(first.summary.location, "智园");
  assert.equal(first.summary.locationSource, "profile");
  assert.equal(first.summary.handlerNames, "郑鹏程");
  assert.match(first.replyZh, /📍 地点：智园\n/);
  assert.doesNotMatch(first.replyZh, /默认，不对请/);

  const changeCampus = parse(await factory(ctx).execute("call-2", {
    action: "prepare",
    draft: { ticketType: "运维支持", systemName: "电脑/打印机/网络问题", location: "大磡", problemDescription: text },
  }));
  assert.equal(changeCampus.code, "AWAITING_CONFIRMATION");
  assert.equal(changeCampus.summary.systemName, "电脑/打印机/网络问题（大磡）");
  assert.equal(changeCampus.summary.location, "大磡");
  assert.equal(changeCampus.summary.locationSource, "explicit");

  const forceMes = parse(await factory(ctx).execute("call-3", {
    action: "prepare",
    forceSystem: true,
    draft: { ticketType: "运维支持", systemName: "MES系统", problemDescription: text },
  }));
  assert.equal(forceMes.code, "NEED_LOCATION");
  assert.match(forceMes.replyZh, /MES系统（大磡）/);
  assert.match(forceMes.replyZh, /MES系统（深汕）/);
});
