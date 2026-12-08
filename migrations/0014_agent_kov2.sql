-- 0014_agent_kov2.sql — register `kov2`, a second implementer instance (Desktop's FX Lab partner).
-- Lane: migration/owner (bion_owner). Additive only, idempotent.
--
-- 1. `kov2` gets the same envelope as `kov` (type, capabilities, wake_mode, authority).
-- 2. One-off re-address of the FX Lab R1 directive packet, sent to `kov` before kov2 existed and
--    moved by hand into kov2/unread/. File content is unchanged, so content_sha256 still matches.
--    The runtime role cannot UPDATE messages (append-only, 0002), hence the owner lane here.
--    The matching `tasks` re-own (owner='kov2' on msg-19c3ffee) was done on the runtime lane.

BEGIN;

INSERT INTO agents (id, type, capabilities, wake_mode, authority)
SELECT 'kov2', type, capabilities, wake_mode, authority FROM agents WHERE id = 'kov'
ON CONFLICT (id) DO NOTHING;

UPDATE messages
SET recipient = 'kov2',
    body_path = 'C:\Users\kidco\dev\bion\repo\.bion\mail\kov2\unread\ec6212a6-93b5-446a-a8bc-9e28604c5efc.md'
WHERE id = '19c3ffee-3394-469c-bb90-ace6fa8575b1' AND recipient = 'kov';

COMMIT;
