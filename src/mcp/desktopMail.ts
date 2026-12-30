import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { sendMail, pollMail, formatPollResult, DESKTOP_IDS } from '../cli/mail.js'
import { isValidProjectName, RESERVED_BOX_NAMES } from '../mailbox/mailbox.js'
import { closePool, pool } from '../db/pool.js'
import { agentStatusRows, formatAgentStatus } from '../core/agentStatusView.js'

// Desktop mail MCP server. Desktop's own general-purpose `bion-postgres`
// connector is read-only at the client/tool level (confirmed empirically — it refuses non-SELECT
// SQL regardless of the DB role's actual grants), so Desktop can't consume or send mail through it.
// The fix is not "make that connector read-write" (a much bigger surface than the actual need) —
// it's this: a small, purpose-built stdio server exposing exactly the two operations Desktop
// needs, as thin wrappers over the already-built, already-tested sendMail()/pollMail()
// (src/cli/mail.ts). No mailbox logic lives here.
//
// Runs on the real machine (unlike Desktop's sandbox), on the same login as Kov's CLI: bion_session (.env.session, migration 0018).
// It reads the login once, at start: after `logins.sh --rotate` the client that launched it must be restarted.

const SEND_MAIL_INPUT = {
  recipient: z
    .enum(['kov', 'kov2', 'kov3', 'kov4', 'desktop', 'desktop2', 'desktop3', 'desktop4'])
    .describe('Who receives this packet — "kov", "kov2" for FX Lab work, "kov3" for Northing work, or "kov4" for Emote Design Suite work.'),
  intent: z.string().min(1).describe('One verb/opcode, e.g. "status", "review", "escalate". "stop" is enforced by the daemon: it ends the recipient\'s running round within seconds (own Kov only; an open window is not reached), requeues its task and reports back.'),
  refs: z.array(z.string()).optional().describe('Addresses of the truth: file paths, commit SHAs, task ids, diff ranges.'),
  fields: z.record(z.string(), z.string()).optional().describe('The minimal structured data needed to act. When you relay a Kov\'s need to Forces, answer the Kov at once with waits-on=forces, re=<mail id of the need> and, only if there is a real one, deadline=<YYYY-MM-DD HH:MM, this PC\'s time>: the phone then names what waits on Forces, and rings again only before that deadline. A later mail with the same re and without waits-on ends the wait.'),
  note: z.string().optional().describe('Optional terse note, hard-capped at ~20 words.'),
  thread: z.string().optional(),
  type: z.string().optional(),
  summary: z.string().optional(),
  project: z
    .string()
    .optional()
    .describe(
      'Mailbox scoping — same shape as `bion mail send --project`. Omitted → unscoped (the historical flat shape).',
    ),
}

/** Which Desktop this server process acts as. One stdio process serves every conversation of the client that launched
 *  it, and MCP carries no conversation id, so the identity is per PROCESS: `BION_AGENT` in the server's environment
 *  (`desktop`, `desktop2`, `desktop3` or `desktop4`). Unset or anything else = plain `desktop`, so an unconfigured server behaves exactly as before. */
export function desktopIdentity(env: NodeJS.ProcessEnv = process.env): string {
  const v = env.BION_AGENT?.trim()
  return v && (DESKTOP_IDS as readonly string[]).includes(v) ? v : 'desktop'
}

export function createDesktopMailServer(opts: { identity?: string } = {}): McpServer {
  const me = opts.identity ?? desktopIdentity()
  const server = new McpServer({ name: me === 'desktop' ? 'bion-desktop-mail' : `bion-${me}-mail`, version: '1.1.0' })

  server.registerTool(
    'send_mail',
    {
      title: 'Send mail',
      description:
        `Send a Comms Protocol v1 packet through Bion's mailbox. The sender is always "${me}" (this server's Desktop identity).`,
      inputSchema: SEND_MAIL_INPUT,
    },
    async (args) => {
      try {
        if (args.project !== undefined && !isValidProjectName(args.project)) {
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: `send_mail failed: project cannot be one of the reserved box names (${[...RESERVED_BOX_NAMES].join(', ')}) — got "${args.project}"`,
              },
            ],
          }
        }
        const result = await sendMail({
          from: me,
          to: args.recipient,
          intent: args.intent,
          refs: args.refs ?? [],
          fields: args.fields ?? {},
          note: args.note,
          thread: args.thread,
          type: args.type,
          summary: args.summary,
          project: args.project,
        })
        const dedupNote = result.deduped ? ' (deduped: identical packet already existed)' : ''
        const taskNote = [
          ...(result.task ? [`task: ${result.task.id} (${result.task.status})`] : []),
          ...(result.closed ?? []).map((t) => `task ${t.id} -> ${t.status}`),
          ...(result.warning ? [`WARNING: ${result.warning}`] : []),
        ].map((l) => `\n${l}`).join('')
        return {
          content: [{ type: 'text', text: `sent: message id ${result.message.id}, path ${result.path}${dedupNote}${taskNote}` }],
        }
      } catch (err) {
        return { isError: true, content: [{ type: 'text', text: `send_mail failed: ${(err as Error).message}` }] }
      }
    },
  )

  server.registerTool(
    'poll_mail',
    {
      title: 'Poll mail',
      description:
        `Consume the unread mailbox of "${me}" (this server's Desktop identity). Only DB-corroborated packets are consumed and moved to read/; unmatched/forged files are flagged, not trusted.`,
    },
    async () => {
      try {
        const result = await pollMail({ as: me })
        return { content: [{ type: 'text', text: formatPollResult(result) }] }
      } catch (err) {
        return { isError: true, content: [{ type: 'text', text: `poll_mail failed: ${(err as Error).message}` }] }
      }
    },
  )

  server.registerTool(
    'agent_status',
    {
      title: 'Agent status',
      description:
        'Every agent (kov, kov2, kov3, kov4, desktop, desktop2, desktop3, desktop4): state and since, unread packets, current task, last packet in and out, last daemon wake, sleep flag, and a FAULT when it has been quiet over 10 min with mail unread.',
    },
    async () => {
      try {
        return { content: [{ type: 'text', text: formatAgentStatus(await agentStatusRows(pool())) }] }
      } catch (err) {
        return { isError: true, content: [{ type: 'text', text: `agent_status failed: ${(err as Error).message}` }] }
      }
    },
  )

  return server
}

async function main(): Promise<void> {
  const server = createDesktopMailServer()
  await server.connect(new StdioServerTransport())
}

const isMain = !!process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
if (isMain) {
  const shutdown = (): void => {
    closePool().finally(() => process.exit(0))
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
  main().catch((err) => {
    console.error('bion-desktop-mail failed to start:', err.message)
    process.exit(1)
  })
}
