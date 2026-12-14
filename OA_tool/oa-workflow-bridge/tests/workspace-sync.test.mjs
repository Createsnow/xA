import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { loadDemandTypes, loadSystems } from "../src/config.mjs";

const AGENTS_URL = new URL("../../../openclaw/workspace/AGENTS.md", import.meta.url);

/** 从 AGENTS.md「- **权限申请**：下表全部，不含 `...`」提取排除项。 */
function parseExcludes(markdown, ticketType) {
  const line = markdown
    .split(/\n/)
    .find((entry) => entry.includes(`**${ticketType}**`) && entry.includes("不含"));
  if (!line) return new Set();
  const names = [...line.matchAll(/`([^`]+)`/g)].map((m) => m[1].trim()).filter(Boolean);
  return new Set(names);
}

/** 读 AGENTS.md「系统 → 建议责任人」表，按文中规则推出三类工单允许的系统。 */
function parseAgentSystemLists(markdown) {
  const all = [];
  let inTable = false;
  for (const line of markdown.split(/\n/)) {
    if (line.startsWith("### 系统 → 建议责任人")) {
      inTable = true;
      continue;
    }
    if (inTable && /^## /.test(line)) break;
    if (!inTable || !line.startsWith("|")) continue;
    const cells = line.split("|").map((cell) => cell.trim()).filter(Boolean);
    const name = cells[0];
    if (!name || name === "所属系统" || /^-+$/.test(name.replace(/\s/g, ""))) continue;
    all.push(name);
  }
  const permissionExclude = parseExcludes(markdown, "权限申请");
  const demandExclude = parseExcludes(markdown, "IT需求");
  return new Map([
    ["运维支持", new Set(all)],
    ["权限申请", new Set(all.filter((name) => !permissionExclude.has(name)))],
    ["IT需求", new Set(all.filter((name) => !demandExclude.has(name)))],
  ]);
}

test("AGENTS.md 三类系统清单与 systems.json 一致", async () => {
  const fromAgents = parseAgentSystemLists(await readFile(AGENTS_URL, "utf8"));
  const { typeSystems } = await loadSystems();
  for (const ticketType of ["运维支持", "权限申请", "IT需求"]) {
    assert.deepEqual([...fromAgents.get(ticketType)].sort(), [...typeSystems.get(ticketType)].sort(), `${ticketType} 系统名不一致`);
  }
});

test("兜底系统「其他」在三类工单里都允许，且 AGENTS.md 写明了未命中兜底", async () => {
  const markdown = await readFile(AGENTS_URL, "utf8");
  const { typeSystems } = await loadSystems();
  for (const ticketType of ["运维支持", "权限申请", "IT需求"]) {
    assert.equal(typeSystems.get(ticketType).has("其他"), true);
  }
  assert.match(markdown, /未命中兜底/);
});

test("AGENTS.md 系统表的处理人姓名与 systems.json 的 names 一致", async () => {
  const markdown = await readFile(AGENTS_URL, "utf8");
  const { names } = await loadSystems();
  const table = markdown.slice(markdown.indexOf("### 系统 → 建议责任人"));
  for (const line of table.split(/\n/).slice(1)) {
    if (/^## /.test(line)) break;
    const cells = line.split("|").map((cell) => cell.trim()).filter(Boolean);
    if (cells.length < 2 || cells[0] === "所属系统" || /^-+$/.test(cells[0].replace(/\s/g, ""))) continue;
    assert.equal(names.get(cells[0]), cells[1], `${cells[0]} 处理人不一致`);
  }
});

test("AGENTS.md IT 需求类型清单与 demand-types.json 一致（含顺序与分单提醒）", async () => {
  const [markdown, demandTypes] = await Promise.all([readFile(AGENTS_URL, "utf8"), loadDemandTypes()]);
  const blockMatch = /IT 需求缺少必填项：\s*```text\r?\n([\s\S]*?)```/.exec(markdown);
  assert.ok(blockMatch, "AGENTS.md 缺少 IT 需求追问模板");
  const listed = [...blockMatch[1].matchAll(/^[A-Z]\.\s+(.+)$/gm)].map((m) => m[1].trim());
  assert.deepEqual(listed, Object.keys(demandTypes), "AGENTS.md IT 需求类型列表与 demand-types.json 不一致");
  assert.match(blockMatch[1], /多个流程需求请分多个工单提交/);
});

test("AGENTS.md 要求 ticketType 必填且未识别出需求/权限时默认必传运维支持", async () => {
  const markdown = await readFile(AGENTS_URL, "utf8");
  assert.match(markdown, /- `ticketType`（必填）：.*必传 `运维支持`/);
});

test("AGENTS.md 要求 4 类带地点系统只传大类、location 默认留空由人事档案补全且禁填楼栋/单字母", async () => {
  const markdown = await readFile(AGENTS_URL, "utf8");
  assert.match(markdown, /- `systemName`：.*4 类带地点的系统一律只传不带括号的系统大类/);
  assert.match(markdown, /- `location`：\*\*默认留空\*\*.*人事档案/);
  assert.match(markdown, /禁止传单字母 `A–F`/);
  assert.match(markdown, /楼栋/);
});

test("openclaw.json 百炼 Qwen 配置齐全：reasoning=true + compat.thinkingFormat=qwen + supportsDeveloperRole=false + thinkingDefault=off", async () => {
  const configUrl = new URL("../../../openclaw/openclaw.json", import.meta.url);
  const config = JSON.parse(await readFile(configUrl, "utf8"));
  const model = config.models.providers.bailian.models[0];
  assert.equal(model.reasoning, true);
  assert.equal(model.compat.thinkingFormat, "qwen");
  assert.equal(model.compat.supportsDeveloperRole, false);
  assert.equal(config.agents.defaults.thinkingDefault, "off");
  assert.equal(config.agents.entries.itservicedeskagent.thinkingDefault, "off");
});

test("AGENTS.md 写明删除工单硬边界：必须先撤回才能删除，禁止同轮连调", async () => {
  const markdown = await readFile(AGENTS_URL, "utf8");
  assert.match(markdown, /必须先撤回才能删除/);
  assert.match(markdown, /禁止在同一轮自动连调 `withdraw` \+ `delete`/);
});
