/**
 * 复盘统计核心查询（只读，不含任何员工明文身份或工单正文）。
 * 大表防雷设计：
 * - 标量聚合（提交概览、人数、附件、IT 需求汇总、分类统计、确认耗时均值/分桶）合并成 1 条 oa_ticket SQL；
 * - 漏斗事件统计合并成 1 条 oa_event GROUP BY SQL（替代 7 次全窗口扫描）；
 * - 确认耗时分位数（P50/P95）仅在样本数 <= latencyExactLimit（默认 20,000）时拉明细精确计算，
 *   超限时自动跳过明细拉取，仅输出 SQL 精确计算的均值 / 最大值 / 耗时分桶，杜绝百万行 OOM；
 * - 全部查询限并发（默认 concurrency=2），避免复盘统计抢占线上建单数据库连接。
 * 所有日期切窗与按日聚合统一按北京时间（UTC+8）计算，兼容 MySQL 5.7+/8.x、MariaDB 10.6+ 与 SQLite。
 */

const CST_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DEFAULT_CONCURRENCY = 2;
const DEFAULT_LATENCY_EXACT_LIMIT = 20_000;

function formatCstIso(ms) {
  const shifted = new Date(ms + CST_OFFSET_MS);
  return `${shifted.toISOString().slice(0, 19)}+08:00`;
}

function dayFromBucket(dayNum) {
  return new Date(Number(dayNum) * DAY_MS).toISOString().slice(0, 10);
}

function round2(value) {
  return Math.round(Number(value || 0) * 100) / 100;
}

function percentile(sorted, ratio) {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * ratio) - 1));
  return round2(sorted[idx]);
}

async function runLimited(tasks, concurrency = DEFAULT_CONCURRENCY) {
  const limit = Math.max(1, Math.trunc(Number(concurrency) || DEFAULT_CONCURRENCY));
  const results = new Array(tasks.length);
  let cursor = 0;
  async function worker() {
    while (cursor < tasks.length) {
      const idx = cursor;
      cursor += 1;
      results[idx] = await tasks[idx]();
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, () => worker()));
  return results;
}

/**
 * 解析统计时间窗口（左闭右开 `[sinceMs, untilMs)`，均按北京时间 +08:00）：
 * - 显式传入 `since`（YYYY-MM-DD）时取当天 00:00:00+08:00；
 * - 显式传入 `until`（YYYY-MM-DD）时包含整天（取次日 00:00:00+08:00 为上界）；
 * - 均未传时按最近 `days` 天（默认 30 天）回溯。
 */
export function resolveStatsWindow({ days = 30, since = "", until = "", now = Date.now() } = {}) {
  const untilText = String(until || "").trim();
  const sinceText = String(since || "").trim();
  let untilMs = now;
  if (untilText) {
    if (!DATE_RE.test(untilText)) throw new Error(`Invalid --until date (expected YYYY-MM-DD): ${untilText}`);
    untilMs = Date.parse(`${untilText}T00:00:00+08:00`) + DAY_MS;
  }
  const safeDays = Number.isFinite(Number(days)) && Number(days) > 0 ? Number(days) : 30;
  let sinceMs = untilMs - safeDays * DAY_MS;
  if (sinceText) {
    if (!DATE_RE.test(sinceText)) throw new Error(`Invalid --since date (expected YYYY-MM-DD): ${sinceText}`);
    sinceMs = Date.parse(`${sinceText}T00:00:00+08:00`);
  }
  if (!Number.isFinite(sinceMs) || !Number.isFinite(untilMs) || sinceMs >= untilMs) {
    throw new Error("Stats window is invalid: since must be earlier than until");
  }
  const spanDays = Math.max(1, Math.round((untilMs - sinceMs) / DAY_MS));
  return {
    days: sinceText || untilText ? spanDays : safeDays,
    sinceMs,
    untilMs,
    since: formatCstIso(sinceMs),
    until: formatCstIso(untilMs),
  };
}

const SUBMITTED_COND = "status IN ('submitted', 'withdrawn', 'deleted')";
const NET_SUBMITTED_COND = "status = 'submitted'";
const VALID_LATENCY_COND = `${SUBMITTED_COND} AND submitted_at IS NOT NULL AND submitted_at >= created_at`;
const CONFIRM_LATENCY_COND = `${VALID_LATENCY_COND} AND COALESCE(submit_mode, 'confirm') <> 'submit_now'`;

function toCounts(row) {
  return {
    name: row.name,
    prepared: Number(row.prepared || 0),
    submitted: Number(row.submitted || 0),
    netSubmitted: Number(row.net_submitted || 0),
  };
}

function toCountMap(rows, keyField = "k") {
  return Object.fromEntries(rows.map((row) => [String(row[keyField]), Number(row.n || 0)]));
}

function sortCountMap(map) {
  return Object.fromEntries(
    Object.entries(map).sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0])),
  );
}

function bump(map, key, delta) {
  if (!key) return;
  map[key] = (map[key] || 0) + delta;
}

function latencySectionFromSql(summary, prefix, samples, skipped) {
  const sampleCount = Number(summary[`${prefix}_cnt`] || 0);
  const avg = sampleCount > 0 && summary[`${prefix}_avg_sec`] !== null && summary[`${prefix}_avg_sec`] !== undefined
    ? round2(summary[`${prefix}_avg_sec`])
    : null;
  const max = sampleCount > 0 && summary[`${prefix}_max_sec`] !== null && summary[`${prefix}_max_sec`] !== undefined
    ? round2(summary[`${prefix}_max_sec`])
    : null;
  const sorted = samples ? [...samples].sort((a, b) => a - b) : [];
  return {
    sampleCount,
    avg,
    max,
    p50: skipped ? null : percentile(sorted, 0.5),
    p95: skipped ? null : percentile(sorted, 0.95),
    ...(skipped ? { percentileSkipped: true } : {}),
    buckets: {
      le10s: Number(summary[`${prefix}_b_le10`] || 0),
      s10to30: Number(summary[`${prefix}_b_10_30`] || 0),
      s30to60: Number(summary[`${prefix}_b_30_60`] || 0),
      s60to300: Number(summary[`${prefix}_b_60_300`] || 0),
      gt300s: Number(summary[`${prefix}_b_gt300`] || 0),
    },
  };
}

/**
 * 采集完整复盘指标（兼容旧脚本全部顶层字段，并补充取消原因、附件、IT 需求 ROI、
 * 分类与默认园区效果、部门覆盖、私聊/群聊、确认耗时分桶与漏斗事件统计）。
 */
export async function collectStats(db, options = {}) {
  const window = resolveStatsWindow(options);
  const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;
  const latencyExactLimit = Number.isFinite(Number(options.latencyExactLimit)) && Number(options.latencyExactLimit) >= 0
    ? Math.trunc(Number(options.latencyExactLimit))
    : DEFAULT_LATENCY_EXACT_LIMIT;
  const range = [window.sinceMs, window.untilMs];
  const dayBucket = (col) => `FLOOR((${col} + ${CST_OFFSET_MS}) / ${DAY_MS})`;

  const breakdown = (column, fallbackLabel = "未填") => () => db.query(
    `SELECT COALESCE(${column}, '${fallbackLabel}') AS name,
            COUNT(*) AS prepared,
            SUM(CASE WHEN ${SUBMITTED_COND} THEN 1 ELSE 0 END) AS submitted,
            SUM(CASE WHEN ${NET_SUBMITTED_COND} THEN 1 ELSE 0 END) AS net_submitted
       FROM oa_ticket
      WHERE created_at >= ? AND created_at < ?
      GROUP BY name
      ORDER BY prepared DESC, name ASC`,
    range,
  );

  const [
    ticketSummaryRows,
    byStatus,
    closeReasonRows,
    preparedPerDay,
    submittedPerDay,
    activeUsersPerDay,
    byChatType,
    bySubmitMode,
    byTicketType,
    bySystem,
    byLocation,
    byDepartmentRows,
    itDemandByTypeRows,
    byLocationSource,
    bySystemSource,
    pendingReconcileRows,
    eventPeopleRows,
    eventGroupedRows,
  ] = await runLimited([
    // 1. 单次扫描汇总 oa_ticket 全部标量指标、附件计数、IT 需求 ROI 与 SQL 耗时分桶
    () => db.query(
      `SELECT
         SUM(CASE WHEN ${SUBMITTED_COND} THEN 1 ELSE 0 END) AS historical_submitted,
         SUM(CASE WHEN ${NET_SUBMITTED_COND} THEN 1 ELSE 0 END) AS net_active_submitted,
         SUM(CASE WHEN status = 'withdrawn' THEN 1 ELSE 0 END) AS withdrawn,
         SUM(CASE WHEN status = 'deleted' THEN 1 ELSE 0 END) AS deleted,
         COUNT(DISTINCT sender_code) AS users,
         COUNT(DISTINCT CASE WHEN ${SUBMITTED_COND} THEN sender_code END) AS submitters,
         COUNT(DISTINCT CASE WHEN ${NET_SUBMITTED_COND} THEN sender_code END) AS net_submitters,
         SUM(CASE WHEN (image_count + document_count) > 0 THEN 1 ELSE 0 END) AS tickets_with_att,
         SUM(CASE WHEN image_count > 0 THEN 1 ELSE 0 END) AS tickets_with_img,
         SUM(CASE WHEN document_count > 0 THEN 1 ELSE 0 END) AS tickets_with_doc,
         COALESCE(SUM(image_count), 0) AS total_images,
         COALESCE(SUM(document_count), 0) AS total_documents,
         SUM(CASE WHEN ${SUBMITTED_COND} AND (image_count + document_count) > 0 THEN 1 ELSE 0 END) AS sub_with_att,
         COALESCE(SUM(CASE WHEN ${SUBMITTED_COND} THEN image_count ELSE 0 END), 0) AS sub_images,
         COALESCE(SUM(CASE WHEN ${SUBMITTED_COND} THEN document_count ELSE 0 END), 0) AS sub_documents,
         SUM(CASE WHEN ${NET_SUBMITTED_COND} AND (image_count + document_count) > 0 THEN 1 ELSE 0 END) AS net_with_att,
         COALESCE(SUM(CASE WHEN ${NET_SUBMITTED_COND} THEN image_count ELSE 0 END), 0) AS net_images,
         COALESCE(SUM(CASE WHEN ${NET_SUBMITTED_COND} THEN document_count ELSE 0 END), 0) AS net_documents,
         SUM(CASE WHEN ticket_type = 'IT需求' THEN 1 ELSE 0 END) AS it_prepared,
         SUM(CASE WHEN ticket_type = 'IT需求' AND ${SUBMITTED_COND} THEN 1 ELSE 0 END) AS it_submitted,
         SUM(CASE WHEN ticket_type = 'IT需求' AND ${NET_SUBMITTED_COND} THEN 1 ELSE 0 END) AS it_net_submitted,
         COALESCE(SUM(CASE WHEN ticket_type = 'IT需求' AND ${SUBMITTED_COND} THEN monthly_hours ELSE 0 END), 0) AS it_hours_submitted,
         COALESCE(SUM(CASE WHEN ticket_type = 'IT需求' AND ${NET_SUBMITTED_COND} THEN monthly_hours ELSE 0 END), 0) AS it_hours_net_submitted,
         SUM(CASE WHEN system_forced = 1 THEN 1 ELSE 0 END) AS forced_count,
         SUM(CASE WHEN system_source = 'fallback' OR (system_source IS NULL AND system_name = '其他') THEN 1 ELSE 0 END) AS fallback_other_count,
         SUM(CASE WHEN ${VALID_LATENCY_COND} THEN 1 ELSE 0 END) AS lat_all_cnt,
         AVG(CASE WHEN ${VALID_LATENCY_COND} THEN (submitted_at - created_at) / 1000.0 END) AS lat_all_avg_sec,
         MAX(CASE WHEN ${VALID_LATENCY_COND} THEN (submitted_at - created_at) / 1000.0 END) AS lat_all_max_sec,
         SUM(CASE WHEN ${VALID_LATENCY_COND} AND (submitted_at - created_at) <= 10000 THEN 1 ELSE 0 END) AS lat_all_b_le10,
         SUM(CASE WHEN ${VALID_LATENCY_COND} AND (submitted_at - created_at) > 10000 AND (submitted_at - created_at) <= 30000 THEN 1 ELSE 0 END) AS lat_all_b_10_30,
         SUM(CASE WHEN ${VALID_LATENCY_COND} AND (submitted_at - created_at) > 30000 AND (submitted_at - created_at) <= 60000 THEN 1 ELSE 0 END) AS lat_all_b_30_60,
         SUM(CASE WHEN ${VALID_LATENCY_COND} AND (submitted_at - created_at) > 60000 AND (submitted_at - created_at) <= 300000 THEN 1 ELSE 0 END) AS lat_all_b_60_300,
         SUM(CASE WHEN ${VALID_LATENCY_COND} AND (submitted_at - created_at) > 300000 THEN 1 ELSE 0 END) AS lat_all_b_gt300,
         SUM(CASE WHEN ${CONFIRM_LATENCY_COND} THEN 1 ELSE 0 END) AS lat_cfm_cnt,
         AVG(CASE WHEN ${CONFIRM_LATENCY_COND} THEN (submitted_at - created_at) / 1000.0 END) AS lat_cfm_avg_sec,
         MAX(CASE WHEN ${CONFIRM_LATENCY_COND} THEN (submitted_at - created_at) / 1000.0 END) AS lat_cfm_max_sec,
         SUM(CASE WHEN ${CONFIRM_LATENCY_COND} AND (submitted_at - created_at) <= 10000 THEN 1 ELSE 0 END) AS lat_cfm_b_le10,
         SUM(CASE WHEN ${CONFIRM_LATENCY_COND} AND (submitted_at - created_at) > 10000 AND (submitted_at - created_at) <= 30000 THEN 1 ELSE 0 END) AS lat_cfm_b_10_30,
         SUM(CASE WHEN ${CONFIRM_LATENCY_COND} AND (submitted_at - created_at) > 30000 AND (submitted_at - created_at) <= 60000 THEN 1 ELSE 0 END) AS lat_cfm_b_30_60,
         SUM(CASE WHEN ${CONFIRM_LATENCY_COND} AND (submitted_at - created_at) > 60000 AND (submitted_at - created_at) <= 300000 THEN 1 ELSE 0 END) AS lat_cfm_b_60_300,
         SUM(CASE WHEN ${CONFIRM_LATENCY_COND} AND (submitted_at - created_at) > 300000 THEN 1 ELSE 0 END) AS lat_cfm_b_gt300
       FROM oa_ticket
       WHERE created_at >= ? AND created_at < ?`,
      range,
    ),
    () => db.query(
      "SELECT status, COUNT(*) AS n FROM oa_ticket WHERE created_at >= ? AND created_at < ? GROUP BY status ORDER BY n DESC, status ASC",
      range,
    ),
    () => db.query(
      `SELECT COALESCE(close_reason, 'legacy_unclassified') AS k, COUNT(*) AS n
         FROM oa_ticket
        WHERE created_at >= ? AND created_at < ?
          AND (close_reason IS NOT NULL OR status IN ('cancelled', 'expired', 'failed'))
        GROUP BY k
        ORDER BY n DESC, k ASC`,
      range,
    ),
    () => db.query(
      `SELECT ${dayBucket("created_at")} AS day_num, COUNT(*) AS n
         FROM oa_ticket
        WHERE created_at >= ? AND created_at < ?
        GROUP BY day_num`,
      range,
    ),
    () => db.query(
      `SELECT ${dayBucket("submitted_at")} AS day_num,
              COUNT(*) AS submitted,
              SUM(CASE WHEN ${NET_SUBMITTED_COND} THEN 1 ELSE 0 END) AS net_submitted
         FROM oa_ticket
        WHERE ${SUBMITTED_COND} AND submitted_at >= ? AND submitted_at < ?
        GROUP BY day_num`,
      range,
    ),
    () => db.query(
      `SELECT day_num, COUNT(DISTINCT sender_code) AS active_users FROM (
         SELECT ${dayBucket("created_at")} AS day_num, sender_code
           FROM oa_ticket
          WHERE created_at >= ? AND created_at < ?
         UNION ALL
         SELECT ${dayBucket("created_at")} AS day_num, sender_code
           FROM oa_event
          WHERE created_at >= ? AND created_at < ? AND sender_code IS NOT NULL
       ) t
       GROUP BY day_num`,
      [...range, ...range],
    ),
    breakdown("chat_type", "未记录"),
    breakdown("submit_mode", "未记录"),
    breakdown("ticket_type", "未填"),
    breakdown("system_name", "未填"),
    breakdown("location", "未填"),
    () => db.query(
      `SELECT COALESCE(requester_dept_id, '未记录') AS department_id,
              COUNT(DISTINCT sender_code) AS users,
              COUNT(*) AS prepared,
              SUM(CASE WHEN ${SUBMITTED_COND} THEN 1 ELSE 0 END) AS submitted,
              SUM(CASE WHEN ${NET_SUBMITTED_COND} THEN 1 ELSE 0 END) AS net_submitted
         FROM oa_ticket
        WHERE created_at >= ? AND created_at < ?
        GROUP BY department_id
        ORDER BY submitted DESC, prepared DESC, department_id ASC`,
      range,
    ),
    () => db.query(
      `SELECT COALESCE(demand_type, '未记录') AS name,
              COUNT(*) AS prepared,
              SUM(CASE WHEN ${SUBMITTED_COND} THEN 1 ELSE 0 END) AS submitted,
              SUM(CASE WHEN ${NET_SUBMITTED_COND} THEN 1 ELSE 0 END) AS net_submitted,
              COALESCE(SUM(CASE WHEN ${SUBMITTED_COND} THEN monthly_hours ELSE 0 END), 0) AS hours_submitted,
              COALESCE(SUM(CASE WHEN ${NET_SUBMITTED_COND} THEN monthly_hours ELSE 0 END), 0) AS hours_net_submitted
         FROM oa_ticket
        WHERE created_at >= ? AND created_at < ? AND ticket_type = 'IT需求'
        GROUP BY name
        ORDER BY prepared DESC, name ASC`,
      range,
    ),
    breakdown("location_source", "无"),
    breakdown("system_source", "未记录"),
    () => db.query(
      "SELECT COUNT(*) AS n FROM oa_ticket WHERE status IN ('unknown', 'submitting')",
    ),
    () => db.query(
      `SELECT COUNT(DISTINCT sender_code) AS total_users FROM (
         SELECT sender_code FROM oa_ticket WHERE created_at >= ? AND created_at < ?
         UNION
         SELECT sender_code FROM oa_event WHERE created_at >= ? AND created_at < ? AND sender_code IS NOT NULL
       ) u`,
      [...range, ...range],
    ),
    // 单次扫描 oa_event 按 (event_type, code, detail_code) 汇总，替代 7 次重复扫描
    () => db.query(
      `SELECT event_type, code, detail_code, COUNT(*) AS n
         FROM oa_event
        WHERE created_at >= ? AND created_at < ?
        GROUP BY event_type, code, detail_code`,
      range,
    ),
  ], concurrency);

  const summary = ticketSummaryRows[0] || {};
  const totalLatencyCount = Number(summary.lat_all_cnt || 0);
  const skipPercentiles = totalLatencyCount > latencyExactLimit;
  const allLatencies = [];
  const confirmLatencies = [];
  if (totalLatencyCount > 0 && !skipPercentiles) {
    const latencyRows = await db.query(
      `SELECT created_at, submitted_at, COALESCE(submit_mode, 'confirm') AS submit_mode
         FROM oa_ticket
        WHERE ${VALID_LATENCY_COND}
          AND created_at >= ? AND created_at < ?`,
      range,
    );
    for (const row of latencyRows) {
      const sec = (Number(row.submitted_at) - Number(row.created_at)) / 1000;
      allLatencies.push(sec);
      if (row.submit_mode !== "submit_now") confirmLatencies.push(sec);
    }
  }

  let eventTotal = 0;
  const eventByType = {};
  const clarifications = {};
  const identityErrors = {};
  const withdrawEvents = {};
  const deleteEvents = {};
  const statusContexts = {};
  for (const row of eventGroupedRows) {
    const n = Number(row.n || 0);
    eventTotal += n;
    const type = String(row.event_type || "");
    const code = String(row.code || "");
    const detail = row.detail_code ? String(row.detail_code) : "";
    bump(eventByType, type, n);
    if (type === "clarification") bump(clarifications, code, n);
    else if (type === "identity_error") bump(identityErrors, code, n);
    else if (type === "withdraw") bump(withdrawEvents, code, n);
    else if (type === "delete") bump(deleteEvents, code, n);
    else if (type === "status" && detail) bump(statusContexts, detail, n);
  }

  const perDayMap = new Map();
  const touchDay = (dayNum) => {
    const day = dayFromBucket(dayNum);
    let slot = perDayMap.get(day);
    if (!slot) {
      slot = { day, prepared: 0, submitted: 0, netSubmitted: 0, activeUsers: 0 };
      perDayMap.set(day, slot);
    }
    return slot;
  };
  for (const row of preparedPerDay) touchDay(row.day_num).prepared = Number(row.n || 0);
  for (const row of submittedPerDay) {
    const slot = touchDay(row.day_num);
    slot.submitted = Number(row.submitted || 0);
    slot.netSubmitted = Number(row.net_submitted || 0);
  }
  for (const row of activeUsersPerDay) touchDay(row.day_num).activeUsers = Number(row.active_users || 0);

  const users = Number(summary.users || 0);
  const usersWithSubmitted = Number(summary.submitters || 0);
  const usersWithNetSubmitted = Number(summary.net_submitters || 0);
  const usersActiveInEvents = Number(eventPeopleRows[0]?.total_users || users);

  return {
    window: { days: window.days, since: window.since, until: window.until },
    windowDays: window.days,
    tickets: Object.fromEntries(byStatus.map((row) => [row.status, Number(row.n || 0)])),
    submittedSummary: {
      historicalSubmitted: Number(summary.historical_submitted || 0),
      netActiveSubmitted: Number(summary.net_active_submitted || 0),
      withdrawn: Number(summary.withdrawn || 0),
      deleted: Number(summary.deleted || 0),
    },
    closeReasons: toCountMap(closeReasonRows),
    users,
    usersWithSubmitted,
    usersWithNetSubmitted,
    usersActiveInEvents,
    usersWithoutSubmit: Math.max(0, usersActiveInEvents - usersWithSubmitted),
    perDay: [...perDayMap.values()].sort((a, b) => a.day.localeCompare(b.day)),
    byChatType: byChatType.map(toCounts),
    bySubmitMode: bySubmitMode.map(toCounts),
    byTicketType: byTicketType.map(toCounts),
    bySystem: bySystem.map(toCounts),
    byLocation: byLocation.map(toCounts),
    byDepartment: byDepartmentRows.map((row) => ({
      departmentId: String(row.department_id),
      users: Number(row.users || 0),
      prepared: Number(row.prepared || 0),
      submitted: Number(row.submitted || 0),
      netSubmitted: Number(row.net_submitted || 0),
    })),
    attachments: {
      ticketsWithAttachments: Number(summary.tickets_with_att || 0),
      ticketsWithImages: Number(summary.tickets_with_img || 0),
      ticketsWithDocuments: Number(summary.tickets_with_doc || 0),
      totalImages: Number(summary.total_images || 0),
      totalDocuments: Number(summary.total_documents || 0),
      submittedWithAttachments: Number(summary.sub_with_att || 0),
      submittedImages: Number(summary.sub_images || 0),
      submittedDocuments: Number(summary.sub_documents || 0),
      netSubmittedWithAttachments: Number(summary.net_with_att || 0),
      netSubmittedImages: Number(summary.net_images || 0),
      netSubmittedDocuments: Number(summary.net_documents || 0),
    },
    itDemands: {
      prepared: Number(summary.it_prepared || 0),
      submitted: Number(summary.it_submitted || 0),
      netSubmitted: Number(summary.it_net_submitted || 0),
      totalMonthlyHoursSubmitted: round2(summary.it_hours_submitted),
      totalMonthlyHoursNetSubmitted: round2(summary.it_hours_net_submitted),
      byDemandType: itDemandByTypeRows.map((row) => ({
        ...toCounts(row),
        monthlyHoursSubmitted: round2(row.hours_submitted),
        monthlyHoursNetSubmitted: round2(row.hours_net_submitted),
      })),
    },
    classification: {
      byLocationSource: byLocationSource.map(toCounts),
      bySystemSource: bySystemSource.map(toCounts),
      forcedSystemCount: Number(summary.forced_count || 0),
      fallbackOtherCount: Number(summary.fallback_other_count || 0),
    },
    confirmLatencySec: {
      ...latencySectionFromSql(summary, "lat_all", allLatencies, skipPercentiles),
      confirmOnly: latencySectionFromSql(summary, "lat_cfm", confirmLatencies, skipPercentiles),
    },
    funnelEvents: {
      total: eventTotal,
      byType: sortCountMap(eventByType),
      clarifications: sortCountMap(clarifications),
      identityErrors: sortCountMap(identityErrors),
      withdrawEvents: sortCountMap(withdrawEvents),
      deleteEvents: sortCountMap(deleteEvents),
      statusContexts: sortCountMap(statusContexts),
    },
    awaitingReconciliation: Number(pendingReconcileRows[0]?.n || 0),
  };
}
