import { DEFAULT_CAMPUS_MAP, mesSiteOfCampus, regionOfCampus, sanitizeCampus, sanitizeRegion } from "./identity/campus-map.mjs";
import { DEFAULT_DEMAND_TYPES, locationFromInput } from "./mapping.mjs";

const VIETNAMESE_CHAR_RE = /[ăâđêôơưàáảãạằắẳẵặầấẩẫậèéẻẽẹềếểễệìíỉĩịòóỏõọồốổỗộờớởỡợùúủũụừứửữựỳýỷỹỵ]/i;

const compiledCache = new WeakMap();

function compileRegex(pattern) {
  return new RegExp(pattern, "i");
}

function getCompiled(taxonomy) {
  if (!taxonomy || typeof taxonomy !== "object") return null;
  const cached = compiledCache.get(taxonomy);
  if (cached) return cached;
  const compiled = {
    demand: (taxonomy.typeRules?.demandPatterns || []).map(compileRegex),
    demandExclude: (taxonomy.typeRules?.demandExcludePatterns || []).map(compileRegex),
    permission: (taxonomy.typeRules?.permissionPatterns || []).map(compileRegex),
    permissionExclude: (taxonomy.typeRules?.permissionExcludePatterns || []).map(compileRegex),
    prefixes: Object.entries(taxonomy.documentPrefixes || {}).map(([sys, pat]) => [sys, compileRegex(pat)]),
    domains: Object.entries(taxonomy.systemDomains || {}).map(([sys, pats]) => [sys, pats.map(compileRegex)]),
    disambiguation: {
      clientDesktop: taxonomy.disambiguation?.clientDesktopActionPattern ? compileRegex(taxonomy.disambiguation.clientDesktopActionPattern) : null,
      backendAccount: taxonomy.disambiguation?.backendAccountPattern ? compileRegex(taxonomy.disambiguation.backendAccountPattern) : null,
      wecomCore: taxonomy.disambiguation?.wecomCorePattern ? compileRegex(taxonomy.disambiguation.wecomCorePattern) : null,
      mesStrong: taxonomy.disambiguation?.mesProductionStrongPattern ? compileRegex(taxonomy.disambiguation.mesProductionStrongPattern) : null,
      desktopInfra: taxonomy.disambiguation?.desktopInfraStrongPattern ? compileRegex(taxonomy.disambiguation.desktopInfraStrongPattern) : null,
    },
    locations: Object.entries(taxonomy.locationTextPatterns || {}).map(([loc, pat]) => [loc, compileRegex(pat)]),
    ambiguity: Object.entries(taxonomy.ambiguityTemplates || {}).map(([key, tpl]) => ({
      key,
      regex: compileRegex(tpl.pattern),
      question: tpl.question,
      options: tpl.options,
    })),
    aliases: taxonomy.systemAliases || {},
  };
  compiledCache.set(taxonomy, compiled);
  return compiled;
}

/** 括号全半角归一化，便于对齐 OA 偶发的半角左括号（如 `文件管理系统(国内）`）。 */
export function normalizeSystemPunctuation(name) {
  return String(name ?? "").trim().replace(/\(/g, "（").replace(/\)/g, "）");
}

/** 将系统名或别称映射到 systems.options 中实际存在的精确键名（找不到则返回归一化后的原串）。 */
export function resolveCanonicalSystemName(input, systems, aliases = {}) {
  const raw = String(input ?? "").trim();
  if (!raw) return "";
  if (systems?.options?.has(raw)) return raw;
  const aliased = aliases[raw] || aliases[raw.toLowerCase()] || raw;
  if (systems?.options?.has(aliased)) return aliased;

  const fullWidth = normalizeSystemPunctuation(aliased);
  if (systems?.options?.has(fullWidth)) return fullWidth;
  if (systems?.options) {
    for (const key of systems.options.keys()) {
      if (normalizeSystemPunctuation(key) === fullWidth) return key;
    }
  }
  // 越南桌面分部平滑兼容：如果 systems.json 尚未拆出 A/B/C/D，自动回退到「电脑/打印机/网络问题（越南）」
  if (/^电脑\/打印机\/网络问题（越南[A-D]部）$/.test(fullWidth) && systems?.options?.has("电脑/打印机/网络问题（越南）")) {
    return "电脑/打印机/网络问题（越南）";
  }
  return aliased;
}

function matchesAny(text, regexes) {
  return regexes.some((rx) => rx.test(text));
}

/** 从文本中提取唯一明确的园区 / 大区线索。存在多园区冲突时返回空串，避免误判。 */
export function extractLocationFromText(text, compiled) {
  const body = String(text ?? "").trim();
  if (!body || !compiled) return { campus: "", region: "" };

  const domesticHits = [];
  const vietnamSubHits = [];
  let hasGenericVietnam = false;

  for (const [loc, rx] of compiled.locations) {
    if (!rx.test(body)) continue;
    if (loc === "越南") {
      hasGenericVietnam = true;
    } else if (loc.startsWith("越南")) {
      vietnamSubHits.push(loc);
    } else {
      domesticHits.push(loc);
    }
  }

  const hasVietnam = hasGenericVietnam || vietnamSubHits.length > 0;
  if (domesticHits.length > 0 && hasVietnam) return { campus: "", region: "" };
  if (domesticHits.length === 1) return { campus: domesticHits[0], region: "国内" };
  if (domesticHits.length > 1) return { campus: "", region: "国内" };
  if (vietnamSubHits.length === 1) return { campus: vietnamSubHits[0], region: "越南" };
  if (vietnamSubHits.length > 1 || hasGenericVietnam) return { campus: "越南", region: "越南" };

  if (VIETNAMESE_CHAR_RE.test(body)) return { campus: "", region: "越南" };
  if (/国内/.test(body)) return { campus: "", region: "国内" };
  return { campus: "", region: "" };
}

/** 按「默认运维支持，仅识别 IT 需求 / 权限申请」原则推断类型。 */
export function inferTicketType(text, compiled) {
  const body = String(text ?? "").trim();
  if (!body || !compiled) return { ticketType: "运维支持", confidence: "default" };

  const hitDemand = matchesAny(body, compiled.demand) && !matchesAny(body, compiled.demandExclude);
  const hitPermission = matchesAny(body, compiled.permission) && !matchesAny(body, compiled.permissionExclude);

  if (hitDemand && !hitPermission) return { ticketType: "IT需求", confidence: "high" };
  if (hitPermission && !hitDemand) return { ticketType: "权限申请", confidence: "high" };
  if (hitDemand && hitPermission) {
    // 同时出现时：偏向改系统/流程/报表本身归 IT需求；偏向给特定人开权限归权限申请
    if (/(新增.{0,10}(功能|字段|列|报表|看板|模板|流程|仓库|库位|部门|防呆|卡控|校验)|开发.{0,8}功能|流程新建|流程优化|二次开发|插件开发|系统集成|集成对接|自动同步|自动推送)/.test(body)) {
      return { ticketType: "IT需求", confidence: "high" };
    }
    return { ticketType: "权限申请", confidence: "medium" };
  }
  return { ticketType: "运维支持", confidence: "default" };
}

/** 识别系统大类（不含地点后缀）并执行泛用消歧规则。 */
export function inferSystemFamily(text, compiled) {
  const body = String(text ?? "").trim();
  if (!body || !compiled) return { family: "", candidates: [], source: "none" };

  // 1. 单据编号前缀属于高确定性结构特征
  const prefixHits = [];
  for (const [sys, rx] of compiled.prefixes) {
    if (rx.test(body)) prefixHits.push(sys);
  }
  if (prefixHits.length === 1) {
    return { family: prefixHits[0], candidates: prefixHits, source: "prefix" };
  }

  // 2. 领域特征簇匹配
  const domainHits = [];
  for (const [sys, regexes] of compiled.domains) {
    if (matchesAny(body, regexes)) domainHits.push(sys);
  }

  const hits = new Set([...prefixHits, ...domainHits]);
  if (hits.size === 0) return { family: "", candidates: [], source: "none" };

  const d = compiled.disambiguation;
  const isClientDesktop = Boolean(d.clientDesktop?.test(body));
  const isBackendAccount = Boolean(d.backendAccount?.test(body));

  // 消歧 A：WorkBuddy 安装问题归桌面，验证码问题归邮箱，其余归 workbuddy账号开通
  if (hits.has("workbuddy账号开通")) {
    if (hits.has("邮箱系统") && /验证码|收不到/.test(body)) {
      return { family: "邮箱系统", candidates: [...hits], source: "disambiguated" };
    }
    if (isClientDesktop && !/(开通|申请账号|账号开通|积分)/.test(body)) {
      return { family: "电脑/打印机/网络问题", candidates: [...hits], source: "disambiguated" };
    }
    return { family: "workbuddy账号开通", candidates: [...hits], source: "domain" };
  }

  // 消歧 B：AI应用场景评估 / 法大大 / 北森 / 开发支持属于强专有系统
  for (const dedicated of [
    "AI应用场景评估(需要提供业务使用量、ROI分析等数据)",
    "OA开发支持",
    "ERP开发支持",
    "法大大电子签平台",
    "北森招聘系统",
  ]) {
    if (hits.has(dedicated)) {
      return { family: dedicated, candidates: [...hits], source: "dedicated" };
    }
  }

  // 消歧 C：仅命中一个大类，检查「终端安装/客户端打不开」是否应归桌面运维
  if (hits.size === 1) {
    const only = [...hits][0];
    if (["邮箱系统", "ERP（金蝶）系统", "企业微信", "文件管理系统"].includes(only) && isClientDesktop && !isBackendAccount) {
      return { family: "电脑/打印机/网络问题", candidates: [only, "电脑/打印机/网络问题"], source: "client_desktop" };
    }
    return { family: only, candidates: [only], source: "domain" };
  }

  // 消歧 D：企业微信入口 vs OA 业务本体
  if (hits.has("企业微信") && hits.has("OA系统")) {
    if (d.wecomCore?.test(body) && !/(套打|报销|请假|离职|转正|补卡|加班|绩效|资产|审批|流程)/.test(body)) {
      return { family: "企业微信", candidates: [...hits], source: "disambiguated" };
    }
    return { family: "OA系统", candidates: [...hits], source: "disambiguated" };
  }

  // 消歧 E：MES 生产域 vs 电脑/打印机/网络问题
  if (hits.has("MES系统") && hits.has("电脑/打印机/网络问题")) {
    if (d.mesStrong?.test(body) && !d.desktopInfra?.test(body)) {
      return { family: "MES系统", candidates: [...hits], source: "disambiguated" };
    }
    if (d.desktopInfra?.test(body) && !/(3D|插回损|ILRL|IRIL|端检|EFC|POL|报工|过站|跳站|放行|Adtek\s?Tools?|Orbit)/.test(body)) {
      return { family: "电脑/打印机/网络问题", candidates: [...hits], source: "disambiguated" };
    }
    return { family: "MES系统", candidates: [...hits], source: "disambiguated" };
  }

  // 消歧 F：邮箱 + 文件系统（国内同归郑鹏程、越南同归吴宇文，不拦截）
  if (hits.size === 2 && hits.has("邮箱系统") && hits.has("文件管理系统")) {
    return { family: "邮箱系统", candidates: [...hits], source: "disambiguated" };
  }

  // 消歧 G：OA + ERP 跨系统联动，按主责端归口
  if (hits.has("OA系统") && hits.has("ERP（金蝶）系统")) {
    if (/(套打|OA系统|OA流程|OA审批|资产验收|退回|驳回|撤回|费用报销)/.test(body) && !/(反审核|负库存|过账|BOM|物料清单|价目表|收款单|入库单|出库单)/.test(body)) {
      return { family: "OA系统", candidates: [...hits], source: "disambiguated" };
    }
    return { family: "ERP（金蝶）系统", candidates: [...hits], source: "disambiguated" };
  }

  // 消歧 H：客户端软件装机/打不开命中桌面 + 某业务系统
  if (hits.has("电脑/打印机/网络问题") && isClientDesktop && !isBackendAccount) {
    return { family: "电脑/打印机/网络问题", candidates: [...hits], source: "disambiguated" };
  }

  // 消歧 I：桌面 + 企业微信/邮箱/OA，优先看是否明显是终端环境故障
  if (hits.has("电脑/打印机/网络问题") && /(电脑|笔记本|卡顿|死机|蓝屏|黑屏|开机|网线|WiFi|病毒|杀毒|打印机|扫描|监控|门禁|考勤机|堡垒机|服务器|VPN)/.test(body)) {
    return { family: "电脑/打印机/网络问题", candidates: [...hits], source: "disambiguated" };
  }

  // 其余多命中：按业务本体优先顺序取主系统
  for (const preferred of ["MES系统", "ERP（金蝶）系统", "OA系统", "企业微信", "邮箱系统", "文件管理系统", "电脑/打印机/网络问题"]) {
    if (hits.has(preferred)) {
      return { family: preferred, candidates: [...hits], source: "priority" };
    }
  }
  return { family: "", candidates: [...hits], source: "ambiguous" };
}

const DOMESTIC_DESKTOP_LABELS = ["智园", "大磡", "深汕", "光明", "泗洪"];

const VIETNAM_DESKTOP_SITES = [
  ["电脑/打印机/网络问题（越南A部）", "越南A部（一厂）"],
  ["电脑/打印机/网络问题（越南B部）", "越南B部（二厂）"],
  ["电脑/打印机/网络问题（越南C部）", "越南C部（三厂）"],
  ["电脑/打印机/网络问题（越南D部）", "越南D部（四厂）"],
];

const DOMESTIC_MES_SITES = [
  "MES系统（大磡）",
  "MES系统（深汕）",
];

function vietnamDesktopOptions(systems) {
  return VIETNAM_DESKTOP_SITES
    .filter(([systemName]) => systems?.options?.has(systemName))
    .map(([, label]) => `- ${label}`);
}

function desktopLocationPrompt(systems, region = "") {
  if (region === "国内") {
    return {
      question: "请问故障在国内哪个园区？直接回复园区名即可：",
      options: DOMESTIC_DESKTOP_LABELS.map((label) => `- ${label}`),
    };
  }
  const vnOpts = vietnamDesktopOptions(systems);
  if (vnOpts.length > 0) {
    return {
      question: "请问故障在哪个园区或厂区？直接回复园区名即可：",
      options: [
        `- 国内：${DOMESTIC_DESKTOP_LABELS.join(" / ")}`,
        `- 越南：${vnOpts.map((line) => line.replace(/^-\s*/, "")).join(" / ")}`,
      ],
    };
  }
  return {
    question: "请问故障在哪个园区？回字母即可：",
    options: ["A. 智园", "B. 大磡", "C. 深汕", "D. 越南", "E. 光明", "F. 泗洪"],
  };
}

function vietnamMesSites(systems) {
  const sites = [];
  if (systems?.options?.has("MES系统（越南A部）")) sites.push("MES系统（越南A部）");
  sites.push("MES系统（越南B部）", "MES系统（越南C部）");
  if (systems?.options?.has("MES系统（越南D部）")) sites.push("MES系统（越南D部）");
  return sites;
}

function mesSiteOptions(region, systems) {
  if (region === "越南") {
    return vietnamMesSites(systems).map((name) => `- ${name}`);
  }
  if (region === "国内") {
    return DOMESTIC_MES_SITES.map((name) => `- ${name}`);
  }
  return [...DOMESTIC_MES_SITES, ...vietnamMesSites(systems)].map((name) => `- ${name}`);
}

/**
 * 将带地点的系统大类（桌面 / 邮箱 / 文件系统 / MES）结合「显式地点 > 正文地点 > HRM 默认画像」落地到精确系统名。
 * 无法唯一落地时返回 `clarification`（由上游原样追问，不掉入「其他」）。
 */
function resolveLocatedFamily({ family, explicitLocation, explicitRegion: rawExplicitRegion = "", textLoc, userProfile, systems, campusMap }) {
  const profileCampus = sanitizeCampus(userProfile?.defaultCampus);
  const profileRegion = sanitizeRegion(userProfile?.defaultRegion) || regionOfCampus(profileCampus, campusMap);

  const explicitRegion = (explicitLocation ? regionOfCampus(explicitLocation, campusMap) : "") || sanitizeRegion(rawExplicitRegion);
  const chosenRegion = explicitRegion || textLoc.region || profileRegion;
  const profileCampusMatchesRegion = !profileCampus
    || !chosenRegion
    || (profileRegion || regionOfCampus(profileCampus, campusMap)) === chosenRegion;
  const chosenCampus = explicitLocation || textLoc.campus || (profileCampusMatchesRegion ? profileCampus : "");
  const locationSource = (explicitLocation || explicitRegion)
    ? "explicit"
    : ((textLoc.campus || textLoc.region) ? "text" : ((chosenCampus || profileRegion) ? "profile" : ""));

  if (family === "电脑/打印机/网络问题") {
    const vnOpts = vietnamDesktopOptions(systems);
    const hasSplitVietnam = vnOpts.length > 0;
    if (chosenCampus) {
      if (chosenCampus === "越南" && hasSplitVietnam) {
        return {
          clarification: {
            code: "NEED_LOCATION",
            question: "请问故障在越南哪个部/厂区？直接回复部别即可：",
            options: vnOpts,
          },
        };
      }
      const candidate = resolveCanonicalSystemName(`电脑/打印机/网络问题（${chosenCampus}）`, systems);
      if (systems?.options?.has(candidate)) {
        return { systemName: candidate, location: chosenCampus, locationSource };
      }
    }
    if (chosenRegion === "越南") {
      if (!hasSplitVietnam && systems?.options?.has("电脑/打印机/网络问题（越南）")) {
        return {
          systemName: "电脑/打印机/网络问题（越南）",
          location: "越南",
          locationSource: textLoc.region ? "text" : (profileRegion ? "profile" : ""),
        };
      }
      if (hasSplitVietnam) {
        return {
          clarification: {
            code: "NEED_LOCATION",
            question: "请问故障在越南哪个部/厂区？直接回复部别即可：",
            options: vnOpts,
          },
        };
      }
    }
    const prompt = desktopLocationPrompt(systems, chosenRegion);
    return {
      clarification: {
        code: "NEED_LOCATION",
        question: prompt.question,
        options: prompt.options,
      },
    };
  }

  if (family === "邮箱系统" || family === "文件管理系统") {
    if (chosenRegion === "国内" || chosenRegion === "越南") {
      const candidate = resolveCanonicalSystemName(`${family}（${chosenRegion}）`, systems);
      if (systems?.options?.has(candidate)) {
        return { systemName: candidate, location: "", locationSource };
      }
    }
    return {
      clarification: {
        code: "NEED_LOCATION",
        question: `请问是国内还是越南的${family}？直接回复「国内」或「越南」即可：`,
        options: [`- ${family}（国内）`, `- ${family}（越南）`],
      },
    };
  }

  if (family === "MES系统") {
    const site = mesSiteOfCampus(chosenCampus, campusMap);
    if (site) {
      const candidate = resolveCanonicalSystemName(`MES系统（${site}）`, systems);
      if (systems?.options?.has(candidate)) {
        return { systemName: candidate, location: "", locationSource };
      }
    }
    const question = chosenRegion === "越南"
      ? "请问是越南哪个部的 MES？直接回复厂区即可："
      : (chosenRegion === "国内"
        ? "请问是国内哪个厂区的 MES？直接回复厂区即可："
        : "请问是哪个厂区的 MES？直接回复厂区即可：");
    return {
      clarification: {
        code: "NEED_LOCATION",
        question,
        options: mesSiteOptions(chosenRegion, systems),
      },
    };
  }

  return { systemName: family, location: "", locationSource: "" };
}

const LOCATION_FAMILY_NAMES = new Set(["电脑/打印机/网络问题", "邮箱系统", "文件管理系统", "MES系统"]);

function splitLocatedSystem(systemName) {
  const normalized = normalizeSystemPunctuation(systemName);
  const desktop = /^电脑\/打印机\/网络问题（([^）]+)）$/.exec(normalized);
  if (desktop) return { family: "电脑/打印机/网络问题", suffix: desktop[1] };
  const regionSys = /^(邮箱系统|文件管理系统)（(国内|越南)）$/.exec(normalized);
  if (regionSys) return { family: regionSys[1], suffix: regionSys[2] };
  const mes = /^MES系统（([^）]+)）$/.exec(normalized);
  if (mes) return { family: "MES系统", suffix: mes[1] };
  return null;
}

function parseExplicitRegion(rawLocation, explicitCampus, campusMap) {
  if (explicitCampus) return regionOfCampus(explicitCampus, campusMap);
  const text = String(rawLocation ?? "").trim();
  if (!text) return "";
  if (text === "国内" || text === "中国" || text === "中国大陆") return "国内";
  if (text === "越南" || /^vietnam$/i.test(text) || /^việt\s*nam$/i.test(text)) return "越南";
  const paren = /[（(](国内|越南)[）)]\s*$/.exec(text);
  if (paren) return paren[1];
  return "";
}

function regionOfLocatedSuffix(suffix, campusMap) {
  const region = sanitizeRegion(suffix);
  if (region) return region;
  return regionOfCampus(sanitizeCampus(suffix), campusMap);
}

function buildLocatedDraft(rawDraft, ticketType, family, located, { rawLocation, explicitLocation, explicitRegion }) {
  const next = {
    ...rawDraft,
    ticketType,
    systemName: located.systemName,
  };
  if (rawLocation && !explicitLocation && !explicitRegion) {
    // 保留非法 location 交由 normalizeDraft 报 INVALID_LOCATION，避免被默认园区静默吞掉
    next.location = rawLocation;
  } else if (located.location) {
    next.location = located.location;
  } else if (family === "邮箱系统" || family === "文件管理系统" || (!explicitLocation && explicitRegion)) {
    // 邮箱/文件系统或仅大区词（如「国内」）不透传给 normalizeFaultLocation
    delete next.location;
  } else if (explicitLocation) {
    next.location = explicitLocation;
  } else {
    delete next.location;
  }
  if (located.locationSource) {
    next.locationSource = located.locationSource;
  }
  return next;
}

/**
 * 预分诊与归一化入口（在 prepare 调 normalizeDraft 之前执行）：
 * 1. 模型已明确选出精确合法系统时，尊重其选择（便于确认卡一句纠偏）；
 * 2. 模型传了泛化系统大类、别称、半角括号或省略系统时，由泛用规则 + HRM 默认园区画像补全；
 * 3. 对明确缺系统/缺地点的高歧义短句返回 `clarification`，避免静默堆入「其他」。
 */
function demandFieldClarification({ missingDemandType, missingMonthlyHours, demandTypes }) {
  const allowed = demandTypes && typeof demandTypes === "object" ? demandTypes : DEFAULT_DEMAND_TYPES;
  const keys = Object.keys(allowed);
  const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  const demandLines = keys.map((name, index) => (index < letters.length ? `${letters[index]}. ${name}` : `- ${name}`));
  const notice = "> 注意：多个流程需求请分多个工单提交";

  if (missingDemandType && missingMonthlyHours) {
    return {
      code: "NEED_DEMAND_FIELDS",
      question: "这属于 IT 需求，请补充「需求类型」（回字母或名称）和「月节约工时」（小时，≥0 的数字，如 0 或 8）：",
      options: [...demandLines, notice],
    };
  }
  if (missingDemandType) {
    return {
      code: "NEED_DEMAND_FIELDS",
      question: "请选择需求类型（回字母或名称）：",
      options: [...demandLines, notice],
    };
  }
  return {
    code: "NEED_DEMAND_FIELDS",
    question: "请补充月节约工时（小时，≥0 的数字，如 0 或 8）：",
    options: [],
  };
}

const BUILDING_FLOOR_LOCATION_RE = /^(?:[A-Za-z]\s*(?:栋|座|楼|层|区|车间|产线|线|排|列|号楼?|号厂房|室|仓|库|侧|馆|梯|门|段|面)(?:.{0,12})?|[0-9一二三四五六七八九十]+(?:楼|层|车间|栋|座|区))$/i;

/**
 * 拦截模型误抽的非园区地点：
 * 1. 单字母 A–F：极易由「B栋四楼 / A座 / C区 / 越南B部」被模型误填成 location="B" 并错译为「大磡」。
 *    当正文出现该字母作为楼栋/区域/编号，或已有员工默认园区画像 / 现网已切为直接回复园区名时一律忽略；
 * 2. 纯楼栋/楼层/车间词（如「B栋」「B栋四楼」「四楼」）：不是园区名，忽略后交由正文/人事默认园区补全。
 */
function isSpuriousLocationInput(rawLocation, text, { hasProfile = false, hasSplitVietnam = false } = {}) {
  const trimmed = String(rawLocation ?? "").trim();
  if (!trimmed) return false;
  if (/^[A-F]$/i.test(trimmed)) {
    const letter = trimmed.toUpperCase();
    const buildingOrCodeRe = new RegExp(
      `(?<![A-Za-z])${letter}\\s*(?:栋|座|楼|层|区|车间|产线|线|排|列|号|侧|馆|仓|库|室|梯|门|部|厂|段|面|\\d|[-_])`,
      "i",
    );
    if (buildingOrCodeRe.test(text) || hasProfile || hasSplitVietnam) {
      return true;
    }
  }
  if (BUILDING_FLOOR_LOCATION_RE.test(trimmed) && !sanitizeCampus(locationFromInput(trimmed))) {
    return true;
  }
  return false;
}

/**
 * 防止模型把无 MES 特征的通用打印/音响/终端问题过度猜成 MES系统：
 * 仅在非用户明确「改MES」（forceSystem=false）、正文 0 命中 MES 特征且明确命中「电脑/打印机/网络问题」时纠偏。
 */
function guardOverGuessedMesFamily(family, text, compiled, { forceSystem = false } = {}) {
  if (forceSystem || family !== "MES系统" || !compiled || !text) return family;
  const inferred = inferSystemFamily(text, compiled);
  if (inferred.family === "电脑/打印机/网络问题" && !inferred.candidates.includes("MES系统")) {
    return "电脑/打印机/网络问题";
  }
  return family;
}

export function classifyDraft(
  rawDraft = {},
  { systems, taxonomy, demandTypes = DEFAULT_DEMAND_TYPES, userProfile = null, campusMap = DEFAULT_CAMPUS_MAP, forceSystem = false } = {},
) {
  const compiled = getCompiled(taxonomy);
  const text = String(rawDraft?.problemDescription ?? "").trim();
  const rawType = String(rawDraft?.ticketType ?? "").trim();
  const rawSystem = String(rawDraft?.systemName ?? "").trim();
  const inputLocation = String(rawDraft?.location ?? "").trim();

  const textLoc = extractLocationFromText(text, compiled);
  const profileCampus = sanitizeCampus(userProfile?.defaultCampus);
  const profileRegion = sanitizeRegion(userProfile?.defaultRegion) || regionOfCampus(profileCampus, campusMap);
  const hasProfile = Boolean(profileCampus || profileRegion);
  const hasSplitVietnam = vietnamDesktopOptions(systems).length > 0;
  const ignoredLocation = isSpuriousLocationInput(inputLocation, text, { hasProfile, hasSplitVietnam });
  const rawLocation = ignoredLocation ? "" : inputLocation;
  const workingDraft = ignoredLocation
    ? (({ location: _dropped, ...rest }) => rest)(rawDraft)
    : rawDraft;

  // 先解析显式 location（支持园区名、厂区别称、大区词及遗留字母模式）
  const explicitLocation = sanitizeCampus(locationFromInput(rawLocation));
  const explicitRegion = parseExplicitRegion(rawLocation, explicitLocation, campusMap);
  const hasExplicitLocation = Boolean(explicitLocation || explicitRegion);
  const hasTextLocation = Boolean(textLoc.campus || textLoc.region);

  // 1. 决定工单类型：尊重显式传入；未传时按「默认运维支持，仅识别权限申请 / IT 需求」推断
  let ticketType = rawType;
  if (!ticketType && compiled) {
    const inferred = inferTicketType(text, compiled);
    ticketType = inferred.ticketType;
  }
  if (!ticketType) ticketType = "运维支持";

  // IT 需求缺少需求类型或月节约工时时，先返回精准追问卡（无论类型由模型显式传入还是由插件推断）
  if (ticketType === "IT需求") {
    const missingDemandType = !String(workingDraft?.demandType ?? "").trim();
    const missingMonthlyHours = workingDraft?.monthlyHours === undefined
      || workingDraft?.monthlyHours === null
      || workingDraft?.monthlyHours === "";
    if (missingDemandType || missingMonthlyHours) {
      return {
        draft: { ...workingDraft, ticketType },
        clarification: demandFieldClarification({ missingDemandType, missingMonthlyHours, demandTypes }),
        meta: { typeSource: rawType ? "model" : "classifier", systemSource: "pending" },
      };
    }
  }

  // 2. 处理系统名：别称 & 标点归一化
  const canonicalInputSystem = rawSystem
    ? resolveCanonicalSystemName(rawSystem, systems, compiled?.aliases)
    : "";

  // 2a. 模型传了明确且存在于 systems.options 的非兜底系统
  // 对 4 类带地点系统做防猜兜底：地址默认来自员工 OA 人事画像，仅当用户显式传 location 或原文写明地点时才覆盖；
  // 防止模型未收到用户地点就自行猜测括号园区（如把智园员工猜成大磡）而跳过人事默认园区。
  if (canonicalInputSystem && canonicalInputSystem !== "其他" && systems?.options?.has(canonicalInputSystem)) {
    const locatedInput = splitLocatedSystem(canonicalInputSystem);
    if (locatedInput) {
      const guardedFamily = guardOverGuessedMesFamily(locatedInput.family, text, compiled, { forceSystem });
      if (guardedFamily !== locatedInput.family) {
        const located = resolveLocatedFamily({
          family: guardedFamily,
          explicitLocation,
          explicitRegion,
          textLoc,
          userProfile,
          systems,
          campusMap,
        });
        if (located.clarification) {
          return { draft: { ...workingDraft, ticketType }, clarification: located.clarification, meta: { systemSource: "need_location" } };
        }
        return {
          draft: buildLocatedDraft(workingDraft, ticketType, guardedFamily, located, { rawLocation, explicitLocation, explicitRegion }),
          clarification: null,
          meta: { typeSource: rawType ? "model" : "classifier", systemSource: "classifier:mes_guard", locationSource: located.locationSource },
        };
      }
      if (hasProfile && !hasExplicitLocation && !hasTextLocation) {
        const located = resolveLocatedFamily({
          family: locatedInput.family,
          explicitLocation: "",
          explicitRegion: "",
          textLoc,
          userProfile,
          systems,
          campusMap,
        });
        if (located.clarification) {
          return { draft: { ...workingDraft, ticketType }, clarification: located.clarification, meta: { systemSource: "need_location" } };
        }
        return {
          draft: buildLocatedDraft(workingDraft, ticketType, locatedInput.family, located, { rawLocation, explicitLocation, explicitRegion }),
          clarification: null,
          meta: { typeSource: rawType ? "model" : "classifier", systemSource: "located_profile_guard", locationSource: located.locationSource },
        };
      }
      if (hasExplicitLocation || hasTextLocation) {
        const located = resolveLocatedFamily({
          family: locatedInput.family,
          explicitLocation,
          explicitRegion,
          textLoc,
          userProfile,
          systems,
          campusMap,
        });
        if (!located.clarification) {
          return {
            draft: buildLocatedDraft(workingDraft, ticketType, locatedInput.family, located, { rawLocation, explicitLocation, explicitRegion }),
            clarification: null,
            meta: { typeSource: rawType ? "model" : "classifier", systemSource: "located_family", locationSource: located.locationSource },
          };
        }
        const targetRegion = explicitRegion || textLoc.region;
        const suffixRegion = regionOfLocatedSuffix(locatedInput.suffix, campusMap);
        if (hasProfile || (targetRegion && suffixRegion && targetRegion !== suffixRegion)) {
          return { draft: { ...workingDraft, ticketType }, clarification: located.clarification, meta: { systemSource: "need_location" } };
        }
      }
    }
    return {
      draft: {
        ...workingDraft,
        ticketType,
        systemName: canonicalInputSystem,
      },
      clarification: null,
      meta: { typeSource: rawType ? "model" : "classifier", systemSource: "model" },
    };
  }

  // 2b. 模型传了带地点系统的大类名（如 "电脑/打印机/网络问题" / "邮箱系统" / "MES系统"），或已拆分的旧名「电脑/打印机/网络问题（越南）」
  const isLegacyVietnamDesktop = canonicalInputSystem === "电脑/打印机/网络问题（越南）"
    && !systems?.options?.has(canonicalInputSystem)
    && hasSplitVietnam;
  if (LOCATION_FAMILY_NAMES.has(canonicalInputSystem) || isLegacyVietnamDesktop) {
    const rawFamily = isLegacyVietnamDesktop ? "电脑/打印机/网络问题" : canonicalInputSystem;
    const family = guardOverGuessedMesFamily(rawFamily, text, compiled, { forceSystem });
    const located = resolveLocatedFamily({
      family,
      explicitLocation,
      explicitRegion,
      textLoc: isLegacyVietnamDesktop && !textLoc.region ? { ...textLoc, region: "越南" } : textLoc,
      userProfile,
      systems,
      campusMap,
    });
    if (located.clarification) {
      return { draft: { ...workingDraft, ticketType }, clarification: located.clarification, meta: { systemSource: "need_location" } };
    }
    return {
      draft: buildLocatedDraft(workingDraft, ticketType, family, located, { rawLocation, explicitLocation, explicitRegion }),
      clarification: null,
      meta: {
        typeSource: rawType ? "model" : "classifier",
        systemSource: family !== rawFamily ? "classifier:mes_guard" : "located_family",
        locationSource: located.locationSource,
      },
    };
  }

  // 2c. 模型省略了 systemName（或传了 "其他" / 未收录的新系统名）→ 启动插件预分诊
  const allowAutoClassify = !canonicalInputSystem || canonicalInputSystem === "其他";
  if (allowAutoClassify && compiled && text) {
    const sysResult = inferSystemFamily(text, compiled);
    if (sysResult.family) {
      if (LOCATION_FAMILY_NAMES.has(sysResult.family)) {
        const located = resolveLocatedFamily({
          family: sysResult.family,
          explicitLocation,
          explicitRegion,
          textLoc,
          userProfile,
          systems,
          campusMap,
        });
        if (located.clarification) {
          return { draft: { ...workingDraft, ticketType }, clarification: located.clarification, meta: { systemSource: "need_location" } };
        }
        // 仅当该系统对当前 ticketType 合法时才自动采用
        if (systems?.typeSystems?.get(ticketType)?.has(located.systemName)) {
          return {
            draft: buildLocatedDraft(workingDraft, ticketType, sysResult.family, located, { rawLocation, explicitLocation, explicitRegion }),
            clarification: null,
            meta: { typeSource: rawType ? "model" : "classifier", systemSource: `classifier:${sysResult.source}`, locationSource: located.locationSource },
          };
        }
      } else {
        const resolved = resolveCanonicalSystemName(sysResult.family, systems, compiled.aliases);
        if (systems?.options?.has(resolved) && systems?.typeSystems?.get(ticketType)?.has(resolved)) {
          return {
            draft: {
              ...workingDraft,
              ticketType,
              systemName: resolved,
            },
            clarification: null,
            meta: { typeSource: rawType ? "model" : "classifier", systemSource: `classifier:${sysResult.source}` },
          };
        }
      }
    } else if (!rawSystem) {
      // 零命中且模型未显式指定「其他」：若是明显缺系统的高歧义短句（如裸「忘记密码」），精准反问而非盲目掉进「其他」
      for (const amb of compiled.ambiguity) {
        if (amb.regex.test(text)) {
          return {
            draft: { ...workingDraft, ticketType },
            clarification: {
              code: "NEED_SYSTEM_CLARIFICATION",
              question: amb.question,
              options: amb.options,
            },
            meta: { typeSource: rawType ? "model" : "classifier", systemSource: `ambiguity:${amb.key}` },
          };
        }
      }
    }
  }

  // 3. 兜底交给 normalizeDraft（未传系统 → 运维支持 / 其他；传了不存在的系统名 → 交由 normalizeDraft 拒绝）
  return {
    draft: {
      ...workingDraft,
      ticketType,
      ...(canonicalInputSystem ? { systemName: canonicalInputSystem } : {}),
    },
    clarification: null,
    meta: { typeSource: rawType ? "model" : "classifier", systemSource: canonicalInputSystem ? "model" : "fallback" },
  };
}
