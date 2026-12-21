-- 0020_agent_desktop4.sql — register `desktop4`, a fourth Desktop identity (the Emote Design Suite Desktop conversation).
-- Lane: migration/owner (bion_owner). Additive only, idempotent.
-- Same envelope as `desktop` (type, capabilities, wake_mode, authority), exactly as 0017 did for desktop3.

BEGIN;

INSERT INTO agents (id, type, capabilities, wake_mode, authority)
SELECT 'desktop4', type, capabilities, wake_mode, authority FROM agents WHERE id = 'desktop'
ON CONFLICT (id) DO NOTHING;

COMMIT;
