-- VoiceOfCustomer schema (idempotent) · เวลาทั้งหมดเป็น timestamptz แสดงผล Asia/Bangkok
SET timezone = 'Asia/Bangkok';

CREATE TABLE IF NOT EXISTS users (
  id            SERIAL PRIMARY KEY,
  username      TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL CHECK (role IN ('staff','reviewer','admin')),
  site_code     TEXT,                       -- หน่วย U1 / U2 สำหรับ staff
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS sessions (
  token      TEXT PRIMARY KEY,
  user_id    INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL DEFAULT now() + interval '12 hours'
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS batches (
  id         SERIAL PRIMARY KEY,
  user_id    INT NOT NULL REFERENCES users(id),
  label      TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_batches_user ON batches(user_id);

CREATE TABLE IF NOT EXISTS items (
  id              BIGSERIAL PRIMARY KEY,
  batch_id        INT REFERENCES batches(id) ON DELETE CASCADE,
  user_id         INT NOT NULL REFERENCES users(id),
  seq             BIGINT NOT NULL UNIQUE,   -- ลำดับ FIFO จาก dispatcher_state.seq_counter
  state           TEXT NOT NULL DEFAULT 'queued'
                  CHECK (state IN ('queued','dispatching','done','failed')),
  status          TEXT NOT NULL DEFAULT 'pending',      -- สถานะที่แสดง (หลัง override)
  original_status TEXT,                                 -- สถานะจาก AI ก่อน override
  attempts        INT NOT NULL DEFAULT 0,
  urgent          BOOLEAN NOT NULL DEFAULT FALSE,
  filename        TEXT NOT NULL,                        -- ลำดับในชุด เริ่มที่ "1" (data-item)
  text            TEXT NOT NULL,                        -- ข้อความลูกค้า
  upstream        TEXT,                                 -- เซิร์ฟเวอร์ที่ตอบ (X-Upstream)
  request_id      TEXT UNIQUE,                          -- idempotency key
  raw             JSONB,                                -- ผลดิบจาก AI
  answer          TEXT,
  lease_until     TIMESTAMPTZ,
  received_at     TIMESTAMPTZ NOT NULL DEFAULT now(),   -- แสดงเป็น Asia/Bangkok
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- รองรับฐานเดิมที่สร้างก่อนมีคอลัมน์ text
ALTER TABLE items ADD COLUMN IF NOT EXISTS text TEXT NOT NULL DEFAULT '';
-- ดัชนี Outbox: dispatcher ดึงงาน queued ตาม urgent แล้ว seq
CREATE INDEX IF NOT EXISTS idx_items_outbox ON items (urgent DESC, seq) WHERE state = 'queued';
CREATE INDEX IF NOT EXISTS idx_items_lease ON items (lease_until) WHERE state = 'dispatching';
CREATE INDEX IF NOT EXISTS idx_items_batch ON items (batch_id);
CREATE INDEX IF NOT EXISTS idx_items_user ON items (user_id, received_at DESC);
CREATE INDEX IF NOT EXISTS idx_items_state ON items (state);

CREATE TABLE IF NOT EXISTS attempts (
  id          BIGSERIAL PRIMARY KEY,
  item_id     BIGINT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  attempt_no  INT NOT NULL,
  upstream    TEXT,
  http_status INT,
  ok          BOOLEAN NOT NULL DEFAULT FALSE,
  error       TEXT,
  started_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_attempts_item ON attempts(item_id);

-- append-only: ห้าม UPDATE/DELETE
CREATE TABLE IF NOT EXISTS overrides (
  id          BIGSERIAL PRIMARY KEY,
  item_id     BIGINT NOT NULL REFERENCES items(id),
  reviewer_id INT NOT NULL REFERENCES users(id),
  from_status TEXT,
  to_status   TEXT NOT NULL,
  reason      TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_overrides_item ON overrides(item_id, id);

CREATE OR REPLACE FUNCTION overrides_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'overrides is append-only';
END $$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_overrides_append_only ON overrides;
CREATE TRIGGER trg_overrides_append_only
  BEFORE UPDATE OR DELETE ON overrides
  FOR EACH ROW EXECUTE FUNCTION overrides_append_only();

CREATE TABLE IF NOT EXISTS dispatcher_state (
  id            INT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  paused        BOOLEAN NOT NULL DEFAULT FALSE,
  seq_counter   BIGINT NOT NULL DEFAULT 0,
  urgent_streak INT NOT NULL DEFAULT 0
);
INSERT INTO dispatcher_state (id) VALUES (1) ON CONFLICT DO NOTHING;
