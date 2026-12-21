-- 0018_session_login.sql: what bion_session may do (R9, 21 Dec 2026). Lane: migration/owner (bion_owner).
--
-- Agent sessions used to run on the daemon's login (bion_rw), inherited from its environment along with the owner's. They now have
-- their own, with exactly what the bion CLI and hooks run: send, read and consume mail; record state; read, create, bind and close
-- tasks. No decisions, fdqs, invariants, artifacts, agents or projects table; no task title, owner, priority or `ratified` change;
-- nothing deleted, and mail and events only added.
--
-- The role itself needs a superuser: scripts/logins.sh creates it. Failing here is deliberate: skipping the grants would record this
-- file as applied and leave the login without rights.

BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bion_session') THEN
    RAISE EXCEPTION 'role bion_session does not exist: run bash scripts/logins.sh first';
  END IF;
END $$;

GRANT SELECT, INSERT ON messages, message_consumptions, events TO bion_session;

GRANT SELECT ON tasks TO bion_session;
GRANT INSERT (id, title, description, owner, priority, status, dependencies, project, message_ref) ON tasks TO bion_session;
GRANT UPDATE (status, branch, updated) ON tasks TO bion_session;

-- a send publishes its own packet; a phone push is only queued, the daemon sends it
GRANT SELECT ON outbox TO bion_session;
GRANT INSERT (kind, payload, dedup_key) ON outbox TO bion_session;
GRANT UPDATE (status, done_at, attempts) ON outbox TO bion_session;

GRANT SELECT ON agent_status TO bion_session;

COMMIT;
