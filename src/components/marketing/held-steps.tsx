'use client'
// hub-ops 005 Part B: the steps this campaign held for a person (send_mode 'review'). Each shows who, the step, the
// channel and the copy that would go out. Send runs the same checks a live step gets, then sends it once; Not needed
// sends nothing and moves the person to the next step. A text can also be sent from Conversations.
import { useCallback, useEffect, useState } from 'react'
import { Loader2, Mail, MessageSquare, Send, SkipForward } from 'lucide-react'
import { api } from '@/lib/marketing/client'
import { useToast } from '@/components/ui/toast'

interface Held { id: string; contact_id: string; who: string; channel: 'email' | 'sms'; step_order: number; subject: string | null; text: string; created_at: string }

const when = (iso: string) => new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
const btn = 'inline-flex items-center gap-1 rounded-lg border border-gray-200 px-2.5 py-1 text-xs font-medium hover:bg-gray-50 disabled:opacity-40'

export function HeldSteps({ campaignId }: { campaignId: string }) {
  const toast = useToast()
  const [held, setHeld] = useState<Held[] | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const load = useCallback(async () => {
    try { setHeld((await api(`/api/marketing/campaigns/${campaignId}/held`)).held ?? []) } catch { setHeld([]) }
  }, [campaignId])
  useEffect(() => { load() }, [load])

  async function act(h: Held, action: 'send' | 'skip') {
    setBusy(`${h.id}:${action}`)
    try {
      await api('/api/marketing/campaigns/held', { draft_id: h.id, action })
      toast.show(action === 'send' ? `Sent to ${h.who}.` : `Marked not needed. ${h.who} moves to the next step.`)
    } catch (e: any) { toast.show(e.message, 'error') } finally { setBusy(null); load() }
  }

  if (held === null) return <p className="mt-3 flex items-center gap-1 text-[11px] text-gray-400"><Loader2 className="h-3 w-3 animate-spin" aria-hidden />Checking for steps waiting on a person</p>
  if (!held.length) return <p className="mt-3 text-[11px] text-gray-500">No step is waiting on a person.</p>
  return (
    <div className="mt-3 space-y-2" id="held">
      <p className="text-xs font-medium text-np-dark">{held.length} {held.length === 1 ? 'step is' : 'steps are'} waiting on a person</p>
      {held.map((h) => (
        <div key={h.id} className="rounded-lg border border-gray-100 p-2.5">
          <div className="flex items-center gap-1.5 text-[11px] text-gray-500">
            {h.channel === 'sms' ? <MessageSquare className="h-3.5 w-3.5" aria-hidden /> : <Mail className="h-3.5 w-3.5" aria-hidden />}
            <b className="text-np-dark">{h.who}</b><span>step {h.step_order}, {h.channel === 'sms' ? 'text' : 'email'}, held {when(h.created_at)}</span>
          </div>
          {h.subject && <p className="mt-1 text-xs font-medium text-np-dark">{h.subject}</p>}
          <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap font-sans text-xs text-gray-700">{h.text}</pre>
          <div className="mt-2 flex gap-2">
            <button type="button" className={btn} disabled={!!busy} onClick={() => act(h, 'send')}>{busy === `${h.id}:send` ? <Loader2 className="h-3 w-3 animate-spin" aria-hidden /> : <Send className="h-3 w-3" aria-hidden />}Send</button>
            <button type="button" className={btn} disabled={!!busy} onClick={() => act(h, 'skip')}><SkipForward className="h-3 w-3" aria-hidden />Not needed</button>
          </div>
        </div>
      ))}
    </div>
  )
}
