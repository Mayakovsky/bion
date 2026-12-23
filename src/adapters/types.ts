import type { Message, Task } from '../core/types.js'

// AgentAdapter — reuses the M6 ChannelIngress shape (dispatch / pollStatus / capabilities).
// Agents are "channels"; they never talk to each other directly, only through Bion.

export interface Packet {
  sender: string
  recipient: string
  body: string
  origin: string
  thread?: string
  summary?: string
  type?: string
  /** Mailbox scoping. Omitted → the historical flat shape/NULL. */
  project?: string
}

export interface DispatchResult {
  message: Message
  /** Disk path of the published packet in the recipient's unread/ box. */
  path: string
  /** true if an identical message already existed (dedup_key) — re-dispatch was a no-op. */
  deduped: boolean
  /** The `queued` task a directive-class packet created (set by `bion mail send`, §7.4). */
  task?: Task & { message_ref: string | null }
  /** Tasks a done/closed/blocked report closed or blocked (set by `bion mail send`, §7.4). */
  closed?: (Task & { message_ref: string | null })[]
  /** Set when such a report named a task but changed none. */
  warning?: string
}

export interface ConsumedPacket {
  message: Message
  content: string
  path: string
  /** The task this packet created, as claimed by the poll (set by `bion mail poll`, §7.4). */
  task?: Task & { message_ref: string | null }
}

export interface FlaggedPacket {
  path: string
  content_sha256: string
  reason: 'no-matching-unconsumed-row'
}

export interface PollResult {
  consumed: ConsumedPacket[]
  flagged: FlaggedPacket[]
  /** Tasks of a round that was stopped, claimed again by this poll (set by `bion mail poll`). */
  requeued?: (Task & { message_ref: string | null })[]
}

export interface AgentAdapter {
  readonly id: string
  readonly capabilities: string[]
  readonly wakeMode: 'auto' | 'user_initiated'
  readonly mailRoot: string
  /** Bion routes a packet TO this agent: publish to its mailbox + register in state. */
  dispatch(packet: Packet): Promise<DispatchResult>
  /** This agent reads its inbox; only DB-corroborated packets are returned (routing authority). */
  pollStatus(): Promise<PollResult>
}
