/**
 * 将 OA 人事返回的非敏感资源 ID（locationId / departmentId）映射为默认园区与大区枚举。
 * 只产出预定义白名单内的园区 / 大区字符串，不保存任何姓名、工号或明文部门名。
 */

export const VALID_CAMPUSES = Object.freeze([
  "智园",
  "大磡",
  "深汕",
  "光明",
  "泗洪",
  "越南",
  "越南A部",
  "越南B部",
  "越南C部",
  "越南D部",
]);

export const VALID_REGIONS = Object.freeze(["国内", "越南"]);

const CAMPUS_SET = new Set(VALID_CAMPUSES);
const REGION_SET = new Set(VALID_REGIONS);

export const DEFAULT_CAMPUS_MAP = Object.freeze({
  locationIdToCampus: {},
  departmentIdToCampus: {},
  campusToRegion: {
    "智园": "国内",
    "大磡": "国内",
    "深汕": "国内",
    "光明": "国内",
    "泗洪": "国内",
    "越南": "越南",
    "越南A部": "越南",
    "越南B部": "越南",
    "越南C部": "越南",
    "越南D部": "越南",
  },
  campusToMesSite: {
    "大磡": "大磡",
    "深汕": "深汕",
    "越南B部": "越南B部",
    "越南C部": "越南C部",
  },
});

export function sanitizeCampus(value) {
  const text = String(value ?? "").trim();
  return CAMPUS_SET.has(text) ? text : "";
}

export function sanitizeRegion(value) {
  const text = String(value ?? "").trim();
  return REGION_SET.has(text) ? text : "";
}

export function regionOfCampus(campus, campusMap = DEFAULT_CAMPUS_MAP) {
  const clean = sanitizeCampus(campus);
  if (!clean) return "";
  const map = campusMap?.campusToRegion || DEFAULT_CAMPUS_MAP.campusToRegion;
  const fromMap = sanitizeRegion(map[clean]);
  if (fromMap) return fromMap;
  return clean.startsWith("越南") ? "越南" : "国内";
}

export function mesSiteOfCampus(campus, campusMap = DEFAULT_CAMPUS_MAP) {
  const clean = sanitizeCampus(campus);
  if (!clean) return "";
  const map = campusMap?.campusToMesSite || DEFAULT_CAMPUS_MAP.campusToMesSite;
  return String(map[clean] || "").trim();
}

/**
 * 部门映射优先于办公地点映射（因为越南 A/B/C/D 常以部门细分，国内以办公地点细分）。
 * 均未配置或未命中时返回空串，由上游回退为追问。
 */
export function resolveCampusFromHrm({ locationId = "", departmentId = "" } = {}, campusMap = DEFAULT_CAMPUS_MAP) {
  const deptKey = String(departmentId ?? "").trim();
  const locKey = String(locationId ?? "").trim();
  const deptMap = campusMap?.departmentIdToCampus || {};
  const locMap = campusMap?.locationIdToCampus || {};

  const campus = sanitizeCampus(deptKey && deptMap[deptKey]) || sanitizeCampus(locKey && locMap[locKey]) || "";
  const region = regionOfCampus(campus, campusMap);
  return { defaultCampus: campus, defaultRegion: region };
}
