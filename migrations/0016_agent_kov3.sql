-- 0016_agent_kov3.sql — register `kov3`, a third implementer instance (Desktop3's Northing partner).
-- Lane: migration/owner (bion_owner). Additive only, idempotent.
-- Same envelope as `kov` (type, capabilities, wake_mode, authority), exactly as 0014 did for kov2.

BEGIN;

INSERT INTO agents (id, type, capabilities, wake_mode, authority)
SELECT 'kov3', type, capabilities, wake_mode, authority FROM agents WHERE id = 'kov'
ON CONFLICT (id) DO NOTHING;

COMMIT;
