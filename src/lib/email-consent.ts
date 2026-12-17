// src/lib/email-consent.ts
// Server only. Whether staff may send ONE email to a contact from Compose Email (inbox 025).
// Decided from the consent ledger, never from contacts.email_consent (the two disagree for 209 contacts).
// Reuses the ledger's own functions: consent_state, hub_contact_has_real_dnc (hub_226 merge-flag rule),
// hub_contact_is_blocked_test_record. gate_check is not called: it also applies quiet hours, the frequency cap and the
// engine flag, and writes send_log, which are campaign rules.
//   refused: no address, test record, do not contact (flag or list), marketing_revoked, an active email suppression
//   allowed: marketing_granted, and no_marketing_consent (never chose), per Shane's ruling of Dec 16 2026, for a US contact
//   a contact outside the US (src/lib/marketing/contact-country.ts) must have opted in: refused when they never chose, and
//   refused when their only grant is an opt_out_default one (Shane, Dec 17 2026, inbox 031; CASL and GDPR)
import type { SupabaseClient } from '@supabase/supabase-js'
import { classifyCountry, usesOptOutRule, COUNTRY_COLUMNS, type CountryInput } from './marketing/contact-country'

export interface ComposeDecision { allowed: boolean; reason: string; message: string }

const VALID = /^[^@\s:]+@[^@\s]+\.[a-z]{2,}$/

const refuse = (reason: string, message: string): ComposeDecision => ({ allowed: false, reason, message })

export async function composeEmailDecision(db: SupabaseClient, orgId: string, contactId: string, email: string | null): Promise<ComposeDecision> {
  const addr = String(email ?? '').trim().toLowerCase()
  if (!addr || !VALID.test(addr)) return refuse('no_valid_email', 'This contact has no valid email address. The email was not sent.')

  const [test, dnc, state] = await Promise.all([
    db.rpc('hub_contact_is_blocked_test_record', { p_contact: contactId }),
    db.rpc('hub_contact_has_real_dnc', { p_contact: contactId }),
    db.rpc('consent_state', { p_contact: contactId, p_channel: 'email', p_kind: 'marketing' }),
  ])
  // fail closed: a ledger read that errors never allows a send
  if (test.error || dnc.error || state.error) return refuse('ledger_unreadable', 'The consent record could not be read. The email was not sent. Try again.')

  if (test.data === true) return refuse('test_record', 'This is a test record and is not marketable. The email was not sent.')
  if (dnc.data === true) return refuse('do_not_contact', 'This contact is on the do not contact list. The email was not sent.')
  const reason = String((state.data as any)?.reason ?? '')
  if (reason === 'marketing_revoked') return refuse('marketing_revoked', 'This contact opted out of email. The email was not sent.')
  // consent_state answers marketing_granted, marketing_revoked or no_marketing_consent for this kind; the first two are handled, the third is allowed
  // for a US contact. Outside the US only an express opt-in counts (inbox 031).
  const { data: loc, error: locErr } = await db.from('contacts').select(COUNTRY_COLUMNS).eq('id', contactId).maybeSingle()
  if (locErr) return refuse('ledger_unreadable', 'The consent record could not be read. The email was not sent. Try again.')
  if (!usesOptOutRule(classifyCountry({ ...(loc as CountryInput | null), email: addr }))) {
    let optedIn = reason === 'marketing_granted'
    if (optedIn) {
      const eventId = (state.data as any)?.event_id
      const { data: ev, error: evErr } = await db.from('consent_events').select('basis').eq('id', eventId).maybeSingle()
      if (evErr) return refuse('ledger_unreadable', 'The consent record could not be read. The email was not sent. Try again.')
      optedIn = String((ev as any)?.basis ?? '') !== 'opt_out_default'
    }
    if (!optedIn) return refuse('non_us_no_opt_in', 'This contact is outside the US and has not opted in to email. The email was not sent.')
  }

  const [{ data: onList, error: lErr }, { data: sup, error: uErr }] = await Promise.all([
    db.from('do_not_contact_list').select('id').eq('org_id', orgId).ilike('email', addr).limit(1),
    db.from('suppressions').select('id').eq('org_id', orgId).eq('channel', 'email').eq('address', addr).is('lifted_at', null).limit(1),
  ])
  if (lErr || uErr) return refuse('ledger_unreadable', 'The consent record could not be read. The email was not sent. Try again.')
  if ((onList ?? []).length) return refuse('do_not_contact', 'This contact is on the do not contact list. The email was not sent.')
  if ((sup ?? []).length) return refuse('suppressed', 'This address is suppressed (unsubscribed, bounced or a complaint). The email was not sent.')

  return { allowed: true, reason, message: '' }
}
