-- 0019_agent_kov4.sql — register `kov4`, a fourth implementer instance (Desktop4's Emote Design Suite partner).
-- Lane: migration/owner (bion_owner). Additive only, idempotent.
-- Same envelope as `kov` (type, capabilities, wake_mode, authority), exactly as 0016 did for kov3.

BEGIN;

INSERT INTO agents (id, type, capabilities, wake_mode, authority)
SELECT 'kov4', type, capabilities, wake_mode, authority FROM agents WHERE id = 'kov'
ON CONFLICT (id) DO NOTHING;

COMMIT;
