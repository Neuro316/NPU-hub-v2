// src/lib/resources/saved-emails.ts
// Saved emails for Send resources (inbox 019, Running List q61): a named subject and body, the link resource that
// {link} stands for, and any other resources to tick. Stored in org_settings key hub_saved_emails (no migration):
// { items: SavedEmail[] }. Superadmins add, edit and retire them on the Resources page; retiring keeps the row.
// Server only for the database calls; cleanSavedEmail and activeOnly are pure.
import type { SupabaseClient } from '@supabase/supabase-js'
import { isUuid } from '@/lib/resources/common'

export const SAVED_EMAILS_KEY = 'hub_saved_emails'
export const MAX_SAVED = 50

export interface SavedEmail {
  id: string
  name: string
  subject: string
  body: string
  /** The link resource {link} stands for; null when the email has no {link}. */
  link_resource_id: string | null
  /** Other resources (files or links) ticked when this email is chosen. */
  resource_ids: string[]
  archived_at: string | null
}

export type SavedEmailInput = Partial<Omit<SavedEmail, 'id' | 'archived_at'>>

/** A saved email from untrusted input, or the reason it is not valid. */
export function cleanSavedEmail(i: SavedEmailInput): { ok: true; value: Omit<SavedEmail, 'id' | 'archived_at'> } | { ok: false; error: string } {
  const name = typeof i.name === 'string' ? i.name.trim() : ''
  const subject = typeof i.subject === 'string' ? i.subject.replace(/[\r\n]+/g, ' ').trim() : ''
  const body = typeof i.body === 'string' ? i.body.replace(/\r\n/g, '\n').trim() : ''
  if (!name || name.length > 120) return { ok: false, error: 'The name must be 1 to 120 characters.' }
  if (!subject || subject.length > 250) return { ok: false, error: 'The subject must be 1 to 250 characters.' }
  if (!body || body.length > 5000) return { ok: false, error: 'The body must be 1 to 5,000 characters.' }
  const link = i.link_resource_id ?? null
  if (link !== null && !isUuid(link)) return { ok: false, error: 'The link is not valid.' }
  const ids = Array.isArray(i.resource_ids) ? i.resource_ids : []
  if (ids.length > 20 || !ids.every(isUuid)) return { ok: false, error: 'The resource list is not valid.' }
  if (body.includes('{link}') && !link) return { ok: false, error: 'The body has {link}, so choose the link it stands for.' }
  const rest = Array.from(new Set(ids.filter(x => x !== link)))
  return { ok: true, value: { name, subject, body, link_resource_id: link, resource_ids: rest } }
}

export const activeOnly = (items: SavedEmail[]) => items.filter(s => !s.archived_at)

/** Every stored saved email, in order; a malformed row is skipped. */
export async function readSavedEmails(db: SupabaseClient, orgId: string): Promise<SavedEmail[]> {
  const { data, error } = await db.from('org_settings').select('setting_value').eq('org_id', orgId).eq('setting_key', SAVED_EMAILS_KEY).maybeSingle()
  if (error) throw new Error('saved emails could not be read')
  const items = (data as any)?.setting_value?.items
  if (!Array.isArray(items)) return []
  return items.filter((s: any) => s && isUuid(s.id) && typeof s.name === 'string' && typeof s.subject === 'string' && typeof s.body === 'string')
    .map((s: any) => ({
      id: s.id, name: s.name, subject: s.subject, body: s.body,
      link_resource_id: isUuid(s.link_resource_id) ? s.link_resource_id : null,
      resource_ids: Array.isArray(s.resource_ids) ? s.resource_ids.filter(isUuid) : [],
      archived_at: typeof s.archived_at === 'string' ? s.archived_at : null,
    }))
}

export async function writeSavedEmails(db: SupabaseClient, orgId: string, items: SavedEmail[]): Promise<boolean> {
  const { error } = await db.from('org_settings').upsert(
    { org_id: orgId, setting_key: SAVED_EMAILS_KEY, setting_value: { items } }, { onConflict: 'org_id,setting_key' })
  if (error) console.error(`[saved-emails] write failed: ${error.code ?? 'unknown'}`)
  return !error
}
