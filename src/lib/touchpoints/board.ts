// src/lib/touchpoints/board.ts
// The touchpoint monitor's board names and the one column lookup, on their own so code that reaches the browser
// (src/lib/resolve/check.ts, through the No reply needed button) can use them without importing the monitor run.
// Keep it this small: no import here may reach server-only code (Gmail, node: modules, the model).
// scripts/touchpoints/followup-tamper.cjs F_CLIENT_SAFE fails if a client component's imports reach such code
// through src/lib/touchpoints/.
import type { SupabaseClient } from '@supabase/supabase-js'

export const REVIEW_COLUMN = 'Follow-ups to review'
export const TABLE = 'hub_touchpoint_situations'

export async function columnId(db: SupabaseClient, orgId: string, title: string): Promise<string | null> {
  const { data } = await db.from('kanban_columns').select('id').eq('org_id', orgId).eq('title', title).limit(1)
  return (data as any[] | null)?.[0]?.id ?? null
}
