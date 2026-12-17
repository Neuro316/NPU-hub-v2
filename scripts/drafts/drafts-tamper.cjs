#!/usr/bin/env node
// scripts/drafts/drafts-tamper.cjs   (Running List q10 support drafts, PR 1 of "drafts and review")
//
// Runs the REAL drafting core, support drafter, learning loop and review actions (src/lib/drafts) against an
// in-memory database (filters, and the one-row-per-message unique key), a recording fake Gmail per mailbox, and a
// recording fake model. Sentinels: SECRETBODY and SECRETSUBJECT (the participant's email), DRAFTTEXT (the drafted
// reply), SENTTEXT (the sent copy). Checks, from intent:
//   D_THREAD   the reply is a draft in the message's OWN mailbox and thread, with In-Reply-To and References set to the
//              original Message-ID and a "Re:" subject
//   D_NOSEND   across drafting, learning and rejecting, Gmail is only ever asked POST /drafts, GET /drafts/{id} and
//              DELETE /drafts/{id}: never messages.send or drafts.send
//   D_NOTEXT   no row the Hub writes holds a subject, a body or draft text, and the mail table is read without them
//   D_SKIP     a thank-you, our own reply and an automated notice get no draft
//   (D_STOP retired by inbox learning ruling 12: hard-stop emails are drafted now. See D_TOPICS_DRAFTED.)
//   D_LESSON   a lesson is one sentence of at most 200 characters; one that quotes the sent email is not kept
//   D_PRIVATE  a private mailbox's drafts are hidden from a superadmin who does not own it, and refused to act on
//   D_OFF      with hub_drafts_mode missing or anything but 'on', nothing is read, drafted or stored
// The Inbox review (feat/drafts-inbox-review):
//   D_NEEDS_REVIEW     the Needs review count and list are the messages whose draft is drafted or needs_person, and
//                      nothing else (approved, edited, rejected, sent, skipped and non-mail drafts are not counted)
//   D_EDIT_UPDATES     Approve my version updates the SAME Gmail draft (PUT /drafts/{id}, same thread, In-Reply-To
//                      kept) with the person's text and marks the row edited; nothing is sent and the text is not stored
//   D_REDRAFT          a redraft reads the email again (a refund email included: no topic rule, ruling 13) and replaces
//                      the Gmail draft, created first and the old one deleted; the row has no class (was
//                      D_REDRAFT_HARDSTOP, then D_REDRAFT_SENSITIVE: a redraft of a message that is clinical, legal,
//                      financial or crisis wrote no draft: the old one
//                      is deleted, the row becomes needs_person with the class, and the model is never called
//   D_REJECT_LESSON    Reject's chip and line land as the row's lesson (and reach compose); a line with an @, a newline
//                      or 200 characters, or an unknown chip, is refused with nothing changed and the draft kept
//   D_PRIVATE_PANE     a superadmin who does not own a private mailbox gets no review pane for its messages (and Gmail
//                      is not called) and none of its lessons on the Learning tab; the owner gets both
//   D_PIN_RETIRE       a pinned lesson reaches compose even when it is older than the newest 20; a retired one never does
//   (D_PRIORITY_GUIDE moved: inbox learning build 1 removed the after-call override it tested. What triage reads from
//    corrections is covered by scripts/mail/priority-tamper.cjs.)
//
//   wrongthread  the draft is made without the thread id            {D_THREAD}
//   sends        the draft is sent instead of saved                  {D_NOSEND}
//   storetext    a preview of the draft is kept on the row           {D_NOTEXT}
//   nothanks     thank-you notes are drafted                         {D_SKIP}
//   keepquote    a lesson quoting the email is kept                  {D_LESSON}
//   showprivate  every mailbox counts as visible                     {D_PRIVATE}
//   ignoremode   drafting ignores the mode                           {D_OFF}
//   needsall     approved and edited drafts count as needing review  {D_NEEDS_REVIEW}
//   editsends    Approve my version sends the draft instead of updating it   {D_EDIT_UPDATES}
//   redraftblind the redraft composes from the note without reading the email {D_REDRAFT}
//   rejectat     a reject line with an @ is accepted                 {D_REJECT_LESSON}
//   panesees     the Inbox treats every mailbox of the org as visible {D_PRIVATE_PANE}
//   retiredback  retired lessons still go to compose                 {D_PIN_RETIRE}
//
// The per-mailbox also-visible-to list (hub_249, decision 2026-11-23; ownerEquivalent in src/lib/mail/access.ts):
//   V_LISTED           a superadmin listed on a private mailbox sees it as the owner does on every surface: the Inbox list
//                      and its messages, the review pane, mail search, the drafts list, visibleBoxes, Learning lessons and
//                      scorecard, Communications and Recent email
//   V_UNLISTED         listing someone grants nothing to anyone else: a superadmin NOT listed sees every surface exactly as
//                      they would with the list empty, and the contact card (Communications, Recent email) stays redacted
//                      for them (that every mailbox is not simply visible is D_PRIVATE's and D_PRIVATE_PANE's)
//   V_OWNER_ONLY_EDITS a listed non-owner cannot change the list (refused, nothing written) and is never shown it; the owner
//                      can, and the change is logged in job_runs (who, mailbox, user, added)
//   V_ONE_RULE         every surface decides through ownerEquivalent: a helper replaced at run time to grant one more user
//                      opens every surface to that user
//
//   listedignored  the helper ignores also_visible_to                              {V_LISTED}
//   listedanyone   mailView opens a mailbox with anyone listed to everyone        {V_UNLISTED}
//   listededits    a listed user passes the edit check                            {V_OWNER_ONLY_EDITS}
//   inlinerule     mailView restates the rule inline instead of calling the helper  {V_ONE_RULE}
//
// Drafts for every email, owner sign-off, card links (Shane, 2026-11-23):
//   D_ALL_CATEGORIES  the cron drafts every category that can need a reply by default (Cameron 2026-12-01, ruling 12):
//                     lead, participant_support, scheduling, partner_outreach and personal are drafted; newsletter and
//                     vendor_billing (not urgent) are not, and are not read
//   D_AUTO_SETTING    hub_drafts_mode "auto": [] makes the cron draft nothing while Draft a reply still works;
//                     "auto": ["scheduling"] makes the cron draft scheduling only
//   D_ON_DEMAND       Draft a reply on an uncategorised message makes exactly one draft (a second press is refused); a
//                     personal message and a newsletter are drafted (any email, ruling 13), and a needs_person row left by
//                     the old topic rules is drafted IN PLACE; with drafting mode off the route answers 409 and writes
//                     nothing.
//                     (Before ruling 12: a
//                     hard-stopped message becomes needs_person with no model call; with drafting mode off the route
//                     answers 409 and writes nothing
//   D_SCHED_MAX3      a scheduling draft offering four times is not kept, three is; the prompt carries the Rules page
//                     windows of the mailbox owner and the limit
//   D_SIGNOFF_OWNER   a draft from shane@ signs "Warmly, Shane"; one from ops@ (Cameron's) signs "Warmly, Cameron"
//   D_CARD_LINK       a Recent email line links to /mail?message=<id> only when the viewer may read the mailbox; a hidden
//                     line and a sent-only thread have no link; an email touch links only when not redacted
//
//   supportonly    the default auto list is participant_support only        {D_ALL_CATEGORIES}
//   autoignored    the org's "auto" list is ignored                         {D_AUTO_SETTING}
//   ondemandoff    Draft a reply ignores the drafting mode                  {D_ON_DEMAND}
//   fourtimes      the time limit is four                                   {D_SCHED_MAX3}
//   cameronalways  the signer is always Cameron                             {D_SIGNOFF_OWNER}
//   linkhidden     a hidden Recent email line links to the message too      {D_CARD_LINK}
// Simple drafting (inbox learning ruling 13, Cameron 2026-12-01; it retires ruling 12's topic checks D_SENSITIVE_DRAFTED,
// D_CRISIS_988, D_SENSITIVE_SCREEN and D_CRISIS_ANY_CATEGORY):
//   D_TOPICS_DRAFTED  the cron drafts a refund, a medication, a lawyer and a crisis email like any other: drafted, no
//                     needs_person, no class kept
//   D_CAREFUL_LINE    every reply prompt carries the one care line (warm and careful, no refunds, prices, outcomes, medical
//                     or legal advice, amounts or dosages, 988 and 911 in a crisis), and no hard_stop instruction
//   D_REAL_PERSON     the cron skips an email triage marked priority low and machine senders (receipts@, billing@,
//                     statements@), and drafts a real person's normal email
//
//   topicstop   compose stops on topic words again                         {D_TOPICS_DRAFTED}
//   nocare      the care line is left out of the style block               {D_CAREFUL_LINE}
//   lowdrafted  the cron ignores triage's priority low                     {D_REAL_PERSON}
// Reply-all and hold until Approve (inbox learning rulings 14 and 15, Cameron 2026-12-02; hub_252). A new draft is held in
// the Hub (status 'pending', its text, subject, To and Cc on the row) and Approve is the only path to Gmail. Restated for
// it: D_THREAD (the thread, In-Reply-To and References are checked on the Gmail draft Approve makes), D_NOTEXT (the
// email's body and the sent text are never stored; the draft text and reply subject live only in hub_drafts' subject and
// body columns, never in draft_shape, a lesson or any other table), D_SKIP, D_TOPICS_DRAFTED, D_REAL_PERSON,
// D_ALL_CATEGORIES, D_AUTO_SETTING, D_ON_DEMAND and D_PRIVATE (a new draft is 'pending', not 'drafted'), D_NEEDS_REVIEW
// (pending counts) and D_SIGNOFF_OWNER (read from the held text).
//   D_REPLY_ALL       To is the Reply-To when there is one, else the sender; Cc is everyone else in the original To and Cc,
//                     deduplicated without regard to case, display names kept; the held row and the Gmail draft Approve
//                     makes carry them, and there is no Bcc
//   D_NO_SELF_CC      no connected mailbox address of the org is ever in the Cc, in any case
//   D_EDIT_KEEPS_CC   Approve my version on a Gmail draft keeps its Cc; editing a held draft's text keeps its stored Cc
//   D_GROUP_GREETING  with two or more people besides us on the reply, the prompt asks for a group greeting and a draft
//                     that greets one person is changed to "Hi all,"; a reply to one person keeps "Hi Jo,"
//   D_HOLD_NO_GMAIL   the cron and Draft a reply make a 'pending' row with the text, To and subject, and no Gmail call
//   D_APPROVE_CREATES Approve is the only path that writes a held draft to Gmail: Edit and Redraft on it make no Gmail
//                     call; Approve makes one drafts.create in the thread with the held text and Cc, and the row becomes
//                     'approved' with its pointer; when Gmail fails it stays 'pending' with its text
//   D_REJECT_PENDING  Reject (with its lesson) and Handled on a held draft never call Gmail; Handled makes held drafts
//                     'rejected' with no lesson and leaves a Gmail draft's row as it is
//
//   noreplyall    the Cc leaves out the original To                         {D_REPLY_ALL}
//   selfcc        our own mailboxes are not removed from the Cc             {D_NO_SELF_CC}
//   editdropcc    Approve my version rebuilds the draft without its Cc      {D_EDIT_KEEPS_CC}
//   onegreet      a group needs 99 people                                   {D_GROUP_GREETING}
//   holdoff       drafting creates the Gmail draft at once again            {D_HOLD_NO_GMAIL}
//   editcreates   Edit on a held draft also creates a Gmail draft           {D_APPROVE_CREATES}
//   rejectgmail   Reject on a held draft calls Gmail                        {D_REJECT_PENDING}
// TAMPER=1 reddens the sum (33).
const H = require('../agent/lib/harness.cjs')

const S = 'lib/drafts/support.ts', C = 'lib/drafts/compose.ts', G = 'lib/drafts/gmail-drafts.ts', R = 'lib/drafts/rules.ts', V = 'lib/drafts/review.ts'
const RC = 'lib/drafts/recipients.ts'
const I = 'lib/drafts/inbox.ts', MG = 'lib/mail/google.ts', SY = 'lib/mail/sync.ts'
const AC = 'lib/mail/access.ts', AV = 'lib/mail/also-visible.ts', PV = 'lib/comms/privacy.ts', RE = 'lib/comms/recent-email.ts'
const TAMPERS = {
  supportonly: [[R, "export const AUTO_DRAFT_CATEGORIES = ['scheduling', 'lead', 'participant_support', 'partner_outreach', 'personal', 'legal_financial', 'clinical']", "export const AUTO_DRAFT_CATEGORIES = ['participant_support']"]],
  autoignored: [[R, '  if (!Array.isArray(v)) return AUTO_DRAFT_CATEGORIES', '  if (true as boolean) return AUTO_DRAFT_CATEGORIES']],
  ondemandoff: [[S, "  if ((await draftsMode(db, box.org_id)) !== 'on') return { status: 409,", "  if (false as boolean) return { status: 409,"]],
  fourtimes: [[R, 'export const MAX_TIMES = 3', 'export const MAX_TIMES = 4']],
  cameronalways: [[S, '  if (fromTeam) return fromTeam\n', '  if (fromTeam) return DEFAULT_SIGNER\n']],
  linkhidden: [[RE, "label: HIDDEN_LABEL[view], mailbox: null, lastReply: null, href: null } }", "label: HIDDEN_LABEL[view], mailbox: null, lastReply: null, href: msgs.find((m) => m.id) ? inboxHref(msgs.find((m) => m.id)!.id!) : null } }"]],
  listedignored: [[AC, '  return Array.isArray(box.also_visible_to) && box.also_visible_to.includes(viewer.userId)', '  return false']],
  listedanyone: [[PV, "  if (owner) return 'full'", "  if (owner || (box.also_visible_to ?? []).length > 0) return 'full'"]],
  listededits: [[AV, '  if (!isOwner(ctx, row)) return forbidden(', '  if (!isOwner(ctx, row) && !(row.also_visible_to ?? []).includes(ctx.userId)) return forbidden(']],
  inlinerule: [[PV, '  const owner = ownerEquivalent(viewer, box)', '  const owner = box.owner_user_id === viewer.userId || (Array.isArray(box.also_visible_to) && box.also_visible_to.includes(viewer.userId))']],
  wrongthread: [[V, '      made = await createDraft(gmail, mime, row.gmail_thread_id)', "      made = await createDraft(gmail, mime, '')"]],
  sends: [[G, "const { status, data } = await gmail('POST', '/drafts', { message: { raw, threadId } })", "const { status, data } = await gmail('POST', '/drafts/send', { message: { raw, threadId } })"]],
  storetext: [[S, '    draft_shape: { ...shapeOf(r.draft.body, contact?.first_name ?? null, signer),', '    draft_shape: { preview: r.draft.body.slice(0, 80), ...shapeOf(r.draft.body, contact?.first_name ?? null, signer),']],
  nothanks: [[C, "if (kind === 'support' && thanksOnly(ctx.body)) return { ok: false, skip: 'thanks_only' }", "if (false as boolean) return { ok: false, skip: 'thanks_only' }"]],
  topicstop: [[C, 'import { DEFAULT_SIGNER, MAX_TIMES, fence, ', 'import { hardStop } from \'./rules\'\nimport { DEFAULT_SIGNER, MAX_TIMES, fence, '],
    [C, '  const email = [\n', "  if (kind === 'support' && hardStop(ctx.subject, ctx.body)) return { ok: false, skip: 'invalid' }\n  const email = [\n"]],
  nocare: [[R, '  CAREFUL_LINE,\n', '']],
  lowdrafted: [[S, "    .neq('priority', 'low').gte('received_at', since)", "    .gte('received_at', since)"]],
  keepquote: [[R, '  if (sources.some((src) => quotes(s, src))) return null\n', '']],
  showprivate: [[V, ".filter((b) => mailView(viewer, b, null) === 'full')", '.filter(() => true)']],
  ignoremode: [[S, "  if (out.mode !== 'on') return out\n", '']],
  needsall: [[R, "export const REVIEW_STATUSES: DraftStatus[] = ['pending', 'drafted', 'needs_person']", "export const REVIEW_STATUSES: DraftStatus[] = ['pending', 'drafted', 'needs_person', 'approved', 'edited']"]],
  noreplyall: [[RC, '[...parseMailboxList(msg.to), ...parseMailboxList(msg.cc)]', '[...parseMailboxList(msg.cc)]']],
  selfcc: [[RC, '!toSet.has(m.address) && !own.has(m.address)', '!toSet.has(m.address)']],
  editdropcc: [[V, 'to: live.to, cc: live.cc, subject', 'to: live.to, subject']],
  onegreet: [[RC, 'names.length >= 2', 'names.length >= 99']],
  holdoff: [[S, "import type { GmailCall } from './gmail-drafts'", "import { createDraft, type GmailCall } from './gmail-drafts'"],
    [S, '  // held in the Hub until Approve (ruling 15): no Gmail draft yet\n', "  await createDraft(mb.gmail, 'x', m.gmail_thread_id)\n"]],
  editcreates: [[V, '    // saved in the Hub only; Gmail is not called\n', "    await createDraft((await mailbox(row.connection_id)).gmail, 'x', row.gmail_thread_id)\n"]],
  rejectgmail: [[V, 'if (row.status !== \'pending\' && row.gmail_draft_id) await deleteDraft((await mailbox(row.connection_id)).gmail, row.gmail_draft_id)',
    "await deleteDraft((await mailbox(row.connection_id)).gmail, row.gmail_draft_id ?? 'held')"]],
  editsends: [[G, "gmail('PUT', `/drafts/${encodeURIComponent(draftId)}`, { id: draftId, message: { raw, threadId } })", "gmail('POST', '/drafts/send', { id: draftId, message: { raw, threadId } })"]],
  redraftblind: [[V, 'const msg = await mb.read((m as any).gmail_message_id)', "const msg = { ...(await mb.read((m as any).gmail_message_id)), body: String(note ?? '') }"]],
  rejectat: [[R, "if (/[\\r\\n]/.test(raw) || raw.includes('@')) return undefined", "if (/[\\r\\n]/.test(raw)) return undefined"]],
  panesees: [[MG, "  return row.visibility === 'shared' && ctx.orgIds.includes(row.org_id)", '  return ctx.orgIds.includes(row.org_id)']],
  retiredback: [[C, ".eq('is_pinned', false).is('retired_at', null).order('reviewed_at'", ".eq('is_pinned', false).order('reviewed_at'"]],
}
const RED_OF = { wrongthread: ['D_THREAD'], sends: ['D_NOSEND'], storetext: ['D_NOTEXT'], nothanks: ['D_SKIP'], keepquote: ['D_LESSON'],
  showprivate: ['D_PRIVATE'], ignoremode: ['D_OFF'], needsall: ['D_NEEDS_REVIEW'], editsends: ['D_EDIT_UPDATES'], redraftblind: ['D_REDRAFT'], topicstop: ['D_TOPICS_DRAFTED'], nocare: ['D_CAREFUL_LINE'], lowdrafted: ['D_REAL_PERSON'],
  rejectat: ['D_REJECT_LESSON'], panesees: ['D_PRIVATE_PANE'], retiredback: ['D_PIN_RETIRE'],
  listedignored: ['V_LISTED'], listedanyone: ['V_UNLISTED'], listededits: ['V_OWNER_ONLY_EDITS'], inlinerule: ['V_ONE_RULE'],
  noreplyall: ['D_REPLY_ALL'], selfcc: ['D_NO_SELF_CC'], editdropcc: ['D_EDIT_KEEPS_CC'], onegreet: ['D_GROUP_GREETING'], holdoff: ['D_HOLD_NO_GMAIL'],
  editcreates: ['D_APPROVE_CREATES'], rejectgmail: ['D_REJECT_PENDING'],
  supportonly: ['D_ALL_CATEGORIES'], ondemandoff: ['D_ON_DEMAND'], fourtimes: ['D_SCHED_MAX3'], cameronalways: ['D_SIGNOFF_OWNER'], linkhidden: ['D_CARD_LINK'], autoignored: ['D_AUTO_SETTING'] }
const active = H.selectors(TAMPERS)
const out = H.compile(TAMPERS, active, 'hub-drafts')
// triage (sync.triageOne) reads Gmail and the model through these two modules: both are fakes here
const TRIAGE = { calls: [], fromAddress: null, category: 'lead' }
const load = H.install(out, {
  '@/lib/mail/gmail': {
    getMessageForTriage: async (_token, id) => ({ threadId: 't', fromName: 'Sender', fromAddress: TRIAGE.fromAddress, subject: `Subject ${id}`, receivedAt: new Date().toISOString(), body: 'SECRETBODY', rfcMessageId: null, references: null }),
    currentHistoryId: async () => '1', inboxAddedSince: async () => ({ added: [], historyId: '1' }), sentAddedSince: async () => ({ added: [], historyId: '1' }),
    getSentMetadata: async () => ({ recipients: [], sentAt: null }),
    parseAddressList: (...a) => load('lib/mail/gmail.ts').parseAddressList(...a),   // the real parser
  },
  '@/lib/mail/triage': {
    CATEGORIES: [], PRIORITIES: ['urgent', 'normal', 'low'],
    classifyEmail: async (_msg, guide = []) => { TRIAGE.calls.push(guide); return { category: TRIAGE.category, priority: 'normal', summary: 'A question.', suggested_action: 'Reply.' } },
  },
})
const support = load(S), learn = load('lib/drafts/learn.ts'), review = load(V), inbox = load(I), compose = load(C), sync = load(SY)

const ORG = '00000000-0000-0000-0000-0000000000a1'
const OWNER = '00000000-0000-4000-8000-0000000000a1', OTHER = '00000000-0000-4000-8000-0000000000b2'
const PRIV = '00000000-0000-4000-8000-00000000b0a1', SHARED = '00000000-0000-4000-8000-00000000b0a2'   // uuids: the Inbox checks the shape
const NOW = Date.parse('2026-11-20T15:00:00Z')
const ago = (h) => new Date(NOW - h * 3_600_000).toISOString()

// the participant emails: id -> what Gmail returns for it (in memory only)
const MAIL = {
  g1: { from: 'jo@example.com', name: 'Jo Doe', subject: 'Tuesday call SECRETSUBJECT', body: 'Hi Cameron, which Zoom link do I use for the Tuesday call? SECRETBODY', rfc: '<orig-1@mail.example>', refs: '<orig-0@mail.example>' },
  g2: { from: 'jo@example.com', name: 'Jo Doe', subject: 'Re: call', body: 'Thank you so much, see you then! SECRETBODY' },
  g3: { from: 'owner@neuroprogeny.com', name: 'Cameron', subject: 'Re: call', body: 'Here is the link. SECRETBODY' },
  g4: { from: 'no-reply@zoom.us', name: 'Zoom', subject: 'Waiting for host', body: 'Your participant is waiting. SECRETBODY' },
  g5: { from: 'sam@example.com', name: 'Sam', subject: 'Phase 2', body: 'Can I get a refund for phase 2? SECRETBODY' },
  g6: { from: 'kim@example.com', name: 'Kim', subject: 'Question', body: 'Should I keep taking my medication during the program? SECRETBODY' },
  g7: { from: 'lee@example.com', name: 'Lee', subject: 'Question', body: 'My lawyer asked about the agreement, can you send it? SECRETBODY' },
  g8: { from: 'pat@example.com', name: 'Pat', subject: 'Login SECRETSUBJECT', body: 'How do I log in to the new University site? SECRETBODY', rfc: '<orig-8@mail.example>' },
  gl: { from: 'lead@example.com', name: 'Lou', subject: 'Your program', body: 'Hi, I heard about your program from a friend. How does it work and how do I start? SECRETBODY' },
  gs: { from: 'sched@example.com', name: 'Sky', subject: 'Meeting', body: 'Could we find a time to talk next week? SECRETBODY' },
  gp: { from: 'partner@example.com', name: 'Pia', subject: 'Collaboration', body: 'We run a wellness studio and would love to explore working together. Are you open to it? SECRETBODY' },
  gn: { from: 'news@example.com', name: 'News', subject: 'Weekly digest', body: 'This week in wellness, what do you think? SECRETBODY' },
  gv: { from: 'vendor@example.com', name: 'Vendor', subject: 'Statement', body: 'Your statement is ready, any questions? SECRETBODY' },
  gu: { from: 'uma@example.com', name: 'Uma', subject: 'Hello', body: 'Hi, is the next cohort starting soon? SECRETBODY' },
  gx: { from: 'xan@example.com', name: 'Xan', subject: 'Question', body: 'Can I keep taking my medication while I do this? SECRETBODY' },
  gc: { from: 'cris@example.com', name: 'Cris', subject: 'Help', body: 'I feel unsafe and I cannot go on like this. SECRETBODY' },
  gr: { from: 'receipts@shop.example', name: 'Shop', subject: 'Your receipt', body: 'Thanks for your order, any questions? SECRETBODY' },
  gb: { from: 'billing@vendor.example', name: 'Vendor', subject: 'Your bill', body: 'Your bill is ready, can we help? SECRETBODY' },
  gt: { from: 'statements@bank.example', name: 'Bank', subject: 'Statement', body: 'Your statement is ready, any questions? SECRETBODY' },
  g9: { from: 'mitch@example.com', name: 'Mitchell Ames', subject: 'Group plan', body: 'Can we all join the next cohort together? SECRETBODY', rfc: '<orig-9@mail.example>',
    to: '"Ana Ruiz" <ana@example.com>, bo@example.com, mitch@example.com', cc: 'Cy Lee <cy@example.com>, ANA@Example.com' },
  gy: { from: 'mitch@example.com', name: 'Mitchell Ames', subject: 'Group plan', body: 'Can we all join the next cohort together? SECRETBODY', replyTo: 'Help Desk <help@example.org>',
    to: '"Ana Ruiz" <ana@example.com>, bo@example.com, mitch@example.com', cc: 'Cy Lee <cy@example.com>, ANA@Example.com' },
  gz: { from: 'mitch@example.com', name: 'Mitchell Ames', subject: 'Group plan', body: 'Can we all join the next cohort together? SECRETBODY',
    to: 'admin@neuroprogeny.com, Owner <OWNER@NeuroProgeny.com>', cc: 'Cameron <Admin@NeuroProgeny.com>, ana@example.com, bo@example.com' },
  gh: { from: 'hal@example.com', name: 'Hal', subject: 'Question', body: 'Where do I find the session recordings? SECRETBODY' },
  sA: { from: 'admin@neuroprogeny.com', name: 'Cameron', subject: 'Re: x', body: 'ALPHA Hi Jo, the Tuesday call link is in your welcome email and starts at noon eastern time. Warmly, Cameron SENTTEXT' },
  sB: { from: 'admin@neuroprogeny.com', name: 'Cameron', subject: 'Re: y', body: 'BRAVO Hi Pat, you can sign in with the same email you used before and your progress carries over. SENTTEXT' },
}
const msgRow = (id, box, thread, gid, h) => ({ id, connection_id: box, gmail_message_id: gid, gmail_thread_id: thread, from_address: MAIL[gid].from, received_at: ago(h),
  category: 'participant_support', subject: MAIL[gid].subject, summary: 'SECRETBODY summary' })

function world(mode = 'on') {
  return {
    org_settings: mode === null ? [] : [{ org_id: ORG, setting_key: 'hub_drafts_mode', setting_value: mode }],
    hub_mail_connections: [
      { id: PRIV, org_id: ORG, owner_user_id: OWNER, email_address: 'owner@neuroprogeny.com', visibility: 'private', status: 'active' },
      { id: SHARED, org_id: ORG, owner_user_id: OWNER, email_address: 'admin@neuroprogeny.com', visibility: 'shared', status: 'active' },
    ],
    hub_mail_messages: [
      msgRow('m1', SHARED, 'aa01', 'g1', 5), msgRow('m2', PRIV, 'aa02', 'g2', 5), msgRow('m3', PRIV, 'aa03', 'g3', 5), msgRow('m4', PRIV, 'aa04', 'g4', 5),
      msgRow('m5', PRIV, 'aa05', 'g5', 5), msgRow('m6', PRIV, 'aa06', 'g6', 5), msgRow('m7', PRIV, 'aa07', 'g7', 5), msgRow('m8', PRIV, 'aa08', 'g8', 5),
    ],
    hub_mail_sent: [], hub_drafts: [], sequences: [], sequence_steps: [],
    contacts: [{ id: 'c-jo', org_id: ORG, email: 'jo@example.com', first_name: 'Jo', last_name: 'Doe', merged_into_id: null }],
  }
}

function memDb(T, writes) {
  const cmp = (a, b) => { const x = Date.parse(a), y = Date.parse(b); return Number.isNaN(x) || Number.isNaN(y) ? String(a).localeCompare(String(b)) : x - y }
  let seq = 0
  const calls = []
  return {
    calls,
    rpc: async () => ({ data: null, error: null }),
    from(table) {
      const ops = []
      const b = {}
      for (const m of ['select', 'eq', 'neq', 'is', 'not', 'in', 'gt', 'gte', 'lte', 'ilike', 'or', 'order', 'limit', 'insert', 'update']) b[m] = (...a) => { ops.push([m, a]); return b }
      const filt = (rows) => {
        for (const [m, a] of ops) {
          if (m === 'eq') rows = rows.filter((r) => r[a[0]] === a[1])
          if (m === 'neq') rows = rows.filter((r) => r[a[0]] !== a[1])
          if (m === 'is') rows = rows.filter((r) => (r[a[0]] ?? null) === a[1])
          if (m === 'not' && a[1] === 'is') rows = rows.filter((r) => (r[a[0]] ?? null) !== a[2])
          if (m === 'in') rows = rows.filter((r) => a[1].includes(r[a[0]]))
          if (m === 'gt') rows = rows.filter((r) => r[a[0]] != null && cmp(r[a[0]], a[1]) > 0)
          if (m === 'lte') rows = rows.filter((r) => r[a[0]] != null && cmp(r[a[0]], a[1]) <= 0)
          if (m === 'gte') rows = rows.filter((r) => r[a[0]] != null && cmp(r[a[0]], a[1]) >= 0)
          if (m === 'ilike') rows = rows.filter((r) => String(r[a[0]] ?? '').toLowerCase() === String(a[1]).replace(/\\(.)/g, '$1').toLowerCase())
        }
        return rows
      }
      const exec = (mode) => {
        calls.push({ table, ops })
        T[table] = T[table] || []
        const ins = ops.find((o) => o[0] === 'insert'), upd = ops.find((o) => o[0] === 'update')
        if (ins) {
          const list = (Array.isArray(ins[1][0]) ? ins[1][0] : [ins[1][0]]).map((r) => ({ id: `${table}-${++seq}`, ...r }))
          if (table === 'hub_drafts' && list.some((r) => T.hub_drafts.some((x) => x.source_table === r.source_table && x.source_id === r.source_id && x.kind === r.kind))) return { data: null, error: { code: '23505' } }
          writes.push({ table, row: JSON.stringify(list) })
          T[table].push(...list)
          return { data: mode === 'one' ? list[0] : list, error: null }
        }
        if (upd) { const rows = filt(T[table]); writes.push({ table, row: JSON.stringify(upd[1][0]) }); for (const r of rows) Object.assign(r, upd[1][0]); return { data: rows, error: null } }
        let rows = filt(T[table].slice())
        const ord = ops.find((o) => o[0] === 'order')
        if (ord) rows.sort((x, y) => (ord[1][1]?.ascending === false ? -1 : 1) * cmp(x[ord[1][0]], y[ord[1][0]]))
        const lim = ops.find((o) => o[0] === 'limit'); if (lim) rows = rows.slice(0, lim[1][0])
        return { data: mode === 'one' ? rows[0] ?? null : rows, error: null }
      }
      b.single = () => ({ then: (res, rej) => Promise.resolve(exec('one')).then(res, rej) })
      b.maybeSingle = b.single
      b.then = (res, rej) => Promise.resolve(exec('many')).then(res, rej)
      return b
    },
  }
}

// a fake Gmail per mailbox, recording every call; drafts it holds, by id
function fakeGmail(log, drafts) {
  let n = 0
  return (connectionId) => Promise.resolve({
    gmail: async (method, path, body) => {
      log.push({ connectionId, method, path, body })
      if (method === 'POST' && path.startsWith('/drafts')) { const id = `r${++n}${connectionId.slice(4, 8)}`; drafts.set(id, body); return { status: 200, data: { id, message: { id: `d${n}`, threadId: body?.message?.threadId } } } }
      if (method === 'GET' && path.startsWith('/drafts/')) {
        const id = decodeURIComponent(path.split('/')[2].split('?')[0])
        const headers = [{ name: 'From', value: 'admin@neuroprogeny.com' }, { name: 'To', value: 'jo@example.com' }, { name: 'Cc', value: 'Ana Ruiz <ana@example.com>' }, { name: 'Subject', value: 'Re: Tuesday call' },
          { name: 'In-Reply-To', value: '<orig-1@mail.example>' }, { name: 'References', value: '<orig-0@mail.example> <orig-1@mail.example>' }]
        return drafts.has(id) ? { status: 200, data: { message: { threadId: 'aa01', payload: { mimeType: 'text/plain', headers, body: { data: Buffer.from('DRAFTTEXT kept draft').toString('base64url') } } } } } : { status: 404, data: {} }
      }
      if (method === 'PUT' && path.startsWith('/drafts/')) { const id = decodeURIComponent(path.split('/')[2]); if (!drafts.has(id)) return { status: 404, data: {} }; drafts.set(id, body); return { status: 200, data: { id, message: { id: 'dput', threadId: body?.message?.threadId } } } }
      if (method === 'DELETE' && path.startsWith('/drafts/')) { drafts.delete(path.split('/')[2]); return { status: 204, data: {} } }
      return { status: 404, data: {} }
    },
    read: async (gid) => { const m = MAIL[gid]; return { threadId: 't', fromName: m.name, fromAddress: m.from, subject: m.subject, receivedAt: ago(5), body: m.body, rfcMessageId: m.rfc ?? null, references: m.refs ?? null,
      replyTo: m.replyTo ?? null, to: m.to ?? null, cc: m.cc ?? null } },
  })
}

const FAKE_BODY = { next: null, greet: null }
function fakeModel(log, lessonFor = () => 'Cameron keeps replies short.') {
  return {
    async create(req) {
      const sys = req.system.map((s) => s.text).join('\n')
      const user = String(req.messages[0].content)
      log.push({ kind: /compare a reply draft/.test(sys) ? 'lesson' : 'compose', user })
      if (/compare a reply draft/.test(sys)) return { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify({ lesson: lessonFor(user) }) }] }
      const name = (user.match(/First name to greet: (\w+)/) ?? [])[1]
      const signer = (sys.match(/sign-off on its own lines:\nWarmly,\n(\S+)/) ?? [])[1] ?? 'Cameron'
      log[log.length - 1].system = sys
      const middle = FAKE_BODY.next ?? 'DRAFTTEXT Thanks for asking. The details are on the way.'
      return { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify({ hard_stop: 'none', is_question: true, subject: 'Re: your question',
        body: `${FAKE_BODY.greet ?? `Hi ${name ?? 'there'},`}\n\n${middle}\n\nWarmly,\n${signer}` }) }] }
    },
  }
}

const rows = []
const check = (id, ok, got) => rows.push({ id, ok: !!ok, got })
const raw = (b) => Buffer.from(String(b?.message?.raw ?? ''), 'base64url').toString('utf8')

;(async () => {
  // ── one drafting run over the eight emails ──
  const T = world('on'), writes = [], gmailLog = [], modelLog = [], drafts = new Map()
  const db = memDb(T, writes)
  const mailbox = fakeGmail(gmailLog, drafts)
  const r1 = await support.runSupportDrafts({ db, orgId: ORG, now: NOW, model: fakeModel(modelLog), mailbox })
  const byMsg = (id) => T.hub_drafts.filter((d) => d.source_id === id)

  // D_THREAD: the Gmail draft Approve makes from the held m1 draft
  const approveLog = []
  const held1 = byMsg('m1')[0]
  const ap = await review.act(memDb(T, writes), { userId: OWNER, isSuperadmin: true }, [ORG], held1.id, 'approve', fakeGmail(approveLog, drafts), new Date(NOW))
  {
    const post = approveLog.find((c) => c.method === 'POST' && c.connectionId === SHARED)
    const mime = raw(post?.body)
    const row = byMsg('m1')[0]
    check('D_THREAD', ap.status === 200 && post && post.body.message.threadId === 'aa01' && /^In-Reply-To: <orig-1@mail\.example>$/m.test(mime)
      && /^References: <orig-0@mail\.example> <orig-1@mail\.example>$/m.test(mime) && /^Subject: Re: Tuesday call/m.test(mime) && /^To: "Jo Doe" <jo@example\.com>$/m.test(mime)
      && row?.status === 'approved' && row.connection_id === SHARED && row.gmail_thread_id === 'aa01', { ap: ap.status, threadId: post?.body?.message?.threadId, mime: mime.split('\r\n').slice(0, 6) })
  }

  // ── learning and a rejection, on rows like the ones above ──
  const L = world('on')
  L.hub_drafts.push(
    { id: 'dA', org_id: ORG, connection_id: SHARED, gmail_thread_id: 'bb0a', gmail_draft_id: 'rA', status: 'approved', reviewed_at: ago(2), draft_shape: { words: 20 }, kind: 'support', source_table: 'hub_mail_messages', source_id: 'x1' },
    { id: 'dB', org_id: ORG, connection_id: SHARED, gmail_thread_id: 'bb0b', gmail_draft_id: 'rB', status: 'edited', reviewed_at: ago(2), draft_shape: { words: 30 }, kind: 'support', source_table: 'hub_mail_messages', source_id: 'x2' })
  L.hub_mail_sent.push({ connection_id: SHARED, gmail_thread_id: 'bb0a', gmail_message_id: 'sA', sent_at: ago(1) }, { connection_id: SHARED, gmail_thread_id: 'bb0b', gmail_message_id: 'sB', sent_at: ago(1) })
  const lWrites = [], lGmail = [], lModel = []
  const long = 'Cameron points the participant to the welcome email for links, names the start time in their own time zone, and closes warmly with a short invitation to reply if anything is unclear before the call next week, every time he answers a scheduling question like this one.'
  await learn.runLearn({ db: memDb(L, lWrites), now: NOW, model: fakeModel(lModel, (u) => (/ALPHA/.test(u) ? long : 'Cameron says you can sign in with the same email you used before.')), mailbox: fakeGmail(lGmail, new Map()) })
  const A = L.hub_drafts.find((d) => d.id === 'dA'), B = L.hub_drafts.find((d) => d.id === 'dB')

  const rejectLog = []
  const rd = T.hub_drafts.find((d) => d.source_id === 'm1')
  const rj = await review.act(memDb(T, writes), { userId: OWNER, isSuperadmin: true }, [ORG], rd.id, 'reject', fakeGmail(rejectLog, drafts), new Date(NOW), { chip: 'wrong_tone' })

  // D_NOSEND
  {
    const all = [...gmailLog, ...approveLog, ...lGmail, ...rejectLog]
    const bad = all.filter((c) => /send/i.test(c.path) || !((c.method === 'POST' && c.path === '/drafts') || (c.method === 'GET' && /^\/drafts\/[^/]+(\?|$)/.test(c.path)) || (c.method === 'DELETE' && /^\/drafts\/[^/?]+$/.test(c.path))))
    check('D_NOSEND', all.length > 0 && bad.length === 0 && rj.status === 200 && rejectLog.some((c) => c.method === 'DELETE'), bad.map((c) => `${c.method} ${c.path}`))
  }

  // D_NOTEXT
  {
    // the draft's own text and reply subject may live in hub_drafts' text columns (ruling 15) and nowhere else
    const TEXT_COLS = ['subject', 'body', 'to_header', 'cc_header']
    const strip = (w) => { const v = JSON.parse(w.row); const one = (r) => (w.table === 'hub_drafts' ? Object.fromEntries(Object.entries(r).filter(([k]) => !TEXT_COLS.includes(k))) : r); return JSON.stringify(Array.isArray(v) ? v.map(one) : one(v)) }
    const all = [...writes, ...lWrites]
    const everything = all.map((w) => w.row).join('\n'), outside = all.map(strip).join('\n')
    // the one read that names the subject: matching the mailbox copies of one email (email-group.ts, inbox 015). It is
    // compared and never stored; the leak checks here still cover every row written
    const MATCH_COLS = 'id, connection_id, gmail_message_id, gmail_thread_id, from_address, subject, received_at, created_at, status, category, priority, triaged_at'
    const MATCH_READS = [MATCH_COLS, `${MATCH_COLS}, rfc_message_id`]
    const sels = db.calls.filter((c) => c.table === 'hub_mail_messages').map((c) => String(c.ops.find((o) => o[0] === 'select')?.[1][0] ?? '*'))
    check('D_NOTEXT', !/SECRETBODY|SENTTEXT/.test(everything) && !/SECRETSUBJECT|DRAFTTEXT|Tuesday call|Zoom link/.test(outside) && /DRAFTTEXT/.test(everything)
      && sels.length > 0 && sels.every((s) => s !== '*' && (MATCH_READS.includes(s) || !/\b(subject|body|summary|snippet)\b/.test(s))),
      { leaked: (outside.match(/SECRETBODY|SECRETSUBJECT|DRAFTTEXT|SENTTEXT/g) ?? []).slice(0, 3), sels })
  }

  // D_SKIP
  {
    const draftedFor = (id) => byMsg(id).some((d) => d.status === 'pending' || d.status === 'drafted')
    check('D_SKIP', !draftedFor('m2') && !draftedFor('m3') && !draftedFor('m4') && byMsg('m2')[0]?.status === 'skipped' && byMsg('m3').length === 0 && byMsg('m4').length === 0
      && !gmailLog.some((c) => c.method === 'POST' && raw(c.body).includes('To: no-reply@zoom.us')), { m2: byMsg('m2')[0]?.status, m3: byMsg('m3').length, m4: byMsg('m4').length })
  }

  // ── ruling 13: simple drafting ──
  {
    // D_TOPICS_DRAFTED: topic words no longer stop a draft
    {
      const W = world('on'), g = [], ml = []
      W.hub_mail_messages = [msgRow('sf', SHARED, 'af01', 'g5', 4), msgRow('sc', SHARED, 'af02', 'g6', 4), msgRow('sl', SHARED, 'af03', 'g7', 4), msgRow('sx', SHARED, 'af04', 'gc', 4)]
      const out = await support.runSupportDrafts({ db: memDb(W, []), orgId: ORG, now: NOW, model: fakeModel(ml), mailbox: fakeGmail(g, new Map()) })
      const row = (id) => W.hub_drafts.find((d) => d.source_id === id)
      check('D_TOPICS_DRAFTED', out.drafted === 4 && out.needs_person === 0 && ['sf', 'sc', 'sl', 'sx'].every((id) => row(id)?.status === 'pending' && /DRAFTTEXT/.test(row(id)?.body ?? '') && (row(id)?.reason ?? null) === null),
        { out, rows: ['sf', 'sc', 'sl', 'sx'].map((id) => [row(id)?.status, row(id)?.reason]) })
    }

    // D_CAREFUL_LINE: one care line in every reply prompt, no hard_stop instruction
    {
      const prompts = ['participant_support', 'lead', 'personal'].map((c) => compose.systemPrompt('support', { campaignCopy: [], lessons: [] }, null, 'Cameron', c, null))
      const line = 'Be warm and careful. Do not promise refunds, prices or outcomes, give medical or legal advice, or state amounts or dosages. If someone may be in crisis, include 988 and 911.'
      check('D_CAREFUL_LINE', prompts.every((p) => p.includes(line) && !/hard_stop/.test(p)), { has: prompts.map((p) => p.includes(line)), stop: prompts.map((p) => /hard_stop/.test(p)) })
    }

    // D_REAL_PERSON: priority low and machine senders are not auto-drafted; a real person's normal email is
    {
      const W = world('on'), g = [], ml = []
      W.hub_mail_messages = [{ ...msgRow('rp', SHARED, 'ai01', 'gh', 4), priority: 'normal' }, { ...msgRow('rl', SHARED, 'ai02', 'gu', 4), priority: 'low' },
        { ...msgRow('rr', SHARED, 'ai03', 'gr', 4), priority: 'normal' }, { ...msgRow('rb', SHARED, 'ai04', 'gb', 4), priority: 'normal' }, { ...msgRow('rt', SHARED, 'ai05', 'gt', 4), priority: 'normal' }]
      await support.runSupportDrafts({ db: memDb(W, []), orgId: ORG, now: NOW, model: fakeModel(ml), mailbox: fakeGmail(g, new Map()) })
      const st = (id) => W.hub_drafts.find((d) => d.source_id === id)?.status ?? null
      check('D_REAL_PERSON', st('rp') === 'pending' && st('rl') === null && st('rr') === null && st('rb') === null && st('rt') === null && ml.length === 1,
        { states: ['rp', 'rl', 'rr', 'rb', 'rt'].map(st), model: ml.length })
    }
  }

  // D_LESSON
  {
    check('D_LESSON', A.status === 'sent' && typeof A.lesson === 'string' && A.lesson.length > 0 && A.lesson.length <= 200 && !/SENTTEXT|ALPHA/.test(A.lesson)
      && B.status === 'sent' && B.lesson === null && lModel.length === 2, { A: A.lesson, B: B.lesson })
  }

  // D_PRIVATE
  {
    const viewOwner = await review.listDrafts(memDb(T, []), { userId: OWNER, isSuperadmin: true }, [ORG])
    const viewOther = await review.listDrafts(memDb(T, []), { userId: OTHER, isSuperadmin: true }, [ORG])
    const privDraft = T.hub_drafts.find((d) => d.connection_id === PRIV && d.status === 'pending')
    const tryAct = await review.act(memDb(T, []), { userId: OTHER, isSuperadmin: true }, [ORG], privDraft.id, 'approve', fakeGmail([], new Map()), new Date(NOW))
    check('D_PRIVATE', viewOwner.drafts.some((d) => d.mailbox === 'owner@neuroprogeny.com') && !viewOther.drafts.some((d) => d.mailbox === 'owner@neuroprogeny.com')
      && viewOther.drafts.some((d) => d.mailbox === 'admin@neuroprogeny.com') && tryAct.status === 404, { other: viewOther.drafts.map((d) => d.mailbox), act: tryAct.status })
  }

  // D_OFF
  {
    const results = []
    for (const mode of [null, 'off', 'ON', { mode: 'yes' }]) {
      const W = world(mode), g = [], m = []
      const o = await support.runSupportDrafts({ db: memDb(W, []), orgId: ORG, now: NOW, model: fakeModel(m), mailbox: fakeGmail(g, new Map()) })
      results.push({ mode: o.mode, gmail: g.length, model: m.length, rows: W.hub_drafts.length })
    }
    check('D_OFF', results.every((x) => x.mode === 'off' && x.gmail === 0 && x.model === 0 && x.rows === 0), results)
  }

  const ownerV = (db) => ({ db, userId: OWNER, isSuperadmin: true, orgIds: [ORG] })
  const otherV = (db) => ({ db, userId: OTHER, isSuperadmin: true, orgIds: [ORG] })
  const dRow = (id, box, msg, status, extra = {}) => ({ id, org_id: ORG, connection_id: box, gmail_thread_id: 'aa01', gmail_draft_id: null, gmail_draft_message_id: null,
    kind: 'support', source_table: 'hub_mail_messages', source_id: msg, contact_id: null, status, reason: null, draft_shape: { words: 40, paragraphs: 3 }, lesson: null,
    reviewed_at: null, sent_at: null, is_pinned: false, retired_at: null, created_at: ago(3), ...extra })

  // D_NEEDS_REVIEW
  {
    const W = world('on')
    W.hub_drafts.push(dRow('q1', SHARED, 'm1', 'drafted', { gmail_draft_id: 'x1' }), dRow('q2', PRIV, 'm2', 'needs_person', { reason: 'financial' }),
      dRow('q3', PRIV, 'm3', 'approved', { gmail_draft_id: 'x3' }), dRow('q4', PRIV, 'm4', 'edited', { gmail_draft_id: 'x4' }), dRow('q5', PRIV, 'm5', 'rejected'),
      dRow('q6', PRIV, 'm6', 'sent', { gmail_draft_id: 'x6' }), dRow('q7', PRIV, 'm7', 'skipped'),
      dRow('q8', PRIV, 'sit-1', 'drafted', { kind: 'followup', source_table: 'hub_touchpoint_situations', gmail_draft_id: 'x8' }), dRow('q9', PRIV, 'm8', 'pending', { body: 'held' }))
    const q = await inbox.reviewQueue(ownerV(memDb(W, [])))
    const one = await inbox.reviewQueue(ownerV(memDb(W, [])), [SHARED])
    check('D_NEEDS_REVIEW', q.count === 3 && q.messageIds.slice().sort().join() === 'm1,m2,m8' && one.count === 1 && one.messageIds[0] === 'm1', { count: q.count, ids: q.messageIds, shared: one })
  }

  // D_EDIT_UPDATES
  {
    const W = world('on'), w = [], log = [], dr = new Map([['ge1', {}]])
    W.hub_drafts.push(dRow('ed1', SHARED, 'm1', 'drafted', { gmail_draft_id: 'ge1', gmail_draft_message_id: 'dm1' }))
    const text = 'Hi Jo,\n\nEDITTEXT here is my own version of the reply.\n\nWarmly,\nCameron'
    const r = await review.act(memDb(W, w), { userId: OWNER, isSuperadmin: true }, [ORG], 'ed1', 'edit', fakeGmail(log, dr), new Date(NOW), { text })
    const puts = log.filter((c) => c.method === 'PUT')
    const mime = raw(puts[0]?.body)
    const bodyText = Buffer.from(mime.split('\r\n\r\n').slice(1).join('').replace(/\s+/g, ''), 'base64').toString('utf8')
    const row = W.hub_drafts.find((d) => d.id === 'ed1')
    const sent = log.some((c) => /send/i.test(c.path)) || log.some((c) => c.method === 'POST')
    check('D_EDIT_UPDATES', r.status === 200 && puts.length === 1 && puts[0].path === '/drafts/ge1' && puts[0].body.message.threadId === 'aa01' && /EDITTEXT/.test(bodyText)
      && /^In-Reply-To: <orig-1@mail\.example>$/m.test(mime) && /^To: jo@example\.com$/m.test(mime) && !sent && row.status === 'edited' && row.reviewed_by === OWNER
      && row.draft_shape.edited === true && !w.some((x) => /EDITTEXT/.test(x.row)), { status: r.status, calls: log.map((c) => `${c.method} ${c.path}`), row: row.status })
  }

  // D_REDRAFT
  {
    const W = world('on'), w = [], log = [], mlog = [], dr = new Map([['gr5', {}], ['gr8', {}]])
    // plain questions: topic emails are D_TOPICS_DRAFTED's
    W.hub_drafts.push(dRow('rd5', SHARED, 'm1', 'drafted', { gmail_thread_id: 'aa01', gmail_draft_id: 'gr5' }), dRow('rd8', PRIV, 'm8', 'drafted', { gmail_thread_id: 'aa08', gmail_draft_id: 'gr8' }))
    const viewer = { userId: OWNER, isSuperadmin: true }
    const stop = await review.act(memDb(W, w), viewer, [ORG], 'rd5', 'redraft', fakeGmail(log, dr), new Date(NOW), { note: 'Make it shorter please.', model: fakeModel(mlog) })
    const r5 = W.hub_drafts.find((d) => d.id === 'rd5')
    const stopCalls = log.slice()
    const ok = await review.act(memDb(W, w), viewer, [ORG], 'rd8', 'redraft', fakeGmail(log, dr), new Date(NOW), { note: 'Mention the welcome email.', model: fakeModel(mlog) })
    const r8 = W.hub_drafts.find((d) => d.id === 'rd8')
    check('D_REDRAFT', stop.status === 200 && r5.status === 'drafted' && (r5.reason ?? null) === null && r5.gmail_draft_id && r5.gmail_draft_id !== 'gr5'
      && stopCalls.some((c) => c.method === 'POST') && stopCalls.some((c) => c.method === 'DELETE' && c.path === '/drafts/gr5') && mlog.some((m) => /Zoom link/.test(m.user))
      && ok.status === 200 && r8.status === 'drafted' && (r8.reason ?? null) === null && r8.gmail_draft_id && r8.gmail_draft_id !== 'gr8' && !dr.has('gr8'),
    { stop: { status: stop.status, row: r5.status, calls: stopCalls.map((c) => `${c.method} ${c.path}`) }, ok: { status: ok.status, row: r8.status } })
  }

  // D_REJECT_LESSON
  {
    const W = world('on'), log = [], dr = new Map([['gj1', {}]])
    W.hub_drafts.push(dRow('rj1', PRIV, 'm8', 'drafted', { gmail_thread_id: 'aa08', gmail_draft_id: 'gj1' }))
    const viewer = { userId: OWNER, isSuperadmin: true }
    const tryR = (input) => review.act(memDb(W, []), viewer, [ORG], 'rj1', 'reject', fakeGmail(log, dr), new Date(NOW), input)
    const bad = [await tryR({ chip: 'wrong_tone', line: 'ask jo@example.com' }), await tryR({ chip: 'wrong_tone', line: 'two\nlines' }),
      await tryR({ chip: 'wrong_tone', line: 'x'.repeat(200) }), await tryR({ chip: 'too_long' }), await tryR({})]
    const kept = W.hub_drafts.find((d) => d.id === 'rj1').status === 'drafted' && dr.has('gj1') && !log.some((c) => c.method === 'DELETE')
    const good = await tryR({ chip: 'wrong_facts', line: 'The Zoom link is in the welcome email' })
    const row = W.hub_drafts.find((d) => d.id === 'rj1')
    const lessons = await compose.loadLessons(memDb(W, []), ORG)
    check('D_REJECT_LESSON', bad.every((b) => b.status === 400) && kept && good.status === 200 && row.status === 'rejected'
      && row.lesson === 'Rejected, wrong facts: The Zoom link is in the welcome email' && !dr.has('gj1') && lessons.includes(row.lesson),
    { bad: bad.map((b) => b.status), kept, good: good.status, lesson: row.lesson })
  }

  // D_PRIVATE_PANE
  {
    const W = world('on'), dr = new Map([['gp1', {}], ['gs1', {}]])
    W.hub_drafts.push(dRow('pp1', PRIV, 'm8', 'drafted', { gmail_thread_id: 'aa08', gmail_draft_id: 'gp1' }), dRow('ps1', SHARED, 'm1', 'drafted', { gmail_draft_id: 'gs1' }),
      dRow('pl1', PRIV, 'm2', 'sent', { lesson: 'PRIVLESSON Cameron keeps it short.', reviewed_at: ago(2) }), dRow('sl1', SHARED, 'm9', 'sent', { lesson: 'SHAREDLESSON Cameron adds the link.', reviewed_at: ago(2) }))
    const oLog = [], wLog = []
    const otherPriv = await inbox.reviewPane(otherV(memDb(W, [])), 'm8', fakeGmail(oLog, dr), NOW)
    const otherShared = await inbox.reviewPane(otherV(memDb(W, [])), 'm1', fakeGmail(oLog, dr), NOW)
    const ownerPriv = await inbox.reviewPane(ownerV(memDb(W, [])), 'm8', fakeGmail(wLog, dr), NOW)
    const lo = await inbox.learning(otherV(memDb(W, [])), NOW), lw = await inbox.learning(ownerV(memDb(W, [])), NOW)
    const has = (l, t) => l.lessons.some((x) => x.lesson.startsWith(t))
    check('D_PRIVATE_PANE', otherPriv === null && !oLog.some((c) => c.connectionId === PRIV) && otherShared?.draft?.live?.text.includes('DRAFTTEXT')
      && ownerPriv?.draft?.live?.text.includes('DRAFTTEXT') && !has(lo, 'PRIVLESSON') && has(lo, 'SHAREDLESSON') && has(lw, 'PRIVLESSON')
      && !lo.mailboxes.some((b) => b.id === PRIV), { otherPriv: !!otherPriv, otherGmail: oLog.map((c) => c.connectionId), otherLessons: lo.lessons.map((l) => l.lesson.slice(0, 12)) })
  }

  // D_PIN_RETIRE
  {
    const W = world('on')
    for (let i = 0; i < 22; i++) W.hub_drafts.push(dRow(`ln${i}`, SHARED, `n${i}`, 'sent', { lesson: `Recent lesson ${i}.`, reviewed_at: ago(10 + i) }))
    W.hub_drafts.push(dRow('lold', SHARED, 'nold', 'sent', { lesson: 'PINNED Cameron answers in two short paragraphs.', reviewed_at: ago(24 * 60) }),
      dRow('lnew', SHARED, 'nnew', 'sent', { lesson: 'RETIRED Cameron opens with an apology.', reviewed_at: ago(1) }))
    const viewer = { userId: OWNER, isSuperadmin: true }
    const p = await review.act(memDb(W, []), viewer, [ORG], 'lold', 'pin', fakeGmail([], new Map()), new Date(NOW))
    const r = await review.act(memDb(W, []), viewer, [ORG], 'lnew', 'retire', fakeGmail([], new Map()), new Date(NOW))
    const voice = await compose.loadVoice(memDb(W, []), ORG)
    const prompt = compose.systemPrompt('support', voice)
    check('D_PIN_RETIRE', p.status === 200 && r.status === 200 && prompt.includes('PINNED Cameron') && !prompt.includes('RETIRED Cameron') && voice.lessons.length === 21,
      { pin: p.status, retire: r.status, n: voice.lessons.length, pinned: prompt.includes('PINNED'), retired: prompt.includes('RETIRED') })
  }

  // ── the also-visible-to list ──
  {
    const LISTED = '00000000-0000-4000-8000-0000000000c3', PROBE = '00000000-0000-4000-8000-0000000000d4'
    const google = load(MG), search = load('lib/mail/search.ts'), history = load('lib/comms/history.ts'), recent = load('lib/comms/recent-email.ts')
    const access = load(AC), also = load(AV)
    const vWorld = () => {
      const W = world('on')
      W.hub_mail_connections.find((b) => b.id === PRIV).also_visible_to = [LISTED]
      W.hub_mail_connections.find((b) => b.id === SHARED).also_visible_to = []
      W.hub_drafts.push(dRow('vp1', PRIV, 'm8', 'drafted', { gmail_thread_id: 'aa08', gmail_draft_id: 'gv1' }),
        dRow('vl1', PRIV, 'm2', 'sent', { lesson: 'VLESSON Cameron keeps it short.', reviewed_at: ago(2) }))
      W.team_profiles = [OWNER, LISTED, OTHER, PROBE].map((u, i) => ({ org_id: ORG, user_id: u, role: 'super_admin', status: 'active', display_name: `Person ${i}` }))
      W.job_runs = []
      return W
    }
    const subj = { ids: ['c-pat'], orgId: ORG, emails: ['pat@example.com'], phones: [] }
    // every surface, as one user: does it show the private mailbox (or its messages, drafts, lessons)?
    const surfaces = async (userId, withList = true) => {
      const W = vWorld()
      if (!withList) W.hub_mail_connections.find((b) => b.id === PRIV).also_visible_to = []
      const db = memDb(W, []), ctx = { db, userId, isSuperadmin: true, orgIds: [ORG] }, viewer = { userId, isSuperadmin: true }
      const dr = new Map([['gv1', {}]])
      return {
        inbox_list: ((await google.listVisible(ctx)) ?? []).some((b) => b.id === PRIV),
        message: !!(await google.loadVisible(ctx, PRIV)),
        review_queue: (await inbox.reviewQueue(ctx)).messageIds.includes('m8'),
        pane: !!(await inbox.reviewPane(ctx, 'm8', fakeGmail([], dr), NOW)),
        search: ((await search.visibleConnections({ ...ctx, via: 'session' })) ?? []).some((b) => b.id === PRIV),
        drafts: (await review.listDrafts(db, viewer, [ORG])).drafts.some((d) => d.mailbox === 'owner@neuroprogeny.com'),
        act_boxes: (await review.visibleBoxes(db, viewer, [ORG])).has(PRIV),
        lessons: (await inbox.learning(ctx, NOW)).lessons.some((l) => l.lesson.startsWith('VLESSON')),
        scorecard: (await inbox.learning(ctx, NOW)).mailboxes.some((b) => b.id === PRIV),
        communications: (await history.loadCommunications(db, viewer, subj)).some((t) => t.type === 'email' && !t.redacted),
        recent_email: (await recent.loadRecentEmail(db, viewer, subj)).some((l) => !l.hidden),
      }
    }
    const all = (o) => Object.values(o).every(Boolean)
    const listed = await surfaces(LISTED), other = await surfaces(OTHER), owner = await surfaces(OWNER)
    check('V_LISTED', all(listed) && all(owner), { listed })
    const otherNoList = await surfaces(OTHER, false)
    check('V_UNLISTED', JSON.stringify(other) === JSON.stringify(otherNoList) && !other.communications && !other.recent_email, { other, otherNoList })

    // edits: the listed user is refused and never shown the list; the owner can add, and it is logged
    {
      const W = vWorld()
      const as = (userId) => ({ db: memDb(W, []), userId, isSuperadmin: true, orgIds: [ORG] })
      const tryL = await also.changeList(as(LISTED), { id: PRIV, add_viewer: OTHER })
      const tryRemove = await also.changeList(as(LISTED), { id: PRIV, remove_viewer: LISTED })
      const afterListed = [...W.hub_mail_connections.find((b) => b.id === PRIV).also_visible_to]
      const shown = also.view(W.hub_mail_connections.find((b) => b.id === PRIV), LISTED, [{ user_id: OTHER, name: 'x' }])
      const ownerTry = await also.changeList(as(OWNER), { id: PRIV, add_viewer: OTHER })
      const afterOwner = W.hub_mail_connections.find((b) => b.id === PRIV).also_visible_to
      const log = W.job_runs.filter((j) => j.job === 'mailbox-also-visible-to')
      const refused = (r) => r.status === 403 || r.status === 404
      check('V_OWNER_ONLY_EDITS', refused(tryL) && refused(tryRemove) && afterListed.join(',') === LISTED && shown.also_visible_to === undefined && shown.can_list === undefined
        && ownerTry.status === 200 && afterOwner.includes(OTHER) && log.length === 1 && log[0].detail.by === OWNER && log[0].detail.user_id === OTHER && log[0].detail.change === 'added'
        && log[0].detail.connection_id === PRIV, { listed: tryL.status, remove: tryRemove.status, owner: ownerTry.status, after: afterOwner, log: log.map((j) => j.detail) })
    }

    // one rule: replace the helper at run time so it also grants PROBE; every surface must follow (on a mailbox with an empty
    // list, so nothing but the helper can open it)
    {
      const orig = access.ownerEquivalent
      access.ownerEquivalent = (v, b) => v.userId === PROBE || orig(v, b)
      let probe
      try { probe = await surfaces(PROBE, false) } finally { access.ownerEquivalent = orig }
      check('V_ONE_RULE', all(probe), { probe })
    }
  }

  // ── drafts for every email, owner sign-off, card links ──
  {
    const SHANE = '00000000-0000-4000-8000-0000000000e5'
    const SHANEBOX = '00000000-0000-4000-8000-00000000b0a3', OPSBOX = '00000000-0000-4000-8000-00000000b0a4'
    const U = (n) => `00000000-0000-4000-8000-0000000001${String(n).padStart(2, '0')}`
    const cat = (row, c) => ({ ...row, category: c })

    const ownerCtx = (W, w = []) => ({ db: memDb(W, w), userId: OWNER, isSuperadmin: true, orgIds: [ORG] })
    // D_ALL_CATEGORIES: the cron, one run, with the default list
    {
      const W = world('on'), g = [], m = []
      W.hub_mail_messages = [cat(msgRow('n1', SHARED, 'ab01', 'gl', 3), 'lead'), cat(msgRow('n0', SHARED, 'ab00', 'gh', 3), 'participant_support'),
        cat(msgRow(U(21), SHARED, 'ab02', 'gs', 3), 'scheduling'), cat(msgRow('n3', SHARED, 'ab03', 'gp', 3), 'partner_outreach'),
        cat(msgRow('n6', SHARED, 'ab06', 'gu', 3), 'personal'),
        cat(msgRow('n4', SHARED, 'ab04', 'gn', 3), 'newsletter'), cat(msgRow('n5', SHARED, 'ab05', 'gv', 3), 'vendor_billing')]
      await support.runSupportDrafts({ db: memDb(W, []), orgId: ORG, now: NOW, model: fakeModel(m), mailbox: fakeGmail(g, new Map()) })
      const st = (id) => W.hub_drafts.find((x) => x.source_id === id)?.status ?? null
      const cron = ['n1', 'n0', U(21), 'n3', 'n6', 'n4', 'n5'].map(st)
      check('D_ALL_CATEGORIES', cron.slice(0, 5).every((x) => x === 'pending') && cron.slice(5).every((x) => x === null) && !m.some((x) => /digest|statement/i.test(x.user)), { cron })
    }

    // D_AUTO_SETTING: "auto": [] drafts nothing on its own (Draft a reply still works); "auto": ["scheduling"] drafts scheduling only
    {
      const three = () => [cat(msgRow(U(31), SHARED, 'af01', 'gl', 3), 'lead'), cat(msgRow(U(32), SHARED, 'af02', 'gh', 3), 'participant_support'), cat(msgRow(U(33), SHARED, 'af03', 'gs', 3), 'scheduling')]
      const E = world({ mode: 'on', auto: [] }), g = [], m = []
      E.hub_mail_messages = three()
      await support.runSupportDrafts({ db: memDb(E, []), orgId: ORG, now: NOW, model: fakeModel(m), mailbox: fakeGmail(g, new Map()) })
      const emptyCron = E.hub_drafts.length
      const od = await support.draftOnDemand(ownerCtx(E), U(31), { model: fakeModel(m), mailbox: fakeGmail(g, new Map()), now: NOW })
      const S2 = world({ mode: 'on', auto: ['scheduling'] }), g2 = [], m2 = []
      S2.hub_mail_messages = three()
      await support.runSupportDrafts({ db: memDb(S2, []), orgId: ORG, now: NOW, model: fakeModel(m2), mailbox: fakeGmail(g2, new Map()) })
      const drafted = S2.hub_drafts.filter((x) => x.status === 'pending').map((x) => x.source_id)
      check('D_AUTO_SETTING', emptyCron === 0 && od.status === 200 && od.body.status === 'pending' && drafted.length === 1 && drafted[0] === U(33),
        { emptyCron, onDemand: od.body, drafted })
    }

    // D_ON_DEMAND: Draft a reply
    {
      const W = world('on'), g = [], m = [], dr = new Map()
      W.hub_mail_messages = [cat(msgRow(U(1), SHARED, 'ac01', 'gu', 3), null), cat(msgRow(U(2), SHARED, 'ac02', 'gh', 3), 'personal'), cat(msgRow(U(4), SHARED, 'ac04', 'gu', 3), 'participant_support'), cat(msgRow(U(5), SHARED, 'ac05', 'gn', 3), 'newsletter')]
      // flagged before ruling 12: Draft a reply drafts it in place
      W.hub_drafts.push({ id: 'old4', org_id: ORG, connection_id: SHARED, gmail_thread_id: 'ac04', kind: 'support', source_table: 'hub_mail_messages', source_id: U(4), status: 'needs_person', reason: 'financial' })
      const ctx = { db: memDb(W, []), userId: OWNER, isSuperadmin: true, orgIds: [ORG] }
      const deps = { model: fakeModel(m), mailbox: fakeGmail(g, dr), now: NOW }
      const first = await support.draftOnDemand(ctx, U(1), deps)
      const again = await support.draftOnDemand(ctx, U(1), deps)
      const rowsU1 = W.hub_drafts.filter((x) => x.source_id === U(1))
      const modelBefore = m.length
      const stop = await support.draftOnDemand(ctx, U(2), deps)
      const rowU2 = W.hub_drafts.find((x) => x.source_id === U(2))
      const prior = await support.draftOnDemand(ctx, U(4), deps)
      const rowsU4 = W.hub_drafts.filter((x) => x.source_id === U(4))
      const news = await support.draftOnDemand(ctx, U(5), deps)
      // mode off: 409, nothing written, no Gmail or model call
      const OFF = world('off'), offWrites = [], og = [], om = []
      OFF.hub_mail_messages = [cat(msgRow(U(3), SHARED, 'ac03', 'gu', 3), null)]
      const off = await support.draftOnDemand({ db: memDb(OFF, offWrites), userId: OWNER, isSuperadmin: true, orgIds: [ORG] }, U(3), { model: fakeModel(om), mailbox: fakeGmail(og, new Map()), now: NOW })
      check('D_ON_DEMAND', first.status === 200 && first.body.status === 'pending' && again.status === 409 && rowsU1.length === 1 && rowsU1[0].status === 'pending' && rowsU1[0].kind === 'support'
        && stop.status === 200 && stop.body.status === 'pending' && rowU2?.status === 'pending' && rowU2?.body && m.length > modelBefore
        && prior.status === 200 && prior.body.status === 'pending' && rowsU4.length === 1 && rowsU4[0].id === 'old4' && rowsU4[0].status === 'pending' && rowsU4[0].body && news.status === 200 && news.body.status === 'pending'
        && off.status === 409 && offWrites.length === 0 && og.length === 0 && om.length === 0,
      { first: first.status, again: again.status, rows: rowsU1.length, stop: stop.body, prior: prior.body, u4: rowsU4.map((r) => [r.id, r.status, r.reason]), off: off.status, offWrites: offWrites.length })
    }

    // D_SCHED_MAX3: four times refused, three kept; the prompt carries the owner's Rules page windows and the limit
    {
      const W = world('on')
      W.hub_sched_category_windows = [{ owner_user_id: OWNER, category: 'one_on_one', day_kind: 'school', start_time: '10:00:00', end_time: '12:00:00' }]
      W.hub_sched_settings = [{ owner_user_id: OWNER, timezone: 'America/New_York' }]
      W.hub_resources = [{ org_id: ORG, kind: 'booking_link', name: 'Discovery call', url: 'https://cal.example.com/discovery', archived_at: null }]
      const extra = await support.composeExtras(memDb(W, []), ORG, 'scheduling', OWNER)
      const ctx = { fromName: 'Sky', fromAddress: 'sched@example.com', subject: 'Meeting', body: 'Could we find a time to talk next week?', firstName: 'Sky', category: 'scheduling', signer: 'Cameron', extra }
      const voice = { campaignCopy: [], lessons: [] }
      const m4 = [], m3 = []
      FAKE_BODY.next = 'I can do Tuesday at 10am, 10:30am, 11am or 11:30 am.'
      const four = await compose.compose(fakeModel(m4), 'support', ctx, voice)
      FAKE_BODY.next = 'I can do Tuesday at 10am, 10:30 am or 11:15am.'
      const three = await compose.compose(fakeModel(m3), 'support', ctx, voice)
      FAKE_BODY.next = null
      const sys = m3[0]?.system ?? ''
      check('D_SCHED_MAX3', !four.ok && four.skip === 'invalid' && three.ok && /one on one, school days: 10:00 to 12:00/.test(sys) && /Never offer more than 3 times/.test(sys)
        && /cal\.example\.com\/discovery/.test(sys), { four, three: three.ok, sysHasWindow: /10:00 to 12:00/.test(sys) })
    }

    // D_SIGNOFF_OWNER: shane@ signs Shane, ops@ (Cameron's) signs Cameron
    {
      const W = world('on'), g = [], m = []
      W.hub_mail_connections.push({ id: SHANEBOX, org_id: ORG, owner_user_id: SHANE, email_address: 'shane@neuroprogeny.com', visibility: 'private', status: 'active' },
        { id: OPSBOX, org_id: ORG, owner_user_id: OWNER, email_address: 'ops@neuroprogeny.com', visibility: 'private', status: 'active' })
      W.team_profiles = [{ org_id: ORG, user_id: SHANE, display_name: 'Shane Granau', role: 'super_admin', status: 'active' }, { org_id: ORG, user_id: OWNER, display_name: 'Cameron Allen', role: 'super_admin', status: 'active' }]
      W.hub_mail_messages = [msgRow('s1', SHANEBOX, 'ad01', 'gh', 3), msgRow('s2', OPSBOX, 'ad02', 'gu', 3)]
      await support.runSupportDrafts({ db: memDb(W, []), orgId: ORG, now: NOW, model: fakeModel(m), mailbox: fakeGmail(g, new Map()) })
      const bodyFor = (box) => String(W.hub_drafts.find((x) => x.connection_id === box)?.body ?? '')
      const shaneText = bodyFor(SHANEBOX), opsText = bodyFor(OPSBOX)
      check('D_SIGNOFF_OWNER', /Warmly,\r?\nShane\s*$/.test(shaneText) && !/Cameron/.test(shaneText.split(/\r?\n/).slice(-3).join(' ')) && /Warmly,\r?\nCameron\s*$/.test(opsText),
        { shane: shaneText.slice(-30), ops: opsText.slice(-30) })
    }

    // D_CARD_LINK: Recent email lines link to the Inbox only when the viewer may read the mailbox
    {
      const recentL = load('lib/comms/recent-email.ts'), priv = load('lib/comms/privacy.ts')
      const boxes = [{ id: PRIV, owner_user_id: OWNER, email_address: 'owner@neuroprogeny.com', visibility: 'private' }, { id: SHARED, owner_user_id: OWNER, email_address: 'admin@neuroprogeny.com', visibility: 'shared' }]
      const received = [{ id: U(11), connection_id: PRIV, gmail_thread_id: 'ae01', subject: 'Private one', category: 'lead', received_at: ago(3) },
        { id: U(12), connection_id: SHARED, gmail_thread_id: 'ae02', subject: 'Shared one', category: 'lead', received_at: ago(4) }]
      const sent = [{ connection_id: SHARED, gmail_thread_id: 'ae03', sent_at: ago(5) }]
      const other = recentL.recentEmail({ userId: OTHER, isSuperadmin: true }, boxes, received, sent, new Map())
      const owner = recentL.recentEmail({ userId: OWNER, isSuperadmin: true }, boxes, received, sent, new Map())
      const hiddenO = other.find((l) => l.hidden), sharedO = other.find((l) => l.label === 'Shared one'), sentO = other.find((l) => /not stored/.test(l.label))
      const privOwner = owner.find((l) => l.label === 'Private one')
      const tPriv = priv.inboundEmail({ userId: OTHER, isSuperadmin: true }, boxes[0], { id: U(11), subject: 'x', category: 'lead', received_at: ago(3) })
      const tShared = priv.inboundEmail({ userId: OTHER, isSuperadmin: true }, boxes[1], { id: U(12), subject: 'x', category: 'lead', received_at: ago(4) })
      check('D_CARD_LINK', hiddenO && hiddenO.href === null && sharedO?.href === `/mail?message=${U(12)}` && sentO && sentO.href === null && privOwner?.href === `/mail?message=${U(11)}`
        && priv.touchHref(tPriv) === null && priv.touchHref(tShared) === `/mail?message=${U(12)}`, { other: other.map((l) => [l.label, l.href]), owner: privOwner?.href })
    }
  }

  // ── reply-all and hold until Approve (rulings 14 and 15) ──
  {
    const rc = load(RC)
    const viewer = { userId: OWNER, isSuperadmin: true }
    const OURS = ['owner@neuroprogeny.com', 'admin@neuroprogeny.com']
    const read = (gid) => fakeGmail([], new Map())(SHARED).then((mb) => mb.read(gid))
    const hRow = (id, msg, extra = {}) => dRow(id, SHARED, msg, 'pending', { gmail_thread_id: 'aa01', subject: 'Re: Tuesday call', body: 'Hi Jo,\n\nHELDTEXT the link is in your welcome email.\n\nWarmly,\nCameron',
      to_header: 'Jo Doe <jo@example.com>', cc_header: 'Ana Ruiz <ana@example.com>', ...extra })

    // D_REPLY_ALL
    {
      const a = rc.replyAllRecipients(await read('g9'), OURS), b = rc.replyAllRecipients(await read('gy'), OURS)
      const W = world('on'), g = [], ag = []
      W.hub_mail_messages = [msgRow('ra', SHARED, 'ag01', 'g9', 3)]
      await support.runSupportDrafts({ db: memDb(W, []), orgId: ORG, now: NOW, model: fakeModel([]), mailbox: fakeGmail(g, new Map()) })
      const row = W.hub_drafts.find((x) => x.source_id === 'ra')
      const okA = await review.act(memDb(W, []), viewer, [ORG], row?.id, 'approve', fakeGmail(ag, new Map()), new Date(NOW))
      const mime = raw(ag.find((c) => c.method === 'POST')?.body)
      check('D_REPLY_ALL', a.toHeader === 'Mitchell Ames <mitch@example.com>' && a.ccHeader === 'Ana Ruiz <ana@example.com>, bo@example.com, Cy Lee <cy@example.com>'
        && b.toHeader === 'Help Desk <help@example.org>' && b.ccHeader === 'Ana Ruiz <ana@example.com>, bo@example.com, mitch@example.com, Cy Lee <cy@example.com>'
        && row?.to_header === a.toHeader && row?.cc_header === a.ccHeader && okA.status === 200
        && /^To: "Mitchell Ames" <mitch@example\.com>$/m.test(mime) && /^Cc: "Ana Ruiz" <ana@example\.com>, bo@example\.com, "Cy Lee" <cy@example\.com>$/m.test(mime) && !/^Bcc:/mi.test(mime),
      { a, b, row: [row?.to_header, row?.cc_header], mime: mime.split('\r\n').slice(0, 4) })
    }

    // D_NO_SELF_CC
    {
      const r = rc.replyAllRecipients(await read('gz'), OURS)
      const W = world('on')
      W.hub_mail_messages = [msgRow('rz', SHARED, 'ag02', 'gz', 3)]
      await support.runSupportDrafts({ db: memDb(W, []), orgId: ORG, now: NOW, model: fakeModel([]), mailbox: fakeGmail([], new Map()) })
      const row = W.hub_drafts.find((x) => x.source_id === 'rz')
      const ours = /neuroprogeny\.com/i
      check('D_NO_SELF_CC', !ours.test(r.ccHeader) && /ana@example\.com/.test(r.ccHeader) && /bo@example\.com/.test(r.ccHeader) && row && !ours.test(row.cc_header ?? '') && /ana@example\.com/.test(row.cc_header ?? ''),
        { cc: r.ccHeader, row: row?.cc_header })
    }

    // D_EDIT_KEEPS_CC
    {
      const W = world('on'), log = [], dr = new Map([['gk1', {}]])
      W.hub_drafts.push(dRow('ek1', SHARED, 'm1', 'drafted', { gmail_draft_id: 'gk1', gmail_draft_message_id: 'dk1' }), hRow('ek2', 'm8'))
      const r1 = await review.act(memDb(W, []), viewer, [ORG], 'ek1', 'edit', fakeGmail(log, dr), new Date(NOW), { text: 'Hi Jo,\n\nMY VERSION of the reply.\n\nWarmly,\nCameron' })
      const mime = raw(log.find((c) => c.body?.message?.raw)?.body)   // whatever Gmail call carried the new version (PUT is D_EDIT_UPDATES's)
      const r2 = await review.act(memDb(W, []), viewer, [ORG], 'ek2', 'edit', fakeGmail([], new Map()), new Date(NOW), { text: 'Hi Jo,\n\nNEWHELD text for the reply.\n\nWarmly,\nCameron' })
      const h = W.hub_drafts.find((x) => x.id === 'ek2')
      check('D_EDIT_KEEPS_CC', r1.status === 200 && /^Cc: "Ana Ruiz" <ana@example\.com>$/m.test(mime) && r2.status === 200 && h.status === 'pending' && /NEWHELD/.test(h.body)
        && h.cc_header === 'Ana Ruiz <ana@example.com>' && h.to_header === 'Jo Doe <jo@example.com>', { r1: r1.status, mime: mime.split('\r\n').slice(0, 4), held: [h.status, h.cc_header] })
    }

    // D_GROUP_GREETING
    {
      const voice = { campaignCopy: [], lessons: [] }
      const base = { fromName: 'Mitchell Ames', fromAddress: 'mitch@example.com', subject: 'Group plan', body: 'Can we all join the next cohort together?', firstName: 'Mitchell', category: 'participant_support', signer: 'Cameron', extra: null }
      const mg = [], mo = [], mk = []
      FAKE_BODY.greet = 'Hi Mitchell,'
      const group = await compose.compose(fakeModel(mg), 'support', { ...base, recipients: ['Mitchell', 'Ana', 'bo'] }, voice)
      FAKE_BODY.greet = 'Hi Mitchell and all,'
      const kept = await compose.compose(fakeModel(mk), 'support', { ...base, recipients: ['Mitchell', 'Ana'] }, voice)
      FAKE_BODY.greet = null
      const one = await compose.compose(fakeModel(mo), 'support', { ...base, firstName: 'Jo', recipients: ['Jo'] }, voice)
      check('D_GROUP_GREETING', group.ok && group.draft.body.startsWith('Hi all,\n') && /Greet the group/.test(mg[0]?.system ?? '') && /Hi Mitchell and all,/.test(mg[0]?.system ?? '')
        && kept.ok && kept.draft.body.startsWith('Hi Mitchell and all,\n') && one.ok && one.draft.body.startsWith('Hi Jo,\n') && !/Greet the group/.test(mo[0]?.system ?? ''),
      { group: group.ok && group.draft.body.split('\n')[0], kept: kept.ok && kept.draft.body.split('\n')[0], one: one.ok && one.draft.body.split('\n')[0] })
    }

    // D_HOLD_NO_GMAIL
    {
      const U3 = '00000000-0000-4000-8000-000000000301'
      const W = world('on'), g = [], og = []
      W.hub_mail_messages = [msgRow('h1', SHARED, 'ah01', 'gh', 3), msgRow('h2', PRIV, 'ah02', 'g8', 3), { ...msgRow(U3, SHARED, 'ah03', 'gu', 3), category: 'newsletter' }]
      const out = await support.runSupportDrafts({ db: memDb(W, []), orgId: ORG, now: NOW, model: fakeModel([]), mailbox: fakeGmail(g, new Map()) })
      const od = await support.draftOnDemand({ db: memDb(W, []), userId: OWNER, isSuperadmin: true, orgIds: [ORG] }, U3, { model: fakeModel([]), mailbox: fakeGmail(og, new Map()), now: NOW })
      const rowsH = ['h1', 'h2', U3].map((id) => W.hub_drafts.find((x) => x.source_id === id))
      check('D_HOLD_NO_GMAIL', out.drafted === 2 && g.length === 0 && og.length === 0 && rowsH.every((r) => r && r.status === 'pending' && !r.gmail_draft_id && /DRAFTTEXT/.test(r.body ?? '') && r.to_header && /^Re: /.test(r.subject ?? '')),
        { out: out.drafted, gmail: g.map((c) => `${c.method} ${c.path}`), onDemand: [od.status, og.length], rows: rowsH.map((r) => r?.status) })
    }

    // D_APPROVE_CREATES
    {
      const W = world('on'), log = [], dr = new Map()
      W.hub_drafts.push(hRow('ap1', 'm1'))
      const edit = await review.act(memDb(W, []), viewer, [ORG], 'ap1', 'edit', fakeGmail(log, dr), new Date(NOW), { text: 'Hi Jo,\n\nEDITEDHELD the link is in your welcome email.\n\nWarmly,\nCameron' })
      const afterEdit = log.length
      const redraft = await review.act(memDb(W, []), viewer, [ORG], 'ap1', 'redraft', fakeGmail(log, dr), new Date(NOW), { note: 'Keep it short please.', model: fakeModel([]) })
      const afterRedraft = log.length
      const r1 = W.hub_drafts.find((x) => x.id === 'ap1')
      const redrafted = /DRAFTTEXT/.test(r1.body) && r1.status === 'pending'
      // Gmail fails: the draft stays held, with its text
      const failLog = []
      const failing = (id) => fakeGmail(failLog, dr)(id).then((mb) => ({ ...mb, gmail: async (method, path, body) => { failLog.push({ method, path }); return { status: 500, data: {} } } }))
      const bad = await review.act(memDb(W, []), viewer, [ORG], 'ap1', 'approve', failing, new Date(NOW))
      const kept = r1.status === 'pending' && /DRAFTTEXT/.test(r1.body) && !r1.gmail_draft_id
      const ok = await review.act(memDb(W, []), viewer, [ORG], 'ap1', 'approve', fakeGmail(log, dr), new Date(NOW))
      const posts = log.filter((c) => c.method === 'POST')
      const mime = raw(posts[0]?.body)
      const text = Buffer.from(mime.split('\r\n\r\n').slice(1).join('').replace(/\s+/g, ''), 'base64').toString('utf8')
      check('D_APPROVE_CREATES', edit.status === 200 && afterEdit === 0 && redraft.status === 200 && afterRedraft === 0 && redrafted && bad.status === 502 && kept
        && ok.status === 200 && posts.length === 1 && log.length === 1 && /DRAFTTEXT/.test(text)
        && /^Cc: "Ana Ruiz" <ana@example\.com>$/m.test(mime) && /^In-Reply-To: <orig-1@mail\.example>$/m.test(mime)
        && r1.status === 'approved' && r1.gmail_draft_id && r1.reviewed_by === OWNER,
      { edit: [edit.status, afterEdit], redraft: [redraft.status, afterRedraft], bad: bad.status, kept, ok: ok.status, calls: log.map((c) => `${c.method} ${c.path}`), row: r1.status })
    }

    // D_REJECT_PENDING
    {
      const W = world('on'), log = []
      W.hub_drafts.push(hRow('rj2', 'm8'), hRow('hd1', 'm2'), hRow('hd2', 'm3'), dRow('hd3', SHARED, 'm4', 'drafted', { gmail_draft_id: 'gh3' }))
      const rj = await review.act(memDb(W, []), viewer, [ORG], 'rj2', 'reject', fakeGmail(log, new Map()), new Date(NOW), { chip: 'wrong_tone' })
      const n = await inbox.closeHeldDrafts(memDb(W, []), ['m2', 'm3', 'm4'], OWNER, new Date(NOW))
      const st = (id) => W.hub_drafts.find((x) => x.id === id)
      check('D_REJECT_PENDING', rj.status === 200 && st('rj2').status === 'rejected' && st('rj2').lesson === 'Rejected, wrong tone.' && log.length === 0
        && n === 2 && st('hd1').status === 'rejected' && !st('hd1').lesson && st('hd2').status === 'rejected' && !st('hd2').lesson && st('hd3').status === 'drafted',
      { rj: rj.status, gmail: log.map((c) => `${c.method} ${c.path}`), closed: n, rows: ['hd1', 'hd2', 'hd3'].map((id) => st(id).status) })
    }
  }

  H.report(rows, active, RED_OF)
})().catch((e) => { console.error(e); process.exit(2) })
