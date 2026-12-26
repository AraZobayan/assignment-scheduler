export const OUTBOX_SCHEMA = `
  CREATE TABLE IF NOT EXISTS outbox (
    id uuid PRIMARY KEY,
    event_key text NOT NULL,
    aggregate_type text NOT NULL DEFAULT 'schedule',
    aggregate_id uuid NOT NULL,
    event_type text NOT NULL,
    payload jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    available_at timestamptz NOT NULL DEFAULT now(),
    dispatched_at timestamptz,
    attempts integer NOT NULL DEFAULT 0,
    last_error text,
    locked_at timestamptz,
    locked_by text
  );

  -- 兼容 PR #2 已经创建过的旧 outbox 表。旧数据没有 event_key 时用行 id 回填，
  -- 保证升级后仍然非空、唯一且可以继续转发。
  ALTER TABLE outbox ADD COLUMN IF NOT EXISTS event_key text;
  ALTER TABLE outbox ADD COLUMN IF NOT EXISTS aggregate_type text NOT NULL DEFAULT 'schedule';
  ALTER TABLE outbox ADD COLUMN IF NOT EXISTS available_at timestamptz;
  ALTER TABLE outbox ADD COLUMN IF NOT EXISTS attempts integer NOT NULL DEFAULT 0;
  ALTER TABLE outbox ADD COLUMN IF NOT EXISTS last_error text;
  ALTER TABLE outbox ADD COLUMN IF NOT EXISTS locked_at timestamptz;
  ALTER TABLE outbox ADD COLUMN IF NOT EXISTS locked_by text;
  UPDATE outbox
     SET event_key = event_type || ':' || aggregate_id::text || ':' || id::text
   WHERE event_key IS NULL;
  UPDATE outbox SET available_at = created_at WHERE available_at IS NULL;
  ALTER TABLE outbox ALTER COLUMN event_key SET NOT NULL;
  ALTER TABLE outbox ALTER COLUMN available_at SET DEFAULT now();
  ALTER TABLE outbox ALTER COLUMN available_at SET NOT NULL;

  CREATE UNIQUE INDEX IF NOT EXISTS outbox_event_key_unique ON outbox(event_key);
  CREATE INDEX IF NOT EXISTS outbox_pending ON outbox(created_at) WHERE dispatched_at IS NULL;
  CREATE INDEX IF NOT EXISTS outbox_dispatch_due
    ON outbox(available_at, created_at)
    WHERE dispatched_at IS NULL;
`
