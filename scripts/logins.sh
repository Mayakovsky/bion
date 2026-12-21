#!/usr/bin/env bash
# logins.sh [--rotate]: Bion's three database logins, their passwords, and the files that hold them. The only writer of those files.
#
#   bion_owner    owns the schema. .env.owner, read by migrations and the ratify scripts.
#   bion_rw       the daemon. .env.local, with the phone topic and the modes (other lines there are kept).
#   bion_session  every CLI verb, hook and mail server, so every agent session. .env.session. Rights: migrations/0018.
#
# Without --rotate it reuses the stored passwords. --rotate makes three new ones: stop the daemon first (restart-daemon.ps1
# -RotateLogins does both). Clients that read their login once at start (Desktop's mail servers) must be restarted afterwards.
# Prints no password. If it is cut off, run it again without --rotate: it finishes with the passwords it had made.
set -euo pipefail

PGBIN="${BION_PGBIN:-/c/Program Files/PostgreSQL/16/bin}"
PGPORT="${BION_PGPORT:-5433}"
SECRETS_DIR="$HOME/.bion-pg"
REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ROTATE=""; [ "${1:-}" = "--rotate" ] && ROTATE=1
umask 077

say() { echo "[logins] $*"; }
gen() { node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"; }
psql_as() { local role="$1" pw="$2" db="$3"; shift 3; PGPASSWORD="$pw" "$PGBIN/psql" -h 127.0.0.1 -p "$PGPORT" -U "$role" -d "$db" -w -v ON_ERROR_STOP=1 "$@"; }
super() { psql_as bion_super "$(cat "$SECRETS_DIR/.superpw")" "$@"; }
can() { psql_as "$1" "$2" bion -qtAc 'SELECT 1' >/dev/null 2>&1; }
# put <file> <name> <value>: set one line and keep the others; an empty value removes the line
put() {
  touch "$1"
  { grep -vE "^$2=" "$1" || true; if [ -n "$3" ]; then printf '%s=%s\n' "$2" "$3"; fi; } > "$1.tmp"
  mv "$1.tmp" "$1"
}

super postgres -qtAc 'SELECT 1' >/dev/null || { say "STOP: cannot sign in as bion_super; nothing was changed"; exit 1; }

# 1) passwords: the new ones are on disk before the server knows them
old_owner="$(cat "$SECRETS_DIR/.ownerpw" 2>/dev/null || true)"; old_rw="$(cat "$SECRETS_DIR/.rwpw" 2>/dev/null || true)"
for f in owner rw session; do
  if [ -n "$ROTATE" ] || { [ ! -f "$SECRETS_DIR/.${f}pw" ] && [ ! -f "$SECRETS_DIR/.${f}pw.new" ]; }; then gen > "$SECRETS_DIR/.${f}pw.new"; fi
  [ -f "$SECRETS_DIR/.${f}pw.new" ] || cp "$SECRETS_DIR/.${f}pw" "$SECRETS_DIR/.${f}pw.new"
done
OWNERPW="$(cat "$SECRETS_DIR/.ownerpw.new")"; RWPW="$(cat "$SECRETS_DIR/.rwpw.new")"; SESSIONPW="$(cat "$SECRETS_DIR/.sessionpw.new")"

# 2) roles and passwords, all or none; kept out of the server log even if a statement fails
super postgres -q <<SQL
SET log_statement = 'none'; SET log_min_error_statement = 'panic'; SET log_min_duration_statement = -1;
BEGIN;
DO \$\$ DECLARE r text; BEGIN
  FOREACH r IN ARRAY ARRAY['bion_owner','bion_rw','bion_session'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN EXECUTE format('CREATE ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE', r); END IF;
  END LOOP;
  -- Desktop's read-only connector: migrations 0008 and 0009 name it, so a fresh cluster needs the role; its login is set up by hand
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bion_desktop_ro') THEN CREATE ROLE bion_desktop_ro NOLOGIN; END IF;
END \$\$;
ALTER ROLE bion_owner PASSWORD '$OWNERPW';
ALTER ROLE bion_rw PASSWORD '$RWPW';
ALTER ROLE bion_session PASSWORD '$SESSIONPW';
COMMIT;
SQL
for f in owner rw session; do mv "$SECRETS_DIR/.${f}pw.new" "$SECRETS_DIR/.${f}pw"; done

# 3) who may connect (the runtime roles own nothing, so append-only binds them)
HAS_TEST=""; super postgres -tAc "SELECT 1 FROM pg_database WHERE datname='bion_test'" | grep -q 1 && HAS_TEST=1
for db in bion ${HAS_TEST:+bion_test}; do
  super "$db" -q <<SQL
REVOKE ALL ON DATABASE $db FROM PUBLIC;
GRANT CONNECT ON DATABASE $db TO bion_owner, bion_rw, bion_session;
ALTER SCHEMA public OWNER TO bion_owner;
REVOKE CREATE ON SCHEMA public FROM PUBLIC, bion_rw, bion_session;
GRANT USAGE ON SCHEMA public TO bion_rw, bion_session;
SQL
done

# 4) the daemon's and the owner's files, then the migrations. The session file comes last: until it exists the CLI uses .env.local
url() { echo "postgresql://$1:$2@127.0.0.1:$PGPORT/$3"; }
put "$REPO_ROOT/.env.local" BION_DATABASE_URL "$(url bion_rw "$RWPW" bion)"
put "$REPO_ROOT/.env.owner" BION_MIGRATE_URL "$(url bion_owner "$OWNERPW" bion)"
put "$REPO_ROOT/.env.local" BION_MIGRATE_URL ""
if [ -n "$HAS_TEST" ]; then
  put "$REPO_ROOT/.env.test" BION_DATABASE_URL "$(url bion_rw "$RWPW" bion_test)"
  put "$REPO_ROOT/.env.test" BION_SESSION_URL "$(url bion_session "$SESSIONPW" bion_test)"
  put "$REPO_ROOT/.env.test" BION_MIGRATE_URL "$(url bion_owner "$OWNERPW" bion_test)"
  for v in BION_NTFY_URL BION_NTFY_TOKEN; do grep -q "^$v=" "$REPO_ROOT/.env.test" || echo "$v=" >> "$REPO_ROOT/.env.test"; done
fi
(cd "$REPO_ROOT" && BION_MIGRATE_URL="$(url bion_owner "$OWNERPW" bion)" node node_modules/tsx/dist/cli.mjs src/db/migrate.ts)
put "$REPO_ROOT/.env.session" BION_DATABASE_URL "$(url bion_session "$SESSIONPW" bion)"

# 5) prove it
fail=""
can bion_owner "$OWNERPW" && can bion_rw "$RWPW" && can bion_session "$SESSIONPW" || { say "FAILED: a new login does not work"; fail=1; }
psql_as bion_session "$SESSIONPW" bion -qtAc 'SELECT count(*) FROM messages' >/dev/null || { say "FAILED: bion_session cannot read the mail"; fail=1; }
if [ -n "$ROTATE" ]; then
  # connections made on the old passwords end too
  super postgres -qtAc "SELECT count(pg_terminate_backend(pid)) FROM pg_stat_activity WHERE usename IN ('bion_owner','bion_rw','bion_session')" >/dev/null
  if [ -n "$old_owner" ] && can bion_owner "$old_owner"; then say "FAILED: the old bion_owner password still works"; fail=1; fi
  if [ -n "$old_rw" ] && can bion_rw "$old_rw"; then say "FAILED: the old bion_rw password still works"; fail=1; fi
  [ -n "$fail" ] || say "new passwords for bion_owner, bion_rw and bion_session; the old ones are refused"
fi
[ -z "$fail" ] || exit 1
say "done: .env.owner, .env.local and .env.session written${HAS_TEST:+, and .env.test}"
