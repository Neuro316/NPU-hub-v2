// src/lib/onboarding-pipeline.ts
// ═══════════════════════════════════════════════════════════════════════════
// Neuro Progeny — Unified Onboarding Pipeline
//
// Single source of truth for all client onboarding across:
//   - Paywall (Stripe webhook)
//   - Manual add-client (admin)
//   - xReg sync (cron)
//
// Sequence (in order):
//   1.  Normalize email
//   2.  Lookup or create contact in CRM
//   3.  Lookup or create profile (auth account)
//   4.  Link contact.mastermind_user_id → profile
//   5.  Create enrollment record (if track requires it)
//   6.  Assign cohort_members (if cohort provided)
//   7.  Auto-join cohort channels
//   8.  Flag an xReg/enrollment email mismatch for manual intervention
//   9.  (DISABLED by ruling, Addendum C §KJ, 2026-09-26) Backlink np_hrv_sessions by email
//   10. Create np_client_record stub (Enrolled + Mastermind only)
//   11. Write np_onboarding_log (full audit)
//
// Email links CRM, auth and enrollment. It is NOT a key to xRegulation identity:
// Addendum C §JM/§KJ (2026-09-26) rule that sessions join to people only through
// np_hrv_participant_map on xreg_user_id, supplied by pairing. If the xReg email
// differs from the enrollment email, a manual intervention flag is set.
// ═══════════════════════════════════════════════════════════════════════════

import { recordOptOutDefaultEmail } from '@/lib/marketing/opt-out-default'
import { createClient, SupabaseClient } from '@supabase/supabase-js'
import { findPipeline, firstStage, loadPipelines, placeContact } from '@/lib/pipelines/positions'

// ─── Constants ─────────────────────────────────────────────────────────────

export const NP_ORG_ID   = process.env.NP_ORG_ID   || 'b9fd8b2e-ded6-468b-ab1e-10b50ca40629'
export const NP_PIPELINE_ID = process.env.NP_PIPELINE_ID || 'pipeline-1771530511407'
export const SITE_URL    = process.env.NEXT_PUBLIC_SITE_URL || 'https://university.neuroprogeny.com'

// Emails that belong to internal team — never create CRM contacts for these
const INTERNAL_EMAILS = new Set([
  'cameron@neuroprogeny.com',
  'shane@neuroprogeny.com',
  'laura@neuroprogeny.com',
  'paul@neuroprogeny.com',
  'admin@sensoriumneuro.com',
  'admin@neuroprogeny.com',
])

// Pipeline stage mapping per track — used as fallback only if pipeline lookup fails
// Pipeline placement: the contact is added at stage 1 of the onboarding pipeline (params.pipelineId, else
// NP_PIPELINE_ID, a pipeline legacy key or uuid) in contact_pipeline_positions, and only there. A contact
// already in that pipeline keeps their stage unless it comes earlier; every other pipeline is untouched.
// contacts.pipeline (the client track) is written separately, as before.
async function placeInOnboardingPipeline(db: SupabaseClient, contactId: string, pipelineKeyOrId: string, source: string): Promise<StepResult> {
  try {
    const pipeline = findPipeline(await loadPipelines(db, NP_ORG_ID), pipelineKeyOrId)
    if (!pipeline) return { step: 'pipeline', action: 'not_placed', note: 'pipeline_unknown' }
    const stage = firstStage(pipeline)
    if (!stage) return { step: 'pipeline', action: 'not_placed', note: 'stage_unknown' }
    const r = await placeContact(db, contactId, stage.id, true, `onboarding:${source}`)
    if (r.placed) return { step: 'pipeline', action: r.moved ? 'moved' : 'added', id: pipeline.id }
    return { step: 'pipeline', action: r.reason === 'already_there' || r.reason === 'already_further' ? 'kept' : 'not_placed', note: r.reason ?? 'unknown' }
  } catch (e: any) {
    return { step: 'pipeline', action: 'error', error: String(e?.message ?? 'error').slice(0, 60) }
  }
}

// Tags applied per track
const TRACK_TAGS: Record<string, string[]> = {
  subscribed: ['Subscribed'],
  enrolled:   ['Enrolled'],
  mastermind: ['Mastermind', 'Enrolled'],
}

// ─── Types ─────────────────────────────────────────────────────────────────

export type EnrollmentTrack = 'subscribed' | 'enrolled' | 'mastermind'

export interface OnboardingParams {
  // Identity
  email: string
  firstName?: string
  lastName?: string
  fullName?: string         // used if first/last not available

  // Track
  track: EnrollmentTrack
  source: 'stripe' | 'admin' | 'xreg_cron' | 'neuroreport'

  // University enrollment
  enrollmentId?: string     // UUID from enrollments table (if already created)
  cohortId?: string
  cohortName?: string

  // xReg
  xregUserId?: string
  xregEmail?: string        // may differ from primary email — flagged if so

  // Optional extras
  phone?: string
  occupation?: string
  addressCity?: string
  addressState?: string
  dateOfBirth?: string
  notes?: string

  // Pipeline override
  pipelineId?: string       // if provided, resolves stage 1 of this specific pipeline

  // Flags
  createAccount?: boolean   // whether to send invite email
  sendInviteEmail?: boolean // if createAccount=true, send email or just create silently
  skipEcrStub?: boolean     // override to not create np_client_record stub
  callerUserId?: string     // admin who triggered this (for audit)
  extraTags?: string[]
}

export interface OnboardingResult {
  success: boolean
  contactId:  string | null
  profileId:  string | null
  recordId:   string | null
  inviteLink: string | null
  steps:      StepResult[]
  errors:     string[]
  requiresManualIntervention: boolean
  manualInterventionReason?:  string
}

interface StepResult {
  step:    string
  action:  string
  id?:     string
  count?:  number
  note?:   string
  error?:  string
}

// ─── Main Entry Point ──────────────────────────────────────────────────────

export async function runOnboardingPipeline(
  params: OnboardingParams,
  supabase?: SupabaseClient
): Promise<OnboardingResult> {

  const db = supabase ?? createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
  )

  const steps:  StepResult[] = []
  const errors: string[]     = []
  let contactId:  string | null = null
  let profileId:  string | null = null
  let recordId:   string | null = null
  let inviteLink: string | null = null
  let requiresManualIntervention = false
  let manualInterventionReason: string | undefined

  // ── Normalize email ────────────────────────────────────────────────────
  const email = params.email.trim().toLowerCase()

  if (!email) {
    return { success: false, contactId: null, profileId: null, recordId: null,
      inviteLink: null, steps, errors: ['Email is required'], requiresManualIntervention: false }
  }

  if (INTERNAL_EMAILS.has(email)) {
    return { success: false, contactId: null, profileId: null, recordId: null,
      inviteLink: null, steps, errors: ['Internal email — skipped'], requiresManualIntervention: false }
  }

  // Derive name parts
  let firstName = (params.firstName || '').trim()
  let lastName  = (params.lastName  || '').trim()
  if (!firstName && !lastName && params.fullName) {
    const parts = params.fullName.trim().split(/\s+/)
    firstName = parts[0] || ''
    lastName  = parts.slice(1).join(' ') || ''
  }
  if (!firstName) firstName = email.split('@')[0] || 'Contact'
  const fullName = [firstName, lastName].filter(Boolean).join(' ')

  const track        = params.track
  const trackTags    = TRACK_TAGS[track] || []
  const allTags      = Array.from(new Set([...trackTags, ...(params.extraTags || [])]))

  // ── STEP 1: Contact ────────────────────────────────────────────────────
  try {
    const { data: existing } = await db
      .from('contacts')
      .select('id, tags, auto_tags, mastermind_user_id, xreg_user_id')
      .eq('org_id', NP_ORG_ID)
      .ilike('email', email)
      .maybeSingle()

    if (existing) {
      contactId = existing.id
      const mergedTags     = Array.from(new Set([...(existing.tags || []),     ...allTags]))
      const mergedAutoTags = Array.from(new Set([...(existing.auto_tags || []), ...allTags]))
      const updates: Record<string, any> = {
        tags:           mergedTags,
        auto_tags:      mergedAutoTags,
        pipeline:       track,
        updated_at:     new Date().toISOString(),
      }
      if (firstName)         updates.first_name  = firstName
      if (lastName)          updates.last_name   = lastName
      if (params.phone)      updates.phone       = params.phone
      if (params.occupation) updates.occupation  = params.occupation
      if (params.addressCity)  updates.address_city  = params.addressCity
      if (params.addressState) updates.address_state = params.addressState
      if (params.xregUserId)   updates.xreg_user_id  = params.xregUserId

      await db.from('contacts').update(updates).eq('id', existing.id)
      steps.push({ step: 'contact', action: 'updated', id: existing.id })
    } else {
      const insert: Record<string, any> = {
        org_id:         NP_ORG_ID,
        first_name:     firstName,
        last_name:      lastName,
        email,
        pipeline:       track,
        tags:           allTags,
        auto_tags:      allTags,
        source:         params.source,
        enrollment_type: track,
      }
      if (params.phone)        insert.phone        = params.phone
      if (params.occupation)   insert.occupation   = params.occupation
      if (params.addressCity)  insert.address_city = params.addressCity
      if (params.addressState) insert.address_state = params.addressState
      if (params.notes)        insert.notes        = params.notes
      if (params.dateOfBirth)  insert.date_of_birth = params.dateOfBirth
      if (params.xregUserId)   insert.xreg_user_id = params.xregUserId

      const { data: newContact, error: insertErr } = await db
        .from('contacts')
        .insert(insert)
        .select('id')
        .single()

      if (insertErr) {
        errors.push(`Contact create failed: ${insertErr.message}`)
        steps.push({ step: 'contact', action: 'create_failed', error: insertErr.message })
      } else {
        contactId = newContact.id
        await recordOptOutDefaultEmail(db, newContact.id, 'onboarding')
        steps.push({ step: 'contact', action: 'created', id: newContact.id })
      }
    }
  } catch (e: any) {
    errors.push(`Contact step error: ${e.message}`)
    steps.push({ step: 'contact', action: 'error', error: e.message })
  }

  // ── STEP 1b: Pipeline position (this pipeline only) ───────────────────
  if (contactId) {
    const placed = await placeInOnboardingPipeline(db, contactId, params.pipelineId || NP_PIPELINE_ID, String(params.source || 'unknown'))
    steps.push(placed)
    if (placed.action === 'not_placed' || placed.action === 'error') console.error(`[onboarding] contact=${contactId} not placed: ${placed.note ?? placed.error ?? 'unknown'}`)
  }

  // ── STEP 2: Profile (auth account) ────────────────────────────────────
  if (params.createAccount !== false) {
    try {
      // Use profiles table lookup first (no listUsers() call)
      const { data: existingProfile } = await db
        .from('profiles')
        .select('id, email')
        .ilike('email', email)
        .maybeSingle()

      if (existingProfile) {
        profileId = existingProfile.id
        steps.push({ step: 'profile', action: 'exists', id: profileId! })
      } else {
        // Create auth user
        if (params.sendInviteEmail !== false) {
          // Send invite email
          const { data: authData, error: authErr } = await db.auth.admin.inviteUserByEmail(
            email,
            {
              data: { full_name: fullName, role: 'participant' },
              redirectTo: `${SITE_URL}/dashboard`,
            }
          )

          if (authErr) {
            // Already invited — find by checking profiles again or scanning auth
            if (authErr.message?.includes('already') || authErr.message?.includes('registered')) {
              // Try getUserByEmail (not listUsers)
              const { data: { users } } = await db.auth.admin.listUsers({ perPage: 1000 })
              const found = (users || []).find((u: any) => u.email?.toLowerCase() === email)
              if (found) {
                profileId = found.id
                steps.push({ step: 'profile', action: 'auth_exists_recovered', id: profileId! })
              }
            } else {
              errors.push(`Invite failed: ${authErr.message}`)
              steps.push({ step: 'profile', action: 'invite_failed', error: authErr.message })
            }
          } else if (authData?.user) {
            profileId = authData.user.id
            steps.push({ step: 'profile', action: 'created_invited', id: profileId! })
          }
        } else {
          // Create silently (no email, returns magic link)
          const { data: authData, error: authErr } = await db.auth.admin.createUser({
            email,
            email_confirm: true,
            user_metadata: { full_name: fullName, role: 'participant' },
          })
          if (authErr) {
            errors.push(`Silent create failed: ${authErr.message}`)
            steps.push({ step: 'profile', action: 'create_failed', error: authErr.message })
          } else if (authData?.user) {
            profileId = authData.user.id
            steps.push({ step: 'profile', action: 'created_silent', id: profileId! })
          }
        }

        // Upsert profiles record
        if (profileId) {
          const profilePayload: Record<string, any> = {
            id:        profileId,
            email,
            full_name: fullName,
            role:      'participant',
          }
          if (params.occupation)   profilePayload.occupation      = params.occupation
          if (params.addressCity)  profilePayload.location_city   = params.addressCity
          if (params.addressState) profilePayload.location_state  = params.addressState
          if (params.dateOfBirth)  profilePayload.date_of_birth   = params.dateOfBirth

          await db.from('profiles').upsert(profilePayload, { onConflict: 'id' })

          // Generate magic link for manual sharing
          const { data: linkData } = await db.auth.admin.generateLink({
            type: 'magiclink',
            email,
            options: { redirectTo: `${SITE_URL}/dashboard` },
          })
          inviteLink = linkData?.properties?.action_link || null
        }
      }
    } catch (e: any) {
      errors.push(`Profile step error: ${e.message}`)
      steps.push({ step: 'profile', action: 'error', error: e.message })
    }
  }

  // ── STEP 3: Link contact → profile ────────────────────────────────────
  if (contactId && profileId) {
    try {
      await db.from('contacts')
        .update({ mastermind_user_id: profileId })
        .eq('id', contactId)
      steps.push({ step: 'link', action: 'contact_linked_to_profile' })
    } catch (e: any) {
      steps.push({ step: 'link', action: 'link_warning', error: (e as any).message })
    }
  }

  // ── STEP 4: Cohort assignment ──────────────────────────────────────────
  if (params.cohortId && profileId) {
    try {
      const { data: existingMember } = await db
        .from('cohort_members')
        .select('id')
        .eq('cohort_id', params.cohortId)
        .eq('user_id', profileId)
        .maybeSingle()

      if (!existingMember) {
        const { error: memberErr } = await db.from('cohort_members').insert({
          cohort_id:  params.cohortId,
          user_id:    profileId,
          role:       'participant',
          joined_at:  new Date().toISOString(),
        })
        if (memberErr) {
          steps.push({ step: 'cohort_member', action: 'assign_failed', error: memberErr.message })
        } else {
          steps.push({ step: 'cohort_member', action: 'assigned', id: params.cohortId })
        }
      } else {
        steps.push({ step: 'cohort_member', action: 'already_member' })
      }
    } catch (e: any) {
      steps.push({ step: 'cohort_member', action: 'error', error: (e as any).message })
    }
  }

  // ── STEP 5: Auto-join cohort channels ─────────────────────────────────
  if (params.cohortId && profileId) {
    try {
      const { data: channels } = await db
        .from('channels')
        .select('id')
        .eq('cohort_id', params.cohortId)

      if (channels && channels.length > 0) {
        for (const ch of channels) {
          await db.from('channel_members').upsert(
            { channel_id: ch.id, user_id: profileId },
            { onConflict: 'channel_id,user_id' }
          )
        }
        steps.push({ step: 'channels', action: 'joined', count: channels.length })
      }
    } catch (e: any) {
      steps.push({ step: 'channels', action: 'error', error: (e as any).message })
    }
  }

  // ── STEP 6: xReg email mismatch flag ───────────────────────────────────
  // ⚠ The np_hrv_participant_map pre-link that used to sit here was DELETED by
  // ruling (Addendum C §KE, Cameron, 2026-09-26). It tried to identify a vendor
  // account from an email, which §JM's Shane finding measured wrong for the
  // first person anybody checked; pairing supplies the vendor id instead. It had
  // also never succeeded once (27 of 27 onboardings logged upsert_failed).
  //
  // This flag is KEPT ON PURPOSE. It is the only thing in the pipeline that
  // notices the exact condition §JM is about: the vendor holding a different
  // email from the one the person enrolled with. Its step name is unchanged so
  // existing readers of np_onboarding_log see the same shape.
  if (params.xregEmail && params.xregEmail.toLowerCase() !== email) {
    requiresManualIntervention = true
    manualInterventionReason = `xReg email (${params.xregEmail}) differs from enrollment email (${email}). Sessions may not auto-link.`
    steps.push({ step: 'xreg_map', action: 'email_mismatch_flagged', note: manualInterventionReason })
  }

  // ── STEP 7: ⚠⚠ DISABLED BY RULING, NOT DELETED. Addendum C §KJ, Cameron, 2026-09-26. ──────
  //
  // It wrote `np_hrv_sessions.participant_id` keyed on `xreg_user_email = email` -- claiming a
  // person's physiology from an email match. §JM's Shane finding measured that key being wrong for
  // the first person anybody checked, and §KJ rules that sessions join to people through
  // `np_hrv_participant_map` on `xreg_user_id`, never on email.
  //
  // ⚠ DISABLED RATHER THAN REMOVED, ON PURPOSE, AND THE RULING SAYS SO: "disabled (deleted when
  // pairing lands)". A step silently absent is indistinguishable from a step somebody forgot; an
  // explicit refusal that records itself is a DECISION, and the log says which.
  //
  // ⚠ IT IS ONE OF FIVE IDENTICAL WRITERS (§KJ). The other four -- the platform's STEP 7, both
  // `/api/invite` sites there, and this repo's `xreg-participant-sync` -- are disabled the same
  // way. Re-enabling any one of them alone re-opens the email key for everybody.
  //
  // Note for the record: in THIS repo the pipeline's only caller is the §KF cron, which never
  // reached it, so this step has never executed in production (np_onboarding_log holds zero
  // `xreg_cron` rows). Disabled anyway: reachability is not a guard.
  if (profileId) {
    steps.push({
      step: 'xreg_sessions_backlink',
      action: 'disabled_by_ruling',
      note: 'Addendum C §KJ (2026-09-26): sessions join to people through np_hrv_participant_map '
          + 'on xreg_user_id, never on email. This email-keyed backlink is disabled; pairing '
          + 'supplies the vendor id instead.',
    })
  }

  // ── STEP 8: NP Client Record stub ─────────────────────────────────────
  // Only created for Enrolled and Mastermind tracks (not Subscribed)
  if (!params.skipEcrStub && (track === 'enrolled' || track === 'mastermind') && contactId) {
    try {
      const { data: existing } = await db
        .from('np_client_records')
        .select('id')
        .eq('org_id', NP_ORG_ID)
        .eq('contact_id', contactId)
        .maybeSingle()

      if (existing) {
        recordId = existing.id
        steps.push({ step: 'np_client_record', action: 'exists', id: existing.id })
      } else {
        const recordPayload: Record<string, any> = {
          org_id:           NP_ORG_ID,
          contact_id:       contactId,
          profile_id:       profileId || null,
          xreg_email:       email,
          xreg_user_id:     params.xregUserId || null,
          enrollment_track: track,
          enrollment_id:    params.enrollmentId || null,
          cohort_id:        params.cohortId || null,
          cohort_name:      params.cohortName || null,
          status:           'active',
          created_by:       params.callerUserId || null,
        }

        // Mastermind gets equipment tracking in assessments
        if (track === 'mastermind') {
          recordPayload.assessments = {
            nsci:            { status: 'pending', sent_at: null, completed_at: null },
            core_narratives: { status: 'pending', sent_at: null, completed_at: null },
            hrv_baseline:    { status: 'pending', sent_at: null, completed_at: null },
            intake_form:     { status: 'pending', sent_at: null, completed_at: null },
            consent_form:    { status: 'pending', sent_at: null, completed_at: null },
            qeeg:            { status: 'pending', sent_at: null, completed_at: null },
            fna:             { status: 'pending', sent_at: null, completed_at: null },
          }
        }

        const { data: newRecord, error: recordErr } = await db
          .from('np_client_records')
          .insert(recordPayload)
          .select('id')
          .single()

        if (recordErr) {
          steps.push({ step: 'np_client_record', action: 'create_failed', error: recordErr.message })
        } else {
          recordId = newRecord.id
          steps.push({ step: 'np_client_record', action: 'created', id: newRecord.id })
        }
      }
    } catch (e: any) {
      steps.push({ step: 'np_client_record', action: 'error', error: (e as any).message })
    }
  }

  // ── STEP 9: Audit log ─────────────────────────────────────────────────
  try {
    await db.from('np_onboarding_log').insert({
      org_id:        NP_ORG_ID,
      email,
      event_type:    params.source === 'stripe' ? 'paywall_purchase'
                   : params.source === 'admin'  ? 'manual_add'
                   : params.source === 'xreg_cron' ? 'xreg_sync'
                   : 'other',
      track,
      source:        params.source,
      contact_id:    contactId || null,
      profile_id:    profileId || null,
      record_id:     recordId  || null,
      enrollment_id: params.enrollmentId || null,
      steps:         steps,
      errors:        errors.length > 0 ? errors : [],
      success:       errors.length === 0,
    })
  } catch (_) {
    // Non-fatal — audit log failure doesn't break onboarding
  }

  return {
    success:    errors.length === 0,
    contactId,
    profileId,
    recordId,
    inviteLink,
    steps,
    errors,
    requiresManualIntervention,
    manualInterventionReason,
  }
}
