// Which campaign a stored row counts for (hub-analytics inbox 018, 019; Cameron, Dec 19: nothing from one workshop is
// ever filed under another). PURE: the scorecard, the derivation and the harness read these.
//   a registration record  its metadata.campaign; a record with none was written before campaigns and is Dec 15's
//   attended               never counts for a campaign when its meeting is another campaign's
//   booked, held, enrolled the campaign of the person's latest registration at or before the event
import { FIRST_CAMPAIGN_KEY, UNASSIGNED_KEY } from '@/lib/campaigns/active'

export interface Row { contact_id: string; event?: string | null; at: string; external_id?: string | null; metadata?: unknown }

export function campaignOfRecord(metadata: unknown): string {
  const c = metadata && typeof metadata === 'object' ? (metadata as Record<string, unknown>).campaign : null
  return typeof c === 'string' && c ? c : FIRST_CAMPAIGN_KEY
}

/** Every registration of each person, unassigned ones and assigned duplicates left out (neither names a campaign). */
export function registrationsByContact(rows: readonly Row[]): Map<string, { at: number; campaign: string }[]> {
  const m = new Map<string, { at: number; campaign: string }[]>()
  for (const r of rows) {
    if ((r.event ?? 'lead') !== 'lead') continue
    const campaign = campaignOfRecord(r.metadata), at = Date.parse(r.at)
    if (campaign === UNASSIGNED_KEY || campaign === 'assigned_duplicate' || !Number.isFinite(at)) continue
    m.set(r.contact_id, [...(m.get(r.contact_id) ?? []), { at, campaign }])
  }
  return m
}

/** The campaign of the latest registration at or before this time; null when none came before it. */
export function ownerAt(regs: readonly { at: number; campaign: string }[] | undefined, at: string | null | undefined): string | null {
  const t = Date.parse(String(at ?? ''))
  let best: { at: number; campaign: string } | null = null
  for (const r of regs ?? []) if (r.at <= t && (!best || r.at > best.at)) best = r
  return best?.campaign ?? null
}

/**
 * The events that count for campaign `key`. otherMeetings: the Zoom meeting ids of the other campaigns. With one
 * campaign and records written before campaigns, nothing is removed, so Dec 15's numbers are what they were.
 */
export function eventsForCampaign<T extends Row>(events: readonly T[], key: string, otherMeetings: readonly string[] = []): T[] {
  const regs = registrationsByContact(events)
  const theirs = new Set(otherMeetings.filter(Boolean).map((m) => `zoom:${m}`))
  return events.filter((e) => {
    if (e.event === 'lead') return campaignOfRecord(e.metadata) === key
    if (e.event === 'attended') return !theirs.has(String(e.external_id ?? ''))
    const owner = ownerAt(regs.get(e.contact_id), e.at)
    return owner === null || owner === key
  })
}
