// src/lib/mail/thread-view.ts
// Running List q49: the review pane's full email and its thread, read through the Gmail API when the pane asks and
// returned to the browser only. Never written to the database, never logged, never sent to Slack.
// WHO SEES BODIES: stricter than who sees the message. The mailbox owner, or a user the owner listed in
// also_visible_to (ownerEquivalent, src/lib/mail/access.ts). A superadmin who sees a shared mailbox's messages does not
// see their bodies here: the answer says so and Gmail is not called.
import type { SupabaseClient } from '@supabase/supabase-js'
import { ownerEquivalent } from '@/lib/mail/access'
import { loadVisible, accessTokenFor, refreshTokenFor, type MailConnectionRow } from '@/lib/mail/google'
import { getThreadFull, parseFrom } from '@/lib/mail/gmail'
import type { StaffContext } from '@/lib/api-guard'
import { sanitizeEmailHtml } from '@/lib/mail/email-html'

export interface ThreadMessage {
  id: string; from_name: string | null; from_address: string | null; to: string | null; date: string | null; subject: string | null; body: string; is_this: boolean
  /** the HTML part, sanitized (email-html.ts): html without the quoted history, html_full with it; null for a plain-text message */
  html: string | null; html_full: string | null; has_quote: boolean
}
export type ThreadView =
  | { ok: true; messages: ThreadMessage[] }
  | { ok: false; status: 404; error: string }
  | { ok: false; status: 403; error: string }
  | { ok: false; status: 502; error: string }

/** Reads one thread of one mailbox, in memory. */
export type ThreadReader = (connectionId: string, threadId: string) => Promise<Array<{ id: string; from: string | null; to: string | null; date: string | null; subject: string | null; body: string; html?: string | null }>>

export const liveThreadReader = (db: SupabaseClient): ThreadReader => async (connectionId, threadId) =>
  getThreadFull(await accessTokenFor(await refreshTokenFor(db, connectionId)), threadId)

export const NOT_OWNER = 'Only the mailbox owner, and people the owner listed under Also visible to, see the email text here. Open it in Gmail.'

/** The pane's thread for one message, or why not. */
export async function threadForViewer(ctx: Pick<StaffContext, 'db' | 'userId' | 'isSuperadmin' | 'orgIds'> & { orgRoles?: Record<string, string> },
  messageId: string, read: ThreadReader): Promise<ThreadView> {
  const { data: m } = await ctx.db.from('hub_mail_messages').select('id, connection_id, gmail_message_id, gmail_thread_id').eq('id', messageId).maybeSingle()
  const msg = m as any
  if (!msg) return { ok: false, status: 404, error: 'Not found.' }
  const box = await loadVisible({ orgRoles: {}, ...ctx } as StaffContext, msg.connection_id) as MailConnectionRow | null
  if (!box) return { ok: false, status: 404, error: 'Not found.' }
  if (!ownerEquivalent(ctx, box)) return { ok: false, status: 403, error: NOT_OWNER }
  let thread: Awaited<ReturnType<ThreadReader>>
  try {
    thread = await read(box.id, msg.gmail_thread_id)
  } catch (e: any) {
    console.error(`[mail/thread] read failed: ${String(e?.code ?? 'error').slice(0, 40)}`)
    return { ok: false, status: 502, error: 'Gmail could not be reached. Try again, or open it in Gmail.' }
  }
  return {
    ok: true,
    messages: thread.map((x) => {
      const f = parseFrom(x.from ?? undefined)
      // the HTML part, rebuilt from an allowlist before it leaves the server (no script, no remote image, no handler)
      const cut = x.html ? sanitizeEmailHtml(x.html, { quotes: 'drop' }) : null
      const full = x.html && cut?.hasQuote ? sanitizeEmailHtml(x.html, { quotes: 'keep' }).html : cut?.html ?? null
      return { id: x.id, from_name: f.name, from_address: f.address, to: x.to, date: x.date, subject: x.subject, body: x.body, is_this: x.id === msg.gmail_message_id,
        html: cut?.html || null, html_full: full || null, has_quote: !!cut?.hasQuote }
    }),
  }
}
