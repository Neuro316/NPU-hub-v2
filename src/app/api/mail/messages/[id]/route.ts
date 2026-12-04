// GET /api/mail/messages/[id]   the Inbox review pane for one message (feat/drafts-inbox-review)
// Superadmin only, and only for a mailbox the caller may see (the Inbox rule); anything else is 404, so a private
// mailbox's existence is not confirmed. The draft is read live from Gmail and returned, never stored or logged.
// GET /api/mail/messages/[id]?view=thread   q49: the email and its whole thread, read from Gmail now and returned only
// (never stored, never logged). Bodies are for the mailbox owner and the people the owner listed under Also visible to:
// anyone else who may see the message gets 403 with a fixed line, and Gmail is not called (src/lib/mail/thread-view.ts).
import { NextRequest, NextResponse } from 'next/server'
import { withStaff, forbidden } from '@/lib/api-guard'
import { reviewPane } from '@/lib/drafts/inbox'
import { liveMailboxes } from '@/lib/drafts/live'
import { liveThreadReader, threadForViewer } from '@/lib/mail/thread-view'

export const dynamic = 'force-dynamic'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export const GET = withStaff<{ id: string }>(async (req: NextRequest, ctx, params) => {
  if (!ctx.isSuperadmin) return forbidden('The inbox is for superadmins.')
  const id = params?.id
  if (!id || !UUID.test(id)) return NextResponse.json({ error: 'Not found.' }, { status: 404 })
  if (req.nextUrl?.searchParams.get('view') === 'thread') {
    const t = await threadForViewer(ctx, id, liveThreadReader(ctx.db))
    const headers = { 'Cache-Control': 'no-store' }
    return t.ok ? NextResponse.json({ messages: t.messages }, { headers }) : NextResponse.json({ error: t.error }, { status: t.status, headers })
  }
  try {
    const pane = await reviewPane(ctx, id, liveMailboxes(ctx.db), Date.now())
    if (!pane) return NextResponse.json({ error: 'Not found.' }, { status: 404 })
    return NextResponse.json(pane, { headers: { 'Cache-Control': 'no-store' } })
  } catch (e: any) {
    console.error(`[mail/messages] pane failed: ${String(e?.code ?? 'error').slice(0, 40)}`)
    return NextResponse.json({ error: 'This email could not be loaded.' }, { status: 500 })
  }
})
