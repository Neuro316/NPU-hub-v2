// src/lib/email-sender.ts
// Server only. The org's email sender, one source of truth (inbox 024, 2026-12-16).
//
// WHO: org_settings key `email_sender` = { sending_email, sending_name, daily_limit, provider, warmup }, written by
// CRM Settings > Email through PUT /api/settings and read by the composer, /api/email/send, ai-draft, process-step and
// the daily rollup. The old org_email_config(s) tables never had sending_email/sending_name columns and hold no rows.
//
// HOW: the Gmail Apps Script already used for pipeline stage emails (org_settings `stage_email_script`: url + secret
// in Vault, enabled, sender_name). Mail leaves the Gmail account that script runs as; sending_email is the address the
// Hub shows as From and sets as Reply-To.
import type { SupabaseClient } from '@supabase/supabase-js'
import { readOrgSetting } from './org-vault'

export const EMAIL_SENDER_KEY = 'email_sender'

export interface OrgSender {
  sending_email: string
  sending_name: string
}

const EMAIL = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/

export function validSenderEmail(v: unknown): v is string {
  return typeof v === 'string' && EMAIL.test(v.trim())
}

/** The org's sender, or null when none is saved. */
export async function getOrgSender(db: SupabaseClient, orgId: string): Promise<OrgSender | null> {
  const s = await readOrgSetting<any>(db, orgId, EMAIL_SENDER_KEY).catch(() => null)
  if (!validSenderEmail(s?.sending_email)) return null
  return { sending_email: String(s.sending_email).trim(), sending_name: String(s.sending_name ?? '').trim() }
}

export interface SendInput {
  to: string
  subject: string
  body_html: string
  sender: OrgSender
}

export interface SendResult {
  success: boolean
  provider_message_id?: string
  error?: string
}

/** Sends through the org's stage-email Apps Script. Never throws. */
export async function sendViaStageScript(db: SupabaseClient, orgId: string, input: SendInput): Promise<SendResult> {
  const cfg = await readOrgSetting<any>(db, orgId, 'stage_email_script').catch(() => null)
  if (!cfg?.url || !(cfg.enabled === true || cfg.enabled === 'true')) {
    return { success: false, error: 'The Gmail sender is not set up for this org (stage email script).' }
  }
  try {
    const resp = await fetch(String(cfg.url), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'sendEmail',
        to: input.to,
        subject: input.subject,
        body_html: input.body_html,
        senderName: input.sender.sending_name || cfg.sender_name || 'Cameron Allen',
        reply_to: input.sender.sending_email,
        secret: cfg.secret,
      }),
    })
    const r = await resp.json().catch(() => ({ success: false, error: 'bad response' }))
    return { success: !!r.success, provider_message_id: r.provider_message_id, error: r.success ? undefined : (r.error || 'send failed') }
  } catch (e: any) {
    return { success: false, error: e?.message || String(e) }
  }
}
