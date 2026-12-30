import { isPointer, parse } from './protocol.js'

// THE one place that says what a message sets off (Desk mails 373a965d and 743a754a, 26 Dec 2026). It is judged by what a message DOES,
// its intent, never by who sent it: until then the daemon's mail was silent whatever it said, and when the daemon became the carrier of
// Forces's phone answers, Desk and Kov each waited for the other. A plumbing message says so by its intent (`status`), not by its sender.
//
//   chat   typed into the Desk chat (mail to a Desk only; a Kov is woken by any unread mail)
//   waits  someone may be waiting for the Desk: unread or unanswered for 10 minutes the Desk chat is told, then the phone (notify/stall.ts)
//   reply  only a mail from the Desk ends that wait; for the others a poll does too (Desk ruling 5cb12714)
//   phone  whoever sends it pushes to the phone at once
//
// An intent that is not here cannot be sent. A new one gets a line here first, so none is silent by accident.

export interface Policy { chat: boolean; waits: boolean; phone: boolean; does: string; reply?: true }
const rings = (does: string, phone = false): Policy => ({ chat: true, waits: true, phone, does })
const silent = (does: string, phone = false): Policy => ({ chat: false, waits: false, phone, does })
const asks = (does: string): Policy => ({ ...rings(does), reply: true })
const order = rings('gives work or a ruling')

export const POLICY: Readonly<Record<string, Policy>> = {
  // what a Kov or the daemon tells a Desk
  report: rings('reports a result; also the daemon\'s: a phone answer, an expired or closed ask, the outcome of a stop'),
  answer: rings('answers a question'),
  done: rings('reports a task finished'),
  closed: rings('reports a task finished'),
  question: asks('asks the Desk'),
  need: asks('asks the Desk for something'),
  blocked: asks('says work has stopped; also the daemon\'s: a restart or stop that failed, an ask that cannot reach the phone'),
  ready: rings('says it waits for the next order'),
  escalate: rings('must reach Forces at once', true),
  queue: rings('gives the Desk a task (Auto Mode)'),
  review: silent('a failing test or a finished watcher task. Ruled exception (Desk, 5cb12714): it asks the Desk, but its sender rings the phone itself', true),
  status: silent('plumbing: wakes, restart confirmations, hook notes, health lines'),
  ack: silent('says a mail arrived'),
  next: silent('progress, the work goes on'),
  progress: silent('progress, the work goes on'),
  note: silent('for information'),
  // what a Desk (or Auto Mode) tells a Kov
  ...Object.fromEntries(['directive', 'go', 'do', 'build', 'fix', 'autofix', 'repair', 'shoot', 'reshoot', 'dispatch', 'execute', 'run', 'test', 'verify', 'investigate', 'spec', 'plan', 'change', 'amend',
    'correction', 'decision', 'approve', 'authorize', 'clarify', 'request', 'reply', 'confirm', 'resume', 'unblock', 'hold', 'halt', 'close', 'priority', 'update'].map((i) => [i, order])),
  sleep: silent('lets a Kov stop'),
  wake: silent('ends a sleep'),
  stop: silent('ends a round; the daemon acts on it and reports'),
}

export class UnclassifiedMessage extends Error {
  constructor(what: string) {
    super(`REFUSED, nothing was sent: ${what}. Every message needs an intent from the policy table (src/comms/policy.ts): ${Object.keys(POLICY).join(', ')}`)
    this.name = 'UnclassifiedMessage'
  }
}
/** The policy of an intent. Throws for one the table does not have. */
export function policyFor(intent: string): Policy {
  if (!Object.hasOwn(POLICY, intent)) throw new UnclassifiedMessage(intent ? `the intent "${intent}" is in no class` : 'the message has no intent')
  return POLICY[intent]!
}
/** The policy of a whole packet as it would lie in a box. */
export const policyOfBody = (body: string): Policy => policyFor(isPointer(body) ? parse(body).intent : '')

/** Only a mail answers it. */
export const needsReply = (intent: string): boolean => Object.hasOwn(POLICY, intent) && !!POLICY[intent]!.reply
/** For mail that is already there, older than the table or not readable: what nobody can classify counts as waiting. */
export const mayWait = (intent: string): boolean => (Object.hasOwn(POLICY, intent) ? POLICY[intent]!.waits : true)
