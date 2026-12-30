# Bion

Working with AI, I've discovered pairing lower tier models in adversarial alignment produces better coding work, less hallucination, and less token costs.  Instead of taming the model, the pair tames itself in a loop.  Their independence means less human involvement. Their machine communications cut down descriptive bloat.

Bion is a communication posture and infra layer for fusing two agents into a collaborative unit.  A thin, owned **TypeScript coordinator** for Dyadic Workflow: specifically pairing one chat-native reasoning agent and one terminal-native coding agent.  In this case, **Claude Desktop** as architect, paired with a **Claude Code CLI** instance running in a terminal as implementer. Both running Sonnet 5.

## What Bion actually is

Bion is not a third AI in the loop. It's deterministic — **no LLM inside.** The system observes,
records, routes, and notifies; but never reasons or judges. All actual thinking still happens
with the two agents. Bion is the neurology between them: project state, task routing, agent
messaging, and comms — over rails the system runs itself (Postgres for relational state + full-text
search, disk + git for the artifact corpus and a file-based mailbox). Bion does **relational state
and FTS only** - it grows no retrieval engine, and semantic/vector/graph memory is deliberately out of
scope.

## Why this setup saves tokens — and money

The earlier way to run a chat agent alongside CLI coding agents was manual relay: a human
copy-pastes context back and forth between the two, re-explaining current state on every
hand-off. That either burns tokens re-deriving history each time, or drops detail because a human
summarized it from memory. Bion removes both failure modes, for a specific, structural reason:

- **Messages are pointers, not payloads.** A dispatched packet carries an `intent`, `refs` (file
  paths, commit SHAs, task ids), and a short `note` — never a prose recap. The substance lives in
  files on disk and rows in Postgres, not in either agent's context window. Neither agent spends
  tokens holding or re-transmitting the other's history; each pulls in exactly what a task needs,
  when it needs it.
- **State outlives any one session.** Tasks, decisions, FDQs, and invariants live in a real,
  queryable ledger (Postgres FTS + disk), not in chat scroll-back. A fresh session — after a crash,
  a context reset, or just picking work back up later — rehydrates from a targeted query instead of
  a full context dump or a human re-explaining from memory. That's a direct token savings on every
  resume, and it's the difference between losing a session's work and picking it back up clean.
- **The coordinator itself is free.** Bion is plain, deterministic TypeScript — routing and
  bookkeeping, no inference. You're not paying a third model to manage the other two; the
  coordination layer costs no tokens at all.
- **Each agent stays in its lane.** The chat-native agent is well suited to conversational
  reasoning, weighing trade-offs, and holding the live thread with a human. The CLI agent is well
  suited to fast, sandboxed, tool-heavy execution — real builds, tests, git operations, in its own
  environment. Forcing one agent to do both jobs in a single context is slower and burns far more
  tokens per unit of real progress than letting each specialize and exchanging only the minimal
  signal needed to keep the other moving.

**The compounding effect:** as configured today, both seats run the same current model (Claude
Sonnet) — one instance in the desktop app, one instance in the terminal. That's not "one model plus
a bigger one for backup." It's two economical instances of the same frontier model, in a tight
loop, coordinated by a layer that costs nothing to run — and the pair genuinely produces more than
either could solo in the same context: the chat agent doesn't have to context-switch into raw
tool-execution mode, and the CLI agent doesn't have to hold a long, drifting human conversation
alongside its actual work. Each does what it's actually good at, and the hand-off is cheap by
design.

## Design

- **State store** — a dedicated, isolated local Postgres. Three logins: `bion_owner` (schema/
  migration lane), `bion_rw` (the daemon) and `bion_session` (the CLI, hooks and mail servers, so every agent
  session: mail, state and tasks only), plus a narrow, read-only
  `bion_desktop_ro` role for the desktop agent's own MCP connector. Append-only tables (`messages`,
  `events`, `message_consumptions`) have `UPDATE`/`DELETE` revoked from the runtime role —
  append-only is *enforced*, not asserted.
- **Coordination primitives** — `record()` (ledger write), `send()` (routed message),
  `query_state()` (Postgres FTS + disk grep), `handoff()` (summarize state for the next agent).
- **Mailbox + Comms Protocol v1** — a real disk mailbox
  (`.bion/mail/<agent>/{unread,read,flagged}/`, optionally scoped further to
  `.bion/mail/<agent>/<project>/{unread,read,flagged}/`), atomic stage-then-rename writes, with the
  DB as routing authority (an agent acts only on a packet whose `content_sha256` matches an
  unconsumed row). Messages are pointers, not payloads — `intent`/`refs`/`fields`/an optional terse
  `note`, never prose. The reserved `escalate` intent fires a durable, at-least-once notification
  the moment a packet crosses a standing project gate (real money, mainnet, third-party accounts,
  the auto-mode env vars, credential exposure). `bion mail send`/`bion mail poll` is the CLI over
  it; `src/mcp/desktopMail.ts` is a narrow stdio MCP server exposing the same operations for the
  desktop agent's own sandboxed environment, which can't reach the DB directly.
- **Idempotency** — every message and event carries a `dedup_key`; re-delivery is a no-op.
- **Daemon + watchers** — a persistent local daemon (`bion daemon`) ticks a dispatch loop,
  auto-discovers every git repo under the dev root (`.bionignore`-aware) for commit/test-result
  signals, and reacts per `BION_REACTIVE_DISPATCH` mode (`off`/`shadow`/`on`) — bounded,
  ratified-backlog-only auto-dispatch, never open-ended.
- **Auto Mode** — a shadow-gated, usage-bounded auto-work loop (`BION_AUTO_MODE`) for the CLI
  agent's own idle cycles; off/shadow by default, every gated action still stops at the human.
- **Cost tracking** — `bion cost` attributes tokens/estimated spend per agent seat from
  git-commit and message-send signals.
- **Tasks** — `bion task` (create/list) over a ratified-backlog model; `ratified` is owner/
  human-lane only, structurally unreachable from the runtime role's own grants. Directive-class
  packets (`directive`, `go`, `build`, `fix`, `reshoot`, `shoot`, `repair`) become tasks:
  `queued` on send, `claimed` on consumption, `in_progress` on the recipient's first working state,
  `done`/`blocked` on its `done`/`closed`/`blocked` report (`next` reports progress and keeps the task
  open). A report names its task by task id, message id or packet file id; one that matches nothing
  prints a warning.
- **Agent state + Stop gate** — Claude Code hooks call `bion state <agent> <state>` (writes
  `.bion/state/<agent>.json` + an `agent.state` event on change) and `bion gate <agent>` on `Stop`
  (keeps the agent working while it has unread mail or owes a report). `bion mail wait <agent>
  --max <secs>` blocks, token-free, until a packet lands. `bion status <agent>` (or the
  `agent_status` view) shows state, current task, unread and last packets in/out. A
  `PreToolUse` guard (`scripts/hooks/mail-guard.mjs`) refuses hand-written packets under
  `.bion/mail/`. The daemon cross-checks the hooks against the agent's session-log activity.

## Local setup

Requires Node ≥ 20, pnpm, and a local PostgreSQL 16 install (client + server binaries).

```bash
pnpm install
pnpm db:provision   # initdb an isolated cluster on 127.0.0.1:5433, create db + logins, migrate, write the env files
bash scripts/provision-test-db.sh   # the test database
pnpm test           # vitest run
```

`pnpm db:start` / `pnpm db:stop` control the cluster. The cluster's data dir lives outside the
repo (`~/.bion-pg`). The env files are gitignored: `.env.local` is the daemon's (login, phone topic, modes), `.env.session`
the CLI's, `.env.owner` the migration lane's. The daemon passes none of its `BION_` settings to a session it starts, only paths.
`scripts/logins.sh` is the one writer of the logins; `scripts/restart-daemon.ps1 -RotateLogins` gives all three new passwords in one
restart, after which the Claude desktop app must be reopened (its mail servers read their login once, at start).
A restart needs a yes in the agent's window, unless Desktop's mail carries `restart-grant=yes`: then `bion lane restart <agent> --grant <mail id>`
has the daemon restart itself once no round is running (`src/daemon/restart.ts`).
A Desk stops its own Kov's running round with `bion mail send --from <desk> --to <kov> --intent stop --note "<why>"`. The daemon looks
every 2 seconds, ends the round and everything it started, puts the task it held back in the queue, reports by mail, and starts no
round for that Kov until new mail comes (`src/daemon/stop.ts`). A session in a window is out of its reach.
A daemon that crashes is started again by its wrapper (`scripts/run-daemon.ps1`, 3 tries a minute apart), then by the heartbeat
checker (3 tries an hour). To keep it down on purpose: `Disable-ScheduledTask BionDaemon`.
A phone push from a session is queued and the daemon sends it on its next tick; `.bion/state/live-notify.log` shows ntfy's answer.
A content mail to a Desk is owed a typed line until it is typed (`src/notify/delivery.ts`, `.bion/state/held-notices/`): a plain
screensaver is ended and the line typed at once; behind a real lock, a sign-in screen or in sleep nothing can be typed, so the daemon tries again every tick. Neither leg through after 10 minutes: the heartbeat checker pushes COMMS FAULT.
A line that cannot be typed although the screen is open rings the phone once too: after 2 minutes when somebody is at the PC (another chat in front, or unsent text in the box, which is never overwritten), else after 10.
Text that has not changed for 30 minutes while lines wait is an abandoned draft: it is sent at the head of the message, marked `your unsent draft:`, and the lines follow (`scripts/draft-rule.ps1`).
What a message sets off is decided in one table, by its intent and never by its sender (`src/comms/policy.ts`): typed into the Desk chat, waiting for the Desk, or silent.
An intent that is not in the table is refused with an error. The daemon's mail follows the same table: a phone answer is a `report`, a restart note is a `status`.
Under all of it lies the stall net (`src/notify/stall.ts`), run by the heartbeat checker every minute without daemon or database: mail that waits on a Desk, or an agent whose last word was
to its Desk, and no mail or poll from that Desk for 10 minutes, is a stall. First a STALL line with who waits on whom is typed into the Desk chat, so the Desk can clear it. Forces's phone is the last resort, once for each mail: when that line cannot be typed for 2 minutes, or when the stall still stands 10 minutes after it was typed. A question, need or block is ended only by a mail from the Desk, not by a poll. An agent that stands still on a question or block whose chat line is still not typed rings the phone after 2 minutes, whatever the cause, a lock too. Files it cannot read count as stalls. Its memory: `.bion/state/stall.json`.
A need the Desk has relayed waits on Forces, not on the Desk. The Desk says so by answering its Kov with `waits-on=forces`, `re=<mail id of the need>` and, only if there is a real one, `deadline=<YYYY-MM-DD HH:MM>` (`src/comms/forcesWait.ts`): within a minute the phone gets one line naming what waits, and one ring an hour before the deadline (halfway, if under two hours are left). No deadline, no ring. A later mail with the same `re` ends it: from the Desk without `waits-on`, or a report from the Kov. A stall line or ring meanwhile also names what lies with Forces, open YES/NO asks included.
The checker also owes the chat a line for every unread packet of that kind that no sender announced within 10 minutes, for a question, need or block within 2.
Every packet goes through one door, `enqueuePacket` in `src/core/routing.ts`, which asks the table and names the file after its message id, so the chat line, the log and an alarm quote the same id (mail from before 29 Dec 2026 has a file id of its own); `test/policy.test.ts` fails when another module writes mail.
Lines are typed into one conversation only, the one whose title is in `.bion/state/chat-title.txt` (`scripts/chat-pin.ps1`). With another chat open the line is held, and after 2 minutes the phone names the title it expects: after renaming the chat, put the new title in that file. After a start the Claude app can hide its page from automation while people see it (`prompt box not found`): the typist then nudges the window (`scripts/page-wake.ps1`) and logs which step brought the page back.
The daemon watches the checker as the checker watches the daemon: no finished run for 5 minutes rings once (`src/notify/machine.ts`, stamp `.bion/state/checker-ran.txt`). Under 500 MB free on the state disk the checker rings once.
Comms is a closed project (Desk directive R25): new machinery needs a design round, and a change of any agent's role needs a one-page check of the policy table and the standing rules. Bug fixes are maintenance.
The daemon also keeps a copy of what the phone sees (`src/notify/mirror.ts`): `.bion/ntfy/<label>/<YYYY-MM-DD>.jsonl`, one message a line, days in UTC.
The folder has the topic's label, never its name. Another topic is one line in `.env.local` (`BION_NTFY_TOPIC_<NAME>=https://<server>/<topic>`),
picked up within a minute. No live stream for 10 minutes with the network up: the checker pushes COMMS FAULT. To rebuild from the logs: `tsx src/daemon/ntfyMirror.ts --history <day>`.
What a round needs a person for (`bion lane ask`: a push, a gh command, a daemon restart) goes to Forces's phone with a YES and a NO button
(`src/daemon/approvals.ts`): nobody can type in a console the daemon opened. A tap sends a one-time token to the approvals topic; the daemon
checks it and runs exactly what it showed. While a drill is open, the agent's other asks wait for it. An ask that nobody can answer rings the
phone as a FAULT, from the heartbeat checker (`src/notify/askFault.ts`). Forces can still answer in a session he opened himself. Tokens last 4 hours. A used, old or
unknown one does nothing and rings the phone. Log: `.bion/state/approvals.log`. Again after it expired: `bion lane phone <agent> <ask id>`;
a test that fires nothing: `bion lane ask <agent> --action approval-drill --why "<text>"`. A round takes back its own agent's request with `bion lane withdraw`; it can never approve one.
It cannot tell the phone from another program that knows the token, and every program on this Windows account can read the phone topic.
kov3 may push this repo's main without asking (Forces, 26 Dec 2026), only with `bion lane push kov3 --directive <id>` (`src/core/guardedPush.ts`): it refuses unless main is clean,
the range has no secret and the suite is green, tells the phone, and logs to `.bion/state/pushes.log`. `--check` does all but the push. Raw `git push` stays denied in rounds.

Day-to-day CLIs (`tsx src/cli/*.ts`, wired as `pnpm` scripts): `status`, `task`, `mail`, `state`,
`gate`, `cost`, `auto-report`, `check-heartbeat`. `scripts/install-bion-cli.sh` puts a `bion`
command (`scripts/bion` + `scripts/bion.cmd`) on PATH that runs any of them from any working
directory (`bion mail poll --as kov`, `bion status kov`); `pnpm` scripts only work from the repo. `pnpm daemon` runs the persistent loop; `pnpm mcp:desktop-mail`
runs the standalone mail MCP server.

## Layout

```
migrations/      additive SQL (owner lane); tracked in applied_migrations.md
scripts/         cluster provisioning + lifecycle; ratify-task.sh / ratify-project.sh (owner/human lane)
src/adapters/    the CLI-agent adapter (named KovAdapter in this deployment) + DesktopAdapter —
                 mailbox dispatch + poll, DB-as-routing-authority. Rename/fork the adapter for your
                 own CLI agent's nickname; the interface is generic.
src/auto/        Auto Mode: usage checks, shadow-gated auto-work selection
src/cli/         status, task, mail, cost, auto-report, checkHeartbeat entry points
src/comms/       Comms Protocol v1 — pointer()/serialize()/parse()/validate()
src/core/        coordination primitives + data-model types + DAG enforcement
src/cost/        per-agent-seat cost attribution (git-commit + message-send signals)
src/daemon/      persistent loop, cluster autostart, single-instance lock, heartbeat
src/db/          connection pool + migration runner + transactional outbox
src/loop/        dispatcher, reactive mode, coordinator, completion reporting
src/mailbox/     disk mailbox — atomic stage-then-rename packet writes
src/mcp/         bion-desktop-mail — narrow stdio MCP server wrapping send/poll mail
src/notify/      ntfy.sh push notifications (dry-run when unconfigured)
src/watchers/    dev-root-wide git + test-result discovery and polling
test/            gate specs — round-trip, dedup, append-only, DAG, isolation, ledgers, ...
```
