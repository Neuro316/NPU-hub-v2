// src/lib/resources/signature-send.ts
// Pure, no imports. The Gmail signature a person may have edited in Send resources, before it goes into an email
// (inbox 019; the read is src/lib/mail/signature.ts readSignature, the placement withSignature in signature-html.ts).

export const MAX_SIGNATURE_HTML = 20000

/** The editor's signature HTML, made safe to send: no scripts, frames, objects, event handlers or javascript: links. */
export function cleanSignatureHtml(v: unknown): string {
  if (typeof v !== 'string') return ''
  const html = v.trim().slice(0, MAX_SIGNATURE_HTML)
    .replace(/<\s*(script|iframe|object|embed|style)\b[\s\S]*?<\s*\/\s*\1\s*>/gi, '')
    .replace(/<\s*(script|iframe|object|embed|style)\b[^>]*>/gi, '')
    .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/(href|src)\s*=\s*("\s*javascript:[^"]*"|'\s*javascript:[^']*')/gi, '$1="#"')
  const visible = html.replace(/<[^>]*>/g, '').replace(/&nbsp;/gi, ' ').trim()
  return visible || /<img\b/i.test(html) ? html : ''
}

/** The signature as plain text for the text part of the email. */
export function signatureText(html: string): string {
  return html
    .replace(/<\s*br\s*\/?>/gi, '\n').replace(/<\/(div|p|tr|li|h[1-6])>/gi, '\n').replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/gi, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
    .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
}
