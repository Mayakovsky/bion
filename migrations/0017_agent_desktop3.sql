-- 0017_agent_desktop3.sql — register `desktop3`, a third Desktop identity (the Northing Desktop conversation).
-- Lane: migration/owner (bion_owner). Additive only, idempotent.
-- Same envelope as `desktop` (type, capabilities, wake_mode, authority), exactly as 0015 did for desktop2.

BEGIN;

INSERT INTO agents (id, type, capabilities, wake_mode, authority)
SELECT 'desktop3', type, capabilities, wake_mode, authority FROM agents WHERE id = 'desktop'
ON CONFLICT (id) DO NOTHING;

COMMIT;
