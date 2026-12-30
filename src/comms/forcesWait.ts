// The fields that say a need waits on Forces and no longer on the Desk (Desk mail c8726e45, 29 Dec 2026). A Desk that has relayed a need
// answers its Kov at once with `waits-on=forces`, `re=<mail id of the need>` and, only if there is a real one, `deadline=<when>`.
// Read by the stall net (notify/stall.ts), checked when the mail is sent (cli/mail.ts).

const HOURS = '([01]\\d|2[0-3]):[0-5]\\d'
export const DEADLINE_FORMS = 'YYYY-MM-DD HH:MM or HH:MM, in this PC\'s time; or ISO with a zone, 2026-12-30T15:00Z'

export const waitsOnForces = (fields: Record<string, string>): boolean => fields['waits-on']?.toLowerCase() === 'forces'
/** The first eight characters of every mail id in a text. */
export const mailIds = (text = ''): string[] => [...new Set((text.toLowerCase().match(/\b[0-9a-f]{8}(?![0-9a-z])/g) ?? []))]

/** Epoch ms, null when no deadline was given, undefined when it cannot be read. A bare time is the next one after `from`. */
export function readDeadline(text: string | undefined, from: number): number | null | undefined {
  const t = text?.trim() ?? ''
  if (!t || /^none$/i.test(t)) return null
  if (new RegExp(`^${HOURS}$`).test(t)) {
    const d = new Date(from), [h, m] = t.split(':').map(Number)
    d.setHours(h!, m!, 0, 0)
    if (d.getTime() <= from) d.setDate(d.getDate() + 1)
    return d.getTime()
  }
  if (!new RegExp(`^\\d{4}-\\d\\d-\\d\\d[T ]${HOURS}(:[0-5]\\d(\\.\\d+)?)?(Z|[+-]\\d\\d:\\d\\d)?$`).test(t)) return undefined
  const at = Date.parse(t.replace(' ', 'T'))
  return Number.isNaN(at) ? undefined : at
}

/** Why a Desk's mail with `waits-on` would not do what it says, or null. */
export function forcesWaitError(fields: Record<string, string>, now = Date.now()): string | null {
  if (fields['waits-on'] === undefined) return null
  if (!waitsOnForces(fields)) return 'the field waits-on knows one value: forces'
  if (!mailIds(fields.re).length) return 'waits-on=forces needs the field re=<mail id of the need that was relayed>'
  if (readDeadline(fields.deadline, now) === undefined) return `the deadline cannot be read, so no reminder could ring. Write ${DEADLINE_FORMS}; leave it out when there is none`
  return null
}
