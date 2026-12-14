/**
 * MySQL 连接与表结构。业务代码只通过 `db.query(sql, params)`（返回行数组）和
 * `db.run(sql, params)`（返回 affectedRows）访问数据库，单元测试用 SQLite 实现同一接口。
 *
 * 时间统一存毫秒（BIGINT），不依赖 MySQL 时区。JSON 存 TEXT，由插件自己序列化。
 */

export const ACTIVE_TICKET_STATUSES = Object.freeze(["awaiting_confirmation", "submitting", "unknown"]);

/**
 * oa_ticket：一张确认单一行（待确认 → 提交中 / 待对账 → 已提交 / 已撤回 / 已删除 / 已取消 / 已过期 / 被拒）。
 *   业务统计列（ticket_type / system_name / location / demand_type / monthly_hours / chat_type /
 *   location_source / system_source / system_forced / submit_mode / image_count / document_count /
 *   requester_dept_id / close_reason / submitted_at / withdrawn_at / deleted_at）在终态后保留，
 *   仅描述与附件清单（draft_json / staged_json）清零，供复盘统计与审计。
 * active_sender：仍占「同一人全局一张待确认」名额（待确认 / 提交中 / 待对账）时等于 sender_code，
 *   结束后置 NULL；唯一索引在库层面兜底「同一人全局一张」。由 store.mjs 随状态一起写。
 * oa_inbox：每人一行，收到但还没进工单的附件（hook 一收到就落盘入库），带去重键与会话码。
 * oa_identity：企微发送人 → OA 人员 id / 园区 / 部门 id 缓存（命中 24 小时，查不到的负缓存 10 分钟）。
 * oa_event：无敏感信息的工具调用与漏斗审计事件（追问、身份失败、建单、撤回/删除失败等），永久留存供复盘。
 */
export const MYSQL_SCHEMA = Object.freeze([
  `CREATE TABLE IF NOT EXISTS oa_ticket (
    confirmation_id    VARCHAR(64)   NOT NULL,
    external_ticket_id VARCHAR(32)   NOT NULL,
    sender_code        CHAR(24)      NOT NULL,
    session_code       CHAR(24)      NOT NULL,
    chat_type          VARCHAR(16)   NULL,
    status             VARCHAR(24)   NOT NULL,
    active_sender      CHAR(24)      NULL,
    oa_requester_id    VARCHAR(18)   NULL,
    requester_dept_id  VARCHAR(18)   NULL,
    ticket_type        VARCHAR(16)   NULL,
    system_name        VARCHAR(80)   NULL,
    location           VARCHAR(8)    NULL,
    demand_type        VARCHAR(80)   NULL,
    monthly_hours      DECIMAL(10,2) NULL,
    location_source    VARCHAR(16)   NULL,
    system_source      VARCHAR(32)   NULL,
    system_forced      TINYINT(1)    NOT NULL DEFAULT 0,
    submit_mode        VARCHAR(16)   NULL,
    image_count        INT           NOT NULL DEFAULT 0,
    document_count     INT           NOT NULL DEFAULT 0,
    draft_json         MEDIUMTEXT    NULL,
    staged_json        TEXT          NULL,
    request_id         VARCHAR(32)   NULL,
    error_code         VARCHAR(64)   NULL,
    close_reason       VARCHAR(32)   NULL,
    submitted_at       BIGINT        NULL,
    withdrawn_at       BIGINT        NULL,
    deleted_at         BIGINT        NULL,
    expires_at         BIGINT        NOT NULL,
    created_at         BIGINT        NOT NULL,
    updated_at         BIGINT        NOT NULL,
    PRIMARY KEY (confirmation_id),
    UNIQUE KEY uk_active_sender (active_sender),
    KEY idx_external_ticket (external_ticket_id, created_at),
    KEY idx_sender_updated (sender_code, updated_at),
    KEY idx_sender_status_updated (sender_code, status, updated_at),
    KEY idx_request_id (request_id),
    KEY idx_status_expires (status, expires_at),
    KEY idx_created_at (created_at),
    KEY idx_submitted_at (submitted_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS oa_inbox (
    sender_code   CHAR(24) NOT NULL,
    session_codes TEXT     NOT NULL,
    state_json    TEXT     NOT NULL,
    expires_at    BIGINT   NOT NULL,
    updated_at    BIGINT   NOT NULL,
    PRIMARY KEY (sender_code)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS oa_identity (
    mapping_code   CHAR(24)    NOT NULL,
    oa_user_id     VARCHAR(18) NULL,
    miss_code      VARCHAR(64) NULL,
    default_campus VARCHAR(16) NULL,
    default_region VARCHAR(8)  NULL,
    department_id  VARCHAR(18) NULL,
    expires_at     BIGINT      NOT NULL,
    PRIMARY KEY (mapping_code)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS oa_event (
    event_id        VARCHAR(40) NOT NULL,
    event_type      VARCHAR(32) NOT NULL,
    action          VARCHAR(24) NOT NULL,
    code            VARCHAR(64) NOT NULL,
    sender_code     CHAR(24)    NULL,
    session_code    CHAR(24)    NULL,
    chat_type       VARCHAR(16) NULL,
    confirmation_id VARCHAR(64) NULL,
    request_id      VARCHAR(32) NULL,
    ticket_type     VARCHAR(16) NULL,
    system_name     VARCHAR(80) NULL,
    detail_code     VARCHAR(64) NULL,
    created_at      BIGINT      NOT NULL,
    PRIMARY KEY (event_id),
    KEY idx_event_created (created_at),
    KEY idx_event_type_code (event_type, code, created_at),
    KEY idx_event_sender (sender_code, created_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
]);

export const TABLES = Object.freeze(["oa_ticket", "oa_inbox", "oa_identity", "oa_event"]);

/** 老库升级时幂等补齐的列（保持单文件 sql/schema.sql，不拆增量迁移文件，不丢失既有台账数据）。 */
export const BACKFILL_COLUMNS = Object.freeze({
  oa_ticket: Object.freeze([
    { name: "chat_type", ddl: "VARCHAR(16) NULL AFTER session_code" },
    { name: "requester_dept_id", ddl: "VARCHAR(18) NULL AFTER oa_requester_id" },
    { name: "demand_type", ddl: "VARCHAR(80) NULL AFTER location" },
    { name: "monthly_hours", ddl: "DECIMAL(10,2) NULL AFTER demand_type" },
    { name: "location_source", ddl: "VARCHAR(16) NULL AFTER monthly_hours" },
    { name: "system_source", ddl: "VARCHAR(32) NULL AFTER location_source" },
    { name: "system_forced", ddl: "TINYINT(1) NOT NULL DEFAULT 0 AFTER system_source" },
    { name: "submit_mode", ddl: "VARCHAR(16) NULL AFTER system_forced" },
    { name: "image_count", ddl: "INT NOT NULL DEFAULT 0 AFTER submit_mode" },
    { name: "document_count", ddl: "INT NOT NULL DEFAULT 0 AFTER image_count" },
    { name: "close_reason", ddl: "VARCHAR(32) NULL AFTER error_code" },
    { name: "withdrawn_at", ddl: "BIGINT NULL AFTER submitted_at" },
    { name: "deleted_at", ddl: "BIGINT NULL AFTER withdrawn_at" },
  ]),
  oa_identity: Object.freeze([
    { name: "default_campus", ddl: "VARCHAR(16) NULL AFTER miss_code" },
    { name: "default_region", ddl: "VARCHAR(8) NULL AFTER default_campus" },
    { name: "department_id", ddl: "VARCHAR(18) NULL AFTER default_region" },
  ]),
});

const BACKFILL_INDEXES = Object.freeze({
  oa_ticket: Object.freeze([
    { name: "idx_sender_status_updated", ddl: "(sender_code, status, updated_at)" },
    { name: "idx_request_id", ddl: "(request_id)" },
    { name: "idx_created_at", ddl: "(created_at)" },
    { name: "idx_submitted_at", ddl: "(submitted_at)" },
  ]),
});


export async function createMysqlDb(
  mysqlConfig,
  { password = process.env.OA_MYSQL_PASSWORD, connectionLimit = 10 } = {},
) {
  if (!String(password || "").trim()) {
    const error = new Error("OA_MYSQL_PASSWORD is not configured");
    error.code = "DB_UNAVAILABLE";
    throw error;
  }
  const limit = Number.isFinite(Number(connectionLimit)) && Number(connectionLimit) > 0
    ? Math.trunc(Number(connectionLimit))
    : 10;
  const mysql = await import("mysql2/promise");
  const pool = mysql.createPool({
    host: mysqlConfig.host,
    port: mysqlConfig.port,
    user: mysqlConfig.user,
    password: String(password).trim(),
    database: mysqlConfig.database,
    charset: "utf8mb4",
    connectionLimit: limit,
    connectTimeout: 10_000,
    enableKeepAlive: true,
  });
  return {
    async query(sql, params = []) {
      const [rows] = await pool.query(sql, params);
      return rows;
    },
    async run(sql, params = []) {
      const [result] = await pool.query(sql, params);
      return Number(result?.affectedRows || 0);
    },
    async close() {
      await pool.end();
    },
  };
}

async function inspectColumns(db, table) {
  try {
    const rows = await db.query(`SHOW COLUMNS FROM ${table}`);
    return {
      dialect: "mysql",
      columns: new Set(rows.map((row) => String(row.Field ?? row.field ?? "").toLowerCase())),
    };
  } catch {
    const rows = await db.query(`PRAGMA table_info(${table})`);
    return {
      dialect: "sqlite",
      columns: new Set(rows.map((row) => String(row.name ?? "").toLowerCase())),
    };
  }
}

async function inspectMysqlIndexes(db, table) {
  const rows = await db.query(`SHOW INDEX FROM ${table}`);
  return new Set(rows.map((row) => String(row.Key_name ?? row.key_name ?? "").toLowerCase()));
}

export async function ensureSchema(
  db,
  schema = MYSQL_SCHEMA,
  { migrate = String(process.env.OA_AUTO_SCHEMA_MIGRATE ?? "true").trim().toLowerCase() !== "false" } = {},
) {
  for (const statement of schema) await db.run(statement);
  if (!migrate) return;
  for (const [table, additions] of Object.entries(BACKFILL_COLUMNS)) {
    const { dialect, columns } = await inspectColumns(db, table);
    for (const col of additions) {
      if (columns.has(col.name.toLowerCase())) continue;
      const ddl = dialect === "mysql" ? col.ddl : col.ddl.replace(/\s+AFTER\s+\w+$/i, "");
      await db.run(`ALTER TABLE ${table} ADD COLUMN ${col.name} ${ddl}`);
    }
    if (dialect === "mysql" && BACKFILL_INDEXES[table]) {
      const indexes = await inspectMysqlIndexes(db, table);
      for (const idx of BACKFILL_INDEXES[table]) {
        if (indexes.has(idx.name.toLowerCase())) continue;
        await db.run(`ALTER TABLE ${table} ADD KEY ${idx.name} ${idx.ddl}`);
      }
    }
  }
}

/** 只读检查：能连上、四张表及全部复盘统计列都在。不建表、不写数据。 */
export async function checkSchema(db) {
  await db.query("SELECT 1");
  for (const table of TABLES) {
    await db.query(`SELECT 1 FROM ${table} LIMIT 1`);
  }
  for (const [table, additions] of Object.entries(BACKFILL_COLUMNS)) {
    const cols = additions.map((col) => col.name).join(", ");
    await db.query(`SELECT ${cols} FROM ${table} LIMIT 1`);
  }
}
