#!/usr/bin/env node
// scripts/touchpoints/touchpoints-tamper.cjs   (Running List q35, touchpoint monitoring Part 1)
//
// Runs the REAL monitor (src/lib/touchpoints: detect.ts, run.ts, rules.ts, with the real one touch rule and the real
// lifecycle activity reader) against an in-memory database that stores rows and applies filters but enforces NO
// unique constraint, so the code's own once-only rules are what is tested. Now is Friday 2026-11-20, 10:00 AM ET.
// Checks, from intent:
//   S_BOOK     a booking link shared 3 days ago with no booking since raises booking_link_not_booked
//   S_MAIL     an email received 2 days ago with no reply from that mailbox raises inbound_no_reply
//   S_NOCARD   no board card for any situation (hub-ops inbox 004), and a waiting text raises no text_no_reply situation
//              (the text alert's text_waiting_1h row is the one text state)
//   S_COURSE   an Enrolled client (stage not Completed) with no lesson or practice for 10 days raises coursework_quiet
//   S_DISC     a discovery booking that ended 3 days ago with no touch since raises discovery_no_followup
//              (each detection check: one situation row for that contact and kind)
//   S_DISC_VERDICT (hub-ingest inbox 021, Shane's ruling on outbox 036) a Zoom discovery call that ended 3 days ago with no
//              touch raises discovery_no_followup only on a held verdict in hub_booking_attendance: a missed or exception
//              verdict raises nothing; while that table is unreadable (hub_264 not applied) the end time rule stands
//   S_ONCE     a key raised before (already cleared) is never raised again, and a second run raises nothing new
//   S_CLEAR    an open inbound_no_reply clears when we reply: cleared_at and the reason set, its card in Done with
//              "Cleared on its own: we replied"
//   S_EXCLUDE  a contact tagged test and a staff member's own contact are never eligible for a card
//   S_NOCONTENT the inbound_no_reply check selects no subject, body, snippet or summary, and stores none
//   S_DIGEST   the daily Slack suggestion goes once per recipient on the first run after 8 AM ET, never again that day,
//              and never before 8 AM
//   S_STAFF2   a staff member's second address (their auth user email, not their profile's) gets no card, nor does the
//              address of a platform admin profile that is an owner or admin of THIS Hub org (org_members) with no team row
//   S_MAILBOX  a contact whose email is a connected mailbox address gets no card
//   S_DUP      two contacts sharing an email (case and spaces aside) are one person: ONE situation per kind, on the more
//              recently active contact (its own when it has one), with the other's id in detail.duplicate_of
//   S_CLEARSTAFF an open situation whose contact turns out to be staff is cleared as staff_or_duplicate, with that note
//   S_OTHERORG a platform admin of ANOTHER org (a client running their own University org) is not staff: still eligible
//   S_REOPEN   a situation cleared as staff_or_duplicate reopens, the same row, once its contact is no
//              longer excluded (the key is unique per org, so it is the same row, not a second one)
//
//   bookskip     the booking-link wait is 100 times longer                 {S_BOOK}
//   mailskip     the email wait is 100 times longer                        {S_MAIL}
//   cardback     a raised situation makes a board card again               {S_NOCARD}
//   courseskip   quiet time is measured from now                           {S_COURSE}
//   discskip     the discovery wait is 100 times longer                    {S_DISC}
//   discmissed   the detector ignores the Zoom verdict (a missed call raises the post-call touchpoint)  {S_DISC_VERDICT}
//   twice        a key raised before may be raised again                   {S_ONCE}
//   noclearmove  a cleared situation's card stays where it is              {S_CLEAR}
//   letin        test and staff contacts are eligible                      {S_EXCLUDE}
//   readsubject  the inbound check also reads the subject                  {S_NOCONTENT}
//   dailyagain   the daily message ignores today's claim                   {S_DIGEST}
//   staff_second_email     auth user emails are not read                  {S_STAFF2}
//   staff_mailbox_address  connected mailbox addresses are not staff      {S_MAILBOX}
//   duplicate_pair         duplicates are not collapsed                   {S_DUP}
//   clear_on_staff         open rows of staff contacts are not cleared as staff_or_duplicate  {S_CLEARSTAFF}
//   other_org_admin        an admin of any org counts as staff            {S_OTHERORG}
//   reopen_after_clear     a staff_or_duplicate clear blocks the key for good  {S_REOPEN}
//
// The unanswered text alert (text-alerts.ts, rules set 2026-11-23), run through runTouchpoints with a channel poster:
//   S_TXT_NONE     nothing waiting (one text under an hour old, one answered): no post at all
//   S_TXT_ONE      three threads waiting: exactly ONE post listing all three, newest first, with line, wait and link,
//                  the preview cut to 120 characters; each New on the first run and Still waiting on the second
//   S_TXT_CLEAR    a reply by text clears its thread, and a reply by call clears its thread: the rows clear, neither listed
//   S_TXT_RESTART  a new text after a reply starts a fresh clock: a new key, New, waiting from the new text
//   S_TXT_8AM      a 3 AM ET run posts nothing and writes nothing; the 8:10 AM ET run lists the overnight text as New
//   S_TXT_EXCLUDE  staff, do-not-contact, archived and duplicate contacts are never listed, end to end (the duplicate's text is
//                  its person's, listed once on the primary contact); a test contact, absent from eligibility, is not listed
//   S_TXT_TIMELINE one contact_timeline entry per thread on its first alert, none on later runs, and no message text in
//                  the timeline or the situation rows
//
//   txtpostempty      an empty list still makes a message                {S_TXT_NONE}
//   allnew            every thread is labelled New                       {S_TXT_ONE}
//   callnoclear       an outbound call is not a reply                    {S_TXT_CLEAR}
//   oldclock          the clock starts at their first text ever          {S_TXT_RESTART}
//   beforeeight       the 8 AM ET gate is gone                           {S_TXT_8AM}
//   textletin         every conversation's contact is looked at          {S_TXT_EXCLUDE}
//   timelineeveryrun  the timeline entry is written on every run         {S_TXT_TIMELINE}
//   S_TXT_PAUSED   org_settings hub_text_alerts {"enabled": false}: no post, no rows, skipped 'paused'; any other value
//                  (here the string "false") still posts
//
//   pauseignored      the pause setting is not read                      {S_TXT_PAUSED}
//   S_TXT_MAIL_AFTER     hub-ops inbox 008: an email we sent the person one-to-one from a connected mailbox AFTER their
//                        text answers it (to their alternate address, by the same-person rule): the row clears, not listed
//   S_TXT_MAIL_BEFORE    an email we sent BEFORE their text does not answer it: still listed
//   S_TXT_MAIL_BROADCAST an email to more than ONE_TO_ONE_MAX recipients (a broadcast) after their text does not: still listed
//   mailnoreply       our mailbox emails are not read                    {S_TXT_MAIL_AFTER}
//   mailanytime       any email we ever sent them counts                 {S_TXT_MAIL_BEFORE}
//   mailbroadcast     a broadcast counts as a reply                      {S_TXT_MAIL_BROADCAST}
//
// The follow-ups in the same post, campaign coverage, modes and clocks (hub-ops inbox 004 and 005):
//   S_FOLLOW_POST  ONE post carries the waiting texts and the newly waiting follow-ups: a drafted text follow-up links to
//                  the person's conversation, an email one to its Inbox message (/mail?message=); a follow-up is listed
//                  once (the next run lists the texts only)
//   S_COVERED      a situation is covered only by an ACTIVE, unfinished enrollment in a funnel campaign named for its
//                  kind (rules.COVERED_BY; case and spacing of the name aside): a finished, ended or other-kind one does not
//   S_MODES        org_settings hub_followup_modes: every type runs as review; a reserved or unknown value is named in
//                  the run detail (modes_ignored), and the post still goes
//   S_CLOCKS       the text clock is one hour (the alert reads rules.THRESHOLDS.text_no_reply); emails wait 4 hours
//
//   itemsagain        a follow-up is listed on every run                 {S_FOLLOW_POST}
//   nocover           Drop-off nudge covers nothing                      {S_COVERED}
//   modessilent       an ignored mode is not reported                    {S_MODES}
//   emailday          emails wait 24 hours                               {S_CLOCKS}
//
// The email flood fix (hub-ops inbox 009, after the first run posted 19 old emails):
//   S_OFF_TYPE     a type set 'off' in hub_followup_modes is neither drafted nor posted: inbound_no_reply off lists no
//                  email while a booking follow-up still posts; text off lists no text and writes no text row
//   S_BACKLOG      only a situation inside its POST_WINDOW is posted: a booking follow-up waiting 10 days (window 7) is
//                  not, nor one raised under the old board cards (task_id set); a fresh one is
//   S_TRIAGE       an email is posted only while the Inbox holds it in Needs review: no review draft, or a message
//                  marked done, is never posted
//   S_THREAD_LINK  an email in Needs review links its own Inbox message (/mail?message=<the waiting message>), never
//                  "no email thread"; "with the draft" only when the Inbox drafted it, else "Open it in the Inbox"
//   S_HEADER_COUNT the header counts only people with a draft really there ("2 follow-ups waiting on us, 1 with a
//                  draft ready"); with none, no draft count at all
//   S_ONE_LINE     one person under two kinds is ONE line naming both, with the longest wait
//
//   offignored        'off' is read as review                            {S_OFF_TYPE}
//   nowindow          the post window is not checked                     {S_BACKLOG}
//   anyemail          an email marked done (Handled) still counts as Needs review  {S_TRIAGE}
//   nolink            the email is linked only through a draft the run placed  {S_THREAD_LINK}
//   allcounted        every line counts as drafted                       {S_HEADER_COUNT}
//   perkind           one line per situation                             {S_ONE_LINE}
// TAMPER=1 reddens the sum (38).
const H = require('../agent/lib/harness.cjs')

const D = 'lib/touchpoints/detect.ts', RUN = 'lib/touchpoints/run.ts', RU = 'lib/touchpoints/rules.ts', TA = 'lib/touchpoints/text-alerts.ts'
const TAMPERS = {
  offignored: [[RU, "    modes[t] = v === 'off' ? 'off' : 'review'", "    modes[t] = 'review'"]],
  nowindow: [[RU, '  return !!w && waitedMs >= w[0] && waitedMs <= w[1]', '  return true']],
  anyemail: [['lib/drafts/review-state.ts', ".in('id', drafted).neq('status', 'done')", ".in('id', drafted)"]],
  nolink: [[RUN, "      const id = r.detail?.message_id ? String(r.detail.message_id) : null", "      const id = r.detail?.inbox_message_id ? String(r.detail.inbox_message_id) : null"]],
  allcounted: [[TA, '  return { lines, drafted: groups.filter((g) => g.some((i) => i.drafted)).length }', '  return { lines, drafted: groups.length }']],
  perkind: [[TA, '  for (const i of items) by.set(i.contactId, [...(by.get(i.contactId) ?? []), i])', '  for (const i of items) by.set(i.situationId, [i])']],
  txtpostempty: [[TA, '  if (!list.length && !items.length) return null\n', "  if (!list.length && !items.length) return 'nothing waiting'\n"]],
  allnew: [[TA, "const label = w.isNew ? 'New' : 'Still waiting'", "const label = 'New'"]],
  callnoclear: [[TA, ".filter((t) => t.kind === 'text' || t.kind === 'call')", ".filter((t) => t.kind === 'text')"]],
  oldclock: [[TA, '    const first = after[0]\n', '    const first = sorted[0]\n']],
  beforeeight: [[TA, "  if (nyDayHour(now).hour < DIGEST_HOUR_ET) return { ...out, skipped: 'before_8am_et' }\n", '']],
  textletin: [[TA, 'const mine = ((convs ?? []) as any[]).filter((c) => people.contacts.has(c.contact_id))', 'const mine = ((convs ?? []) as any[]).filter(() => true)']],
  timelineeveryrun: [[TA, '  for (const w of list.filter((x) => x.isNew)) {', '  for (const w of list) {']],
  pauseignored: [[TA, "  if (await readPause(db, orgId)) return { ...out, skipped: 'paused' }\n", '']],
  mailnoreply: [[TA, '  for (const [p, at] of Array.from((await mailboxReplies(db, orgId, leads, person, from, now)).entries())) lastReply.set(p, Math.max(lastReply.get(p) ?? 0, at))\n', '']],
  mailanytime: [[TA, '    out.set(p, Math.max(out.get(p) ?? 0, at))', '    out.set(p, now)']],
  mailbroadcast: [[TA, '> ONE_TO_ONE_MAX) continue', '> 1000) continue']],
  discmissed: [[D, '  const list = eligible.filter(([bookingId]) => postCallHeld(attendance.facts.get(bookingId), attendance.readable))', '  const list = eligible']],
  bookskip: [[D, 'if (now - Date.parse(l.created_at) < THRESHOLDS.booking_link_not_booked) continue', 'if (now - Date.parse(l.created_at) < THRESHOLDS.booking_link_not_booked * 100) continue']],
  mailskip: [[D, 'now - Date.parse(waiting.received_at) < THRESHOLDS.inbound_no_reply)', 'now - Date.parse(waiting.received_at) < THRESHOLDS.inbound_no_reply * 100)']],
  cardback: [[RUN, '  // no board card (hub-ops inbox 004): the situation is posted in #np-follow-ups with its link instead\n  return true',
    "  await db.from('kanban_tasks').insert({ org_id: orgId, title: s.kind, custom_fields: { contact_id: s.contactId } })\n  return true"]],
  itemsagain: [[RUN, '.filter((r) => !covered.has(r.id) && !r.detail?.alerted_at && followupEligible(r, now, modes))', '.filter((r) => !covered.has(r.id) && followupEligible(r, now, modes))']],
  nocover: [[RU, "  coursework_quiet: ['Drop-off nudge'],", '  coursework_quiet: [],']],
  modessilent: [[RU, "    if (v !== undefined && v !== 'review' && v !== 'off') ignored.push(", '    if (false) ignored.push(']],
  emailday: [[RU, '  inbound_no_reply: 4 * HOUR,', '  inbound_no_reply: 24 * HOUR,']],
  courseskip: [[D, 'const last = Math.max(Date.parse(pos.moved_at) || 0, ...times)', 'const last = Math.max(now, Date.parse(pos.moved_at) || 0, ...times)']],
  discskip: [[D, 'if (now - Date.parse(h.at) < THRESHOLDS.discovery_no_followup) continue', 'if (now - Date.parse(h.at) < THRESHOLDS.discovery_no_followup * 100) continue']],
  twice: [[RU, '    if (knownKeys.has(s.key)) continue\n', '']],
  noclearmove: [[RUN, '  if (doneCol) patch.column_id = doneCol\n', '']],
  letin: [[RUN, 'if (c.do_not_contact || d.isTest(c)) continue', 'if (c.do_not_contact) continue']],
  staff_second_email: [[RUN, '    addE(r?.data?.user?.email)\n', '']],
  staff_mailbox_address: [[RUN, '  for (const b of (boxes ?? []) as any[]) addE(b.email_address)\n', '']],
  duplicate_pair: [[RUN, "    return dups?.length ? { ...f, detail: { ...f.detail, duplicate_of: dups.join(',') } } : f", '    return f']],
  clear_on_staff: [[RUN, 'const reason = elig.excluded.has(r.contact_id) ? STAFF_OR_DUPLICATE : clearReason(', 'const reason = clearReason(']],
  other_org_admin: [[RUN, ".from('org_members').select('user_id').eq('organization_id', orgId).eq('status', 'active')", ".from('org_members').select('user_id').eq('status', 'active')"]],
  reopen_after_clear: [[RUN, '.filter((r) => r.cleared_reason === STAFF_OR_DUPLICATE || isResolvedClear(r.cleared_reason))', '.filter((r) => isResolvedClear(r.cleared_reason))']],
  readsubject: [[D, "export const INBOUND_COLUMNS = 'id, connection_id, gmail_thread_id, from_address, received_at'", "export const INBOUND_COLUMNS = 'id, connection_id, gmail_thread_id, from_address, received_at, subject'"]],
  dailyagain: [[RU, '  return claimedDays.includes(day) ? null : day', '  return day']],
}
const RED_OF_009 = { offignored: ['S_OFF_TYPE'], nowindow: ['S_BACKLOG'], anyemail: ['S_TRIAGE'], nolink: ['S_THREAD_LINK'], allcounted: ['S_HEADER_COUNT'], perkind: ['S_ONE_LINE'] }
const RED_OF = { ...RED_OF_009, bookskip: ['S_BOOK'], mailskip: ['S_MAIL'], cardback: ['S_NOCARD'], itemsagain: ['S_FOLLOW_POST'], nocover: ['S_COVERED'], modessilent: ['S_MODES'], emailday: ['S_CLOCKS'], courseskip: ['S_COURSE'], discskip: ['S_DISC'], discmissed: ['S_DISC_VERDICT'], twice: ['S_ONCE'],
  noclearmove: ['S_CLEAR'], letin: ['S_EXCLUDE'], readsubject: ['S_NOCONTENT'], dailyagain: ['S_DIGEST'],
  staff_second_email: ['S_STAFF2'], staff_mailbox_address: ['S_MAILBOX'], duplicate_pair: ['S_DUP'], clear_on_staff: ['S_CLEARSTAFF'],
  other_org_admin: ['S_OTHERORG'], reopen_after_clear: ['S_REOPEN'],
  txtpostempty: ['S_TXT_NONE'], allnew: ['S_TXT_ONE'], callnoclear: ['S_TXT_CLEAR'], oldclock: ['S_TXT_RESTART'], beforeeight: ['S_TXT_8AM'],
  textletin: ['S_TXT_EXCLUDE'], timelineeveryrun: ['S_TXT_TIMELINE'], pauseignored: ['S_TXT_PAUSED'],
  mailnoreply: ['S_TXT_MAIL_AFTER'], mailanytime: ['S_TXT_MAIL_BEFORE'], mailbroadcast: ['S_TXT_MAIL_BROADCAST'] }
const active = H.selectors(TAMPERS)
const out = H.compile(TAMPERS, active, 'hub-touchpoints')
const load = H.install(out)
const run = load(RUN)
const txa = load(TA)

const ORG = 'org-1', OWNER = 'owner-1', STAFF_USER = 'staff-1'
const NOW = Date.parse('2026-11-20T15:00:00Z') // 10:00 AM ET
const ago = (h) => new Date(NOW - h * 3_600_000).toISOString()
const contact = (id, extra = {}) => ({ id, org_id: ORG, first_name: id, last_name: null, email: `${id}@example.com`, phone: null, tags: [], do_not_contact: false, merged_into_id: null, archived_at: null, ...extra })

function world() {
  return {
    contacts: [contact('cbook'), contact('cmail'), contact('ctext'), contact('ccourse'), contact('cdisc'),
      contact('ctest', { tags: ['Test'] }), contact('cstaff', { email: 'staff@neuroprogeny.com' }),
      contact('csecond', { email: 'staff.second@gmail.com' }), contact('cadmin', { email: 'admin.person@gmail.com' }), contact('cbox', { email: 'admin@neuroprogeny.com' }), contact('cother', { email: 'other.admin@gmail.com' }),
      contact('cdupa', { email: 'dup@example.com', last_email_at: ago(1) }), contact('cdupb', { email: ' DUP@Example.com ', last_email_at: ago(200) })],
    team_profiles: [{ org_id: ORG, user_id: STAFF_USER, role: 'team_member', status: 'active', display_name: 'Staff' },
      { org_id: ORG, user_id: OWNER, role: 'super_admin', status: 'active', display_name: 'Owner' }],
    profiles: [{ id: STAFF_USER, email: 'staff@neuroprogeny.com', role: 'participant' }, { id: 'u-course', email: 'ccourse@example.com', role: 'participant' },
      { id: 'u-admin2', email: 'admin.person@gmail.com', role: 'admin' }, { id: 'u-other', email: 'other.admin@gmail.com', role: 'admin' }],
    // u-admin2 runs THIS Hub org; u-other is an admin of another org only (a client with their own University org)
    org_members: [{ user_id: 'u-admin2', organization_id: ORG, role: 'owner', status: 'active' }, { user_id: 'u-other', organization_id: 'org-client', role: 'admin', status: 'active' }],
    auth_users: [{ id: STAFF_USER, email: 'staff.second@gmail.com' }],
    hub_mail_connections: [{ id: 'box1', org_id: ORG, email_address: 'admin@neuroprogeny.com', owner_user_id: OWNER, visibility: 'private' }],
    hub_resources: [{ id: 'res-book', org_id: ORG, kind: 'booking_link' }],
    hub_resource_links: [
      { id: 'link1', org_id: ORG, resource_id: 'res-book', contact_id: 'cbook', created_at: ago(72), revoked_at: null },
      { id: 'link-test', org_id: ORG, resource_id: 'res-book', contact_id: 'ctest', created_at: ago(72), revoked_at: null },
    ],
    hub_booking_syncs: [{ org_id: ORG, booking_id: 'bk1', contact_id: 'cdisc', appointment_type: 'Discovery Call', starts_at: ago(73), ends_at: ago(72), status: 'arrived', first_synced_at: ago(100) }],
    hub_mail_messages: [{ id: 'mm1', connection_id: 'box1', gmail_thread_id: 'th1', from_address: 'cmail@example.com', received_at: ago(48), subject: 'SECRET', body: 'SECRET', summary: 'SECRET' },
      ...['staff.second@gmail.com', 'admin.person@gmail.com', 'admin@neuroprogeny.com', 'dup@example.com'].map((a, i) => ({ id: `mx${i}`, connection_id: 'box1', gmail_thread_id: `tx${i}`, from_address: a, received_at: ago(50) }))],
    hub_mail_sent: [],
    conversations: [{ id: 'cv1', org_id: ORG, contact_id: 'ctext', last_message_at: ago(48) }, { id: 'cv2', org_id: ORG, contact_id: 'cstaff', last_message_at: ago(48) }],
    crm_messages: [{ id: 'tx0', conversation_id: 'cv1', direction: 'outbound', created_at: ago(60) }, { id: 'tx1', conversation_id: 'cv1', direction: 'inbound', created_at: ago(48) },
      { id: 'tx9', conversation_id: 'cv2', direction: 'inbound', created_at: ago(48) }],
    pipelines: [{ id: 'pl-en', org_id: ORG, legacy_key: 'enrolled', name: 'Enrolled', position: 1, archived_at: null }],
    pipeline_stages: [{ id: 'st-active', org_id: ORG, pipeline_id: 'pl-en', legacy_key: 'active', name: 'Active', position: 1, archived_at: null }],
    contact_pipeline_positions: [{ org_id: ORG, contact_id: 'ccourse', pipeline_id: 'pl-en', stage_id: 'st-active', moved_at: ago(20 * 24), source: 'x' }],
    lesson_progress: [{ user_id: 'u-course', started_at: ago(10 * 24), completed_at: null }],
    hub_lifecycle_events: [],
    kanban_columns: [{ id: 'col-cap', org_id: ORG, title: 'Capture', sort_order: 0 }, { id: 'col-act', org_id: ORG, title: 'Action Steps', sort_order: 1 },
      { id: 'col-done', org_id: ORG, title: 'Done', sort_order: 4 }, { id: 'col-trash', org_id: ORG, title: 'Trash', sort_order: 6 }],
    kanban_tasks: [], hub_touchpoint_situations: [], job_runs: [],
  }
}

function memDb(T) {
  const calls = []
  let seq = 0
  const cmp = (a, b) => { const x = Date.parse(a), y = Date.parse(b); return Number.isNaN(x) || Number.isNaN(y) ? String(a).localeCompare(String(b)) : x - y }
  return {
    calls,
    auth: { admin: { getUserById: async (id) => ({ data: { user: (T.auth_users || []).find((u) => u.id === id) ?? null }, error: null }) } },
    rpc: async () => ({ data: null, error: null }),
    from(table) {
      const ops = []
      const b = {}
      for (const m of ['select', 'eq', 'neq', 'is', 'not', 'in', 'gte', 'lte', 'like', 'ilike', 'order', 'limit', 'range', 'insert', 'update', 'upsert']) b[m] = (...a) => { ops.push([m, a]); return b }
      const filt = (rows) => {
        for (const [m, a] of ops) {
          if (m === 'eq') rows = rows.filter((r) => r[a[0]] === a[1])
          if (m === 'neq') rows = rows.filter((r) => r[a[0]] !== a[1])
          if (m === 'is') rows = rows.filter((r) => (r[a[0]] ?? null) === a[1])
          if (m === 'not' && a[1] === 'is') rows = rows.filter((r) => (r[a[0]] ?? null) !== a[2])
          if (m === 'in') rows = rows.filter((r) => a[1].includes(r[a[0]]))
          if (m === 'gte') rows = rows.filter((r) => r[a[0]] != null && cmp(r[a[0]], a[1]) >= 0)
          if (m === 'lte') rows = rows.filter((r) => r[a[0]] != null && cmp(r[a[0]], a[1]) <= 0)
          if (m === 'like') rows = rows.filter((r) => String(r[a[0]] ?? '').startsWith(String(a[1]).replace(/%$/, '')))
          if (m === 'ilike') rows = rows.filter((r) => String(r[a[0]] ?? '').toLowerCase() === String(a[1]).replace(/\\(.)/g, '$1').toLowerCase())
        }
        return rows
      }
      const exec = (mode) => {
        calls.push({ table, ops })
        T[table] = T[table] || []
        const ins = ops.find((o) => o[0] === 'insert'), upd = ops.find((o) => o[0] === 'update')
        if (ins) {
          const list = (Array.isArray(ins[1][0]) ? ins[1][0] : [ins[1][0]]).map((r) => ({ id: `${table}-${++seq}`, cleared_at: null, ...r }))
          T[table].push(...list)
          return { data: mode === 'one' ? list[0] : list, error: null }
        }
        if (upd) { const rows = filt(T[table]); for (const r of rows) Object.assign(r, upd[1][0]); return mode === "one" ? (rows[0] ? { data: rows[0], error: null } : { data: null, error: { code: "PGRST116" } }) : { data: rows, error: null } }
        let rows = filt(T[table].slice())
        const ord = ops.find((o) => o[0] === 'order')
        if (ord) rows.sort((x, y) => (ord[1][1]?.ascending === false ? -1 : 1) * cmp(x[ord[1][0]], y[ord[1][0]]))
        const rg = ops.find((o) => o[0] === 'range'); if (rg) rows = rows.slice(rg[1][0], rg[1][1] + 1)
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

const isTest = (c) => (c.tags ?? []).some((t) => /\btest\b/i.test(String(t)))
function deps(T, now = NOW, sent = []) {
  return { db: memDb(T), orgId: ORG, now, enrolledPipeline: 'enrolled', owner: OWNER, hubUrl: 'https://hub.example', isTest,
    slack: async (org, user, text) => { sent.push({ user, text }); return { ok: true, code: null } } }
}
const situ = (T, contactId, kind) => T.hub_touchpoint_situations.filter((s) => s.contact_id === contactId && s.kind === kind)
const reviewCol = (T) => T.kanban_columns.find((c) => c.title === 'Follow-ups to review')

const rows = []
const check = (id, ok, got) => rows.push({ id, ok: !!ok, got })

;(async () => {
  // ── detection, one world ──
  const W = world()
  await run.runTouchpoints(deps(W))
  for (const [id, c, kind] of [['S_BOOK', 'cbook', 'booking_link_not_booked'], ['S_MAIL', 'cmail', 'inbound_no_reply'],
    ['S_COURSE', 'ccourse', 'coursework_quiet'], ['S_DISC', 'cdisc', 'discovery_no_followup']]) {
    const s = situ(W, c, kind)
    check(id, s.length === 1 && !s[0].cleared_at, { rows: s.length })
  }
  {
    // the raise step itself (independent of the detectors), then the whole run's world
    const T = world()
    const f = { contactId: 'cbook', kind: 'booking_link_not_booked', key: 'cbook:booking_link_not_booked:z', triggerId: 'z', since: ago(72), detail: {} }
    const n = await run.raiseCandidates(deps(T), [f], new Set())
    check('S_NOCARD', n === 1 && T.kanban_tasks.length === 0 && !reviewCol(T) && T.hub_touchpoint_situations.every((x) => !x.task_id)
      && W.kanban_tasks.length === 0 && !reviewCol(W) && situ(W, 'ctext', 'text_no_reply').length === 0,
      { n, cards: T.kanban_tasks.length + W.kanban_tasks.length, text: situ(W, 'ctext', 'text_no_reply').length })
  }

  // ── S_ONCE: a cleared key is never raised again; a second run raises nothing new ──
  {
    const T = world()
    T.hub_touchpoint_situations.push({ id: 'old', org_id: ORG, contact_id: 'cbook', kind: 'booking_link_not_booked', situation_key: 'cbook:booking_link_not_booked:link1',
      waiting_since: ago(72), opened_at: ago(20), cleared_at: ago(10), cleared_reason: 'they booked a call', detail: {}, task_id: null })
    await run.runTouchpoints(deps(T))
    const after1 = T.hub_touchpoint_situations.length
    const r2 = await run.runTouchpoints(deps(T, NOW + 30 * 60_000))
    const keys = T.hub_touchpoint_situations.map((s) => s.situation_key)
    // and the rule itself, on a found situation whose key was raised before (independent of what was detected)
    const rules = require(`${out}/lib/touchpoints/rules.js`)
    const again = rules.toRaise([{ contactId: 'cbook', kind: 'booking_link_not_booked', key: 'cbook:booking_link_not_booked:link1' }], new Set(['cbook:booking_link_not_booked:link1']), new Set())
    check('S_ONCE', again.length === 0 && keys.filter((k) => k === 'cbook:booking_link_not_booked:link1').length === 1 && r2.raised === 0 && T.hub_touchpoint_situations.length === after1
      && new Set(keys).size === keys.length, { keys, raised2: r2.raised })
  }

  // ── S_DISC_VERDICT: a Zoom discovery call raises the post-call touchpoint only on a held verdict ──
  // The discovery detector itself, on a call that ended 300 days ago with the window opened to 400 days, so the 48 h wait
  // (S_DISC's rule) cannot decide the result: what is found here is decided by the verdict alone.
  {
    const det = load(D)
    const zoomWorld = (verdicts) => {
      const T = world()
      T.hub_booking_syncs = []
      T.nr_appointment_types = [{ id: 'at-call', name: 'Discovery Call', is_public: true, requires_card: false, paywall_id: null, payment_flow: 'free' }]
      T.nr_bookings = []
      T.hub_booking_attendance = []
      for (const [c, outcome] of verdicts) {
        T.hub_booking_syncs.push({ org_id: ORG, booking_id: `b-${c}`, contact_id: c, appointment_type: 'Discovery Call', starts_at: ago(300 * 24 + 1), ends_at: ago(300 * 24), status: 'confirmed', first_synced_at: ago(301 * 24) })
        T.nr_bookings.push({ id: `b-${c}`, appointment_type_id: 'at-call', location_kind: 'zoom' })
        if (outcome) T.hub_booking_attendance.push({ booking_id: `b-${c}`, outcome })
      }
      return T
    }
    const found = async (db, cs) => {
      const outD = { found: [], resolved: new Map() }
      await det.DETECTORS.discovery_no_followup({ db, orgId: ORG, now: NOW, from: NOW - 400 * 24 * 3_600_000, enrolledPipeline: 'enrolled',
        contacts: new Map(cs.map((c) => [c, { id: c, email: `${c}@example.com` }])) }, outD)
      return cs.map((c) => outD.found.filter((f) => f.contactId === c && f.kind === 'discovery_no_followup').length)
    }
    // hub_264 applied: held is found; missed, exception and no verdict yet are not
    const cs = ['czheld', 'czmissed', 'czexc', 'cznone']
    const applied = await found(memDb(zoomWorld([['czheld', 'held'], ['czmissed', 'missed'], ['czexc', 'exception'], ['cznone', null]])), cs)
    // hub_264 not applied: hub_booking_attendance errors, and the call is held at its end time as today
    const udb = memDb(zoomWorld([['czold', null]])), from = udb.from.bind(udb)
    udb.from = (t) => t === 'hub_booking_attendance'
      ? { select() { return this }, in() { return this }, then: (res, rej) => Promise.resolve({ data: null, error: { code: '42P01' } }).then(res, rej) }
      : from(t)
    const unapplied = await found(udb, ['czold'])
    check('S_DISC_VERDICT', JSON.stringify(applied) === '[1,0,0,0]' && JSON.stringify(unapplied) === '[1]', { applied, unapplied })
  }

  // ── S_CLEAR: an open email situation clears when we reply, and its card moves to Done ──
  {
    const T = world()
    T.kanban_tasks.push({ id: 'card-m', org_id: ORG, column_id: 'col-act', title: 'cmail: emailed us, no reply yet', description: 'Emailed one of our mailboxes 2 days ago, no reply' })
    T.hub_touchpoint_situations.push({ id: 'open-m', org_id: ORG, contact_id: 'cmail', kind: 'inbound_no_reply', situation_key: 'cmail:inbound_no_reply:mm1',
      waiting_since: ago(48), opened_at: ago(20), cleared_at: null, cleared_reason: null, severity: 'low', detail: { message_id: 'mm1' }, task_id: 'card-m' })
    T.hub_mail_sent.push({ connection_id: 'box1', to_address: 'cmail@example.com', sent_at: ago(5) })
    await run.runTouchpoints(deps(T))
    const s = T.hub_touchpoint_situations.find((x) => x.id === 'open-m')
    const card = T.kanban_tasks.find((t) => t.id === 'card-m')
    check('S_CLEAR', s.cleared_at && s.cleared_reason === 'we replied' && card.column_id === 'col-done' && /Cleared on its own: we replied\./.test(card.description)
      && situ(T, 'cmail', 'inbound_no_reply').length === 1, { situation: s, card })
  }

  // ── S_EXCLUDE: test and staff contacts are never eligible ──
  {
    const T = world()
    const { contacts } = await run.eligibleContacts(deps(T))
    check('S_EXCLUDE', !contacts.has('ctest') && !contacts.has('cstaff') && contacts.has('cbook'), Array.from(contacts.keys()))
  }

  // ── S_NOCONTENT: the inbound check reads and stores no content ──
  {
    const T = world()
    const d = deps(T)
    await run.runTouchpoints(d)
    const sels = d.db.calls.filter((c) => c.table === 'hub_mail_messages').map((c) => String(c.ops.find((o) => o[0] === 'select')?.[1][0] ?? '*'))
    const stored = JSON.stringify(T.hub_touchpoint_situations.map((s) => s.detail)) + JSON.stringify(T.kanban_tasks)
    check('S_NOCONTENT', sels.length > 0 && sels.every((s) => s !== '*' && !/\b(subject|body|snippet|summary)\b/.test(s)) && !/SECRET/.test(stored), sels)
  }

  // ── S_DIGEST: once a day per recipient, first run after 8 AM ET, never before ──
  {
    const T = world()
    for (let i = 0; i < 3; i++) T.hub_touchpoint_situations.push({ id: `t${i}`, org_id: ORG, contact_id: `x${i}`, kind: 'text_no_reply', situation_key: `x${i}:text_no_reply:m`,
      waiting_since: ago(80), opened_at: ago(40), cleared_at: ago(10), cleared_reason: 'we texted back', detail: {}, task_id: null })
    const sent = []
    const early = world(); early.hub_touchpoint_situations = T.hub_touchpoint_situations.map((s) => ({ ...s }))
    const sentEarly = []
    await run.runTouchpoints(deps(early, Date.parse('2026-11-20T12:30:00Z'), sentEarly)) // 7:30 AM ET
    await run.runTouchpoints(deps(T, NOW, sent))
    await run.runTouchpoints(deps(T, NOW + 30 * 60_000, sent))
    await run.runTouchpoints(deps(T, NOW + 4 * 3_600_000, sent))
    const users = sent.map((s) => s.user).sort()
    check('S_DIGEST', sentEarly.length === 0 && sent.length === 2 && new Set(users).size === 2 && /texted us, no reply yet: [3-9] in the last 7 days/.test(sent[0].text)
      && /Suggested fix:/.test(sent[0].text), { early: sentEarly.length, sent: sent.length })
  }

  // ── staff under any known address, duplicates, and clearing ──
  {
    // staff is decided by eligibility, before any detector runs, so these checks do not depend on what was detected
    const e = await run.eligibleContacts(deps(world()))
    const isStaff = (c) => !e.contacts.has(c) && e.excluded.get(c) === 'staff'
    check('S_STAFF2', isStaff('csecond') && isStaff('cadmin'), { csecond: e.excluded.get('csecond') ?? null, cadmin: e.excluded.get('cadmin') ?? null })
    check('S_MAILBOX', isStaff('cbox'), { cbox: e.excluded.get('cbox') ?? null })
    // the grouping, then the collapse on the found situations of both contacts (independent of which detector ran)
    const f = (c, t) => ({ contactId: c, kind: 'inbound_no_reply', key: `${c}:inbound_no_reply:${t}`, triggerId: t, since: ago(50), detail: { message_id: t } })
    const one = run.collapseDuplicates([f('cdupb', 'm-b'), f('cdupa', 'm-a')], e)
    const moved = run.collapseDuplicates([f('cdupb', 'm-b')], e)
    check('S_DUP', e.primaryOf.get('cdupb') === 'cdupa' && e.excluded.get('cdupb') === 'duplicate' && one.length === 1 && one[0].contactId === 'cdupa' && one[0].triggerId === 'm-a'
      && String(one[0].detail.duplicate_of) === 'cdupb' && moved.length === 1 && moved[0].contactId === 'cdupa' && String(moved[0].detail.duplicate_of) === 'cdupb', { one, moved })
  }
  {
    const T = world()
    T.kanban_tasks.push({ id: 'card-s', org_id: ORG, column_id: 'col-act', title: 'csecond: emailed us', description: 'x' })
    T.hub_touchpoint_situations.push({ id: 'open-s', org_id: ORG, contact_id: 'cstaff', kind: 'text_no_reply', situation_key: 'cstaff:text_no_reply:tx9',
      waiting_since: ago(48), opened_at: ago(20), cleared_at: null, cleared_reason: null, severity: 'low', detail: {}, task_id: 'card-s' })
    await run.runTouchpoints(deps(T))
    const s = T.hub_touchpoint_situations.find((x) => x.id === 'open-s'), c = T.kanban_tasks.find((x) => x.id === 'card-s')
    check('S_CLEARSTAFF', s.cleared_at && s.cleared_reason === 'staff_or_duplicate' && /staff, or a duplicate/.test(c.description), { reason: s.cleared_reason, note: c.description })
  }

  // ── an admin of another org is not staff; a staff_or_duplicate clear reopens ──
  {
    const e = await run.eligibleContacts(deps(world()))
    check('S_OTHERORG', e.contacts.has('cother') && !e.excluded.has('cother'), { cother: e.excluded.get('cother') ?? 'eligible' })
  }
  {
    const T = world()
    T.kanban_tasks.push({ id: 'card-old', org_id: ORG, column_id: 'col-done', title: 'cother: emailed us', description: 'Cleared on its own' })
    T.hub_touchpoint_situations.push({ id: 'was', org_id: ORG, contact_id: 'cother', kind: 'inbound_no_reply', situation_key: 'cother:inbound_no_reply:mo1',
      waiting_since: ago(50), opened_at: ago(20), cleared_at: ago(5), cleared_reason: 'staff_or_duplicate', severity: 'low', detail: {}, task_id: 'card-old' })
    // the raise step itself, on the situation the detector finds for cother (independent of the detectors)
    const f = { contactId: 'cother', kind: 'inbound_no_reply', key: 'cother:inbound_no_reply:mo1', triggerId: 'mo1', since: ago(50), detail: { message_id: 'mo1' } }
    const n = await run.raiseCandidates(deps(T), [f], new Set(), new Map([['cother', 'Other Admin']]))
    const rowsFor = T.hub_touchpoint_situations.filter((x) => x.situation_key === f.key)
    const card = T.kanban_tasks.find((t) => t.id === rowsFor[0]?.task_id)
    check('S_REOPEN', n === 1 && rowsFor.length === 1 && rowsFor[0].id === 'was' && rowsFor[0].cleared_at === null && rowsFor[0].cleared_reason === null,
      { n, rows: rowsFor.map((r) => ({ id: r.id, cleared: r.cleared_at, task: r.task_id })), card: card?.id ?? null })
  }

  // ── the unanswered text alert ──
  const PRIMARY = '+15550000001', WNW = '+15550000002'
  const LINES = [{ phone: PRIMARY, nickname: 'Primary' }, { phone: WNW, nickname: 'WNW Office' }]
  const at = (t) => (typeof t === 'number' ? ago(t) : t)
  const conv = (id, contactId, line = PRIMARY) => ({ id, org_id: ORG, contact_id: contactId, line_e164: line, last_message_at: ago(0.2) })
  const inb = (id, cv, when, body = 'Hi, quick question about my sessions', line = PRIMARY) => ({ id, conversation_id: cv, direction: 'inbound', status: 'received', created_at: at(when), to_e164: line, from_e164: '+15557770000', body })
  const outText = (id, cv, when) => ({ id, conversation_id: cv, direction: 'outbound', status: 'delivered', created_at: at(when), sent_at: at(when), body: 'reply' })
  const textWorld = () => {
    const T = world()
    T.conversations = []; T.crm_messages = []; T.call_logs = []; T.contact_timeline = []
    T.contacts.push(contact('ta', { phone: '+15550101001' }), contact('tb', { phone: '+15550101002' }), contact('tc', { phone: '+15550101003' }),
      contact('cdnc', { do_not_contact: true }), contact('carch', { archived_at: ago(100) }))
    return T
  }
  const tdeps = (T, now, posts) => ({ ...deps(T, now), slackChannel: async (org, channel, text) => { posts.push({ channel, text }); return { ok: true, code: null } }, lines: async () => LINES })
  const textRows = (T) => T.hub_touchpoint_situations.filter((s) => s.kind === 'text_waiting_1h')
  const count = (s, re) => (s.match(re) || []).length
  const threeWaiting = (T) => {
    T.conversations.push(conv('cva', 'ta'), conv('cvb', 'tb', WNW), conv('cvc', 'tc'))
    T.crm_messages.push(inb('ma', 'cva', 2), inb('mb', 'cvb', 3, 'Can someone call me back about the WNW program please', WNW), inb('mc', 'cvc', 1.5, 'x'.repeat(130) + 'TAILEND' + 'y'.repeat(200)))
  }

  {
    const T = textWorld(), posts = []
    T.conversations.push(conv('cva', 'ta'), conv('cvb', 'tb'))
    T.crm_messages.push(inb('ma', 'cva', 0.5), inb('mb', 'cvb', 3), outText('ob', 'cvb', 2))
    const r = await run.runTouchpoints(tdeps(T, NOW, posts))
    check('S_TXT_NONE', posts.length === 0 && r.textAlert && r.textAlert.waiting === 0 && textRows(T).length === 0, { posts: posts.length, alert: r.textAlert })
  }
  {
    const T = textWorld(), posts = []
    threeWaiting(T)
    await run.runTouchpoints(tdeps(T, NOW, posts))
    const first = posts[0]?.text ?? ''
    await run.runTouchpoints(tdeps(T, NOW + 30 * 60_000, posts))
    const second = posts[1]?.text ?? ''
    const order = ['tc', 'ta', 'tb'].map((n) => first.indexOf(` ${n} `))
    check('S_TXT_ONE', posts.length === 2 && posts.every((p) => p.channel === 'C0CM32JD6BS')
      && count(first, /\*New\*/g) === 3 && count(first, /\*Still waiting\*/g) === 0
      && count(second, /\*Still waiting\*/g) === 3 && count(second, /\*New\*/g) === 0
      && order.every((i) => i > 0) && order[0] < order[1] && order[1] < order[2]
      && /tb · WNW Office · waiting 180 min|tb · WNW Office · waiting 3 hours/.test(first) && /ta · Primary · waiting 120 min|ta · Primary · waiting 2 hours/.test(first)
      && count(first, /\|Open the thread>/g) === 3 && count(first, /&resolve=1\|No reply needed>/g) === 3 && !/TAILEND/.test(first) && /x{100}/.test(first), { first, second })
  }
  {
    const T = textWorld(), posts = []
    threeWaiting(T)
    await run.runTouchpoints(tdeps(T, NOW, posts))
    T.crm_messages.push(outText('oa', 'cva', new Date(NOW + 10 * 60_000).toISOString()))
    T.call_logs.push({ id: 'call-b', org_id: ORG, contact_id: 'tb', direction: 'outbound', status: 'no-answer', started_at: new Date(NOW + 12 * 60_000).toISOString(), created_at: new Date(NOW + 12 * 60_000).toISOString() })
    await run.runTouchpoints(tdeps(T, NOW + 30 * 60_000, posts))
    const second = posts[1]?.text ?? ''
    const row = (c) => textRows(T).find((s) => s.contact_id === c)
    check('S_TXT_CLEAR', posts.length === 2 && !/ ta · /.test(second) && !/ tb · /.test(second) && / tc · /.test(second)
      && row('ta')?.cleared_at && row('tb')?.cleared_at && !row('tc')?.cleared_at, { second, rows: textRows(T).map((s) => [s.contact_id, s.cleared_at]) })
  }
  {
    const T = textWorld(), posts = []
    T.conversations.push(conv('cva', 'ta'), conv('cvb', 'tb'))
    T.crm_messages.push(inb('m1', 'cva', 5), outText('o1', 'cva', 4), inb('m2', 'cva', 70 / 60), inb('mb', 'cvb', 2))
    T.hub_touchpoint_situations.push({ id: 'old-ta', org_id: ORG, contact_id: 'ta', kind: 'text_waiting_1h', situation_key: 'ta:text_waiting_1h:m1', waiting_since: ago(5),
      opened_at: ago(4.5), cleared_at: ago(4), cleared_reason: 'answered by text or call, or no longer eligible', severity: 'low', detail: { message_id: 'm1', alerted_at: ago(4.5) }, task_id: null })
    await run.runTouchpoints(tdeps(T, NOW, posts))
    const text = posts[0]?.text ?? ''
    const open = textRows(T).filter((s) => s.contact_id === 'ta' && !s.cleared_at)
    check('S_TXT_RESTART', posts.length === 1 && /\*New\* · ta · Primary · waiting 70 min/.test(text) && open.length === 1 && open[0].situation_key === 'ta:text_waiting_1h:m2'
      && T.hub_touchpoint_situations.find((s) => s.id === 'old-ta').cleared_at, { text, open: open.map((s) => s.situation_key) })
  }
  {
    const T = textWorld(), posts = []
    T.conversations.push(conv('cva', 'ta'))
    T.crm_messages.push(inb('mn', 'cva', '2026-11-20T06:30:00Z')) // 1:30 AM ET
    await run.runTouchpoints(tdeps(T, Date.parse('2026-11-20T08:00:00Z'), posts)) // 3:00 AM ET
    const early = posts.length, earlyRows = textRows(T).length
    await run.runTouchpoints(tdeps(T, Date.parse('2026-11-20T13:10:00Z'), posts)) // 8:10 AM ET
    check('S_TXT_8AM', early === 0 && earlyRows === 0 && posts.length === 1 && /\*New\* · ta · /.test(posts[0].text), { early, earlyRows, posts: posts.map((p) => p.text) })
  }
  {
    const T = textWorld(), posts = []
    // end to end through runTouchpoints: staff, do-not-contact, archived and a duplicate (on its primary, once)
    const who = ['cstaff', 'cdnc', 'carch', 'cdupb', 'ta']
    for (const c of who) { T.conversations.push(conv(`cv-${c}`, c)); T.crm_messages.push(inb(`m-${c}`, `cv-${c}`, 2)) }
    await run.runTouchpoints(tdeps(T, NOW, posts))
    const text = posts[0]?.text ?? ''
    const listed = textRows(T).map((s) => s.contact_id).sort()
    // a test contact: the alert looks only at the contacts eligibility kept. The eligibility result is given here as the
    // shape eligibleContacts returns for a test-tagged contact (absent), so this part tests the alert's own filter and
    // not the test filter itself, which S_EXCLUDE covers
    const T2 = textWorld(), posts2 = []
    T2.conversations.push(conv('cv-ctest', 'ctest'), conv('cv-ta', 'ta'))
    T2.crm_messages.push(inb('m-ctest', 'cv-ctest', 2), inb('m-ta', 'cv-ta', 2))
    const TAm = require(`${out}/lib/touchpoints/text-alerts.js`)
    const people = { contacts: new Map([['ta', { id: 'ta', email: null }]]), names: new Map([['ta', 'ta']]), excluded: new Map(), primaryOf: new Map() }
    const d2 = tdeps(T2, NOW, posts2)
    await TAm.textAlerts({ db: d2.db, orgId: ORG, now: NOW, hubUrl: d2.hubUrl, slackChannel: d2.slackChannel, lines: d2.lines }, people)
    const text2 = posts2[0]?.text ?? ''
    check('S_TXT_EXCLUDE', posts.length === 1 && ['cstaff', 'cdnc', 'carch', 'cdupb'].every((c) => !text.includes(` ${c} `) && !listed.includes(c))
      && / ta · /.test(text) && count(text, / cdupa · /g) === 1 && listed.join(',') === 'cdupa,ta' && !/\+15557770000/.test(text)
      && posts2.length === 1 && / ta · /.test(text2) && !/\+15557770000|ctest/.test(text2) && textRows(T2).every((s) => s.contact_id !== 'ctest'), { text, listed, text2 })
  }
  {
    const T = textWorld(), posts = []
    T.conversations.push(conv('cva', 'ta'), conv('cvb', 'tb', WNW))
    T.crm_messages.push(inb('ma', 'cva', 2, 'SECRETBODY one'), inb('mb', 'cvb', 3, 'SECRETBODY two', WNW))
    await run.runTouchpoints(tdeps(T, NOW, posts))
    const after1 = T.contact_timeline.filter((e) => e.event_type === 'text_waiting_alert').length
    await run.runTouchpoints(tdeps(T, NOW + 30 * 60_000, posts))
    await run.runTouchpoints(tdeps(T, NOW + 60 * 60_000, posts))
    const tl = T.contact_timeline.filter((e) => e.event_type === 'text_waiting_alert')
    const stored = JSON.stringify(tl) + JSON.stringify(textRows(T))
    const tb = tl.find((e) => e.contact_id === 'tb')
    check('S_TXT_TIMELINE', after1 === 2 && tl.length === 2 && posts.length === 3 && !/SECRETBODY/.test(stored) && tb && tb.metadata.line === 'WNW Office' && tb.metadata.waited_minutes === 180
      && Object.keys(tb.metadata).sort().join(',') === 'line,situation_id,waited_minutes', { after1, total: tl.length, meta: tb?.metadata })
  }

  {
    const T = textWorld(), posts = []
    threeWaiting(T)
    T.org_settings = [{ org_id: ORG, setting_key: 'hub_text_alerts', setting_value: { enabled: false } }]
    const r = await run.runTouchpoints(tdeps(T, NOW, posts))
    const T2 = textWorld(), posts2 = []
    threeWaiting(T2)
    T2.org_settings = [{ org_id: ORG, setting_key: 'hub_text_alerts', setting_value: 'false' }]
    await run.runTouchpoints(tdeps(T2, NOW, posts2))
    check('S_TXT_PAUSED', posts.length === 0 && textRows(T).length === 0 && T.contact_timeline.length === 0 && r.textAlert?.skipped === 'paused' && posts2.length === 1,
      { posts: posts.length, rows: textRows(T).length, alert: r.textAlert, on: posts2.length })
  }
  // hub-ops inbox 008: our one-to-one mailbox email answers a text
  {
    const T = textWorld(), posts = []
    threeWaiting(T)   // ta texted 2 h ago, tb 3 h ago, tc 1.5 h ago
    T.contacts.find((c) => c.id === 'ta').custom_fields = { alt_emails: ['ta.work@example.com'] }
    T.hub_mail_connections.push({ id: 'box-cam', org_id: ORG, email_address: 'cameron@neuroprogeny.com', owner_user_id: OWNER, visibility: 'private' })
    const sent = (msg, to, h) => ({ connection_id: 'box-cam', gmail_message_id: msg, gmail_thread_id: `th-${msg}`, to_address: to, sent_at: ago(h) })
    // ta: answered by email 26 minutes after the text, to the alternate address; tb: our email came BEFORE the text;
    // tc: a broadcast (five recipients) after the text
    T.hub_mail_sent.push(sent('g1', 'ta.work@example.com', 2 - 26 / 60), sent('g2', 'tb@example.com', 4),
      ...['tc@example.com', 'x1@example.com', 'x2@example.com', 'x3@example.com', 'x4@example.com'].map((to) => sent('g3', to, 1)))
    await run.runTouchpoints(tdeps(T, NOW, posts))
    const text = posts[0]?.text ?? ''
    check('S_TXT_MAIL_AFTER', posts.length === 1 && !/ ta · /.test(text) && !textRows(T).some((r) => r.contact_id === 'ta'), { text })
    // the rule itself, called directly too, so a tamper that stops the run reading mail cannot hide these two
    const direct = await txa.mailboxReplies(deps(T).db, ORG, ['tb', 'tc'], (id) => id, ago(14 * 24), NOW)
    const tbText = Date.parse(T.crm_messages.find((m) => m.id === 'mb').created_at)
    check('S_TXT_MAIL_BEFORE', / tb · /.test(text) && textRows(T).some((r) => r.contact_id === 'tb') && direct.get('tb') < tbText, { text, tb: direct.get('tb') })
    check('S_TXT_MAIL_BROADCAST', / tc · /.test(text) && textRows(T).some((r) => r.contact_id === 'tc') && !direct.has('tc'), { text, tc: direct.get('tc') })
  }


  // ── the follow-ups in the same post (hub-ops inbox 004) ──
  {
    const T = textWorld(), posts = []
    threeWaiting(T)
    const sit = (id, c, kind, key, h, detail = {}) => ({ id, org_id: ORG, contact_id: c, kind, situation_key: key, waiting_since: ago(h), opened_at: ago(1), cleared_at: null, cleared_reason: null, severity: 'low', detail, task_id: null })
    T.hub_touchpoint_situations.push(sit('sit-b', 'cbook', 'booking_link_not_booked', 'cbook:booking_link_not_booked:link1', 72, { link_id: 'link1' }),
      sit('sit-m', 'cmail', 'inbound_no_reply', 'cmail:inbound_no_reply:mm1', 48, { message_id: 'mm1', mailbox_id: 'box1', inbox_message_id: 'mm1' }))
    T.hub_drafts = [{ id: 'dr-b', org_id: ORG, kind: 'followup', source_table: 'hub_touchpoint_situations', source_id: 'sit-b', contact_id: 'cbook', channel: 'sms', status: 'pending' },
      // the Inbox drafted the waiting email itself, so it sits in Needs review
      { id: 'dr-m', org_id: ORG, kind: 'support', source_table: 'hub_mail_messages', source_id: 'mm1', connection_id: 'box1', status: 'pending' }]
    T.conversations.push({ id: 'cv-book', org_id: ORG, contact_id: 'cbook', line_e164: PRIMARY, last_message_at: ago(30) })
    // the alert itself with the run's followupItems (the detectors are left out, so this tests the post, not detection)
    const TAm = require(`${out}/lib/touchpoints/text-alerts.js`)
    const d0 = tdeps(T, NOW, posts)
    const people = await run.eligibleContacts(d0)
    for (const now of [NOW, NOW + 30 * 60_000]) {
      const d = tdeps(T, now, posts)
      await TAm.textAlerts({ db: d.db, orgId: ORG, now, hubUrl: d.hubUrl, slackChannel: d.slackChannel, lines: d.lines,
        items: () => run.followupItems(d.db, ORG, now, d.hubUrl, people.names, new Set()) }, people)
    }
    const [p1, p2] = [posts[0]?.text ?? '', posts[1]?.text ?? '']
    check('S_FOLLOW_POST', posts.length === 2 && count(p1, /\|Open the thread>/g) === 3 && /2 follow-ups waiting on us, 2 with a draft ready/.test(p1)
      && p1.includes('<https://hub.example/crm/conversations?id=cv-book|Open the conversation with the draft>') && p1.includes('<https://hub.example/mail?message=mm1|Open it in the Inbox with the draft>')
      && /cbook · Booking link shared 3 days ago/.test(p1) && count(p2, /\|Open the thread>/g) === 3 && !/follow-up/.test(p2) && !/cbook|cmail/.test(p2), { p1, p2 })
  }
  {
    const T = world()
    const sit = (id, c, kind) => ({ id, org_id: ORG, contact_id: c, kind, situation_key: id, waiting_since: ago(80), opened_at: ago(1), cleared_at: null, detail: {} })
    T.hub_touchpoint_situations.push(sit('s1', 'ccourse', 'coursework_quiet'), sit('s2', 'cdisc', 'discovery_no_followup'), sit('s3', 'cbook', 'booking_link_not_booked'), sit('s4', 'cmail', 'inbound_no_reply'))
    T.funnel_campaigns = [{ id: 'fc1', org_id: ORG, name: 'Drop-off  NUDGE' }, { id: 'fc2', org_id: ORG, name: 'Post-discovery follow-up' }]
    const en = (c, camp, status, ended = null) => ({ org_id: ORG, contact_id: c, campaign_id: camp, status, ended_at: ended })
    T.campaign_enrollments = [en('ccourse', 'fc1', 'active'), en('cdisc', 'fc2', 'completed', ago(2)), en('cbook', 'fc2', 'active', ago(1)), en('cmail', 'fc1', 'active')]
    const cov = await run.coveredSituations(memDb(T), ORG)
    T.campaign_enrollments.push(en('cbook', 'fc2', 'active'))
    const cov2 = await run.coveredSituations(memDb(T), ORG)
    check('S_COVERED', Array.from(cov).join(',') === 's1' && Array.from(cov2).sort().join(',') === 's1,s3', { cov: Array.from(cov), cov2: Array.from(cov2) })
  }
  {
    const RUL = require(`${out}/lib/touchpoints/rules.js`)
    const m = RUL.followupModes({ text: 'auto', inbound_no_reply: 'review', coursework_quiet: 'buttons' })
    const none = RUL.followupModes(null)
    const T = textWorld(), posts = []
    threeWaiting(T)
    T.org_settings = [{ org_id: ORG, setting_key: 'hub_followup_modes', setting_value: { text: 'auto' } }]
    const r = await run.runTouchpoints(tdeps(T, NOW, posts))
    check('S_MODES', Object.values(m.modes).every((v) => v === 'review') && Object.keys(m.modes).length === 5 && m.ignored.length === 2
      && /^text: 'auto'/.test(m.ignored[0]) && /coursework_quiet: 'buttons'/.test(m.ignored[1]) && none.ignored.length === 0
      && (r.modes_ignored ?? []).length === 1 && posts.length === 1, { m, ri: r.modes_ignored, posts: posts.length })
  }
  {
    const RUL = require(`${out}/lib/touchpoints/rules.js`), TAm = require(`${out}/lib/touchpoints/text-alerts.js`)
    check('S_CLOCKS', TAm.TEXT_WAIT_MS === 3_600_000 && RUL.THRESHOLDS.text_no_reply === 3_600_000 && RUL.THRESHOLDS.inbound_no_reply === 4 * 3_600_000,
      { text: TAm.TEXT_WAIT_MS, email: RUL.THRESHOLDS.inbound_no_reply })
  }

  // ── hub-ops inbox 009: the email flood fix ──
  {
    const RUL = require(`${out}/lib/touchpoints/rules.js`), TAm = require(`${out}/lib/touchpoints/text-alerts.js`)
    const sit = (id, c, kind, h, detail = {}, task_id = null) => ({ id, org_id: ORG, contact_id: c, kind, situation_key: id, waiting_since: ago(h), opened_at: ago(1), cleared_at: null, cleared_reason: null, severity: 'low', detail, task_id })
    const smsDraft = (sid, c, status = 'pending') => ({ id: `d-${sid}`, org_id: ORG, kind: 'followup', source_table: 'hub_touchpoint_situations', source_id: sid, contact_id: c, channel: 'sms', status })
    const review = (mid, status = 'pending') => ({ id: `r-${mid}`, org_id: ORG, kind: 'support', source_table: 'hub_mail_messages', source_id: mid, connection_id: 'box1', status })
    const mailMsg = (id, from, status = 'new') => ({ id, connection_id: 'box1', gmail_thread_id: `t-${id}`, from_address: from, received_at: ago(10), status })
    const names = new Map([['ca', 'Ann'], ['cb', 'Bea'], ['cc', 'Cy'], ['cd', 'Di'], ['ce', 'Ed']])
    const items = (T, modes) => run.followupItems(memDb(T), ORG, NOW, 'https://hub.example', names, new Set(), modes)
    const base = () => ({ ...world(), conversations: ['ca', 'cb', 'cc', 'cd', 'ce'].map((c) => ({ id: `cv-${c}`, org_id: ORG, contact_id: c, last_message_at: ago(5) })) })

    // S_OFF_TYPE: inbound off (an email in Needs review is not listed; a booking one still is); text off (no text row)
    {
      const T = base()
      T.hub_touchpoint_situations = [sit('o-mail', 'ca', 'inbound_no_reply', 10, { message_id: 'om1', inbox_message_id: 'om1' }), sit('o-book', 'cb', 'booking_link_not_booked', 72)]
      T.hub_mail_messages.push(mailMsg('om1', 'ca@example.com'))
      T.hub_drafts = [review('om1'), smsDraft('o-book', 'cb')]
      const got = await items(T, RUL.followupModes({ inbound_no_reply: 'off' }).modes)
      const on = await items(T, RUL.followupModes(null).modes)
      const T2 = textWorld(), posts = []
      threeWaiting(T2)
      T2.org_settings = [{ org_id: ORG, setting_key: 'hub_followup_modes', setting_value: { text: 'off' } }]
      const r = await run.runTouchpoints(tdeps(T2, NOW, posts))
      check('S_OFF_TYPE', got.map((i) => i.situationId).join(',') === 'o-book' && on.length === 2 && !posts.some((p) => /Open the thread/.test(p.text))
        && textRows(T2).length === 0 && r.textAlert?.skipped === 'texts_off' && (r.modes_off ?? []).join(',') === 'text', { got: got.map((i) => i.situationId), on: on.length, posts, alert: r.textAlert })
    }
    // S_BACKLOG: booking follow-ups, each drafted: 10 days (outside 7), an old card (task_id), a fresh one
    {
      const T = base()
      T.hub_touchpoint_situations = [sit('b-old', 'ca', 'booking_link_not_booked', 240), sit('b-card', 'cb', 'booking_link_not_booked', 72, {}, 'task-1'), sit('b-new', 'cc', 'booking_link_not_booked', 72)]
      T.hub_drafts = ['b-old', 'b-card', 'b-new'].map((s, i) => smsDraft(s, ['ca', 'cb', 'cc'][i]))
      const got = await items(T, RUL.followupModes(null).modes)
      const pure = [RUL.followupEligible({ kind: 'coursework_quiet', waiting_since: ago(24 * 15) }, NOW, RUL.followupModes(null).modes),
        RUL.followupEligible({ kind: 'inbound_no_reply', waiting_since: ago(24 * 4) }, NOW, RUL.followupModes(null).modes)]
      check('S_BACKLOG', got.map((i) => i.situationId).join(',') === 'b-new' && pure.every((x) => x === false), { got: got.map((i) => i.situationId), pure })
    }
    // S_TRIAGE: emails in the window: no review draft; reviewed but the message is done (Handled): neither is posted
    {
      const T = base()
      T.hub_touchpoint_situations = [sit('t-none', 'ca', 'inbound_no_reply', 10, { message_id: 'tm1', inbox_message_id: 'tm1' }), sit('t-done', 'cb', 'inbound_no_reply', 10, { message_id: 'tm2', inbox_message_id: 'tm2' })]
      T.hub_mail_messages.push(mailMsg('tm1', 'ca@example.com'), mailMsg('tm2', 'cb@example.com', 'done'))
      T.hub_drafts = [review('tm2')]
      const got = await items(T, RUL.followupModes(null).modes)
      check('S_TRIAGE', got.length === 0, { got })
    }
    // S_THREAD_LINK: emails the run never drafted (no inbox_message_id): linked to their own message
    {
      const T = base()
      T.hub_touchpoint_situations = [sit('l-drafted', 'ca', 'inbound_no_reply', 10, { message_id: 'lm1' }), sit('l-person', 'cb', 'inbound_no_reply', 8, { message_id: 'lm2' })]
      T.hub_mail_messages.push(mailMsg('lm1', 'ca@example.com'), mailMsg('lm2', 'cb@example.com'))
      T.hub_drafts = [review('lm1', 'pending'), review('lm2', 'needs_person')]
      const got = await items(T, RUL.followupModes(null).modes)
      const of = (id) => got.find((i) => i.situationId === id)
      check('S_THREAD_LINK', got.length === 2 && of('l-drafted')?.href === 'https://hub.example/mail?message=lm1' && of('l-drafted')?.label === 'Open it in the Inbox with the draft' && of('l-drafted')?.drafted === true
        && of('l-person')?.href === 'https://hub.example/mail?message=lm2' && of('l-person')?.label === 'Open it in the Inbox' && of('l-person')?.drafted === false
        && !got.some((i) => /no email thread/.test(i.label)), { got })
    }
    // S_HEADER_COUNT and S_ONE_LINE: the post itself (pure)
    {
      const it = (sid, c, who, why, h, drafted, href) => ({ situationId: sid, contactId: c, who, why, waited: `${h} hours`, since: ago(h), href, label: drafted ? 'with the draft' : 'Open it', drafted })
      const two = TAm.alertText([], NOW, 'https://hub.example', [it('h1', 'ca', 'Ann', 'Emailed us', 5, true, 'https://x/1'), it('h2', 'cb', 'Bea', 'Emailed us', 6, false, 'https://x/2')])
      const none = TAm.alertText([], NOW, 'https://hub.example', [it('h3', 'cc', 'Cy', 'Emailed us', 5, false, 'https://x/3')])
      check('S_HEADER_COUNT', /^2 follow-ups waiting on us, 1 with a draft ready\n/.test(two) && /^1 follow-up waiting on us\n/.test(none), { two, none })
      const one = TAm.alertText([], NOW, 'https://hub.example', [it('m1', 'cd', 'Di', 'Emailed one of our mailboxes 5 hours ago, no reply', 5, true, 'https://x/m'),
        it('m2', 'cd', 'Di', 'Booking link shared 3 days ago, no call booked', 72, true, 'https://x/b')])
      check('S_ONE_LINE', count(one, /\*New\*/g) === 1 && /^1 follow-up waiting on us, 1 with a draft ready/.test(one)
        && /Di · Emailed one of our mailboxes 5 hours ago, no reply; Booking link shared 3 days ago, no call booked · waiting 72 hours/.test(one)
        && one.includes('<https://x/m|with the draft> · <https://x/b|with the draft>'), { one })
    }
  }

  H.report(rows, active, RED_OF)
})().catch((e) => { console.error(e); process.exit(2) })
