// GET  /api/resources/send?contact_id=   the Send resources panel (contact card and in-call):
//                                        active resources, the mailboxes the caller may send
//                                        from with the default one, and earlier sends
// POST /api/resources/send {contact_id, mailbox_id, resource_ids, subject, note, signature_html?, primary_link_id?, send}
//                                        send=false: the preview (no links minted, nothing
//                                        stored); send=true: sends one email from that
//                                        mailbox and records it. resource_ids may hold link resources
//                                        too (inbox 019): each becomes a tracked /r/<code> link for this
//                                        contact, made only on send, and {link} / {first_name} in the note
//                                        are filled (src/lib/resources/plan.ts composeEmail)
//
// Build 2 (docs/plans/hub-resource-library-rulings.md). Platform superadmin and a member
// of the CONTACT's org (the org comes from the contact row). Sending also needs the mailbox
// rule (canSee): a private mailbox is usable only by its owner, a shared one by any
// superadmin of its org. "Send from" lists only those, and the POST checks the chosen
// mailbox again. A person presses Send; nothing here runs on a schedule.
//
// HARD RULE: the note, file contents, signed URLs and tokens are never stored or logged,
// and never appear in an error message.
import { NextRequest, NextResponse } from 'next/server'
import { withStaff, requireOrg, forbidden, bad, type StaffContext } from '@/lib/api-guard'
import { listVisible, loadVisible, accessTokenFor, refreshTokenFor, safeMessage, type MailConnectionRow } from '@/lib/mail/google'
import { isUsableEmail } from '@/lib/contacts/match'
import { RESOURCE_BUCKET, ONLY_SUPERADMIN, isUuid } from '@/lib/resources/common'
import { splitFiles, composeEmail, linkExpiry, defaultFrom, LINK_DAYS, DEFAULT_SUBJECT, DEFAULT_NOTE } from '@/lib/resources/plan'
import { createShareLink } from '@/lib/resources/links'
import { withSignature } from '@/lib/mail/signature-html'
import { cleanSignatureHtml, signatureText } from '@/lib/resources/signature-send'
import { readSavedEmails, activeOnly } from '@/lib/resources/saved-emails'
import { buildMime, gmailSendRaw } from '@/lib/resources/send'
import { thumbUrls } from '@/lib/resources/thumb-store'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

interface ResourceRow { id: string; name: string; file_name: string; mime_type: string; size_bytes: number; storage_path: string; is_default_followup: boolean }
/** A link resource (hub_240): an https address, no file. Ticked in Send resources it goes out as a tracked /r/<code> link. */
interface LinkRow { id: string; name: string }

async function loadContact(ctx: StaffContext, contactId: unknown) {
  if (!isUuid(contactId)) return null
  const { data } = await ctx.db.from('contacts').select('id, org_id, first_name, last_name, email').eq('id', contactId).maybeSingle()
  return data
}

const SEND_SCOPE = 'https://www.googleapis.com/auth/gmail.send'
const NO_MAILBOX = 'No mailbox you can send from is connected. Connect one in Settings › Mailboxes.'

/** Why a mailbox the caller can see cannot send, or null when it can. */
function sendBlock(row: MailConnectionRow): string | null {
  if (row.status !== 'active') return `${row.email_address} needs reconnecting in Settings › Mailboxes.`
  if (!row.scopes.includes(SEND_SCOPE)) return `${row.email_address} was connected without send access.`
  return null
}

/** "Send from": every mailbox the caller may see (canSee), each with whether it can send. */
async function fromOptions(ctx: StaffContext) {
  const rows = (await listVisible(ctx)) ?? []
  return rows.map(r => ({ id: r.id, email_address: r.email_address, visibility: r.visibility, usable: !sendBlock(r), reason: sendBlock(r) }))
}

/** The mailbox a POST sends from: the chosen one if the caller may see it, else the default. */
async function chosenMailbox(ctx: StaffContext, mailboxId: unknown): Promise<{ row: MailConnectionRow | null; reason: string | null }> {
  if (mailboxId !== undefined && mailboxId !== null) {
    const row = await loadVisible(ctx, mailboxId)
    if (!row) return { row: null, reason: 'That mailbox is not one you can send from. Reload and pick another.' }
    return { row, reason: sendBlock(row) }
  }
  const pick = defaultFrom(await fromOptions(ctx))
  if (!pick) return { row: null, reason: NO_MAILBOX }
  const row = await loadVisible(ctx, pick.id)
  return row ? { row, reason: sendBlock(row) } : { row: null, reason: NO_MAILBOX }
}

export const GET = withStaff(async (req: NextRequest, ctx) => {
  if (!ctx.isSuperadmin) return forbidden(ONLY_SUPERADMIN)
  const contact = await loadContact(ctx, req.nextUrl.searchParams.get('contact_id'))
  if (!contact) return NextResponse.json({ error: 'Not found.' }, { status: 404 })
  const orgId = requireOrg(ctx, contact.org_id)
  if (orgId instanceof Response) return orgId
  const [resources, sends, mailboxes, linkRes, savedAll] = await Promise.all([
    // files only: a link resource (hub_240) has no file to attach; it is shared from Share a resource
    ctx.db.from('hub_resources').select('id, name, description, file_name, mime_type, size_bytes, is_default_followup, storage_path')
      .eq('org_id', orgId).is('archived_at', null).not('storage_path', 'is', null).order('sort_order').order('created_at'),
    ctx.db.from('hub_resource_sends').select('id, sent_by, from_address, to_address, subject, attached, linked, sent_at')
      .eq('contact_id', contact.id).order('sent_at', { ascending: false }).limit(10),
    fromOptions(ctx),
    // link resources: ticked next to the files; each becomes a tracked link for this contact when sent
    ctx.db.from('hub_resources').select('id, name, kind').eq('org_id', orgId).is('archived_at', null).not('url', 'is', null).order('sort_order').order('created_at'),
    readSavedEmails(ctx.db, orgId).catch(() => null),
  ])
  if (resources.error || sends.error || linkRes.error || !savedAll) return NextResponse.json({ error: 'Resources could not be loaded.' }, { status: 500 })
  const senderIds = Array.from(new Set((sends.data ?? []).map(s => s.sent_by)))
  const { data: senders } = senderIds.length
    ? await ctx.db.from('profiles').select('id, full_name, email').in('id', senderIds)
    : { data: [] as { id: string; full_name: string | null; email: string | null }[] }
  const senderName = (id: string) => { const p = (senders ?? []).find(s => s.id === id); return p?.full_name || p?.email || 'Someone' }
  const thumbs = await thumbUrls(ctx.db, orgId, resources.data ?? [])
  return NextResponse.json({
    resources: (resources.data ?? []).map(({ storage_path: _path, ...r }) => ({ ...r, thumb_url: thumbs.get(r.id) ?? null })),
    to: contact.email && isUsableEmail(contact.email) ? contact.email.trim() : null,
    first_name: contact.first_name ?? null,
    links: (linkRes.data ?? []).map(l => ({ id: l.id, name: l.name, kind: l.kind })),
    saved_emails: activeOnly(savedAll),
    mailboxes,
    default_mailbox_id: defaultFrom(mailboxes)?.id ?? null,
    reason: mailboxes.some(m => m.usable) ? null : NO_MAILBOX,
    defaults: { subject: DEFAULT_SUBJECT, note: DEFAULT_NOTE, link_days: LINK_DAYS },
    sends: (sends.data ?? []).map(s => ({ ...s, sent_by_name: senderName(s.sent_by) })),
  })
})

export const POST = withStaff(async (req: NextRequest, ctx) => {
  if (!ctx.isSuperadmin) return forbidden(ONLY_SUPERADMIN)
  const body = await req.json().catch(() => ({}))
  const contact = await loadContact(ctx, body.contact_id)
  if (!contact) return NextResponse.json({ error: 'Not found.' }, { status: 404 })
  const orgId = requireOrg(ctx, contact.org_id)
  if (orgId instanceof Response) return orgId

  const ids: unknown[] = Array.isArray(body.resource_ids) ? body.resource_ids : []
  if (!ids.length) return bad('Check at least one resource.')
  if (ids.length > 30 || !ids.every(isUuid)) return bad('The resource list is not valid.')
  const subject = typeof body.subject === 'string' ? body.subject.replace(/[\r\n]+/g, ' ').trim() : ''
  if (!subject || subject.length > 250) return bad('The subject must be 1 to 250 characters.')
  const note = typeof body.note === 'string' ? body.note.trim() : ''
  if (!note || note.length > 5000) return bad('The note must be 1 to 5,000 characters.')
  const to = contact.email && isUsableEmail(contact.email) ? contact.email.trim() : null
  if (!to) return bad('This contact has no usable email address.')
  // the sending mailbox's Gmail signature as the person left it in the editor; placed below the note like Compose does
  const sigHtml = cleanSignatureHtml(body.signature_html)

  // Active resources of the org only: a retired one is refused. A row with a file is attached (or sent as a signed
  // link when too large); a row with an address is a link resource, sent as a tracked link for this contact.
  const { data: rows, error } = await ctx.db.from('hub_resources')
    .select('id, name, file_name, mime_type, size_bytes, storage_path, is_default_followup, url')
    .eq('org_id', orgId).is('archived_at', null).in('id', ids as string[])
  if (error) return NextResponse.json({ error: 'Resources could not be loaded.' }, { status: 500 })
  const byId = new Map((rows ?? []).map(r => [r.id, r]))
  if (byId.size !== new Set(ids as string[]).size) return bad('One of the checked resources is no longer in the library. Reload and try again.')
  const picked = Array.from(new Set(ids as string[])).map(id => byId.get(id)!)
  const files = picked.filter(r => r.storage_path) as unknown as ResourceRow[]
  const linkRows = picked.filter(r => !r.storage_path && r.url) as unknown as LinkRow[]
  const { attached, linked } = splitFiles(files)
  const expiresAt = linkExpiry(new Date())
  const summary = (f: ResourceRow) => ({ id: f.id, name: f.name, size_bytes: f.size_bytes })

  const addSignature = (b: { text: string; html: string }) => (sigHtml
    ? { text: `${b.text}\n${signatureText(sigHtml)}\n`, html: withSignature(b.html, sigHtml) } : b)
  // {link} stands for one ticked link: the one the saved email named, else the only ticked link
  const primaryId = typeof body.primary_link_id === 'string' && linkRows.some(l => l.id === body.primary_link_id) ? body.primary_link_id : null
  if (note.includes('{link}') && !primaryId && linkRows.length !== 1) return bad('The note has {link}. Tick the link it stands for, or take {link} out.')
  const compose = (urls: Map<string, string> | null, signed: { name: string; url?: string }[]) => addSignature(composeEmail({
    note, firstName: contact.first_name, tracked: linkRows.map(l => ({ id: l.id, name: l.name, url: urls?.get(l.id) })),
    primaryId, linkedFiles: signed, expiresAt,
  }))

  const mailbox = await chosenMailbox(ctx, body.mailbox_id)
  const from = mailbox.row?.email_address ?? null
  if (body.send !== true) {
    const preview = compose(null, linked.map(f => ({ name: f.name })))
    return NextResponse.json({
      from, to, subject,
      attached: attached.map(summary), linked: linked.map(summary), tracked: linkRows.map(l => ({ id: l.id, name: l.name })),
      links_expire_at: linked.length ? expiresAt.toISOString() : null,
      text: preview.text, can_send: !mailbox.reason, reason: mailbox.reason,
    })
  }
  if (mailbox.reason || !mailbox.row) return forbidden(mailbox.reason ?? 'This mailbox cannot send.')

  const bucket = ctx.db.storage.from(RESOURCE_BUCKET)
  const links: { name: string; url: string }[] = []
  for (const f of linked) {
    const { data, error: e } = await bucket.createSignedUrl(f.storage_path, LINK_DAYS * 24 * 60 * 60, { download: f.file_name })
    if (e || !data?.signedUrl) return NextResponse.json({ error: 'A download link could not be made. Nothing was sent.' }, { status: 500 })
    links.push({ name: f.name, url: data.signedUrl })
  }
  const attachments = []
  for (const f of attached) {
    const { data, error: e } = await bucket.download(f.storage_path)
    if (e || !data) return NextResponse.json({ error: 'A file could not be read from the library. Nothing was sent.' }, { status: 500 })
    attachments.push({ file_name: f.file_name, mime_type: f.mime_type, data: Buffer.from(await data.arrayBuffer()) })
  }

  // One tracked link per ticked link resource, for THIS contact, made the way Share a resource makes one. They are
  // made only now (a preview mints nothing) and revoked again if the email does not go.
  const minted: { resource: LinkRow; id: string; url: string }[] = []
  const origin = req.nextUrl.origin
  const revokeMinted = async () => {
    if (!minted.length) return
    await ctx.db.from('hub_resource_links').update({ revoked_at: new Date().toISOString() }).in('id', minted.map(m => m.id))
  }
  for (const l of linkRows) {
    const r = await createShareLink(ctx.db, {
      orgId, contactId: contact.id, resourceId: l.id, userId: ctx.userId, origin, now: new Date(),
      description: 'A tracked link was made for an email from Send resources.',
    })
    if (!r.ok) { await revokeMinted(); return NextResponse.json({ error: `${r.error} Nothing was sent.` }, { status: r.status }) }
    minted.push({ resource: l, id: r.id, url: r.url })
  }
  const bodies = compose(new Map(minted.map(m => [m.resource.id, m.url])), links)
  const raw = buildMime({ from: mailbox.row.email_address, to, subject, text: bodies.text, html: bodies.html, attachments })

  let gmailId: string
  try {
    const token = await accessTokenFor(await refreshTokenFor(ctx.db, mailbox.row.id))
    gmailId = await gmailSendRaw(token, raw)
  } catch (e) {
    await revokeMinted()
    return NextResponse.json({ error: safeMessage(e) }, { status: 502 })
  }

  const sentAt = new Date().toISOString()
  // the send row records the signed download links and, with them, the tracked links (tracked: true, link_id)
  const linkedRecord = [
    ...linked.map(f => ({ ...summary(f), expires_at: expiresAt.toISOString() })),
    ...minted.map(m => ({ id: m.resource.id, name: m.resource.name, tracked: true, link_id: m.id })),
  ]
  const { data: send, error: insErr } = await ctx.db.from('hub_resource_sends').insert({
    org_id: orgId, contact_id: contact.id, sent_by: ctx.userId, mailbox_id: mailbox.row.id,
    from_address: mailbox.row.email_address, to_address: to, subject,
    attached: attached.map(summary), linked: linkedRecord, gmail_message_id: gmailId || null, sent_at: sentAt,
  }).select('id').single()
  if (insErr) console.error(`[resources-send] record failed: ${insErr.code ?? 'unknown'}`)

  const names = [...files.map(f => f.name), ...minted.map(m => m.resource.name)]
  const { error: tlErr } = await ctx.db.from('contact_timeline').insert({
    org_id: orgId, contact_id: contact.id, event_type: 'resources_sent',
    title: minted.length ? `Resources sent: ${names.length} item${names.length === 1 ? '' : 's'}` : `Resources sent: ${names.length} file${names.length === 1 ? '' : 's'}`,
    description: names.join(', ').slice(0, 1000),
    metadata: { send_id: send?.id ?? null, attached: attached.map(f => f.name), linked: linked.map(f => f.name), tracked: minted.map(m => m.resource.name), from: mailbox.row.email_address },
    source_table: 'hub_resource_sends', source_id: send?.id ?? null,
    actor_type: 'user', actor_id: ctx.userId, occurred_at: sentAt,
  })
  if (tlErr) console.error(`[resources-send] timeline failed: ${tlErr.code ?? 'unknown'}`)

  return NextResponse.json({ ok: true, from: mailbox.row.email_address, sent_at: sentAt, attached: attached.length, linked: linked.length, tracked: minted.length })
})
