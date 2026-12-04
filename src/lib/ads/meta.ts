// src/lib/ads/meta.ts
// The Meta Graph API client for lead ads (hub-ingest inbox 010 section 3): read one lead, read one form (its questions
// and the notice and checkboxes it showed), list a form's leads since a time, read and set the Page's app subscription
// for leadgen, and a connection test. Plain fetch, no dependency, a timeout on every call.
//
// NOTHING HERE SENDS PERSONAL DATA TO META. The only outbound calls read leads and forms, and read or set the Page's
// subscription (subscribed_fields=leadgen). Audiences and the Conversions API are not here (coordinator-inbox 007:
// "audiences are built from registrant lists only, never from health answers (Q1/Q2)").
//
// SECRETS: env META_SYSTEM_USER_TOKEN, META_APP_SECRET, META_PAGE_ID and META_APP_ID, read at call time. A token or a
// secret is never logged, never returned, never put in an error. Errors carry our error NAME (META_HTTP_400, ...) and
// Meta's numeric code and subcode, numbers only, never Meta's message text. Callers log lead ids, form ids and outcomes
// only, never a lead's fields.
//
// UNVERIFIED: written from Meta's documented Graph API as known, without calling Meta. Every path and field name is in
// META below; the report lists each one the first nonprod test must check.
// SERVER ONLY: never import this file from a page or a client component.
import { createHmac } from 'node:crypto'

/** Every Graph path, field and parameter this client uses. */
export const META = {
  /** The Graph API version. The same value as src/lib/ads/spend.ts GRAPH_VERSION (Hub Analytics, confirmed Dec 3 2026). */
  version: 'v25.0',
  base: 'https://graph.facebook.com',
  timeoutMs: 15_000,
  pageSize: 100,
  /** a form's lead list stops here (100 x 100 leads) */
  maxPages: 100,
  /** GET /{page id}?fields=name,access_token with the system user token: the Page's name and a Page access token. */
  pagePath: (pageId: string) => `/${enc(pageId)}`,
  pageFields: ['name', 'access_token'],
  /** GET and POST /{page id}/subscribed_apps (Page token). POST takes subscribed_fields=leadgen. */
  subscribedAppsPath: (pageId: string) => `/${enc(pageId)}/subscribed_apps`,
  subscribedFieldsParam: 'subscribed_fields',
  leadgenField: 'leadgen',
  /** GET /{page id}/leadgen_forms (Page token). */
  pageFormsPath: (pageId: string) => `/${enc(pageId)}/leadgen_forms`,
  pageFormFields: ['id', 'name', 'status'],
  /** GET /{leadgen id} (Page token). */
  leadPath: (leadId: string) => `/${enc(leadId)}`,
  leadFields: ['id', 'created_time', 'field_data', 'ad_id', 'ad_name', 'adset_id', 'adset_name', 'campaign_id', 'campaign_name',
    'form_id', 'platform', 'is_organic', 'custom_disclaimer_responses'],
  /** GET /{form id} (Page token). */
  formPath: (formId: string) => `/${enc(formId)}`,
  formFields: ['id', 'name', 'status', 'questions', 'legal_content', 'privacy_policy_url'],
  /** GET /{form id}/leads (Page token), filtered by time_created GREATER_THAN a unix time, paged by cursors.after. */
  formLeadsPath: (formId: string) => `/${enc(formId)}/leads`,
  filterField: 'time_created',
  filterOperator: 'GREATER_THAN',
  keys: {
    data: 'data', paging: 'paging', cursors: 'cursors', after: 'after', next: 'next',
    error: 'error', code: 'code', subcode: 'error_subcode',
    accessToken: 'access_token', name: 'name', success: 'success', subscribedFields: 'subscribed_fields',
  },
  /** lead fields */
  lead: { fieldData: 'field_data', fieldName: 'name', fieldValues: 'values', disclaimer: 'custom_disclaimer_responses', checkboxKey: 'checkbox_key', isChecked: 'is_checked' },
  /** form fields: legal_content.custom_disclaimer { title, body { text }, checkboxes [{ key, text }] } */
  form: { questions: 'questions', qKey: 'key', qLabel: 'label', qType: 'type', legal: 'legal_content', disclaimer: 'custom_disclaimer',
    title: 'title', body: 'body', text: 'text', checkboxes: 'checkboxes', cbKey: 'key', cbText: 'text', id: 'id' },
} as const

const enc = (s: string) => encodeURIComponent(String(s).trim())

export class MetaError extends Error {
  /** code: our error name (META_HTTP_400). metaCode, metaSubcode: Meta's own numbers from the error body, numbers only. */
  constructor(public readonly code: string, public readonly metaCode: number | null = null, public readonly metaSubcode: number | null = null) {
    super(code); this.name = 'MetaError'
  }
}

/** Pure: the error as one line for a screen or a log: the name and Meta's numbers, never a message or a token. */
export function metaErrorName(e: unknown): string {
  if (!(e instanceof MetaError)) return 'META_ERROR'
  const n = [e.metaCode !== null ? `code ${e.metaCode}` : '', e.metaSubcode !== null ? `subcode ${e.metaSubcode}` : ''].filter(Boolean).join(', ')
  return n ? `${e.code} (Meta ${n})` : e.code
}

type FetchLike = typeof fetch

/** The four env names this client reads, each read explicitly at call time (values are never logged or returned). */
const ENV = {
  META_SYSTEM_USER_TOKEN: () => process.env.META_SYSTEM_USER_TOKEN,
  META_PAGE_ID: () => process.env.META_PAGE_ID,
  META_APP_SECRET: () => process.env.META_APP_SECRET,
  META_APP_ID: () => process.env.META_APP_ID,
}
const env = (k: keyof typeof ENV) => String(ENV[k]() ?? '').trim()

/** True when the token and the Page id are set (names only; values are never read out). */
export function configured(): boolean {
  return !!(env('META_SYSTEM_USER_TOKEN') && env('META_PAGE_ID'))
}

/**
 * appsecret_proof: HMAC SHA-256 of the token with the app secret, hex. Sent with every call when META_APP_SECRET is set
 * (Meta accepts it always and requires it when the app turns on "Require App Secret").
 */
function proofOf(token: string): string | null {
  const secret = env('META_APP_SECRET')
  return secret ? createHmac('sha256', secret).update(token).digest('hex') : null
}

async function metaCodes(res: Response): Promise<[number | null, number | null]> {
  const body = await res.json().catch(() => null) as Record<string, any> | null
  const e = body?.[META.keys.error] ?? {}
  const c = Number(e?.[META.keys.code]), s = Number(e?.[META.keys.subcode])
  return [Number.isInteger(c) ? c : null, Number.isInteger(s) ? s : null]
}

/** One call. The token goes as the access_token parameter (with appsecret_proof); the URL is never logged or returned. */
async function call(method: 'GET' | 'POST', path: string, token: string, params: Record<string, string>, f: FetchLike): Promise<Record<string, any>> {
  const q = new URLSearchParams(params)
  q.set(META.keys.accessToken, token)
  const proof = proofOf(token)
  if (proof) q.set('appsecret_proof', proof)
  const url = `${META.base}/${META.version}${path}`
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), META.timeoutMs)
  let res: Response
  try {
    res = method === 'GET'
      ? await f(`${url}?${q.toString()}`, { signal: ctl.signal, cache: 'no-store' })
      : await f(url, { method: 'POST', body: q, headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, signal: ctl.signal, cache: 'no-store' })
  } catch (e) {
    throw new MetaError((e as Error)?.name === 'AbortError' ? 'META_TIMEOUT' : 'META_NETWORK')
  } finally { clearTimeout(timer) }
  if (!res.ok) { const [c, s] = await metaCodes(res); throw new MetaError(`META_HTTP_${res.status}`, c, s) }
  return (await res.json().catch(() => ({}))) as Record<string, any>
}

// ─── Tokens ──────────────────────────────────────────────────────────────────────────────────────────────────────

let pageCache: { token: string; name: string | null; until: number } | null = null
const PAGE_TOKEN_MS = 10 * 60_000

/** The Page's name and a Page access token, read with the system user token; kept in memory for 10 minutes. */
async function page(f: FetchLike, force = false): Promise<{ token: string; name: string | null }> {
  if (!force && pageCache && Date.now() < pageCache.until) return pageCache
  const sys = env('META_SYSTEM_USER_TOKEN'), pageId = env('META_PAGE_ID')
  if (!sys || !pageId) throw new MetaError('META_NOT_CONFIGURED')
  const b = await call('GET', META.pagePath(pageId), sys, { fields: META.pageFields.join(',') }, f)
  const t = b[META.keys.accessToken]
  if (typeof t !== 'string' || !t) throw new MetaError('META_PAGE_TOKEN_MISSING')
  pageCache = { token: t, name: typeof b[META.keys.name] === 'string' ? b[META.keys.name] : null, until: Date.now() + PAGE_TOKEN_MS }
  return pageCache
}

/** For tests: forget the cached Page token. */
export function resetPageCache(): void { pageCache = null }

// ─── Parsing (pure) ──────────────────────────────────────────────────────────────────────────────────────────────

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v.trim() : typeof v === 'number' ? String(v) : null)

/** Pure: Meta's time (2026-12-04T15:00:00+0000) as ISO 8601, or null. */
export function metaTime(v: unknown): string | null {
  const s = String(v ?? '').trim().replace(/([+-]\d{2})(\d{2})$/, '$1:$2')
  const t = Date.parse(s)
  return s && Number.isFinite(t) ? new Date(t).toISOString() : null
}

export interface GraphLead {
  id: string
  created_time: string | null
  /** question key -> the answer (several values joined with ", ") */
  answers: Record<string, string>
  ad_id: string | null; ad_name: string | null; adset_id: string | null; adset_name: string | null
  campaign_id: string | null; campaign_name: string | null
  form_id: string | null
  platform: string | null
  is_organic: boolean | null
  checkboxes: Array<{ key: string; checked: boolean }>
}

/** Pure: one lead as the Graph API answers it. */
export function parseLead(b: Record<string, any>): GraphLead {
  const L = META.lead
  const answers: Record<string, string> = {}
  for (const fd of Array.isArray(b?.[L.fieldData]) ? b[L.fieldData] : []) {
    const k = str(fd?.[L.fieldName])
    const vals = (Array.isArray(fd?.[L.fieldValues]) ? fd[L.fieldValues] : []).map((x: unknown) => str(x)).filter(Boolean) as string[]
    if (k && vals.length) answers[k] = vals.join(', ')
  }
  const checks = (Array.isArray(b?.[L.disclaimer]) ? b[L.disclaimer] : []).map((r: any) => ({
    key: str(r?.[L.checkboxKey]) ?? '', checked: r?.[L.isChecked] === true || r?.[L.isChecked] === '1' || r?.[L.isChecked] === 'true' || r?.[L.isChecked] === 1,
  })).filter((r: { key: string }) => r.key)
  const io = b?.is_organic
  return {
    id: str(b?.id) ?? '', created_time: metaTime(b?.created_time), answers,
    ad_id: str(b?.ad_id), ad_name: str(b?.ad_name), adset_id: str(b?.adset_id), adset_name: str(b?.adset_name),
    campaign_id: str(b?.campaign_id), campaign_name: str(b?.campaign_name), form_id: str(b?.form_id), platform: str(b?.platform),
    is_organic: io === true || io === 'true' || io === 1 ? true : io === false || io === 'false' || io === 0 ? false : null,
    checkboxes: checks,
  }
}

export interface GraphForm {
  id: string
  name: string | null
  questions: Array<{ key: string; label: string | null; type: string | null }>
  /** the custom disclaimer as shown: its title and body text, or null when the form shows none */
  notice: { id: string | null; text: string } | null
  /** the custom disclaimer's checkboxes with their exact text */
  checkboxes: Array<{ key: string; text: string }>
}

/** Pure: one form as the Graph API answers it. */
export function parseForm(b: Record<string, any>): GraphForm {
  const F = META.form
  const qs = (Array.isArray(b?.[F.questions]) ? b[F.questions] : [])
    .map((q: any) => ({ key: str(q?.[F.qKey]) ?? '', label: str(q?.[F.qLabel]), type: str(q?.[F.qType]) })).filter((q: { key: string }) => q.key)
  const legal = b?.[F.legal] ?? null
  const d = legal?.[F.disclaimer] ?? null
  const text = [str(d?.[F.title]), str(d?.[F.body]?.[F.text])].filter(Boolean).join('\n')
  const boxes = (Array.isArray(d?.[F.checkboxes]) ? d[F.checkboxes] : [])
    .map((c: any) => ({ key: str(c?.[F.cbKey]) ?? '', text: str(c?.[F.cbText]) ?? '' })).filter((c: { key: string; text: string }) => c.key && c.text)
  return { id: str(b?.id) ?? '', name: str(b?.name), questions: qs, notice: text ? { id: str(legal?.[F.id]), text } : null, checkboxes: boxes }
}

// ─── The calls ───────────────────────────────────────────────────────────────────────────────────────────────────

/** One lead by its leadgen id. */
export async function readLead(leadId: string, f: FetchLike = fetch): Promise<GraphLead> {
  const p = await page(f)
  return parseLead(await call('GET', META.leadPath(leadId), p.token, { fields: META.leadFields.join(',') }, f))
}

/** One form: its name, questions, notice and checkboxes. */
export async function readForm(formId: string, f: FetchLike = fetch): Promise<GraphForm> {
  const p = await page(f)
  return parseForm(await call('GET', META.formPath(formId), p.token, { fields: META.formFields.join(',') }, f))
}

/** Every lead of a form created after `since` (all pages, up to META.maxPages). */
export async function listFormLeads(formId: string, since: Date, f: FetchLike = fetch): Promise<GraphLead[]> {
  const p = await page(f)
  const filtering = JSON.stringify([{ field: META.filterField, operator: META.filterOperator, value: Math.floor(since.getTime() / 1000) }])
  const out: GraphLead[] = []
  let after = ''
  for (let i = 0; i < META.maxPages; i++) {
    const b = await call('GET', META.formLeadsPath(formId), p.token,
      { fields: META.leadFields.join(','), filtering, limit: String(META.pageSize), ...(after ? { after } : {}) }, f)
    for (const r of Array.isArray(b[META.keys.data]) ? b[META.keys.data] : []) out.push(parseLead(r))
    after = str(b?.[META.keys.paging]?.[META.keys.cursors]?.[META.keys.after]) ?? ''
    if (!after || !b?.[META.keys.paging]?.[META.keys.next]) break
  }
  return out
}

/** The Page's forms: id, name and status. */
export async function listForms(f: FetchLike = fetch): Promise<Array<{ id: string; name: string | null; status: string | null }>> {
  const p = await page(f)
  const out: Array<{ id: string; name: string | null; status: string | null }> = []
  let after = ''
  for (let i = 0; i < 20; i++) {
    const b = await call('GET', META.pageFormsPath(env('META_PAGE_ID')), p.token,
      { fields: META.pageFormFields.join(','), limit: String(META.pageSize), ...(after ? { after } : {}) }, f)
    for (const r of Array.isArray(b[META.keys.data]) ? b[META.keys.data] : []) if (str(r?.id)) out.push({ id: str(r.id)!, name: str(r?.name), status: str(r?.status) })
    after = str(b?.[META.keys.paging]?.[META.keys.cursors]?.[META.keys.after]) ?? ''
    if (!after || !b?.[META.keys.paging]?.[META.keys.next]) break
  }
  return out
}

export interface Subscription {
  /** this app (META_APP_ID) is subscribed with the leadgen field */
  leadgen: boolean
  /** this app is in the Page's subscribed apps at all */
  app_listed: boolean
  /** the fields this app is subscribed to */
  fields: string[]
  /** how many apps the Page has subscribed */
  apps: number
}

/** Pure: this app's subscription from GET /{page}/subscribed_apps. Without META_APP_ID, any app with leadgen counts. */
export function subscriptionOf(b: Record<string, any>, appId: string): Subscription {
  const apps = (Array.isArray(b?.[META.keys.data]) ? b[META.keys.data] : []) as any[]
  const mine = appId ? apps.find((a) => String(a?.id ?? '') === appId) : apps.find((a) => (a?.[META.keys.subscribedFields] ?? []).includes(META.leadgenField))
  const fields = (Array.isArray(mine?.[META.keys.subscribedFields]) ? mine[META.keys.subscribedFields] : []).map(String)
  return { leadgen: fields.includes(META.leadgenField), app_listed: !!mine, fields, apps: apps.length }
}

/** The Page's subscription for this app. */
export async function readSubscription(f: FetchLike = fetch): Promise<Subscription> {
  const p = await page(f)
  return subscriptionOf(await call('GET', META.subscribedAppsPath(env('META_PAGE_ID')), p.token, {}, f), env('META_APP_ID'))
}

/** Subscribes this app to the Page with subscribed_fields=leadgen. Answers Meta's success flag only. */
export async function subscribeLeadgen(f: FetchLike = fetch): Promise<{ success: boolean }> {
  const p = await page(f)
  const b = await call('POST', META.subscribedAppsPath(env('META_PAGE_ID')), p.token, { [META.subscribedFieldsParam]: META.leadgenField }, f)
  return { success: b?.[META.keys.success] === true }
}

export interface MetaConnectionTest {
  token: 'accepted' | string
  page: { name: string | null } | { error: string }
  subscription: Subscription | { error: string }
  forms: Array<{ id: string; name: string | null; status: string | null }> | { error: string }
}

/**
 * The connection test: token accepted or the error, the Page's name, this app's leadgen subscription, and the Page's
 * forms with their ids and names. No personal data, no token.
 */
export async function connectionTest(f: FetchLike = fetch): Promise<MetaConnectionTest> {
  const out: MetaConnectionTest = { token: 'accepted', page: { error: 'not_run' }, subscription: { error: 'not_run' }, forms: { error: 'not_run' } }
  try { out.page = { name: (await page(f, true)).name } } catch (e) { out.token = metaErrorName(e); out.page = { error: metaErrorName(e) }; return out }
  try { out.subscription = await readSubscription(f) } catch (e) { out.subscription = { error: metaErrorName(e) } }
  try { out.forms = await listForms(f) } catch (e) { out.forms = { error: metaErrorName(e) } }
  return out
}
