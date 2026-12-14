/**
 * 复盘统计核心查询（只读，不含任何员工明文身份或工单正文）。
 * 所有日期切窗与按日聚合统一按北京时间（UTC+8）计算，不依赖数据库服务器时区，
 * 且仅使用 ANSI SQL + FLOOR，兼容 MySQL 5.7+ / 8.x、MariaDB 10.6+ 与单元测试 SQLite。
 */

const CST_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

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

function summarizeLatency(samples) {
  if (!samples.length) return { sampleCount: 0, avg: null, p50: null, p95: null };
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    sampleCount: sorted.length,
    avg: round2(sum / sorted.length),
    p50: percentile(sorted, 0.5),
    p95: percentile(sorted, 0.95),
  };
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

/**
 * 采集完整复盘指标（兼容旧脚本全部顶层字段，并补充取消原因、附件、IT 需求 ROI、
 * 分类与默认园区效果、部门覆盖、私聊/群聊、确认耗时与漏斗事件统计）。
 */
export async function collectStats(db, options = {}) {
  const window = resolveStatsWindow(options);
  const range = [window.sinceMs, window.untilMs];
  const dayBucket = (col) => `FLOOR((${col} + ${CST_OFFSET_MS}) / ${DAY_MS})`;

  const breakdown = (column, fallbackLabel = "未填") => db.query(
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
    byStatus,
    submittedSummaryRows,
    closeReasonRows,
    peopleRows,
    preparedPerDay,
    submittedPerDay,
    activeUsersPerDay,
    byChatType,
    bySubmitMode,
    byTicketType,
    bySystem,
    byLocation,
    byDepartmentRows,
    attachmentRows,
    itDemandSummaryRows,
    itDemandByTypeRows,
    byLocationSource,
    bySystemSource,
    classificationExtraRows,
    latencyRows,
    pendingReconcileRows,
    eventTotalRows,
    eventPeopleRows,
    eventByTypeRows,
    eventClarificationsRows,
    eventIdentityErrorsRows,
    eventWithdrawRows,
    eventDeleteRows,
    eventStatusContextsRows,
  ] = await Promise.all([
    db.query(
      "SELECT status, COUNT(*) AS n FROM oa_ticket WHERE created_at >= ? AND created_at < ? GROUP BY status ORDER BY n DESC, status ASC",
      range,
    ),
    db.query(
      `SELECT SUM(CASE WHEN ${SUBMITTED_COND} THEN 1 ELSE 0 END) AS historical_submitted,
              SUM(CASE WHEN ${NET_SUBMITTED_COND} THEN 1 ELSE 0 END) AS net_active_submitted,
              SUM(CASE WHEN status = 'withdrawn' THEN 1 ELSE 0 END) AS withdrawn,
              SUM(CASE WHEN status = 'deleted' THEN 1 ELSE 0 END) AS deleted
         FROM oa_ticket
        WHERE created_at >= ? AND created_at < ?`,
      range,
    ),
    db.query(
      `SELECT COALESCE(close_reason, 'legacy_unclassified') AS k, COUNT(*) AS n
         FROM oa_ticket
        WHERE created_at >= ? AND created_at < ?
          AND (close_reason IS NOT NULL OR status IN ('cancelled', 'expired', 'failed'))
        GROUP BY k
        ORDER BY n DESC, k ASC`,
      range,
    ),
    db.query(
      `SELECT COUNT(DISTINCT sender_code) AS users,
              COUNT(DISTINCT CASE WHEN ${SUBMITTED_COND} THEN sender_code END) AS submitters,
              COUNT(DISTINCT CASE WHEN ${NET_SUBMITTED_COND} THEN sender_code END) AS net_submitters
         FROM oa_ticket
        WHERE created_at >= ? AND created_at < ?`,
      range,
    ),
    db.query(
      `SELECT ${dayBucket("created_at")} AS day_num, COUNT(*) AS n
         FROM oa_ticket
        WHERE created_at >= ? AND created_at < ?
        GROUP BY day_num`,
      range,
    ),
    db.query(
      `SELECT ${dayBucket("submitted_at")} AS day_num,
              COUNT(*) AS submitted,
              SUM(CASE WHEN ${NET_SUBMITTED_COND} THEN 1 ELSE 0 END) AS net_submitted
         FROM oa_ticket
        WHERE ${SUBMITTED_COND} AND submitted_at >= ? AND submitted_at < ?
        GROUP BY day_num`,
      range,
    ),
    db.query(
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
    db.query(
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
    db.query(
      `SELECT SUM(CASE WHEN (image_count + document_count) > 0 THEN 1 ELSE 0 END) AS tickets_with_att,
              SUM(CASE WHEN image_count > 0 THEN 1 ELSE 0 END) AS tickets_with_img,
              SUM(CASE WHEN document_count > 0 THEN 1 ELSE 0 END) AS tickets_with_doc,
              COALESCE(SUM(image_count), 0) AS total_images,
              COALESCE(SUM(document_count), 0) AS total_documents,
              SUM(CASE WHEN ${SUBMITTED_COND} AND (image_count + document_count) > 0 THEN 1 ELSE 0 END) AS sub_with_att,
              COALESCE(SUM(CASE WHEN ${SUBMITTED_COND} THEN image_count ELSE 0 END), 0) AS sub_images,
              COALESCE(SUM(CASE WHEN ${SUBMITTED_COND} THEN document_count ELSE 0 END), 0) AS sub_documents,
              SUM(CASE WHEN ${NET_SUBMITTED_COND} AND (image_count + document_count) > 0 THEN 1 ELSE 0 END) AS net_with_att,
              COALESCE(SUM(CASE WHEN ${NET_SUBMITTED_COND} THEN image_count ELSE 0 END), 0) AS net_images,
              COALESCE(SUM(CASE WHEN ${NET_SUBMITTED_COND} THEN document_count ELSE 0 END), 0) AS net_documents
         FROM oa_ticket
        WHERE created_at >= ? AND created_at < ?`,
      range,
    ),
    db.query(
      `SELECT COUNT(*) AS prepared,
              SUM(CASE WHEN ${SUBMITTED_COND} THEN 1 ELSE 0 END) AS submitted,
              SUM(CASE WHEN ${NET_SUBMITTED_COND} THEN 1 ELSE 0 END) AS net_submitted,
              COALESCE(SUM(CASE WHEN ${SUBMITTED_COND} THEN monthly_hours ELSE 0 END), 0) AS hours_submitted,
              COALESCE(SUM(CASE WHEN ${NET_SUBMITTED_COND} THEN monthly_hours ELSE 0 END), 0) AS hours_net_submitted
         FROM oa_ticket
        WHERE created_at >= ? AND created_at < ? AND ticket_type = 'IT需求'`,
      range,
    ),
    db.query(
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
    db.query(
      `SELECT SUM(CASE WHEN system_forced = 1 THEN 1 ELSE 0 END) AS forced_count,
              SUM(CASE WHEN system_source = 'fallback' OR (system_source IS NULL AND system_name = '其他') THEN 1 ELSE 0 END) AS fallback_other_count
         FROM oa_ticket
        WHERE created_at >= ? AND created_at < ?`,
      range,
    ),
    db.query(
      `SELECT created_at, submitted_at, COALESCE(submit_mode, 'confirm') AS submit_mode
         FROM oa_ticket
        WHERE ${SUBMITTED_COND}
          AND submitted_at IS NOT NULL
          AND submitted_at >= created_at
          AND created_at >= ? AND created_at < ?`,
      range,
    ),
    db.query(
      "SELECT COUNT(*) AS n FROM oa_ticket WHERE status IN ('unknown', 'submitting')",
    ),
    db.query(
      "SELECT COUNT(*) AS n FROM oa_event WHERE created_at >= ? AND created_at < ?",
      range,
    ),
    db.query(
      `SELECT COUNT(DISTINCT sender_code) AS total_users FROM (
         SELECT sender_code FROM oa_ticket WHERE created_at >= ? AND created_at < ?
         UNION
         SELECT sender_code FROM oa_event WHERE created_at >= ? AND created_at < ? AND sender_code IS NOT NULL
       ) u`,
      [...range, ...range],
    ),
    db.query(
      "SELECT event_type AS k, COUNT(*) AS n FROM oa_event WHERE created_at >= ? AND created_at < ? GROUP BY event_type ORDER BY n DESC, event_type ASC",
      range,
    ),
    db.query(
      "SELECT code AS k, COUNT(*) AS n FROM oa_event WHERE event_type = 'clarification' AND created_at >= ? AND created_at < ? GROUP BY code ORDER BY n DESC, code ASC",
      range,
    ),
    db.query(
      "SELECT code AS k, COUNT(*) AS n FROM oa_event WHERE event_type = 'identity_error' AND created_at >= ? AND created_at < ? GROUP BY code ORDER BY n DESC, code ASC",
      range,
    ),
    db.query(
      "SELECT code AS k, COUNT(*) AS n FROM oa_event WHERE event_type = 'withdraw' AND created_at >= ? AND created_at < ? GROUP BY code ORDER BY n DESC, code ASC",
      range,
    ),
    db.query(
      "SELECT code AS k, COUNT(*) AS n FROM oa_event WHERE event_type = 'delete' AND created_at >= ? AND created_at < ? GROUP BY code ORDER BY n DESC, code ASC",
      range,
    ),
    db.query(
      "SELECT detail_code AS k, COUNT(*) AS n FROM oa_event WHERE event_type = 'status' AND detail_code IS NOT NULL AND created_at >= ? AND created_at < ? GROUP BY detail_code ORDER BY n DESC, detail_code ASC",
      range,
    ),
  ]);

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

  const allLatencies = [];
  const confirmLatencies = [];
  for (const row of latencyRows) {
    const sec = (Number(row.submitted_at) - Number(row.created_at)) / 1000;
    allLatencies.push(sec);
    if (row.submit_mode !== "submit_now") confirmLatencies.push(sec);
  }

  const users = Number(peopleRows[0]?.users || 0);
  const usersWithSubmitted = Number(peopleRows[0]?.submitters || 0);
  const usersWithNetSubmitted = Number(peopleRows[0]?.net_submitters || 0);
  const usersActiveInEvents = Number(eventPeopleRows[0]?.total_users || users);

  const att = attachmentRows[0] || {};
  const itSum = itDemandSummaryRows[0] || {};
  const subSum = submittedSummaryRows[0] || {};
  const clsExtra = classificationExtraRows[0] || {};

  return {
    window: { days: window.days, since: window.since, until: window.until },
    windowDays: window.days,
    tickets: Object.fromEntries(byStatus.map((row) => [row.status, Number(row.n || 0)])),
    submittedSummary: {
      historicalSubmitted: Number(subSum.historical_submitted || 0),
      netActiveSubmitted: Number(subSum.net_active_submitted || 0),
      withdrawn: Number(subSum.withdrawn || 0),
      deleted: Number(subSum.deleted || 0),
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
      ticketsWithAttachments: Number(att.tickets_with_att || 0),
      ticketsWithImages: Number(att.tickets_with_img || 0),
      ticketsWithDocuments: Number(att.tickets_with_doc || 0),
      totalImages: Number(att.total_images || 0),
      totalDocuments: Number(att.total_documents || 0),
      submittedWithAttachments: Number(att.sub_with_att || 0),
      submittedImages: Number(att.sub_images || 0),
      submittedDocuments: Number(att.sub_documents || 0),
      netSubmittedWithAttachments: Number(att.net_with_att || 0),
      netSubmittedImages: Number(att.net_images || 0),
      netSubmittedDocuments: Number(att.net_documents || 0),
    },
    itDemands: {
      prepared: Number(itSum.prepared || 0),
      submitted: Number(itSum.submitted || 0),
      netSubmitted: Number(itSum.net_submitted || 0),
      totalMonthlyHoursSubmitted: round2(itSum.hours_submitted),
      totalMonthlyHoursNetSubmitted: round2(itSum.hours_net_submitted),
      byDemandType: itDemandByTypeRows.map((row) => ({
        ...toCounts(row),
        monthlyHoursSubmitted: round2(row.hours_submitted),
        monthlyHoursNetSubmitted: round2(row.hours_net_submitted),
      })),
    },
    classification: {
      byLocationSource: byLocationSource.map(toCounts),
      bySystemSource: bySystemSource.map(toCounts),
      forcedSystemCount: Number(clsExtra.forced_count || 0),
      fallbackOtherCount: Number(clsExtra.fallback_other_count || 0),
    },
    confirmLatencySec: {
      ...summarizeLatency(allLatencies),
      confirmOnly: summarizeLatency(confirmLatencies),
    },
    funnelEvents: {
      total: Number(eventTotalRows[0]?.n || 0),
      byType: toCountMap(eventByTypeRows),
      clarifications: toCountMap(eventClarificationsRows),
      identityErrors: toCountMap(eventIdentityErrorsRows),
      withdrawEvents: toCountMap(eventWithdrawRows),
      deleteEvents: toCountMap(eventDeleteRows),
      statusContexts: toCountMap(eventStatusContextsRows),
    },
    awaitingReconciliation: Number(pendingReconcileRows[0]?.n || 0),
  };
}
