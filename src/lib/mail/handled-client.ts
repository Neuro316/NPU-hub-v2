// src/lib/mail/handled-client.ts
// Handled and Reopen, as the Inbox row and the review pane call them (inbox learning rulings 10 and 11). Browser safe:
// no server imports. Both go through PATCH /api/mail/messages {id, status} and nothing else: Handled is not a rejection,
// so it never calls the drafts route, records no lesson and changes nothing in Gmail. The response carries the ids it
// closed (the message and the earlier open emails of its thread in the same mailbox) and the new Needs review count.

export interface StatusResult { ok: true; status: 'new' | 'seen' | 'done'; closed: string[]; needs_review: number | null }
export interface StatusError { ok: false; error: string }
type Fetcher = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{ ok: boolean; json: () => Promise<any> }>

/** Sets one message's status (new, seen or done). */
export async function markStatus(id: string, status: 'new' | 'seen' | 'done', fetcher: Fetcher): Promise<StatusResult | StatusError> {
  const res = await fetcher('/api/mail/messages', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, status }) })
    .catch(() => null)
  const data = res ? await res.json().catch(() => ({})) : {}
  if (!res?.ok) return { ok: false, error: data.error || 'The status could not be saved.' }
  const closed = Array.isArray(data.closed) ? data.closed.filter((x: unknown) => typeof x === 'string') : [id]
  return { ok: true, status, closed, needs_review: typeof data.needs_review === 'number' ? data.needs_review : null }
}

/** The review pane's Handled: marks the pane's email done, whatever its draft is. The draft is left to build 2. */
export async function handledFromPane(pane: { email: { id: string }; draft: { id: string; status: string } | null }, fetcher: Fetcher) {
  return markStatus(pane.email.id, 'done', fetcher)
}
