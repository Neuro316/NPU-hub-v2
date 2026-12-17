// src/lib/mail/email-group.ts   (hub-ops inbox 015: one item per email, not one per mailbox)
// hub_mail_messages holds one row per MAILBOX COPY, and Gmail's ids are per mailbox. This is the one place that says
// which rows are the same email. The Inbox list, the pane, Needs review, Handled and Reopen, triage and drafting all
// read it here.
//   same email   the same RFC 822 Message-ID (hub_265); or, when either row has none, the same sender, subject and
//                received time to the second, in DIFFERENT mailboxes (one mailbox never holds two copies of one email,
//                so two such rows in one mailbox are two emails)
// Works before hub_265 is applied: the reads run again without the column. Reads metadata only.
import type { SupabaseClient } from '@supabase/supabase-js'
import { parseAddressList } from '@/lib/mail/gmail'

export interface CopyRow {
  id: string
  connection_id: string
  from_address?: string | null
  subject?: string | null
  received_at?: string | null
  created_at?: string | null
  rfc_message_id?: string | null
  gmail_message_id?: string
  gmail_thread_id?: string
  status?: string
  category?: string | null
  priority?: string | null
  triaged_at?: string | null
  [k: string]: unknown
}

const BASE = 'id, connection_id, gmail_message_id, gmail_thread_id, from_address, subject, received_at, created_at, status, category, priority, triaged_at'
const RFC = ', rfc_message_id'
export const columnMissing = (e: { code?: string } | null | undefined) => !!e && ['42703', 'PGRST204'].includes(String(e.code))

/** Sender, subject and received time to the second; null when the row cannot be matched (not triaged yet). */
export function fallbackKey(r: Pick<CopyRow, 'from_address' | 'subject' | 'received_at'>): string | null {
  const from = String(r.from_address ?? '').trim().toLowerCase()
  const at = Date.parse(r.received_at ?? '')
  if (!from || Number.isNaN(at)) return null
  return `${from}\n${String(r.subject ?? '')}\n${Math.floor(at / 1000)}`
}

/** The rows, split into emails. Order inside and between groups follows the input. */
export function groupCopies<T extends CopyRow>(rows: T[]): T[][] {
  const groups: T[][] = []
  const byRfc = new Map<string, T[]>()
  const byKey = new Map<string, T[][]>()
  // rows with a Message-ID first, so a row without one joins them
  for (const r of [...rows.filter((x) => x.rfc_message_id), ...rows.filter((x) => !x.rfc_message_id)]) {
    const rfc = r.rfc_message_id || null
    const key = fallbackKey(r)
    let g = rfc ? byRfc.get(rfc) : undefined
    if (!g && key) {
      g = (byKey.get(key) ?? []).find((c) => !c.some((x) => x.connection_id === r.connection_id)
        && (!rfc || c.every((x) => !x.rfc_message_id)))
    }
    if (g) g.push(r)
    else {
      g = [r]
      groups.push(g)
      if (key) byKey.set(key, [...(byKey.get(key) ?? []), g])
    }
    if (rfc) byRfc.set(rfc, g)
  }
  const at = new Map(rows.map((r, i) => [r.id, i]))
  for (const g of groups) g.sort((a, b) => at.get(a.id)! - at.get(b.id)!)
  return groups.sort((a, b) => at.get(a[0].id)! - at.get(b[0].id)!)
}

// a function declaration: the harnesses transpile with JSX on, where a generic arrow is read as a tag
function chunks<T>(list: T[], n = 100): T[][] {
  return Array.from({ length: Math.ceil(list.length / n) }, (_, i) => list.slice(i * n, i * n + n))
}

/**
 * message id -> every copy of its email (itself included), among `connectionIds` (the mailboxes the caller may see;
 * undefined: all). A message that cannot be read is absent. A read error throws.
 */
export async function loadCopies(db: SupabaseClient, ids: string[], connectionIds?: string[]): Promise<Map<string, CopyRow[]>> {
  const out = new Map<string, CopyRow[]>()
  if (!ids.length || (connectionIds && !connectionIds.length)) return out
  let withRfc = true
  const read = async (build: (q: any) => any): Promise<CopyRow[]> => {
    const run = () => {
      let q: any = db.from('hub_mail_messages').select(withRfc ? BASE + RFC : BASE)
      if (connectionIds) q = q.in('connection_id', connectionIds)
      return build(q).limit(2000)
    }
    let { data, error } = await run()
    if (withRfc && columnMissing(error)) { withRfc = false; ({ data, error } = await run()) }
    if (error) throw new Error(`hub_mail_messages read: ${error.code ?? 'unknown'}`)
    return ((data ?? []) as CopyRow[]).filter((r) => !connectionIds || connectionIds.includes(r.connection_id))
  }
  for (const part of chunks(Array.from(new Set(ids)))) {
    const seeds = (await read((q) => q.in('id', part))).filter((r) => part.includes(r.id))
    const all = new Map(seeds.map((r) => [r.id, r]))
    // other copies: the same senders in the seeds' time window (groupCopies then matches to the second and the subject).
    // Seeds are taken in time order, a few at a time, so each window stays narrow
    const dated = seeds.filter((r) => fallbackKey(r)).sort((a, b) => Date.parse(a.received_at!) - Date.parse(b.received_at!))
    const sec = (r: CopyRow) => Math.floor(Date.parse(r.received_at!) / 1000) * 1000
    for (const near of chunks(dated, 10)) {
      const found = await read((q) => q.in('from_address', Array.from(new Set(near.map((r) => r.from_address))))
        .gte('received_at', new Date(sec(near[0])).toISOString()).lte('received_at', new Date(sec(near[near.length - 1]) + 999).toISOString()))
      for (const r of found) all.set(r.id, r)
    }
    const rfcs = withRfc ? Array.from(new Set(seeds.map((r) => r.rfc_message_id).filter(Boolean))) as string[] : []
    if (rfcs.length) for (const r of await read((q) => q.in('rfc_message_id', rfcs))) all.set(r.id, r)
    for (const g of groupCopies(Array.from(all.values()))) for (const r of g) if (part.includes(r.id)) out.set(r.id, g)
  }
  return out
}

/** An email is closed as soon as any copy of it is: it was answered or set aside once. */
export const emailDone = (copies: Array<{ status?: string }>) => copies.some((c) => c.status === 'done')

const DRAFT_RANK: Record<string, number> = { approved: 6, edited: 6, sent: 6, drafted: 5, pending: 4, needs_person: 3, rejected: 2, skipped: 1 }
/** The one draft of an email, when older copies each have one: the furthest along wins. */
export const draftRank = (status: string | null | undefined) => DRAFT_RANK[status ?? ''] ?? 0

export interface PickBox { owner_user_id?: string | null; also_visible_to?: string[] | null }
/**
 * The copy that stands for the email: the one holding its draft, then a triaged one, then the one in the viewer's own
 * mailbox, then one in a mailbox they are listed on, then the first to arrive.
 */
export function pickCopy<T extends CopyRow>(copies: T[], draftStatus: (id: string) => string | null | undefined, viewerId: string | null, box: (connectionId: string) => PickBox | undefined): T {
  const score = (c: T) => {
    const b = box(c.connection_id)
    const mine = !!viewerId && b?.owner_user_id === viewerId
    const listed = !!viewerId && !!b?.also_visible_to?.includes(viewerId)
    return draftRank(draftStatus(c.id)) * 100 + (c.triaged_at ? 10 : 0) + (mine ? 2 : listed ? 1 : 0)
  }
  const when = (c: T) => Date.parse(c.created_at ?? '') || 0
  return [...copies].sort((a, b) => score(b) - score(a) || when(a) - when(b) || a.id.localeCompare(b.id))[0]
}

/**
 * The mailbox the email was addressed to: the one of ours in To, else the one of ours in Cc. 'any' when two or more are
 * (the reviewer's own mailbox then), null when none is (a list or a Bcc: the copy in hand).
 */
export function addressedTo(to: string | null | undefined, cc: string | null | undefined, boxes: Array<{ id: string; email_address: string }>): string | 'any' | null {
  for (const header of [to, cc]) {
    const list = parseAddressList(header ?? undefined)
    const hit = boxes.filter((b) => list.includes(b.email_address.toLowerCase()))
    if (hit.length) return hit.length === 1 ? hit[0].id : 'any'
  }
  return null
}
