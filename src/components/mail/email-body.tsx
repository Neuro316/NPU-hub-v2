'use client'

// One email on the inbox review card, the way Gmail shows it (hub-ops inbox 002). An HTML message is shown from its
// SANITIZED HTML (src/lib/mail/email-html.ts, done on the server) inside a sandboxed frame that runs no script and loads
// nothing from the network; the quoted earlier messages sit behind a "..." control. A plain-text message keeps its line
// breaks, with its quoted history behind the same control. Nothing here stores, logs or sends the text.
import { useEffect, useRef, useState } from 'react'
import { EMAIL_FRAME_SANDBOX, emailFrameDoc, splitPlainQuote } from '@/lib/mail/email-html'

const MAX_FRAME = 1200

function Dots({ open, onClick }: { open: boolean; onClick: () => void }) {
  return (
    <button onClick={onClick} title={open ? 'Hide the quoted text' : 'Show the quoted text'} aria-label={open ? 'Hide the quoted text' : 'Show the quoted text'}
      className="mt-1 inline-flex items-center rounded border border-gray-200 bg-gray-100 px-1.5 text-[11px] leading-[14px] text-gray-600 hover:bg-gray-200">...</button>
  )
}

function Frame({ html }: { html: string }) {
  const ref = useRef<HTMLIFrameElement>(null)
  const [height, setHeight] = useState(120)
  const fit = () => {
    const doc = ref.current?.contentDocument
    const h = doc?.documentElement?.scrollHeight ?? doc?.body?.scrollHeight
    if (h) setHeight(Math.min(MAX_FRAME, h + 4))
  }
  useEffect(() => { setHeight(120) }, [html])
  return (
    <iframe ref={ref} title="Email" sandbox={EMAIL_FRAME_SANDBOX} srcDoc={emailFrameDoc(html)} onLoad={fit}
      referrerPolicy="no-referrer" className="w-full border-0 bg-white" style={{ height }} />
  )
}

export function EmailBody({ html, htmlFull, hasQuote, text }: { html: string | null; htmlFull: string | null; hasQuote: boolean; text: string }) {
  const [showQuote, setShowQuote] = useState(false)
  const main = html || htmlFull
  if (main) {
    return (
      <div className="px-3 py-3 bg-white rounded-b-lg">
        <Frame html={showQuote && htmlFull ? htmlFull : main} />
        {hasQuote && htmlFull && html && <Dots open={showQuote} onClick={() => setShowQuote(s => !s)} />}
      </div>
    )
  }
  const plain = splitPlainQuote(text)
  return (
    <div className="px-3 py-3 text-xs text-np-dark whitespace-pre-wrap break-words">
      {plain.main || (plain.quoted ? '' : '(no text)')}
      {plain.quoted && (
        <>
          <div><Dots open={showQuote} onClick={() => setShowQuote(s => !s)} /></div>
          {(showQuote || !plain.main) && <div className="mt-2 border-l border-gray-300 pl-2 text-gray-500">{plain.quoted}</div>}
        </>
      )}
    </div>
  )
}
