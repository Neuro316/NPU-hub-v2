// src/lib/drafts/recipients.ts
// Reply-all for drafts (inbox learning ruling 14, Cameron 2026-12-02):
//   To  the original Reply-To when it has one, else the original From
//   Cc  every address in the original To and Cc, minus the To, minus our own mailboxes (every
//       hub_mail_connections.email_address in the org), deduplicated without regard to case, display names kept.
//       Never a Bcc.
// Addresses are found with parseAddressList (src/lib/mail/gmail.ts), the parser the sent-mail sync uses.
import { parseAddressList } from '@/lib/mail/gmail'

export interface Mailbox { name: string | null; address: string }

/** Split a header on the commas that separate addresses (not those inside quotes or angle brackets). */
function pieces(raw: string): string[] {
  const out: string[] = []
  let cur = '', quoted = false, angle = false
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (ch === '"') quoted = !quoted
    else if (ch === '<' && !quoted) angle = true
    else if (ch === '>' && !quoted) angle = false
    if ((ch === ',' || ch === ';') && !quoted && !angle) { out.push(cur); cur = '' } else cur += ch
  }
  out.push(cur)
  return out.map((p) => p.trim()).filter(Boolean)
}

/** A To, Cc or Reply-To header as mailboxes: the address in lower case (parseAddressList), the display name as written. */
export function parseMailboxList(raw: string | null | undefined): Mailbox[] {
  if (!raw) return []
  const out: Mailbox[] = []
  for (const p of pieces(String(raw).replace(/[\r\n]+/g, ' '))) {
    const m = p.match(/^(.*?)<([^>]*)>\s*$/)
    const address = parseAddressList(m ? m[2] : p)[0]
    if (!address) continue
    const name = m ? m[1].trim().replace(/^"(.*)"$/, '$1').replace(/\\(["\\])/g, '$1').trim() : ''
    out.push({ name: name && name.toLowerCase() !== address ? name.slice(0, 200) : null, address })
  }
  return out
}

/** One mailbox as header text. A name with special characters is quoted. */
export function formatMailbox(m: Mailbox): string {
  if (!m.name) return m.address
  const name = /[()<>[\]:;@\\,."]/.test(m.name) ? `"${m.name.replace(/(["\\])/g, '\\$1')}"` : m.name
  return `${name} <${m.address}>`
}
export const formatList = (list: Mailbox[]) => list.map(formatMailbox).join(', ')

/** Deduplicate by address, case-insensitively, keeping the first display name seen. */
function dedupe(list: Mailbox[]): Mailbox[] {
  const seen = new Map<string, Mailbox>()
  for (const m of list) {
    const k = m.address.toLowerCase()
    const had = seen.get(k)
    if (!had) seen.set(k, m)
    else if (!had.name && m.name) seen.set(k, { ...had, name: m.name })
  }
  return Array.from(seen.values())
}

export interface ReplyAll { to: Mailbox[]; cc: Mailbox[]; toHeader: string; ccHeader: string }

/** The recipients of a reply-all to `msg`. ownAddresses: every connected mailbox address of the org. */
export function replyAllRecipients(
  msg: { fromName?: string | null; fromAddress?: string | null; replyTo?: string | null; to?: string | null; cc?: string | null },
  ownAddresses: string[],
): ReplyAll {
  const own = new Set(ownAddresses.map((a) => String(a ?? '').trim().toLowerCase()).filter(Boolean))
  const replyTo = parseMailboxList(msg.replyTo)
  const from = parseMailboxList(msg.fromAddress ?? '').map((m) => ({ ...m, name: msg.fromName?.trim() || m.name }))
  const to = dedupe(replyTo.length ? replyTo : from)
  const toSet = new Set(to.map((m) => m.address))
  const cc = dedupe([...parseMailboxList(msg.to), ...parseMailboxList(msg.cc)]).filter((m) => !toSet.has(m.address) && !own.has(m.address))
  return { to, cc, toHeader: formatList(to), ccHeader: formatList(cc) }
}

/** The people on a reply other than us, by first name when the header has one (for the greeting). */
export function replyNames(to: Mailbox[], cc: Mailbox[]): string[] {
  return [...to, ...cc].map((m) => (m.name ? m.name.split(/\s+/)[0] : m.address.split('@')[0])).filter(Boolean)
}

/** Two or more people besides us on the reply: the draft greets the group (ruling 14). */
export const isGroup = (names: string[]) => names.length >= 2
