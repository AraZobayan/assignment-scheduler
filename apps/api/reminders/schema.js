export const REMINDER_SCHEMA = `
  CREATE TABLE IF NOT EXISTS user_profiles (
    owner_id text PRIMARY KEY,
    nickname text NOT NULL DEFAULT '同学',
    email text,
    verified_at timestamptz,
    challenge text,
    expires_at timestamptz,
    failures integer NOT NULL DEFAULT 0,
    CHECK ((email IS NULL) = (verified_at IS NULL))
  );
  CREATE TABLE IF NOT EXISTS mail_limits (
    bucket text PRIMARY KEY,
    expires_at timestamptz NOT NULL,
    uses integer NOT NULL
  );

  CREATE TABLE IF NOT EXISTS schema_migrations (
    name text PRIMARY KEY,
    applied_at timestamptz NOT NULL DEFAULT now()
  );

  CREATE TABLE IF NOT EXISTS reminder_settings (
    owner_id text PRIMARY KEY,
    settings jsonb NOT NULL,
    version integer NOT NULL DEFAULT 1,
    updated_at timestamptz NOT NULL DEFAULT now()
  );

  CREATE TABLE IF NOT EXISTS reminders (
    id uuid PRIMARY KEY,
    owner_id text NOT NULL,
    schedule_id uuid NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
    schedule_version integer NOT NULL,
    kind text NOT NULL,
    assignment_id text NOT NULL,
    task_id text,
    item_id text,
    course text NOT NULL,
    title text NOT NULL,
    reference_at timestamptz NOT NULL,
    trigger_at timestamptz NOT NULL,
    lead_minutes integer NOT NULL,
    channel text NOT NULL,
    channels jsonb NOT NULL,
    channel_index integer NOT NULL DEFAULT 0,
    dedupe_key text NOT NULL,
    status text NOT NULL DEFAULT 'PENDING',
    attempts integer NOT NULL DEFAULT 0,
    retry_at timestamptz,
    quiet_until timestamptz,
    next_attempt_at timestamptz,
    lease_until timestamptz,
    delivered_at timestamptz,
    delivered_channel text,
    last_error text,
    acked_at timestamptz,
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    UNIQUE (dedupe_key)
  );
  ALTER TABLE reminders ADD COLUMN IF NOT EXISTS retry_at timestamptz;
  ALTER TABLE reminders ADD COLUMN IF NOT EXISTS quiet_until timestamptz;
  CREATE INDEX IF NOT EXISTS reminder_owner_trigger
    ON reminders(owner_id, trigger_at, id);
  CREATE INDEX IF NOT EXISTS reminder_pending_due
    ON reminders(next_attempt_at, id)
    WHERE status = 'PENDING';

  CREATE TABLE IF NOT EXISTS reminder_deliveries (
    id uuid PRIMARY KEY,
    reminder_id uuid NOT NULL REFERENCES reminders(id) ON DELETE CASCADE,
    channel text NOT NULL,
    attempt_no integer NOT NULL,
    outcome text NOT NULL,
    error text,
    provider_message_id text,
    attempted_at timestamptz NOT NULL,
    UNIQUE (reminder_id, channel, attempt_no)
  );
  CREATE INDEX IF NOT EXISTS reminder_delivery_timeline
    ON reminder_deliveries(reminder_id, attempted_at, id);
`
