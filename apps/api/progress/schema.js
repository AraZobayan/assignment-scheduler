export const PROGRESS_SCHEMA = `
  ALTER TABLE schedules ADD COLUMN IF NOT EXISTS progress_version integer NOT NULL DEFAULT 0;
  CREATE TABLE IF NOT EXISTS task_progress (
    id uuid PRIMARY KEY,
    owner_id uuid NOT NULL,
    schedule_id uuid NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
    item_id text NOT NULL,
    assignment_id text NOT NULL,
    task_id text NOT NULL,
    actual_minutes integer NOT NULL,
    remaining_minutes integer NOT NULL,
    status text NOT NULL CHECK (status IN ('partial', 'done', 'skipped')),
    revision integer NOT NULL DEFAULT 1,
    recorded_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (owner_id, schedule_id, item_id)
  );
  CREATE INDEX IF NOT EXISTS task_progress_schedule_idx
    ON task_progress(owner_id, schedule_id);
  CREATE INDEX IF NOT EXISTS task_progress_task_idx
    ON task_progress(owner_id, task_id);
  CREATE TABLE IF NOT EXISTS task_progress_versions (
    owner_id uuid NOT NULL,
    assignment_id text NOT NULL,
    task_id text NOT NULL,
    version integer NOT NULL DEFAULT 0,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (owner_id, assignment_id, task_id)
  );
  INSERT INTO task_progress_versions (owner_id, assignment_id, task_id, version, updated_at)
  SELECT owner_id, assignment_id, task_id, SUM(revision)::integer, MAX(recorded_at)
  FROM task_progress
  GROUP BY owner_id, assignment_id, task_id
  ON CONFLICT (owner_id, assignment_id, task_id) DO NOTHING;
`
