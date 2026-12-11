// src/lib/campaigns/broadcasts/supabase-store.ts
// The broadcast store on the database, through a service-role client (createAdminSupabase in the routes).
// gate and claim call public.gate_check and public.claim_send with the arguments src/lib/marketing/engine.ts uses;
// the only differences are the source (the broadcast's backing campaign and its one step) and the dedupe key.
// Never logs an address or a body.
import type { SupabaseClient } from '@supabase/supabase-js'
import { getFlags } from '@/lib/marketing/flags'
import { getSendPolicy } from '@/lib/marketing/policy'
import { discoveryBookingUrl } from '@/lib/marketing/checkout-link'
import type {
  Broadcast, BroadcastStatus, BroadcastStore, ClaimArgs, Gate, LinkedSend, Phase, SendRow, StepCopy, TallyRow,
} from './types'

const PAGE = 1000
const IN_CHUNK = 200
const STEP_REF = /^sequence_steps:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i

const fail = (what: string, e: { code?: string } | null) => new Error(`${what}: ${e?.code ?? 'unknown'}`)
const chunks = <T,>(xs: T[], n: number): T[][] => { const out: T[][] = []; for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n)); return out }
const likeExact = (s: string) => s.replace(/[\\%_,()]/g, (c) => '\\' + c)

/** body_ref holds 'sequence_steps:<id>': the backing campaign's one step, where the subject and body live. */
export const stepRef = (stepId: string) => `sequence_steps:${stepId}`
export const stepIdFromRef = (ref: string | null | undefined): string | null => STEP_REF.exec(String(ref ?? ''))?.[1] ?? null

export function supabaseBroadcastStore(db: SupabaseClient): BroadcastStore {
  return {
    async getBroadcast(id) {
      const { data, error } = await db.from('hub_broadcasts').select('*').eq('id', id).maybeSingle()
      if (error) throw fail('broadcast read', error)
      return (data as Broadcast) ?? null
    },
    async listBroadcastIds(status: BroadcastStatus) {
      const { data, error } = await db.from('hub_broadcasts').select('id').eq('status', status).order('created_at')
      if (error) throw fail('broadcast list', error)
      return (data ?? []).map((r: any) => r.id as string)
    },
    async patchBroadcast(id, patch, fromStatus) {
      const { data, error } = await db.from('hub_broadcasts').update({ ...patch, updated_at: new Date().toISOString() })
        .eq('id', id).in('status', fromStatus).select('id')
      if (error) throw fail('broadcast update', error)
      return (data?.length ?? 0) === 1
    },
    // the same function and arguments src/lib/marketing/engine.ts uses for {{discovery_booking_url}}
    async bookingUrl(orgId) { return discoveryBookingUrl(db, orgId) },
    async getStep(b): Promise<StepCopy | null> {
      const id = stepIdFromRef(b.body_ref)
      if (!id || !b.campaign_id) return null
      const { data, error } = await db.from('sequence_steps').select('id, subject, body, sequence_id, channel').eq('id', id).maybeSingle()
      if (error) throw fail('step read', error)
      if (!data || (data as any).channel !== 'email') return null
      const { data: seq, error: sErr } = await db.from('sequences').select('campaign_id').eq('id', (data as any).sequence_id).maybeSingle()
      if (sErr) throw fail('sequence read', sErr)
      // the step must belong to this broadcast's own backing campaign
      if (!seq || (seq as any).campaign_id !== b.campaign_id) return null
      return { id: (data as any).id, subject: (data as any).subject, body: (data as any).body }
    },

    async insertPending(broadcastId, orgId, contactIds) {
      let added = 0
      for (const part of chunks(contactIds, 500)) {
        const { data, error } = await db.from('hub_broadcast_sends')
          .upsert(part.map((contact_id) => ({ broadcast_id: broadcastId, org_id: orgId, contact_id, status: 'pending' })),
            { onConflict: 'broadcast_id,contact_id', ignoreDuplicates: true })
          .select('id')
        if (error) throw fail('audience insert', error)
        added += data?.length ?? 0
      }
      return added
    },
    async tally(broadcastId) {
      const groups = new Map<string, TallyRow>()
      for (let from = 0; ; from += PAGE) {
        const { data, error } = await db.from('hub_broadcast_sends').select('id, batch_number, status').eq('broadcast_id', broadcastId)
          .order('id').range(from, from + PAGE - 1)
        if (error) throw fail('tally read', error)
        for (const r of (data ?? []) as any[]) {
          const k = `${r.batch_number ?? 'null'}|${r.status}`
          const g = groups.get(k) ?? { batch_number: r.batch_number, status: r.status, n: 0 }
          g.n++
          groups.set(k, g)
        }
        if ((data?.length ?? 0) < PAGE) break
      }
      return Array.from(groups.values())
    },
    async releaseRows(broadcastId, batchNumber, limit) {
      if (limit <= 0) return 0
      const ids: string[] = []
      for (let from = 0; ids.length < limit; from += PAGE) {
        const { data, error } = await db.from('hub_broadcast_sends').select('id').eq('broadcast_id', broadcastId)
          .is('batch_number', null).eq('status', 'pending').order('contact_id').range(from, Math.min(from + PAGE, from + limit - ids.length) - 1)
        if (error) throw fail('release read', error)
        ids.push(...(data ?? []).map((r: any) => r.id as string))
        if ((data?.length ?? 0) < PAGE) break
      }
      const mine: string[] = []
      for (const part of chunks(ids.slice(0, limit), IN_CHUNK)) {
        const { data, error } = await db.from('hub_broadcast_sends').update({ batch_number: batchNumber, updated_at: new Date().toISOString() })
          .in('id', part).is('batch_number', null).eq('status', 'pending').select('id')
        if (error) throw fail('release', error)
        mine.push(...(data ?? []).map((r: any) => r.id as string))
      }
      if (batchNumber > 0) {
        // two releases at once could both stamp the same batch number: a batch is never larger than its limit
        const { count, error } = await db.from('hub_broadcast_sends').select('id', { count: 'exact', head: true })
          .eq('broadcast_id', broadcastId).eq('batch_number', batchNumber)
        if (error) throw fail('release count', error)
        if ((count ?? 0) > limit) {
          for (const part of chunks(mine, IN_CHUNK)) {
            await db.from('hub_broadcast_sends').update({ batch_number: null }).in('id', part).is('message_send_id', null).eq('status', 'pending')
          }
          return 0
        }
      }
      return mine.length
    },
    async dueRows(broadcastId, phase: Phase, now, limit) {
      let q = db.from('hub_broadcast_sends').select('id, broadcast_id, contact_id, message_send_id, status, batch_number, retry_at')
        .eq('broadcast_id', broadcastId).is('message_send_id', null)
      q = phase === 'dry'
        ? q.eq('batch_number', 0).eq('status', 'pending')
        : q.gte('batch_number', 1).or(`status.eq.pending,and(status.eq.deferred,retry_at.lte.${now.toISOString()})`)
      const { data, error } = await q.order('batch_number').order('contact_id').limit(limit)
      if (error) throw fail('due rows read', error)
      return (data ?? []) as SendRow[]
    },
    async updateRow(rowId, patch, onlyIfUnsent) {
      let q = db.from('hub_broadcast_sends').update({ ...patch, updated_at: new Date().toISOString() }).eq('id', rowId)
      if (onlyIfUnsent) q = q.is('message_send_id', null)
      const { data, error } = await q.select('id')
      if (error) throw fail('row update', error)
      return (data?.length ?? 0) === 1
    },
    async deferRow(rowId, sendId, retryAt) {
      const { data, error } = await db.from('hub_broadcast_sends')
        .update({ message_send_id: null, status: 'deferred', retry_at: retryAt, updated_at: new Date().toISOString() })
        .eq('id', rowId).eq('message_send_id', sendId).select('id')
      if (error) throw fail('row defer', error)
      return (data?.length ?? 0) === 1
    },
    async resetRows(broadcastId) {
      const { error } = await db.from('hub_broadcast_sends')
        .update({ status: 'pending', batch_number: null, message_send_id: null, retry_at: null, updated_at: new Date().toISOString() })
        .eq('broadcast_id', broadcastId)
      if (error) throw fail('rows reset', error)
    },
    async syncSendingRows(broadcastId) {
      const { data, error } = await db.from('hub_broadcast_sends').select('id, message_send_id').eq('broadcast_id', broadcastId)
        .eq('status', 'sending').not('message_send_id', 'is', null).limit(PAGE)
      if (error) throw fail('sending rows read', error)
      const rows = (data ?? []) as Array<{ id: string; message_send_id: string }>
      for (const part of chunks(rows, IN_CHUNK)) {
        const { data: ms, error: mErr } = await db.from('message_sends').select('id, status').in('id', part.map((r) => r.message_send_id))
        if (mErr) throw fail('sends read', mErr)
        const st = new Map((ms ?? []).map((m: any) => [m.id as string, m.status as string]))
        for (const r of part) {
          const s = st.get(r.message_send_id)
          if (s && s !== 'sending') await db.from('hub_broadcast_sends').update({ status: s, updated_at: new Date().toISOString() }).eq('id', r.id).eq('status', 'sending')
        }
      }
    },

    async gate({ contactId, campaignId, now }) {
      const { data, error } = await db.rpc('gate_check', { p_contact: contactId, p_channel: 'email', p_kind: 'marketing', p_campaign: campaignId, p_now: now.toISOString() })
      if (error || !data) throw new Error(`gate_check failed: ${error?.code ?? 'no result'}`)
      return data as Gate
    },
    async priorSends(contactId, dedupeKey) {
      const { data, error } = await db.from('message_sends').select('id, status, skip_reason, error_code').eq('contact_id', contactId).eq('dedupe_key', dedupeKey).in('status', ['failed', 'skipped'])
      if (error) throw fail('prior sends read', error)
      return (data ?? []) as any
    },
    async claim(a: ClaimArgs) {
      const { data, error } = await db.rpc('claim_send', {
        p_contact: a.contactId, p_channel: 'email', p_kind: 'marketing', p_dedupe_key: a.dedupeKey,
        p_source_kind: 'campaign', p_source_id: a.campaignId, p_step_id: a.stepId, p_mode: a.mode,
        p_to: a.to, p_subject: null, p_body: null, p_consent_event: a.consentEventId, p_snapshot: a.snapshot,
      })
      if (error) throw new Error(`claim_send failed: ${error.code ?? 'unknown'}`)
      return (data as string | null) ?? null
    },
    async claimedSend(contactId, dedupeKey) {
      const { data, error } = await db.from('message_sends').select('id, status').eq('contact_id', contactId).eq('dedupe_key', dedupeKey)
        .in('status', ['sending', 'sent', 'dry_run']).limit(1)
      if (error) throw fail('claimed send read', error)
      return (data?.[0] as any) ?? null
    },
    async storeRendered(sendId, subject, body) {
      const { data, error } = await db.from('message_sends').update({ subject, rendered_body: body }).eq('id', sendId).select('id')
      if (error || (data?.length ?? 0) !== 1) throw new Error(`store rendered message: ${error?.code ?? 'matched none'}`)
    },
    async markSend(sendId, patch, onlyIfStatus) {
      let q = db.from('message_sends').update(patch).eq('id', sendId)
      if (onlyIfStatus) q = q.eq('status', onlyIfStatus)
      const { error } = await q
      if (error) throw fail('send update', error)
    },

    async contact(contactId) {
      const { data, error } = await db.from('contacts').select('first_name, last_name, email, phone').eq('id', contactId).maybeSingle()
      if (error) throw fail('contact read', error)
      return (data as any) ?? null
    },
    async orgName(orgId) {
      const { data } = await db.from('organizations').select('name').eq('id', orgId).maybeSingle()
      return String((data as any)?.name ?? '')
    },
    flags: (orgId) => getFlags(db, orgId),
    policy: (orgId) => getSendPolicy(db, orgId),

    async linkedSends(broadcastId) {
      const ids: string[] = []
      for (let from = 0; ; from += PAGE) {
        const { data, error } = await db.from('hub_broadcast_sends').select('message_send_id').eq('broadcast_id', broadcastId)
          .not('message_send_id', 'is', null).order('id').range(from, from + PAGE - 1)
        if (error) throw fail('linked rows read', error)
        ids.push(...(data ?? []).map((r: any) => r.message_send_id as string))
        if ((data?.length ?? 0) < PAGE) break
      }
      const out: LinkedSend[] = []
      for (const part of chunks(ids, IN_CHUNK)) {
        const { data, error } = await db.from('message_sends')
          .select('id, contact_id, to_address, status, dry_run, sent_at, delivered_at, opened_at, clicked_at, complained_at').in('id', part)
        if (error) throw fail('linked sends read', error)
        out.push(...((data ?? []) as LinkedSend[]))
      }
      return out
    },
    async unsubscribedSendIds(sendIds) {
      const out = new Set<string>()
      for (const part of chunks(sendIds, IN_CHUNK)) {
        const { data, error } = await db.from('consent_events').select('evidence').eq('action', 'revoked').eq('channel', 'email')
          .in('evidence->>send_id', part)
        if (error) throw fail('unsubscribes read', error)
        for (const r of (data ?? []) as any[]) if (r?.evidence?.send_id) out.add(String(r.evidence.send_id))
      }
      return Array.from(out)
    },
    async repliedSendIds(orgId, sends) {
      const live = sends.filter((s) => s.sent_at && s.to_address)
      if (!live.length) return []
      const { data: conns, error } = await db.from('hub_mail_connections').select('id').eq('org_id', orgId)
      if (error) throw fail('mail connections read', error)
      if (!conns?.length) return []
      const since = live.map((s) => s.sent_at!).sort()[0]
      const lastReply = new Map<string, string>()
      for (const part of chunks(live, 50)) {
        const { data, error: mErr } = await db.from('hub_mail_messages').select('from_address, received_at')
          .in('connection_id', conns.map((c: any) => c.id)).gte('received_at', since)
          .or(part.map((s) => `from_address.ilike.${likeExact(String(s.to_address))}`).join(','))
        if (mErr) throw fail('replies read', mErr)
        for (const m of (data ?? []) as any[]) {
          const a = String(m.from_address ?? '').toLowerCase()
          const at = String(m.received_at ?? '')
          if (!lastReply.has(a) || at > lastReply.get(a)!) lastReply.set(a, at)
        }
      }
      return live.filter((s) => { const at = lastReply.get(String(s.to_address).toLowerCase()); return !!at && at >= s.sent_at! }).map((s) => s.id)
    },
    async gateDecisions(campaignId, since) {
      const latest = new Map<string, { contact_id: string; decision: string; reason: string }>()
      for (let from = 0; ; from += PAGE) {
        const { data, error } = await db.from('send_log').select('contact_id, decision, reason, created_at').eq('campaign_id', campaignId)
          .gte('created_at', since).order('created_at', { ascending: true }).range(from, from + PAGE - 1)
        if (error) throw fail('send_log read', error)
        for (const r of (data ?? []) as any[]) if (r.contact_id) latest.set(r.contact_id, { contact_id: r.contact_id, decision: r.decision, reason: r.reason })
        if ((data?.length ?? 0) < PAGE) break
      }
      return Array.from(latest.values())
    },
  }
}
