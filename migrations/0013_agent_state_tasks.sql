-- 0013_agent_state_tasks.sql — directive tasks + the agent_status view (coordination overhaul §7.4).
-- Lane: migration/owner (bion_owner). Additive only.
--
-- 1. Two new task statuses for directive tasks: `queued` (a directive-class packet was sent) and
--    `claimed` (its recipient consumed it). The first `bion state <agent> working` after the claim
--    moves it to the existing `in_progress`; a done/next report closes it (`done`), a blocked
--    report sets `blocked`. Both new values sit outside selectAutoWork()'s `IN ('backlog','ready')`
--    filter, so Auto Mode never picks a directive task up on its own.
-- 2. `tasks.message_ref`: the message id the task came from (nullable; ordinary tasks have none).
-- 3. `agent_status`: one row per agent, from the DB alone (no files), so Desktop's read-only lane
--    can see an agent's state, current task, unread count and last packets in and out.

BEGIN;

ALTER TABLE tasks DROP CONSTRAINT tasks_status_check;
ALTER TABLE tasks ADD CONSTRAINT tasks_status_check
  CHECK (status IN ('backlog','ready','queued','claimed','in_progress','blocked','done','failed','superseded'));

ALTER TABLE tasks ADD COLUMN IF NOT EXISTS message_ref text;
CREATE INDEX IF NOT EXISTS tasks_message_ref_idx ON tasks (message_ref);
GRANT INSERT (message_ref) ON tasks TO bion_rw;

CREATE INDEX IF NOT EXISTS events_kind_ts_idx ON events (kind, ts DESC);

CREATE OR REPLACE VIEW agent_status AS
SELECT
  a.id AS agent,
  st.payload->>'state'                        AS state,
  st.ts                                       AS since,
  st.payload->>'session_id'                   AS session_id,
  st.payload->>'cwd'                          AS cwd,
  ct.id                                       AS current_task,
  ct.status                                   AS current_task_status,
  now() - ct.updated                          AS current_task_age,
  (SELECT count(*) FROM messages m
     WHERE m.recipient = a.id
       AND NOT EXISTS (SELECT 1 FROM message_consumptions c WHERE c.message_id = m.id)) AS unread_count,
  li.id AS last_in_id,  li.ts AS last_in_ts,
  lo.id AS last_out_id, lo.ts AS last_out_ts
FROM agents a
LEFT JOIN LATERAL (
  SELECT e.ts, e.payload FROM events e
  WHERE e.kind = 'agent.state' AND e.payload->>'agent' = a.id
  ORDER BY e.ts DESC LIMIT 1) st ON true
LEFT JOIN LATERAL (
  SELECT t.id, t.status, t.updated FROM tasks t
  WHERE t.owner = a.id AND t.status IN ('claimed','in_progress')
  ORDER BY t.updated DESC LIMIT 1) ct ON true
LEFT JOIN LATERAL (
  SELECT m.id, m.ts FROM messages m WHERE m.recipient = a.id ORDER BY m.ts DESC LIMIT 1) li ON true
LEFT JOIN LATERAL (
  SELECT m.id, m.ts FROM messages m WHERE m.sender = a.id ORDER BY m.ts DESC LIMIT 1) lo ON true;

GRANT SELECT ON agent_status TO bion_rw;

-- bion_desktop_ro is created outside the migrations (see 0008's note), so a fresh test database
-- may not have it: grant only where the role exists.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bion_desktop_ro') THEN
    GRANT SELECT ON agent_status TO bion_desktop_ro;
  END IF;
END $$;

COMMIT;
