// src/lib/mail/signature-html.ts
// Pure, no imports: the browser composer and the harness use it. The Gmail read is in signature.ts.

/** Pure: the body with the signature placed below it, the way Gmail puts one under a new message. */
export function withSignature(bodyHtml: string, signatureHtml: string | null): string {
  if (!signatureHtml) return bodyHtml
  return `${bodyHtml}<div><br></div><div class="gmail_signature" data-hub-signature="1">${signatureHtml}</div>`
}
