'use client'

// No reply needed (q49), on the review pane and on each list card. One click opens the four reasons; choosing one saves
// it. Nothing is sent and nothing changes in Gmail: a Gmail draft, if there is one, stays where it is.
import { useState } from 'react'
import { Loader2, MinusCircle } from 'lucide-react'
import { NO_REPLY_LABEL, NO_REPLY_REASONS } from '@/lib/mail/outcome'
import { markNoReplyNeeded, type NoReplyResult } from '@/lib/mail/outcome-client'

export function NoReplyNeeded({ messageId, onDone, onError, compact }: {
  messageId: string
  onDone: (r: NoReplyResult) => void
  onError: (error: string) => void
  compact?: boolean
}) {
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const btn = compact
    ? 'flex items-center gap-1 px-2 py-1.5 text-[10px] font-medium border border-gray-100 rounded-lg hover:bg-gray-50 disabled:opacity-40'
    : 'flex items-center gap-1 px-2.5 py-1.5 text-[11px] font-medium border border-gray-100 rounded-lg hover:bg-gray-50 disabled:opacity-40'

  const save = async (reason: string) => {
    setBusy(reason)
    try {
      const r = await markNoReplyNeeded(messageId, reason, fetch)
      if (r.ok) { setOpen(false); onDone(r) } else onError(r.error)
    } finally {
      setBusy(null)
    }
  }

  if (!open) {
    return (
      <button onClick={() => setOpen(true)} className={btn} title="Close it without a reply. Nothing is sent or changed in Gmail.">
        <MinusCircle size={compact ? 10 : 11} /> No reply needed
      </button>
    )
  }
  return (
    <div className="flex flex-wrap items-center gap-1">
      {NO_REPLY_REASONS.map(r => (
        <button key={r} onClick={() => save(r)} disabled={!!busy} className={btn}>
          {busy === r && <Loader2 size={10} className="animate-spin" />} {NO_REPLY_LABEL[r]}
        </button>
      ))}
      <button onClick={() => setOpen(false)} disabled={!!busy} className="text-[10px] text-gray-400 hover:text-np-dark px-1">Cancel</button>
    </div>
  )
}

export const OUTCOME_STYLE: Record<string, string> = {
  replied: 'bg-green-50 text-green-700 border-green-100',
  dismissed: 'bg-gray-50 text-gray-500 border-gray-100',
  no_reply_needed: 'bg-amber-50 text-amber-700 border-amber-100',
}
