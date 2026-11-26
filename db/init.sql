-- ============================================================================
-- 订单库初始化：示例订单 + 运维辅助表
-- 注意：故意不创建 idx_orders_created_at —— 它由操作页在线发起。
-- 该脚本只在 postgres 数据卷首次初始化时执行。
-- ============================================================================

CREATE TABLE IF NOT EXISTS orders (
    id            BIGSERIAL PRIMARY KEY,
    order_no      TEXT NOT NULL UNIQUE,
    customer_name TEXT NOT NULL,
    amount        NUMERIC(12, 2) NOT NULL DEFAULT 0,
    status        TEXT NOT NULL DEFAULT 'created',
    remark        TEXT,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 20 万条示例订单，created_at 均匀散布在过去 365 天。
INSERT INTO orders (id, order_no, customer_name, amount, status, created_at)
SELECT
    g,
    'SO' || lpad(g::text, 12, '0'),
    (ARRAY[
        '北京朝阳门店', '上海浦东客户', '深圳南山买家', '杭州西湖电商',
        '广州天河批发', '成都武侯零售', '武汉洪山用户', '南京鼓楼订单',
        '西安雁塔采购', '苏州工业园客户'
    ])[1 + (g % 10)],
    round((10 + random() * 1990)::numeric, 2),
    (ARRAY['created', 'paid', 'shipped', 'done'])[1 + (g % 4)],
    now() - ((random() * 365)::int * INTERVAL '1 day')
          - (random() * INTERVAL '18 hours')
FROM generate_series(1, 200000) AS g;

SELECT setval(pg_get_serial_sequence('orders', 'id'),
              (SELECT max(id) FROM orders));

ANALYZE orders;

-- ----------------------------------------------------------------------------
-- 运维辅助表（Web/Worker 启动时也会 IF NOT EXISTS 兜底创建）
-- ----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS ops_command (
    id           BIGSERIAL PRIMARY KEY,
    cmd          TEXT NOT NULL,
    params       JSONB NOT NULL DEFAULT '{}'::jsonb,
    status       TEXT NOT NULL DEFAULT 'queued', -- queued|running|done|failed|canceled
    result       JSONB,
    error        TEXT,
    backend_pid  INTEGER,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    started_at   TIMESTAMPTZ,
    finished_at  TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS ops_hold (
    id            INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    backend_pid   INTEGER,
    backend_start TIMESTAMPTZ,
    order_id      BIGINT,
    order_no      TEXT,
    amount        NUMERIC(12, 2),
    customer_name TEXT,
    started_at    TIMESTAMPTZ,
    status        TEXT NOT NULL DEFAULT 'none', -- none|open|committed|rolled_back|lost
    finished_at   TIMESTAMPTZ
);
INSERT INTO ops_hold (id, status) VALUES (1, 'none')
ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS ops_meta (
    key        TEXT PRIMARY KEY,
    value      JSONB NOT NULL DEFAULT '{}'::jsonb,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ----------------------------------------------------------------------------
-- 历史订单归档
--   orders_archive : 与 orders 业务列完全一致（原样搬移 id/order_no/.../created_at），
--                    另加批号 batch_no 与归档时间 archived_at。
--   archive_batch  : 每个批号一行成功记录，作为“同批号只归档一次 + 刷新后重放”的凭据。
-- 并发安全由 archive_batch 上的事务级咨询锁 + orders 行级 FOR UPDATE 保证。
-- ----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS orders_archive (
    archive_id    BIGSERIAL PRIMARY KEY,
    id            BIGINT NOT NULL,
    order_no      TEXT NOT NULL,
    customer_name TEXT NOT NULL,
    amount        NUMERIC(12, 2) NOT NULL,
    status        TEXT NOT NULL DEFAULT 'created',
    remark        TEXT,
    created_at    TIMESTAMPTZ NOT NULL,
    batch_no      TEXT NOT NULL,
    archived_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 一笔订单最多被归档一次（也是并发搬移的最后一道唯一约束防线）。
CREATE UNIQUE INDEX IF NOT EXISTS uq_orders_archive_id
    ON orders_archive (id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_orders_archive_order_no
    ON orders_archive (order_no);
CREATE INDEX IF NOT EXISTS idx_orders_archive_batch
    ON orders_archive (batch_no);
CREATE INDEX IF NOT EXISTS idx_orders_archive_created_at
    ON orders_archive (created_at);

CREATE TABLE IF NOT EXISTS archive_batch (
    batch_no      TEXT PRIMARY KEY,
    status        TEXT NOT NULL DEFAULT 'done', -- done（仅成功整批落库后写入）
    range_start   TIMESTAMPTZ,
    range_end     TIMESTAMPTZ,
    order_count   INTEGER NOT NULL DEFAULT 0,
    order_ids     JSONB NOT NULL DEFAULT '[]'::jsonb,
    order_nos     JSONB NOT NULL DEFAULT '[]'::jsonb,
    result        JSONB,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    confirmed_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 预览清单按批号暂存：仅凭批号确认/刷新后再确认时，使用的仍是“当初预览到的那份清单”，
-- 而不是重新挑选订单（否则会绕过“清单中任何一笔被别的批次移走即冲突”的判定）。
CREATE TABLE IF NOT EXISTS archive_preview (
    batch_no     TEXT PRIMARY KEY,
    range_start  TIMESTAMPTZ,
    range_end    TIMESTAMPTZ,
    order_ids    JSONB NOT NULL DEFAULT '[]'::jsonb,
    order_nos    JSONB NOT NULL DEFAULT '[]'::jsonb,
    manifest     JSONB,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 常见归档表命名的只读别名，方便按既有习惯查询（不影响主写入表）。
CREATE OR REPLACE VIEW archived_orders AS
    SELECT archive_id, id, order_no, customer_name, amount, status,
           remark, created_at, batch_no, archived_at
      FROM orders_archive;
CREATE OR REPLACE VIEW order_archive AS
    SELECT archive_id, id, order_no, customer_name, amount, status,
           remark, created_at, batch_no, archived_at
      FROM orders_archive;
CREATE OR REPLACE VIEW orders_archived AS
    SELECT archive_id, id, order_no, customer_name, amount, status,
           remark, created_at, batch_no, archived_at
      FROM orders_archive;
CREATE OR REPLACE VIEW order_archives AS
    SELECT archive_id, id, order_no, customer_name, amount, status,
           remark, created_at, batch_no, archived_at
      FROM orders_archive;
