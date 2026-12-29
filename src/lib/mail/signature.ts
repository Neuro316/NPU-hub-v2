// src/lib/mail/signature.ts
// The sending mailbox's own Gmail signature, read through the connected mailbox (Gmail API
// users.settings.sendAs.get, allowed by the gmail.modify scope the Hub already holds). One shared helper:
// Send resources uses it now and Hub Campaigns' Compose Email (inbox 033) reuses it.
//
// The signature comes back as the plain text a person can edit before sending. A read that fails for any reason
// (no scope, no signature set, Gmail unreachable) returns null and the caller sends without one. Nothing is
// logged beyond a status code; the signature text is never stored or logged.
const decode = (s: string) => s
  .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
  .replace(/&#(\d+);/g, (_m, n) => String.fromCodePoint(Number(n))).replace(/&amp;/g, '&')

/** Gmail's signature HTML as editable plain text: blocks and breaks become lines, links keep their address. */
export function signatureToText(html: string): string {
  const withLinks = html.replace(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, inner: string) => {
    const label = inner.replace(/<[^>]*>/g, '').trim()
    if (/^mailto:/i.test(href)) return label || href.slice(7)
    return !label || label === href ? href : `${label} (${href})`
  })
  const text = decode(withLinks
    .replace(/<\s*br\s*\/?>/gi, '\n')
    .replace(/<\/(div|p|tr|li|h[1-6])>/gi, '\n')
    .replace(/<(style|script)[\s\S]*?<\/\1>/gi, '')
    .replace(/<[^>]*>/g, ''))
  return text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
}

/** The signature of `address` (or the mailbox's primary send-as when it is not listed), as plain text; null when none. */
export async function gmailSignature(accessToken: string, address: string): Promise<string | null> {
  try {
    const res = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/settings/sendAs/${encodeURIComponent(address)}`, {
      headers: { Authorization: `Bearer ${accessToken}` }, cache: 'no-store',
    })
    if (!res.ok) { console.error(`[signature] read refused: HTTP ${res.status}`); return null }
    const data = await res.json().catch(() => ({}))
    const html = typeof data.signature === 'string' ? data.signature : ''
    const text = html ? signatureToText(html) : ''
    return text || null
  } catch {
    console.error('[signature] read failed: network')
    return null
  }
}
