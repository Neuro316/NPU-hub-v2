// Who did it (hub_270). call_logs and contact_notes carry actor_user_id (the auth user, the same id that
// contact_pipeline_positions.moved_by, contact_timeline.actor_id and crm_activity_log.actor_id already hold) and
// actor_source. A person: actor_user_id is set. No person: actor_source says what wrote it. Both null: unknown
// (rows from before hub_270). team_member_id / author_id (team_members) are still filled when the person has a row.
export const ACTOR = {
  browser: 'browser',
  hubUi: 'hub_ui',
  clickToCall: 'click_to_call',
  cellForward: 'cell_forward',
  inbound: 'system:inbound_call',
  placement: 'system:pipeline_placement',
  sharedPhone: 'system:shared_phone',
} as const

export interface ActorRow { actor_user_id?: string | null; actor_source?: string | null }

/** The name shown for a call or note. names: auth user id to display name. null = unknown, show nothing. */
export function actorLabel(row: ActorRow, names: Map<string, string>): string | null {
  if (row.actor_user_id) return names.get(row.actor_user_id) || 'Team member'
  const source = row.actor_source ?? ''
  if (source === ACTOR.cellForward) return 'Forwarded cell'
  if (source.startsWith('system')) return 'System'
  if (source.startsWith('automation')) return 'Automation'
  return null
}
