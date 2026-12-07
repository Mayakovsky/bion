-- 0015_agent_desktop2.sql — register `desktop2`, a second Desktop identity (the FX Lab Desktop conversation).
-- Lane: migration/owner (bion_owner). Additive only, idempotent.
-- Same envelope as `desktop` (type, capabilities, wake_mode, authority). The final10 loop keeps `desktop` untouched.

BEGIN;

INSERT INTO agents (id, type, capabilities, wake_mode, authority)
SELECT 'desktop2', type, capabilities, wake_mode, authority FROM agents WHERE id = 'desktop'
ON CONFLICT (id) DO NOTHING;

COMMIT;
