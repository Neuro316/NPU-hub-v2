// src/lib/mail/email-html.ts
// The inbox review card's email, shown the way Gmail shows it (hub-ops inbox 002, Shane 2026-12-04). Pure: no imports,
// so the browser and the harness (scripts/mail/email-render-tamper.cjs) both use it.
//
//   sanitizeEmailHtml   an ALLOWLIST rebuild of the message's HTML part: only the formatting tags and attributes below
//                       survive; everything else is dropped (script, style, iframe, object, form and the like with their
//                       content), every on* handler and every attribute not listed goes, a link keeps only an http,
//                       https, mailto or tel href and opens in a new tab, an image keeps only an inline data: image (a
//                       remote image, a tracking pixel included, is never loaded), and inline styles keep only plain
//                       formatting properties with no url(), expression or import. quotes 'drop' also removes the quoted
//                       earlier messages (Gmail's gmail_quote, a cited blockquote, Outlook's reply header and all after it,
//                       Yahoo's quoted block), which the card shows behind a "..." control
//   splitPlainQuote     a plain-text-only message: the new part, and the quoted history ("On ... wrote:", ">" lines)
//   emailFrameDoc       the sandboxed frame's document: a Content-Security-Policy that loads nothing from the network
//                       (no scripts, no remote images, fonts or styles) and links that open in a new tab
// Defense in depth: the frame is sandboxed WITHOUT allow-scripts (EMAIL_FRAME_SANDBOX), so nothing in it runs even if
// something got past the rebuild. Bodies stay in the browser: nothing here logs or stores anything.

/** The email section of the review card starts folded: the card opens on the draft. */
export const EMAIL_FOLDED_BY_DEFAULT = true
/** The frame's sandbox. Never allow-scripts. allow-same-origin only lets the card read the frame's height. */
export const EMAIL_FRAME_SANDBOX = 'allow-same-origin allow-popups allow-popups-to-escape-sandbox'
export const MAX_HTML_CHARS = 300_000

const ALLOWED = new Set(['a', 'abbr', 'b', 'blockquote', 'br', 'caption', 'center', 'code', 'col', 'colgroup', 'dd', 'div', 'dl', 'dt', 'em', 'font',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'i', 'img', 'li', 'ol', 'p', 'pre', 's', 'small', 'span', 'strike', 'strong', 'sub', 'sup',
  'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'u', 'ul', 'wbr'])
/** Dropped together with everything inside them. */
const DROP_WITH_CONTENT = new Set(['script', 'style', 'head', 'title', 'iframe', 'frame', 'frameset', 'object', 'embed', 'applet', 'noscript', 'template',
  'svg', 'math', 'textarea', 'select', 'option', 'audio', 'video', 'canvas', 'map', 'xml'])
const VOID = new Set(['br', 'hr', 'img', 'wbr', 'col', 'area', 'base', 'input', 'link', 'meta', 'param', 'source', 'track', 'embed'])
const ATTRS = new Set(['style', 'align', 'valign', 'width', 'height', 'colspan', 'rowspan', 'bgcolor', 'color', 'face', 'size', 'border',
  'cellpadding', 'cellspacing', 'dir', 'title', 'alt', 'start', 'type'])
const STYLE_PROPS = /^(color|background-color|background|font|font-family|font-size|font-style|font-weight|font-variant|text-align|text-decoration|text-indent|text-transform|line-height|letter-spacing|word-spacing|white-space|vertical-align|margin(-(top|right|bottom|left))?|padding(-(top|right|bottom|left))?|border(-(top|right|bottom|left))?(-(width|style|color))?|border-collapse|border-spacing|border-radius|width|max-width|min-width|height|max-height|min-height|display|list-style(-type)?|direction|table-layout|overflow-wrap|word-break)$/
const BAD_STYLE = /url\s*\(|expression|javascript:|vbscript:|@import|behavio(u)?r|-moz-binding|\\|[<>]/i
const SAFE_HREF = /^(https?:|mailto:|tel:)/i
const DATA_IMAGE = /^data:image\/(png|gif|jpe?g|webp);base64,[A-Za-z0-9+/=\s]+$/i

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
/** Text between tags: entities kept, any stray < or > escaped, a bare & escaped. */
const escText = (s: string) => s.replace(/&(?!(#\d{1,7}|#x[0-9a-f]{1,6}|[a-z][a-z0-9]{1,31});)/gi, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
/** An attribute value as written: entities decoded enough to check it (a disguised javascript: included). */
const decodeAttr = (s: string) => s.replace(/&#x([0-9a-f]+);?/gi, (_, h) => String.fromCodePoint(parseInt(h, 16) || 32))
  .replace(/&#(\d+);?/g, (_, d) => String.fromCodePoint(Number(d) || 32)).replace(/&quot;/gi, '"').replace(/&apos;/gi, "'")
  .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&colon;/gi, ':').replace(/&tab;|&newline;/gi, '').replace(/&amp;/gi, '&')

interface Tag { name: string; closing: boolean; selfClosing: boolean; attrs: Array<[string, string]>; end: number }

/** Parses the tag starting at s[i] === '<'. null when it is not a well-formed tag (the '<' is then text). */
function parseTag(s: string, i: number): Tag | null {
  const m = /^<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)/.exec(s.slice(i, i + 64))
  if (!m) return null
  let j = i + m[0].length
  const attrs: Array<[string, string]> = []
  while (j < s.length) {
    while (j < s.length && /[\s/]/.test(s[j]) && s[j] !== '>') { if (s[j] === '/' && s[j + 1] === '>') break; j++ }
    if (s[j] === '>') return { name: m[2].toLowerCase(), closing: m[1] === '/', selfClosing: false, attrs, end: j + 1 }
    if (s[j] === '/' && s[j + 1] === '>') return { name: m[2].toLowerCase(), closing: m[1] === '/', selfClosing: true, attrs, end: j + 2 }
    const an = /^[^\s"'>/=]+/.exec(s.slice(j, j + 256))
    if (!an) return null
    j += an[0].length
    while (j < s.length && /\s/.test(s[j])) j++
    let val = ''
    if (s[j] === '=') {
      j++
      while (j < s.length && /\s/.test(s[j])) j++
      const q = s[j]
      if (q === '"' || q === "'") {
        const close = s.indexOf(q, j + 1)
        if (close < 0) return null
        val = s.slice(j + 1, close); j = close + 1
      } else {
        const uv = /^[^\s>]*/.exec(s.slice(j))![0]
        val = uv; j += uv.length
      }
    }
    attrs.push([an[0].toLowerCase(), val])
  }
  return null
}

function cleanStyle(raw: string): string {
  if (BAD_STYLE.test(decodeAttr(raw))) return ''
  return raw.split(';').map((d) => d.trim()).filter(Boolean).filter((d) => {
    const k = d.slice(0, d.indexOf(':')).trim().toLowerCase()
    return d.includes(':') && STYLE_PROPS.test(k) && k !== 'position'
  }).join('; ')
}

/** A quoted earlier message, as Gmail, Apple Mail, Outlook and Yahoo mark it. 'rest' = this and everything after it. */
function quoteKind(name: string, attrs: Array<[string, string]>): 'element' | 'rest' | null {
  const a = (k: string) => attrs.find(([n]) => n === k)?.[1] ?? ''
  const cls = ` ${a('class').toLowerCase()} `, id = a('id').toLowerCase()
  if (id === 'appendonsend' || id === 'divrplyfwdmsg' || id === 'stopspelling') return 'rest'
  if (/ (gmail_quote|gmail_quote_container|yahoo_quoted|moz-cite-prefix) /.test(cls)) return 'element'
  if (name === 'blockquote' && (a('type').toLowerCase() === 'cite' || / gmail_quote /.test(cls))) return 'element'
  return null
}

export interface Sanitized { html: string; hasQuote: boolean }

export function sanitizeEmailHtml(input: string, opts: { quotes: 'keep' | 'drop' } = { quotes: 'keep' }): Sanitized {
  const s = String(input ?? '').slice(0, MAX_HTML_CHARS)
    .replace(/<!--[\s\S]*?(-->|$)/g, '').replace(/<!\[CDATA\[[\s\S]*?(\]\]>|$)/g, '').replace(/<![^>]*>/g, '').replace(/<\?[^>]*>/g, '')
  const out: string[] = []
  const stack: string[] = []
  let hasQuote = false
  let skip: { name: string; depth: number } | null = null   // inside a dropped element (DROP_WITH_CONTENT or a quote)
  let cutRest = false
  let i = 0
  while (i < s.length) {
    const lt = s.indexOf('<', i)
    const textEnd = lt < 0 ? s.length : lt
    if (textEnd > i) { if (!skip && !cutRest) out.push(escText(s.slice(i, textEnd))); i = textEnd; continue }
    const t = parseTag(s, i)
    if (!t) { if (!skip && !cutRest) out.push('&lt;'); i++; continue }
    i = t.end
    if (skip) {
      // count same-named nesting so the skip ends at the matching close
      if (t.name === skip.name && !VOID.has(t.name)) { if (t.closing) { if (--skip.depth === 0) skip = null } else if (!t.selfClosing) skip.depth++ }
      continue
    }
    if (DROP_WITH_CONTENT.has(t.name)) { if (!t.closing && !t.selfClosing && !VOID.has(t.name)) skip = { name: t.name, depth: 1 }; continue }
    if (!t.closing) {
      const q = quoteKind(t.name, t.attrs)
      if (q) hasQuote = true
      if (q && opts.quotes === 'drop') {
        if (q === 'rest') cutRest = true
        else if (!t.selfClosing && !VOID.has(t.name)) skip = { name: t.name, depth: 1 }
        continue
      }
    }
    if (cutRest) continue
    if (!ALLOWED.has(t.name)) continue
    if (t.closing) {
      const at = stack.lastIndexOf(t.name)
      if (at < 0) continue
      while (stack.length > at) out.push(`</${stack.pop()}>`)
      continue
    }
    const kept: string[] = []
    for (const [k, raw] of t.attrs) {
      if (k.startsWith('on')) continue
      const v = decodeAttr(raw).trim()
      if (t.name === 'a' && k === 'href') { if (SAFE_HREF.test(v.replace(/[\u0000- ]+/g, ''))) kept.push(`href="${esc(v)}"`); continue }
      if (t.name === 'img' && k === 'src') { if (DATA_IMAGE.test(v)) kept.push(`src="${esc(v)}"`); continue }
      if (k === 'style') { const st = cleanStyle(raw); if (st) kept.push(`style="${esc(st)}"`); continue }
      if (ATTRS.has(k) && !/javascript:|vbscript:|expression/i.test(v)) kept.push(`${k}="${esc(v)}"`)
    }
    if (t.name === 'a') kept.push('target="_blank"', 'rel="noopener noreferrer nofollow"')
    // an image with no inline source (a remote one, a tracking pixel) is not shown at all
    if (t.name === 'img' && !kept.some((k) => k.startsWith('src='))) continue
    out.push(`<${t.name}${kept.length ? ' ' + kept.join(' ') : ''}>`)
    if (!VOID.has(t.name) && !t.selfClosing) stack.push(t.name)
  }
  while (stack.length) out.push(`</${stack.pop()}>`)
  return { html: out.join(''), hasQuote }
}

/** A plain-text-only message: the new part, and the quoted history behind it ("On ... wrote:", ">" lines, an original
 *  message header). */
export function splitPlainQuote(text: string): { main: string; quoted: string } {
  const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n')
  const at = lines.findIndex((l, k) => /^\s*On .{3,300}wrote:\s*$/i.test(l) || /^-{2,}\s*(Original|Forwarded) Message/i.test(l)
    || (/^\s*From: .+/i.test(l) && /^\s*(Sent|Date): /i.test(lines[k + 1] ?? '')) || (/^\s*>/.test(l) && lines.slice(k).every((x) => !x.trim() || /^\s*>/.test(x))))
  if (at < 0) return { main: lines.join('\n').trim(), quoted: '' }
  return { main: lines.slice(0, at).join('\n').trim(), quoted: lines.slice(at).join('\n').trim() }
}

/** The sandboxed frame's whole document for sanitized HTML. */
export function emailFrameDoc(sanitizedHtml: string): string {
  return [
    '<!DOCTYPE html><html><head><meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:">`,
    '<base target="_blank">',
    '<style>html,body{margin:0;padding:0}body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif;font-size:13px;line-height:1.45;color:#1f2937;word-wrap:break-word;overflow-wrap:anywhere}img{max-width:100%;height:auto}table{max-width:100%}a{color:#2563eb}blockquote{margin:0 0 0 .8ex;border-left:1px solid #ccc;padding-left:1ex}</style>',
    '</head><body>', sanitizedHtml, '</body></html>',
  ].join('')
}
