// src/lib/marketing/render.ts
// Pure rendering of one campaign step for one contact. No I/O, so the harness can
// assert exactly what a person would receive, and a dry run stores the same text a
// live send would have used.
import { resolveMergeTags, type MergeContact } from '@/lib/crm-server'
import type { CrmContact } from '@/types/crm'

export interface RenderInput {
  channel: 'email' | 'sms'
  kind: 'marketing' | 'service'
  subject: string | null
  body: string
  /** stage_name: the person's stage for {{pipeline_stage}}, from contact_pipeline_positions (see mergeStage) */
  contact: Pick<CrmContact, 'first_name' | 'last_name' | 'email' | 'phone'> & { stage_name?: string | null }
  orgName: string
  unsubscribeUrl: string | null
  assetUrl: string | null
  /** email only: the inbox preview line, emitted as a hidden preheader at the top of the HTML (hub_259). Optional. */
  previewText?: string | null
}

export interface Rendered { subject: string; html: string; text: string }

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string))

export function htmlToText(html: string): string {
  return html.replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n\n').replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/\n{3,}/g, '\n\n').trim()
}

export const SMS_STOP_LINE = 'Reply STOP to opt out.'

// ─── auto-linking (Dec 4 2026 ruling, hub-campaigns-chat-inbox 014 item 2) ─────────────────────────────────────
// A bare http(s) URL in a marketing email body becomes a link in the HTML part. Only URLs the staff wrote in the
// template (including links filled in before rendering, such as the booking link) are linked: they are marked
// before merge values go in, so a URL inside a contact's name or other merge value stays plain text. An existing
// anchor, and anything inside a tag, is left exactly as written. The plain-text part is unchanged.
const BARE_URL = /https?:\/\/[^\s<>"'`]+/g
const URL_TRAIL = /[.,;:!?)\]]+$/
const MARK = /\uE000(\d+)\uE001/g
const noMarks = (s: string) => s.replace(/[\uE000\uE001]/g, '')

/** Pure: the template with each bare URL replaced by a marker, and the URLs in order. */
export function markLinks(template: string, looksHtml: boolean): { template: string; urls: string[] } {
  const urls: string[] = []
  const mark = (seg: string) => seg.replace(BARE_URL, (m) => {
    const trail = URL_TRAIL.exec(m)?.[0] ?? ''
    urls.push(trail ? m.slice(0, -trail.length) : m)
    return `\uE000${urls.length - 1}\uE001${trail}`
  })
  if (!looksHtml) return { template: mark(noMarks(template)), urls }
  // odd pieces are an anchor element or a tag: kept as written
  const pieces = noMarks(template).split(/(<a\b[\s\S]*?<\/a\s*>|<[^>]*>)/i)
  return { template: pieces.map((p, k) => (k % 2 ? p : mark(p))).join(''), urls }
}

/** The marketing email footer, in Cameron's words (Dec 4 2026). */
export const MARKETING_FOOTER_SENTENCE = "As part of our mission we strive to bring you more value and resources. If there is anything you're interested in learning more about, please feel free to message or email us."
/** The postal address line under it. */
export const MARKETING_FOOTER_ADDRESS = 'Neuro Progeny, 1082 N Main St, Waynesville, NC 28786'

/**
 * Pure: the stage {{pipeline_stage}} names. The person's stage in the given pipeline (a campaign's entry pipeline);
 * with no pipeline given, their stage when they are in exactly one pipeline. Otherwise empty: nothing is guessed.
 */
export function mergeStage(positions: Array<{ pipeline_id: string; stage_name: string }>, pipelineId: string | null | undefined): string {
  if (pipelineId) return positions.find((p) => p.pipeline_id === pipelineId)?.stage_name ?? ''
  return positions.length === 1 ? positions[0].stage_name : ''
}

export function renderStep(i: RenderInput): Rendered {
  // asset link first, so a template that names it gets it in place and one that
  // does not gets it appended
  // The TEMPLATE is staff-written and trusted; merge VALUES can come from a public form,
  // so they are escaped before they enter HTML, and nothing about the template's own
  // wording (HTML or not, carries a STOP line or not) is judged after values are merged.
  let template = i.body || ''
  if (i.assetUrl) {
    template = template.includes('{{asset_link}}') ? template.split('{{asset_link}}').join(i.assetUrl) : `${template}\n\n${i.assetUrl}`
  }
  const c = i.contact as MergeContact
  const plain = resolveMergeTags(template, c, i.orgName)
  const subject = resolveMergeTags(i.subject || '', c, i.orgName).trim()

  if (i.channel === 'sms') {
    let text = htmlToText(plain)
    if (i.kind === 'marketing' && !/reply stop/i.test(template)) text = `${text} ${SMS_STOP_LINE}`
    return { subject: '', html: '', text: text.trim() }
  }

  const looksHtml = /<[a-z][\s\S]*>/i.test(template)
  const linked = i.kind === 'marketing' ? markLinks(template, looksHtml) : { template, urls: [] as string[] }
  // merge values never carry a link marker, so only the template's own URLs become links
  const cv = { ...c, first_name: noMarks(c.first_name || ''), last_name: noMarks(c.last_name || ''), email: noMarks(c.email || ''),
    phone: noMarks(c.phone || ''), stage_name: noMarks(c.stage_name || '') } as MergeContact
  const org = noMarks(i.orgName)
  const escaped = {
    first_name: escapeHtml(cv.first_name || ''), last_name: escapeHtml(cv.last_name || ''), email: escapeHtml(cv.email || ''),
    phone: escapeHtml(cv.phone || ''), stage_name: escapeHtml(cv.stage_name || ''),
  } as MergeContact
  let html = looksHtml
    ? resolveMergeTags(linked.template, escaped, escapeHtml(org))
    : resolveMergeTags(linked.template, cv, org).split(/\n{2,}/).map((p) => `<p>${escapeHtml(p).replace(/\n/g, '<br>')}</p>`).join('')
  html = html.replace(MARK, (_, n: string) => {
    // a plain-text template's URL is escaped here; an HTML template's URL is already written as HTML
    const u = linked.urls[Number(n)] ?? ''
    const shown = looksHtml ? u : escapeHtml(u)
    return `<a href="${shown}">${shown}</a>`
  })
  let text = looksHtml ? htmlToText(plain) : plain
  const preview = (i.previewText ?? '').trim()
  if (preview) {
    html = `<div style="display:none;max-height:0;overflow:hidden;mso-hide:all;font-size:1px;line-height:1px">${escapeHtml(preview)}</div>${html}`
  }
  if (i.kind === 'marketing') {
    // Cameron's ruling, Dec 4 2026 (coordinator-inbox 033 item 4): the sentence, then the postal address line, then
    // the unsubscribe link. Marketing email only; service email carries no footer.
    const link = i.unsubscribeUrl
      ? `<a href="${escapeHtml(i.unsubscribeUrl)}">Unsubscribe from these emails</a>`
      : '[the unsubscribe link is added when this email is sent]'
    html += `<hr style="border:none;border-top:1px solid #e5e7eb;margin:24px 0"><p style="font-size:12px;color:#6b7280">`
      + `${escapeHtml(MARKETING_FOOTER_SENTENCE)}<br>${escapeHtml(MARKETING_FOOTER_ADDRESS)}<br>${link}</p>`
    text += `\n\n${MARKETING_FOOTER_SENTENCE}\n${MARKETING_FOOTER_ADDRESS}\nUnsubscribe: ${i.unsubscribeUrl ?? '[added when sent]'}`
  }
  return { subject, html, text: text.trim() }
}
