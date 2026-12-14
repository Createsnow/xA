-- oa-workflow-bridge 建表语句（MySQL 5.7+ / 8.x，MariaDB 10.6+）。
-- 与 src/db.mjs 的 MYSQL_SCHEMA 逐字一致（tests/schema-sql.test.mjs 校验），改表时两处一起改。
-- 插件启动时会自动执行建表（IF NOT EXISTS）并为既有老表幂等补齐新增统计列 / 索引（ensureSchema）。

CREATE TABLE IF NOT EXISTS oa_ticket (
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
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS oa_inbox (
    sender_code   CHAR(24) NOT NULL,
    session_codes TEXT     NOT NULL,
    state_json    TEXT     NOT NULL,
    expires_at    BIGINT   NOT NULL,
    updated_at    BIGINT   NOT NULL,
    PRIMARY KEY (sender_code)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS oa_identity (
    mapping_code   CHAR(24)    NOT NULL,
    oa_user_id     VARCHAR(18) NULL,
    miss_code      VARCHAR(64) NULL,
    default_campus VARCHAR(16) NULL,
    default_region VARCHAR(8)  NULL,
    department_id  VARCHAR(18) NULL,
    expires_at     BIGINT      NOT NULL,
    PRIMARY KEY (mapping_code)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS oa_event (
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
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
