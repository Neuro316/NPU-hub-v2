'use client'

// The Hub-sent emails to a contact (Compose and Send resources), newest first, each open to the full message as sent (hub-campaigns inbox 033).
// Read through GET /api/email/sent: the body is not browser-readable, and the server rebuilds it through the email sanitizer.
// Shown on the contact card (contact-detail.tsx) and in the Conversations thread (inside a SENT-EMAILS marked block that
// click-to-call/parity.cjs strips before it compares the page). comms-timeline.tsx is not touched.
import { useEffect, useState } from 'react'
import { Mail } from 'lucide-react'
import { fmtClock, fmtFull } from '@/lib/date-format'
import { EmailBody } from '@/components/mail/email-body'

interface SentEmail { id: string; subject: string; to_email: string; from_email: string; sent_by_name: string | null; sent_at: string; html: string; kind?: 'compose' | 'resources'; resources?: string[] }

function Row({ e }: { e: SentEmail }) {
  const [open, setOpen] = useState(false)
  return (
    <div className="rounded-xl border border-amber-100 bg-amber-50/40">
      <button onClick={() => setOpen(o => !o)} className="w-full text-left px-3 py-2" aria-expanded={open}>
        <div className="flex items-center gap-1.5">
          <Mail size={10} className="text-amber-600" />
          <span className="text-[10px] font-semibold text-np-dark truncate">{e.subject || '(no subject)'}</span>
          <span className="text-[8px] text-gray-400 ml-auto whitespace-nowrap" title={fmtFull(e.sent_at)}>{fmtFull(e.sent_at)}</span>
        </div>
        <p className="text-[9px] text-gray-400 mt-0.5">
          Sent{e.sent_by_name ? ` by ${e.sent_by_name}` : ''} from {e.from_email || 'the Hub sender'} to {e.to_email}{open ? '' : ' · click to read'}
        </p>
      </button>
      {open && e.kind === 'resources' && (
        <p className="px-3 pb-2 text-[10px] text-gray-500">
          Send resources email. The Hub keeps no copy of the message text{e.resources?.length ? `. Sent with: ${e.resources.join(', ')}` : ''}.
        </p>
      )}
      {open && e.kind !== 'resources' && <EmailBody html={e.html} htmlFull={null} hasQuote={false} text="" />}
    </div>
  )
}

export function SentEmailsPanel({ contactId, reloadKey = 0 }: { contactId: string; reloadKey?: number }) {
  const [emails, setEmails] = useState<SentEmail[]>([])
  useEffect(() => {
    let cancelled = false
    fetch(`/api/email/sent?contact_id=${encodeURIComponent(contactId)}`)
      .then(r => (r.ok ? r.json() : { emails: [] }))
      .then(d => { if (!cancelled) setEmails([...(d.emails || [])].reverse()) })
      .catch(() => { if (!cancelled) setEmails([]) })
    return () => { cancelled = true }
  }, [contactId, reloadKey])
  if (!emails.length) return null
  return (
    <div className="mb-4 space-y-2">
      <p className="text-[8px] font-bold text-gray-400 uppercase tracking-wider">Emails sent from the Hub</p>
      {emails.map(e => <Row key={e.id} e={e} />)}
    </div>
  )
}
