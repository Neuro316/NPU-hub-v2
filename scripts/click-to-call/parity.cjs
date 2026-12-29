#!/usr/bin/env node
// scripts/click-to-call/parity.cjs
//
// Proves existing call handling and Conversations behavior are unchanged by the
// click-to-call build (hardening e). Compared against PARITY_BASE, the commit the
// build branched from (main at d49d00e), read with `git show`, so the comparison
// cannot drift as main moves.
//
//   UNTOUCHED  byte-for-byte equal to the base (line endings normalised): every existing
//              voice webhook, the browser call token, the Twilio and org libraries, the
//              notify path, the entry event raiser, the auth wrapper and middleware.ts.
//   MARKED     equal to the base once the lines between CLICK-TO-CALL-BEGIN and
//              CLICK-TO-CALL-END are removed: the Conversations page (the button beside
//              the name). The timeline was here too until answered-call transcripts.
//
// With the flag off the only visible change is a disabled phone icon whose tooltip
// says click-to-call is turned off; nothing else on the page or in any call path moves.
//
// SINCE_AGENT byte-for-byte equal to the Campaign Builder's last commit (ba4ed21): the marketing
//            flags and the middleware, which that build changed and click-to-call must not.
//
// SINCE_DIALER byte-for-byte equal to DIALER_BASE: VoipCall in twilio-comms (re-pinned at the
//            call navigation fix, 3101365), and inbound-call, whose outbound browser <Dial>
//            gained answerOnBridge (02a83d9) and then a <Number statusCallback> for the
//            outbound call status fix (re-pinned at 2befa8f, STATUS_BASE).
//
// SINCE_STATUS byte-for-byte equal to STATUS_BASE (2befa8f), the outbound call status fix,
//            which rewrote call-status on purpose (row by SID, signature checked, allowed
//            statuses). It was UNTOUCHED against d49d00e until then.
//
// SINCE_C2C  byte-for-byte equal to the click-to-call merge (d3be328): the line picker
//            touches only the button, the route and the click-to-call libraries, so the
//            Conversations page and both Twilio webhooks must not move.
//
// SINCE_TRANSCRIPTS byte-for-byte equal to TRANSCRIPTS_BASE (cbc2664), the answered-call
//            transcripts build, which changed recording-ready (requests the transcript),
//            twilio-org (intelligence_service_sid) and the timeline (player and transcript
//            on answered calls) on purpose. The timeline at cbc2664 still carries its
//            CLICK-TO-CALL block, so byte equality keeps that block in place too.
//
// SINCE_QUICK_SEND byte-for-byte equal to QUICK_SEND_BASE (458f8a7): the timeline. Quick Send
//            (eecb957) added an email card to it; the release dropped Quick Send at 458f8a7
//            (ruled 2026-11-04), which removed the card again.
//
// SINCE_PLAYBACK byte-for-byte equal to PLAYBACK_BASE (bd38207), the recording playback fix,
//            which changed twilio-org (range, no-store and timeout on the recording fetch),
//            the intelligence route and library (speakers labeled from the recording) on
//            purpose, so they move here from SINCE_TRANSCRIPTS.
//
// TAMPER=outside   change one character outside a marked block      {M_conversations}
// TAMPER=untouched change one character of ring-complete             {U_ring-complete}
// TAMPER=webhook   change one character of the bridge webhook        {C_bridge}
// TAMPER=1         all three, union
// Exit: 0 green or declared set; 1 undeclared red; 2 unknown selector / git failure; 3 set mismatch.
const { execFileSync } = require('child_process')
const fs = require('fs'), path = require('path')

const ROOT = path.resolve(__dirname, '..', '..')
const BASE = process.env.PARITY_BASE || 'd49d00e'
const UNTOUCHED = {
  'ring-complete': 'src/app/api/twilio/ring-complete/route.ts',
  'transcription': 'src/app/api/twilio/transcription/route.ts',
  'voice-token': 'src/app/api/voice/token/route.ts',
  'twilio': 'src/lib/twilio.ts',
  'voice-signature': 'src/lib/twilio-voice-signature.ts',
  'inbound-voice': 'src/lib/inbound-voice.ts',
  'notify-sms': 'src/lib/notify-sms.ts',
  'entry-events': 'src/lib/marketing/entry-events.ts',
  'api-guard': 'src/lib/api-guard.ts',
}
const C2C_BASE = process.env.C2C_BASE || 'd3be328'
const SINCE_C2C = {
  'conversations': 'src/app/(dashboard)/crm/conversations/page.tsx',
  'bridge': 'src/app/api/twilio/click-to-call/bridge/route.ts',
  'status': 'src/app/api/twilio/click-to-call/status/route.ts',
  'webhook': 'src/lib/click-to-call/webhook.ts',
  'verify': 'src/lib/click-to-call/verify.ts',
  'signature': 'src/lib/click-to-call/signature.ts',
}
// The Campaign Builder build (merged after click-to-call) changed these two on purpose: three
// flags, and the public /p/<slug> path. Click-to-call still must not touch them, so they are
// compared with that build's last commit instead of d49d00e, as SINCE_C2C does for its own.
// The mobile dialer fix (fix/mobile-dialer, d797b93) changed VoipCall on purpose: mic prompt,
// remote audio kept playing on phones. Its follow-up (02a83d9) moved VoipCall onto the shared
// outbound controller (End at every stage) and added answerOnBridge to the outbound browser
// <Dial> in inbound-call, for ringback. Both are compared with that commit instead of d49d00e,
// so click-to-call still cannot move them. The global Call button (feat/global-call-button,
// 3fab3b6) moved VoipCall onto the app-level OutboundCallProvider on purpose, so twilio-comms is
// compared with that commit; inbound-call is unchanged since 02a83d9 and still compared with it.
// The call navigation fix (3101365) gave VoipCall's End a hangup reason ('call_panel') on
// purpose, so twilio-comms is now compared with that commit.
// Release 2026-10-31 (1697a16) combined PRs #10 and #12 to #16. The pins those PRs set
// (STATUS 2befa8f, CALL_BUTTON 3101365, QUICK_SEND eecb957, PLAYBACK bd38207) all move to
// the release commit, where each of their files is byte-for-byte what its PR pinned.
const RELEASE_BASE = process.env.RELEASE_BASE || '1697a16'
const DIALER_BASE = process.env.DIALER_BASE || '02a83d9'
const CALL_BUTTON_BASE = process.env.CALL_BUTTON_BASE || RELEASE_BASE
const STATUS_BASE = process.env.STATUS_BASE || RELEASE_BASE
const SINCE_DIALER = {
  'twilio-comms': ['src/components/crm/twilio-comms.tsx', CALL_BUTTON_BASE],
  'inbound-call': ['src/app/api/twilio/inbound-call/route.ts', STATUS_BASE],
}
const SINCE_STATUS = {
  'call-status': 'src/app/api/twilio/call-status/route.ts',
  'outbound-call-status': 'src/lib/outbound-call-status.ts',
}
const AGENT_BASE = process.env.AGENT_BASE || 'ba4ed21'
const SINCE_AGENT = {
  'marketing-flags': 'src/lib/marketing/flags.ts',
  'supabase-middleware': 'src/lib/supabase-middleware.ts',
}
// The logActivity fix changed crm-server on purpose, so it is compared with that commit.
const ACTIVITY_BASE = process.env.ACTIVITY_BASE || '0d01cd2'
const SINCE_ACTIVITY = {
  'crm-server': 'src/lib/crm-server.ts',
}
// The Lead Device Kit rulings changed these on purpose: the middleware's start.neuroprogeny.com branch,
// and no message content in logActivity. They are compared with that commit.
const LEAD_RULINGS_BASE = process.env.LEAD_RULINGS_BASE || 'ce28172'
const SINCE_LEAD_RULINGS = {
  'sms-send': 'src/app/api/sms/send/route.ts',
  'middleware': 'src/middleware.ts',
}
// The message.received webhook stopped carrying message content on Cameron's ruling.
const LEAD_KIT_BASE = process.env.LEAD_KIT_BASE || '1319978'
const SINCE_LEAD_KIT = {
  'inbound-sms': 'src/app/api/twilio/inbound-sms/route.ts',
}
const MARKED = {
  'conversations': 'src/app/(dashboard)/crm/conversations/page.tsx',
}
const TRANSCRIPTS_BASE = process.env.TRANSCRIPTS_BASE || 'cbc2664'
const SINCE_TRANSCRIPTS = {
  'recording-ready': 'src/app/api/twilio/recording-ready/route.ts',
}
const PLAYBACK_BASE = process.env.PLAYBACK_BASE || RELEASE_BASE
const SINCE_PLAYBACK = {
  'twilio-org': 'src/lib/twilio-org.ts',
  'intelligence': 'src/app/api/twilio/intelligence/route.ts',
  'voice-intelligence': 'src/lib/voice-intelligence.ts',
}
// Quick Send (eecb957) added its email card to the timeline and the release removed it at
// 458f8a7, so the timeline is compared with that commit. Its CLICK-TO-CALL block is still in place.
const QUICK_SEND_BASE = process.env.QUICK_SEND_BASE || '458f8a7'
const SINCE_QUICK_SEND = {
  'timeline': 'src/components/crm/comms-timeline.tsx',
}
const RED_OF = { outside: ['M_conversations'], untouched: ['U_ring-complete'], webhook: ['C_bridge'] }
const sel = process.env.TAMPER || ''
const active = sel === '1' ? Object.keys(RED_OF) : sel ? sel.split(',') : []
for (const t of active) if (!RED_OF[t]) { console.error(`unknown selector ${t}`); process.exit(2) }

const norm = (s) => s.replace(/\r\n/g, '\n')
// The multi-pipeline build (hub_229) moved these files' pipeline reads and writes to contact_pipeline_positions
// on purpose, so each is compared with that commit instead of its earlier pin.
const MULTI_PIPELINE_BASE = process.env.MULTI_PIPELINE_BASE || '10e9a8b'
const MULTI_PIPELINE_FILES = new Set(['src/lib/crm-server.ts', 'src/app/(dashboard)/crm/conversations/page.tsx', 'src/app/api/sms/send/route.ts', 'src/lib/notify-sms.ts'])
// The org credentials build (2026-11-08) moved these files' credential reads to Vault and added the org-membership
// helpers to api-guard on purpose, so each is compared with that commit instead of its earlier pin.
const ORG_VAULT_BASE = process.env.ORG_VAULT_BASE || '00a6b6c'
const ORG_VAULT_FILES = new Set(['src/lib/twilio-org.ts', 'src/app/api/twilio/intelligence/route.ts'])
// The team_profiles lock (2026-11-09) added strictOrgAdmin to api-guard on purpose.
const TEAM_LOCK_BASE = process.env.TEAM_LOCK_BASE || '0e115d1'
const TEAM_LOCK_FILES = new Set(['src/lib/api-guard.ts'])
// The contact card's "Open in Conversations" link (q30, 2026-11-17) made the Conversations page open the thread named
// by ?id= on purpose, so it is compared with that commit instead of its earlier pin.
const CONTACT_LINK_BASE = process.env.CONTACT_LINK_BASE || '40eb8da'
const CONTACT_LINK_FILES = new Set(['src/app/(dashboard)/crm/conversations/page.tsx'])
// Running List q34 removed the app-side contact total increments from these four (the triggers are the one writer)
const Q34_BASE = process.env.Q34_BASE || '0e36f40'
const Q34_FILES = new Set(['src/app/api/voice/token/route.ts', 'src/app/api/sms/send/route.ts', 'src/app/api/twilio/inbound-sms/route.ts', 'src/app/api/twilio/call-status/route.ts'])
// Running List q33 added the public /r/<code> path to the middleware's public list
const RESOURCE_LINKS_BASE = process.env.RESOURCE_LINKS_BASE || 'e0df5c0'
const RESOURCE_LINKS_FILES = new Set(['src/lib/supabase-middleware.ts'])
// Running List q26 added the exact public path /api/agent/mail-search (its own auth is withMailSearchAuth)
const MAIL_SEARCH_BASE = process.env.MAIL_SEARCH_BASE || '46dffc3'
const MAIL_SEARCH_FILES = new Set(['src/lib/supabase-middleware.ts'])
// The WNW holiday checklist added the exact public path /api/public/lead-capture (its own checks are in
// src/lib/marketing/lead-capture.ts, proved by scripts/marketing/lead-capture-tamper.cjs)
const LEAD_CAPTURE_BASE = process.env.LEAD_CAPTURE_BASE || '60a5f93'
const LEAD_CAPTURE_FILES = new Set(['src/lib/supabase-middleware.ts'])
// The ads ingest added the exact public path /api/intake/events (coordinator, hub-ingest-chat-inbox 002, Dec 2 2026; its
// own constant-time Bearer check is proved by scripts/ads/ingest-tamper.cjs events-auth)
const EVENTS_BASE = process.env.EVENTS_BASE || '59b80fe'
const EVENTS_FILES = new Set(['src/lib/supabase-middleware.ts'])
// The ads ingest added the exact public path /api/intake/meta, the Meta lead ads webhook (same ruling; its verify token and
// raw-body signature checks are proved by scripts/ads/ingest-tamper.cjs meta-verify and meta-signature)
const META_WEBHOOK_BASE = process.env.META_WEBHOOK_BASE || '281e9a4'
const META_WEBHOOK_FILES = new Set(['src/lib/supabase-middleware.ts'])
// No reply needed (hub_250, 2026-11-23) put the Resolve button in the Conversations thread header (scope text_waiting,
// opened by ?resolve=1 from #np-follow-ups) and then a header that wraps at phone width, on purpose, so the page is compared
// with the commit of that layout fix instead of its earlier pin.
const RESOLVE_BASE = process.env.RESOLVE_BASE || '1771964'
const RESOLVE_FILES = new Set(['src/app/(dashboard)/crm/conversations/page.tsx'])
// The follow-ups redesign (hub-ops inbox 004, 8839c4a) put the drafted reply in the Conversations reply box and made
// /api/sms/send close that draft as sent (and skip SMS consent only for a reply to their waiting text), on purpose, so
// both are compared with that commit. No call path moved.
const FOLLOWUPS_BASE = process.env.FOLLOWUPS_BASE || '8839c4a'
const FOLLOWUPS_FILES = new Set(['src/app/(dashboard)/crm/conversations/page.tsx', 'src/app/api/sms/send/route.ts'])
// Who made every call (hub_270, hub-ops inbox 016) changed these four on purpose: the actor on the outbound row, the
// forwarded cell's answered callback, the actor on the outbound activity entry, and the inbound row's source.
const CALL_ACTOR_BASE = process.env.CALL_ACTOR_BASE || '16cd227'
const CALL_ACTOR_FILES = new Set(['src/app/api/voice/token/route.ts', 'src/lib/inbound-voice.ts', 'src/app/api/twilio/call-status/route.ts', 'src/app/api/twilio/inbound-call/route.ts'])
// First-stage defaults (Shane, Dec 18) made the number-routing label in /api/sms/send prefer a real stage over the lapsed
// "Booking started, not confirmed" one, on purpose. It is a label for choosing the line; no call path moved.
const FIRST_STAGE_BASE = process.env.FIRST_STAGE_BASE || '109e16d'
const FIRST_STAGE_FILES = new Set(['src/app/api/sms/send/route.ts'])
const base = (f, ref = BASE) => {
  if (MULTI_PIPELINE_FILES.has(f)) ref = MULTI_PIPELINE_BASE
  if (ORG_VAULT_FILES.has(f)) ref = ORG_VAULT_BASE
  if (TEAM_LOCK_FILES.has(f)) ref = TEAM_LOCK_BASE
  if (CONTACT_LINK_FILES.has(f)) ref = CONTACT_LINK_BASE
  if (Q34_FILES.has(f)) ref = Q34_BASE
  if (RESOURCE_LINKS_FILES.has(f)) ref = RESOURCE_LINKS_BASE
  if (MAIL_SEARCH_FILES.has(f)) ref = MAIL_SEARCH_BASE
  if (LEAD_CAPTURE_FILES.has(f)) ref = LEAD_CAPTURE_BASE
  if (EVENTS_FILES.has(f)) ref = EVENTS_BASE
  if (META_WEBHOOK_FILES.has(f)) ref = META_WEBHOOK_BASE
  if (RESOLVE_FILES.has(f)) ref = RESOLVE_BASE
  if (FOLLOWUPS_FILES.has(f)) ref = FOLLOWUPS_BASE
  if (CALL_ACTOR_FILES.has(f)) ref = CALL_ACTOR_BASE
  if (FIRST_STAGE_FILES.has(f)) ref = FIRST_STAGE_BASE
  try { return norm(execFileSync('git', ['show', `${ref}:${f}`], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })) }
  catch (e) { console.error(`git show ${ref}:${f} failed (is the history fetched?)`); process.exit(2) }
}
const work = (f) => norm(fs.readFileSync(path.join(ROOT, f), 'utf8'))
const stripMarked = (s) => {
  const out = []; let inside = false; let blocks = 0
  for (const line of s.split('\n')) {
    // SENT-EMAILS (Shane, Dec 29): Hub-sent emails shown in the Conversations thread, the second marked block in the page
    if (line.includes('CLICK-TO-CALL-BEGIN') || line.includes('SENT-EMAILS-BEGIN')) { inside = true; blocks++; continue }
    if (line.includes('CLICK-TO-CALL-END') || line.includes('SENT-EMAILS-END')) { inside = false; continue }
    if (!inside) out.push(line)
  }
  return { text: out.join('\n'), blocks, unclosed: inside }
}
const swap = (s, from, to) => { if (!s.includes(from)) { console.error(`dead anchor: ${from}`); process.exit(2) } return s.replace(from, to) }

const sentLine = (lines, i) => {
  let inside = false
  for (let j = 0; j <= i; j++) {
    if (lines[j].includes('SENT-EMAILS-BEGIN')) inside = true
    if (j === i) return inside
    if (lines[j].includes('SENT-EMAILS-END')) inside = false
  }
  return false
}
const rows = []
for (const [k, f] of Object.entries(UNTOUCHED)) {
  let now = work(f)
  if (active.includes('untouched') && k === 'ring-complete') now = swap(now, "row.direction !== 'inbound'", "row.direction !== 'inbounds'")
  const same = now === base(f)
  rows.push({ id: `U_${k}`, ok: same, got: same ? 'identical' : 'differs from base' })
}
for (const [k, f] of Object.entries(MARKED)) {
  let now = work(f)
  if (active.includes('outside') && k === 'conversations') now = swap(now, '.limit(100)', '.limit(101)')
  const s = stripMarked(now)
  // a re-pinned base already carries the marked blocks, so its own blocks are stripped too
  const same = s.text === (MULTI_PIPELINE_FILES.has(f) ? stripMarked(base(f)).text : base(f))
  rows.push({ id: `M_${k}`, ok: same && s.blocks > 0 && !s.unclosed, got: `${s.blocks} marked block(s)${s.unclosed ? ', unclosed' : ''}, ${same ? 'identical outside them' : 'differs outside them'}` })
}
for (const [k, f] of Object.entries(SINCE_C2C)) {
  let now = work(f)
  if (active.includes('webhook') && k === 'bridge') now = swap(now, "searchParams.get('step')", "searchParams.get('stepx')")
  // the Conversations page carries the SENT-EMAILS blocks (Shane, Dec 29); only those lines are removed before the byte comparison
  if (k === 'conversations') now = now.split('\n').filter((l, i, a) => !sentLine(a, i)).join('\n')
  const same = now === base(f, C2C_BASE)
  rows.push({ id: `C_${k}`, ok: same, got: same ? `identical to ${C2C_BASE}` : `differs from ${C2C_BASE}` })
}
for (const [k, [f, ref]] of Object.entries(SINCE_DIALER)) {
  const same = work(f) === base(f, ref)
  rows.push({ id: `D_${k}`, ok: same, got: same ? `identical to ${ref}` : `differs from ${ref}` })
}
for (const [k, f] of Object.entries(SINCE_LEAD_KIT)) {
  const same = work(f) === base(f, LEAD_KIT_BASE)
  rows.push({ id: `LK_${k}`, ok: same, got: same ? `identical to ${LEAD_KIT_BASE}` : `differs from ${LEAD_KIT_BASE}` })
}
for (const [k, f] of Object.entries(SINCE_LEAD_RULINGS)) {
  const same = work(f) === base(f, LEAD_RULINGS_BASE)
  rows.push({ id: `LR_${k}`, ok: same, got: same ? `identical to ${LEAD_RULINGS_BASE}` : `differs from ${LEAD_RULINGS_BASE}` })
}
for (const [k, f] of Object.entries(SINCE_ACTIVITY)) {
  const same = work(f) === base(f, ACTIVITY_BASE)
  rows.push({ id: `ACT_${k}`, ok: same, got: same ? `identical to ${ACTIVITY_BASE}` : `differs from ${ACTIVITY_BASE}` })
}
for (const [k, f] of Object.entries(SINCE_AGENT)) {
  const same = work(f) === base(f, AGENT_BASE)
  rows.push({ id: `A_${k}`, ok: same, got: same ? `identical to ${AGENT_BASE}` : `differs from ${AGENT_BASE}` })
}
for (const [k, f] of Object.entries(SINCE_TRANSCRIPTS)) {
  const same = work(f) === base(f, TRANSCRIPTS_BASE)
  rows.push({ id: `T_${k}`, ok: same, got: same ? `identical to ${TRANSCRIPTS_BASE}` : `differs from ${TRANSCRIPTS_BASE}` })
}
for (const [k, f] of Object.entries(SINCE_STATUS)) {
  const same = work(f) === base(f, STATUS_BASE)
  rows.push({ id: `S_${k}`, ok: same, got: same ? `identical to ${STATUS_BASE}` : `differs from ${STATUS_BASE}` })
}
for (const [k, f] of Object.entries(SINCE_QUICK_SEND)) {
  const same = work(f) === base(f, QUICK_SEND_BASE)
  rows.push({ id: `Q_${k}`, ok: same, got: same ? `identical to ${QUICK_SEND_BASE}` : `differs from ${QUICK_SEND_BASE}` })
}
for (const [k, f] of Object.entries(SINCE_PLAYBACK)) {
  const same = work(f) === base(f, PLAYBACK_BASE)
  rows.push({ id: `P_${k}`, ok: same, got: same ? `identical to ${PLAYBACK_BASE}` : `differs from ${PLAYBACK_BASE}` })
}

const red = rows.filter((r) => !r.ok).map((r) => r.id).sort()
for (const r of rows) console.log(`${r.ok ? 'ok  ' : 'RED '} ${r.id}  ${r.got}`)
if (!active.length) {
  console.log(red.length ? `FAIL: ${red.length} red of ${rows.length}` : `PASS: ${rows.length} of ${rows.length}`)
  process.exit(red.length ? 1 : 0)
}
const want = Array.from(new Set(active.flatMap((t) => RED_OF[t]))).sort()
console.log(`red {${red.join(',')}}, declared {${want.join(',')}}`)
if (red.length === 0) { console.error('FATAL: a TAMPERED run PASSED.'); process.exit(3) }
if (JSON.stringify(red) !== JSON.stringify(want)) { console.error('FATAL: tampered red SET does not match the declaration.'); process.exit(3) }
process.exit(0)
