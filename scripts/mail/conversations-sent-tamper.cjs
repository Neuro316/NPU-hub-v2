#!/usr/bin/env node
// scripts/mail/conversations-sent-tamper.cjs
//
// Hub-sent emails show in the Conversations thread (Shane, Dec 29 2026: "both conversations and contact card").
// Source checks on the page and the shared panel; the pinned page may change only inside the SENT-EMAILS marked blocks, which
// scripts/click-to-call/parity.cjs strips before it compares.
//
//   V_PANEL   the thread renders the panel for the OPEN thread's contact (selectedThread.contact_id)
//   V_MARKED  the panel and its import sit inside SENT-EMAILS-BEGIN/END blocks (2 blocks, both closed)
//   V_FETCH   the panel reads GET /api/email/sent with the contact id, the same route as the contact card
//
// TAMPER=wrongcontact  panel given the thread id instead of the contact id   {V_PANEL}
// TAMPER=unmark        drop the BEGIN line of the render block               {V_MARKED}
// TAMPER=otherroute    panel reads a different route                         {V_FETCH}
// TAMPER=1             all three, union
// Exit: 0 green or declared set; 1 undeclared red; 2 unknown selector or dead anchor; 3 set mismatch.
const fs = require('fs'), path = require('path')
const ROOT = path.resolve(__dirname, '..', '..')
const PAGE = 'src/app/(dashboard)/crm/conversations/page.tsx'
const PANEL = 'src/components/crm/sent-emails.tsx'
const RED_OF = { wrongcontact: ['V_PANEL'], unmark: ['V_MARKED'], otherroute: ['V_FETCH'] }
const sel = process.env.TAMPER || ''
const active = sel === '1' ? Object.keys(RED_OF) : sel ? sel.split(',') : []
for (const t of active) if (!RED_OF[t]) { console.error(`unknown selector ${t}`); process.exit(2) }
const swap = (s, a, b) => { if (!s.includes(a)) { console.error(`dead anchor: ${a}`); process.exit(2) } return s.replace(a, b) }
const rd = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8').replace(/\r\n/g, '\n')
let page = rd(PAGE), panel = rd(PANEL)
if (active.includes('wrongcontact')) page = swap(page, '<SentEmailsPanel contactId={selectedThread.contact_id} />', '<SentEmailsPanel contactId={selectedThread.id} />')
if (active.includes('unmark')) page = swap(page, '{/* SENT-EMAILS-BEGIN */}\n', '')
if (active.includes('otherroute')) panel = swap(panel, '/api/email/sent?contact_id=', '/api/email/sentx?contact_id=')

const blocks = []; { let cur = null
  for (const l of page.split('\n')) {
    if (l.includes('SENT-EMAILS-BEGIN')) cur = []
    else if (l.includes('SENT-EMAILS-END')) { if (cur) blocks.push(cur.join('\n')); cur = null }
    else if (cur) cur.push(l)
  } }
const rows = [
  ['V_PANEL', page.includes('<SentEmailsPanel contactId={selectedThread.contact_id} />')],
  ['V_MARKED', blocks.length === 2 && blocks.some(b => b.includes('<SentEmailsPanel')) && blocks.some(b => b.includes("import { SentEmailsPanel }"))],
  ['V_FETCH', panel.includes('/api/email/sent?contact_id=${encodeURIComponent(contactId)}')],
]
const red = rows.filter(r => !r[1]).map(r => r[0]).sort()
for (const [id, ok] of rows) console.log(`${ok ? 'ok  ' : 'RED '} ${id}`)
if (!active.length) { console.log(red.length ? `FAIL: ${red.length} red of ${rows.length}` : `PASS: ${rows.length} of ${rows.length}`); process.exit(red.length ? 1 : 0) }
const want = Array.from(new Set(active.flatMap(t => RED_OF[t]))).sort()
console.log(`red {${red.join(',')}}, declared {${want.join(',')}}`)
if (!red.length) { console.error('FATAL: a TAMPERED run PASSED.'); process.exit(3) }
if (JSON.stringify(red) !== JSON.stringify(want)) { console.error('FATAL: tampered red SET does not match the declaration.'); process.exit(3) }
process.exit(0)
