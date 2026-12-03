// src/lib/mail/outcome-client.ts
// No reply needed, as the review pane and the list card call it (q49). Browser safe. It goes through PATCH
// /api/mail/messages {id, no_reply_needed} and nothing else: never the drafts route, never Gmail, never a send.

export interface NoReplyResult { ok: true; status: 'done'; closed: string[]; needs_review: number | null; outcome: 'no_reply_needed'; outcome_reason: string }
export interface NoReplyError { ok: false; error: string }
type Fetcher = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{ ok: boolean; json: () => Promise<any> }>

export async function markNoReplyNeeded(id: string, reason: string, fetcher: Fetcher): Promise<NoReplyResult | NoReplyError> {
  const res = await fetcher('/api/mail/messages', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, no_reply_needed: reason }) })
    .catch(() => null)
  const data = res ? await res.json().catch(() => ({})) : {}
  if (!res?.ok) return { ok: false, error: data.error || 'No reply needed could not be saved.' }
  return {
    ok: true, status: 'done', outcome: 'no_reply_needed', outcome_reason: reason,
    closed: Array.isArray(data.closed) ? data.closed.filter((x: unknown) => typeof x === 'string') : [id],
    needs_review: typeof data.needs_review === 'number' ? data.needs_review : null,
  }
}
