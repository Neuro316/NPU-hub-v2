#!/usr/bin/env node
// scripts/marketing/checkout-link-tamper.cjs   (hub-ops inbox 007: the Checkout recovery link finds the checkout)
//
// Runs the REAL code (src/lib/marketing/links.ts and checkout-link.ts) against an in-memory database. University tables
// are only read. Now is 2026-11-19 15:00 UTC; the person entered the campaign at 14:00 UTC.
// Checks, from intent:
//   K_FUNNEL_PATH  the person's latest funnel_events 'checkout_opened' row names the checkout by its path
//                  '/checkout/<slug>' (paywall_id empty, as on production): resolveCheckoutPaywall returns that slug,
//                  ahead of an older seat hold for another paywall
//   K_QUERY        a query string, a fragment and a trailing slash on the path are dropped; anything that is not
//                  '/checkout/<slug>', or a slug checkoutUrl refuses, gives no slug
//   K_INACTIVE     a slug that is not an active paywall is not used: the pick is null, and resolve does not return it
//   K_WINDOW       a checkout opened more than HOLD_WINDOW_HOURS before entry, or in the future, is not used: the pick
//                  is null, and resolve does not return it (the fallback itself is K_HOLD)
//   K_HOLD         with no funnel row (and no activity event), the seat hold decides exactly as before
//
//   nofunnel     funnel_events is not read                                     {K_FUNNEL_PATH}
//   keepquery    the query string is kept on the slug                          {K_QUERY}
//   anyslug      any slug is used, active paywall or not                       {K_INACTIVE}
//   nowindow     the time window is not checked                                {K_WINDOW}
//   noholdfall   no fallback to the seat hold                                  {K_HOLD}
// TAMPER=1 reddens the sum (5).
const H = require('../agent/lib/harness.cjs')

const LK = 'lib/marketing/links.ts', CL = 'lib/marketing/checkout-link.ts'
const TAMPERS = {
  nofunnel: [[CL, "  const fromPaths = Array.from(new Set((funnel ?? [])", "  const fromPaths: string[] = [] || Array.from(new Set((funnel ?? [])"]],
  keepquery: [[LK, ".split(/[?#]/)[0].replace(/\\/+$/, '')", ".replace(/\\/+$/, '')"], [LK, '  const m = /^\\/checkout\\/([^/]+)$/.exec(bare)', '  const m = /^\\/checkout\\/([^/]+)/.exec(bare)']],
  anyslug: [[LK, '  return slug && activeSlugs.includes(slug) ? slug : null\n}\n\n/** Pure: does', '  return slug || null\n}\n\n/** Pure: does']],
  nowindow: [[LK, "  const at = Date.parse(latest.occurred_at)\n  if (at < entry - HOLD_WINDOW_HOURS * 3600_000 || at > now.getTime()) return null\n", '']],
  noholdfall: [[CL, '  return pickPaywall((holds ?? []) as any, paywalls, enrolledAt, now)', "  return { ok: false, reason: 'no_hold' }"]],
}
const RED_OF = { nofunnel: ['K_FUNNEL_PATH'], keepquery: ['K_QUERY'], anyslug: ['K_INACTIVE'], nowindow: ['K_WINDOW'], noholdfall: ['K_HOLD'] }
const active = H.selectors(TAMPERS)
const out = H.compile(TAMPERS, active, 'hub-checkout-link')
const load = H.install(out)
const links = load(LK), cl = load(CL)

function memDb(T) {
  return {
    from(table) {
      const ops = []
      const b = {}
      for (const m of ['select', 'eq', 'in', 'ilike', 'order', 'limit', 'not', 'is']) b[m] = (...a) => { ops.push([m, a]); return b }
      const exec = () => {
        let rows = (T[table] || []).slice()
        for (const [m, a] of ops) {
          if (m === 'eq') rows = rows.filter((r) => r[a[0]] === a[1])
          if (m === 'in') rows = rows.filter((r) => a[1].includes(r[a[0]]))
          if (m === 'ilike') rows = rows.filter((r) => String(r[a[0]] ?? '').toLowerCase() === String(a[1]).toLowerCase())
        }
        const ord = ops.find((o) => o[0] === 'order')
        if (ord) rows.sort((x, y) => (ord[1][1]?.ascending === false ? -1 : 1) * (Date.parse(x[ord[1][0]]) - Date.parse(y[ord[1][0]])))
        const lim = ops.find((o) => o[0] === 'limit'); if (lim) rows = rows.slice(0, lim[1][0])
        return { data: rows, error: null }
      }
      b.maybeSingle = () => ({ then: (res, rej) => Promise.resolve(exec()).then((r) => ({ data: r.data[0] ?? null, error: null })).then(res, rej) })
      b.then = (res, rej) => Promise.resolve(exec()).then(res, rej)
      return b
    },
  }
}

const NOW = new Date('2026-11-19T15:00:00Z')
const ENTRY = '2026-11-19T14:00:00Z'
const hoursAgo = (h) => new Date(NOW.getTime() - h * 3600_000).toISOString()
const PAYWALLS = [
  { slug: 'capacity-protocol', cohort_id: 'co-cap', is_active: true },
  { slug: 'four-30-minute-coaching-sessions', cohort_id: 'co-coach', is_active: true },
  { slug: 'old-offer', cohort_id: 'co-old', is_active: false },
]
const world = (funnel, holds = [{ user_id: 'u1', cohort_id: 'co-cap', created_at: hoursAgo(20) }]) => ({
  profiles: [{ id: 'u1', email: 'lee@example.com' }],
  funnel_events: funnel.map((f, i) => ({ id: `f${i}`, user_id: 'u1', step: 'checkout_opened', paywall_id: null, ...f })),
  activity_events: [],
  seat_reservations: holds,
  paywalls: PAYWALLS,
})
const resolve = (T) => cl.resolveCheckoutPaywall(memDb(T), 'Lee@Example.com', ENTRY, NOW)
const actives = PAYWALLS.filter((p) => p.is_active).map((p) => p.slug)

const rows = []
const check = (id, ok, got) => rows.push({ id, ok: !!ok, got })

;(async () => {
  // K_FUNNEL_PATH: the funnel row names the coaching checkout; the older hold is for capacity-protocol
  const r1 = await resolve(world([{ path: '/checkout/four-30-minute-coaching-sessions', occurred_at: hoursAgo(1.5) }, { path: '/checkout/capacity-protocol', occurred_at: hoursAgo(30) }]))
  check('K_FUNNEL_PATH', r1.ok && r1.slug === 'four-30-minute-coaching-sessions', r1)

  // K_QUERY: the path's extras are dropped; other shapes give nothing
  const q = ['/checkout/capacity-protocol?utm_source=email&x=1', '/checkout/capacity-protocol#pay', '/checkout/capacity-protocol/',
    'https://university.neuroprogeny.com/checkout/capacity-protocol?ref=a'].map(links.slugFromCheckoutPath)
  const bad = ['/checkout/', '/programs/capacity-protocol', '/checkout/Capacity Protocol', '/checkout/a/b', null].map(links.slugFromCheckoutPath)
  check('K_QUERY', q.every((s) => s === 'capacity-protocol') && bad.every((s) => s === null), { q, bad })

  // K_INACTIVE: the latest funnel row names an inactive paywall; the pick is null, and resolve uses the hold
  const pi = links.pickFunnelCheckout([{ path: '/checkout/old-offer', occurred_at: hoursAgo(1) }], actives, ENTRY, NOW)
  const ri = await resolve(world([{ path: '/checkout/old-offer', occurred_at: hoursAgo(1) }]))
  check('K_INACTIVE', pi === null && !(ri.ok && ri.slug === 'old-offer'), { pi, ri })

  // K_WINDOW: opened 60 hours before entry (window 48), or in the future: not used
  const pOld = links.pickFunnelCheckout([{ path: '/checkout/four-30-minute-coaching-sessions', occurred_at: hoursAgo(61) }], actives, ENTRY, NOW)
  const pFut = links.pickFunnelCheckout([{ path: '/checkout/four-30-minute-coaching-sessions', occurred_at: new Date(NOW.getTime() + 3600_000).toISOString() }], actives, ENTRY, NOW)
  const rw = await resolve(world([{ path: '/checkout/four-30-minute-coaching-sessions', occurred_at: hoursAgo(61) }]))
  check('K_WINDOW', pOld === null && pFut === null && !(rw.ok && rw.slug === 'four-30-minute-coaching-sessions'), { pOld, pFut, rw })

  // K_HOLD: no funnel row and no activity event: the hold decides as before (and a stale hold stays unresolved)
  const rh = await resolve(world([]))
  const rs = await resolve(world([], [{ user_id: 'u1', cohort_id: 'co-cap', created_at: hoursAgo(80) }]))
  check('K_HOLD', rh.ok && rh.slug === 'capacity-protocol' && !rs.ok && rs.reason === 'stale_hold', { rh, rs })

  H.report(rows, active, RED_OF)
})().catch((e) => { console.error(e); process.exit(1) })
