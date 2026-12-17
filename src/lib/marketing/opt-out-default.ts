// src/lib/marketing/opt-out-default.ts
// Server only. Shane's ruling, Dec 16 2026 9:47 AM CST (inbox 025): "anyone that comes into the hub moving forward or
// is from klayvio has consent to send emails to unless they specifically chose not to be contacted". Email only: SMS
// stays opt-in (Cameron, Dec 4 2026).
//
// So every intake path records ONE email marketing grant on the opt-out basis through public.record_consent (the single
// write door) for a contact it creates, unless the source says the person opted out. An explicit opt-out always wins:
//   - the source says so (opts.optedOut), or
//   - the ledger already holds a record for this contact's email (a grant is not doubled, a revoke is never overridden), or
//   - the contact is do-not-contact (hub_contact_has_real_dnc, the hub_226 merge-flag rule).
// A later explicit grant or revoke is a newer ledger row and wins in consent_state. Never throws, never fails the caller.
//
// Inbox 031 (Shane, Dec 17): the grant is for US contacts only (src/lib/marketing/contact-country.ts). A non-US contact
// gets no grant and must opt in.
//
// Needs hub_266 (consent_events.basis accepts 'opt_out_default'). Until it is applied record_consent refuses the row,
// the error is logged, and nothing else changes.
import type { SupabaseClient } from '@supabase/supabase-js'
import { classifyCountry, usesOptOutRule, COUNTRY_COLUMNS, type CountryInput } from './contact-country'

export const OPT_OUT_BASIS = 'opt_out_default'
export const OPT_OUT_RULING = 'Shane Granau, Dec 16 2026 9:47 AM CST (hub-campaigns inbox 025)'
export const OPT_OUT_TEXT =
  'Email allowed unless the person opts out. Ruling: anyone who comes into the Hub, or is from Klaviyo, may be emailed ' +
  'unless they specifically chose not to be contacted.'

export type OptOutDefaultResult = 'recorded' | 'has_record' | 'opted_out' | 'no_email' | 'non_us' | 'failed'

export async function recordOptOutDefaultEmail(
  db: SupabaseClient, contactId: string, source: string, opts: { optedOut?: boolean } = {},
): Promise<OptOutDefaultResult> {
  try {
    if (opts.optedOut) return 'opted_out'
    const { data: c } = await db.from('contacts').select(COUNTRY_COLUMNS).eq('id', contactId).maybeSingle()
    if (!String((c as any)?.email ?? '').trim()) return 'no_email'
    // inbox 031: the opt-out rule is for US contacts. A contact outside the US gets no grant and stays no_marketing_consent
    // until they opt in (express_consent, recorded by the form or the card, never by this function).
    if (!usesOptOutRule(classifyCountry(c as CountryInput))) return 'non_us'
    const { data: st, error: sErr } = await db.rpc('consent_state', { p_contact: contactId, p_channel: 'email', p_kind: 'marketing' })
    if (sErr) { console.error(`[opt-out-default] state failed: ${sErr.code ?? 'unknown'}`); return 'failed' }
    if ((st as any)?.reason !== 'no_marketing_consent') return 'has_record'
    const { data: dnc } = await db.rpc('hub_contact_has_real_dnc', { p_contact: contactId })
    if (dnc === true) return 'opted_out'
    const { error } = await db.rpc('record_consent', {
      p_contact: contactId, p_channel: 'email', p_kind: 'marketing', p_action: 'granted', p_basis: OPT_OUT_BASIS,
      p_source: source, p_text_shown: OPT_OUT_TEXT,
      p_evidence: { ruling: OPT_OUT_RULING, method: 'opt_out_default' },
    })
    if (error) { console.error(`[opt-out-default] record failed: ${error.code ?? 'unknown'}`); return 'failed' }
    return 'recorded'
  } catch (e: any) {
    console.error(`[opt-out-default] ${String(e?.message ?? 'error').slice(0, 60)}`)
    return 'failed'
  }
}

/** A source that says the person opted out: record that as the ledger's own revoke so Compose Email refuses them. */
export async function recordSourceEmailOptOut(db: SupabaseClient, contactId: string, source: string, evidence: Record<string, unknown> = {}): Promise<boolean> {
  try {
    const { data: st } = await db.rpc('consent_state', { p_contact: contactId, p_channel: 'email', p_kind: 'marketing' })
    if ((st as any)?.reason === 'marketing_revoked') return true
    const { error } = await db.rpc('record_consent', {
      p_contact: contactId, p_channel: 'email', p_kind: 'marketing', p_action: 'revoked', p_basis: 'unsubscribe',
      p_source: source, p_text_shown: null, p_evidence: { ...evidence, method: 'source_opt_out' },
    })
    if (error) { console.error(`[opt-out-default] source opt-out failed: ${error.code ?? 'unknown'}`); return false }
    return true
  } catch { return false }
}
