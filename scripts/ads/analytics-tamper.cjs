#!/usr/bin/env node
// scripts/ads/analytics-tamper.cjs
//
// Ads dashboard v1 (src/lib/ads/roi.ts) and the Meta spend import (src/lib/ads/spend.ts). Checks:
//   A_HOOK       the hook row is the first H0 to H7 token of the ad name, without regard to case; a bare H0 is H0;
//                H10 and W12 are not hooks (H7 became a hook Dec 5 2026; H8 and H9 on Dec 28, inbox 021)
//   A_W1         W1 wins over an H# token, from the ad name or from a W1 token in the ad set name; a bare W1 is W1
//   A_BASELINE   a spend name with no hook ("OCT 10/20 webinar 1 - Copy") is baseline; a contact with no ad is organic
//   A_INCLUDE    an empty include list keeps every campaign (a null name too); an entry keeps names containing it,
//                ignoring case and outer spaces; anything else is left out; blank entries are ignored
//   A_RATIO      a ratio with a 0 divisor is null, never Infinity or NaN (cost per lead with 0 leads, CPM and link
//                CTR with 0 impressions)
//   A_LEADS      exactly one lead action type is counted per insights row, by the fixed order; none is 0; the row maps
//                link clicks, 3 second plays and raw as sent
//   A_UPSERT     the import upserts on (org_id, platform, date, ad_id) and follows every page: a day imported twice
//                is replaced, never doubled
//   A_NYGATE     the cron runs only in the 6 o'clock hour in New York: 10:05 UTC runs in summer, not in winter;
//                11:05 UTC runs in winter, not in summer
//   A_COMPLAINT  a send alerts only when complaints over delivered is greater than the rate; at the rate it does not;
//                with nothing delivered it never does
//   A_SETTINGS   parseHubAds replaces a missing or invalid value with its hub_254 default and keeps unknown keys
//   A_SECRET     a Meta error is recorded with its code and type, and neither the token nor an access_token
//                parameter reaches the job detail
//   Webinar scorecard (roi.ts scorecard, hand-written rows, no database):
//   S_WINDOW     a booked call exactly at first touch plus 30 days counts; one a second later does not and is
//                returned as outside the window
//   S_ONCE       two cards of one person (same phone, different email) are one registrant
//   S_ROWSOURCE  only klaviyo_cyy, zoom_direct, meta_lead_form and live_page make a registrant; participant_import,
//                university and no attribution do not
//   S_QUALIFIED  the person's q2 is read from their earliest card that HAS one (contact_attribution.q2): a person whose
//                first card has no q2 and whose second card answered ready_now and attended is qualified; a ready-now
//                registrant who did not attend is not, nor an attendee who answered just_exploring
//   S_CLOSERATE  close rate with no held call is n/a; 1 buyer over 2 held is 0.5
//   S_WEBSPEND   webinar spend leaves out a row dated after the start date and a baseline-named row ("OCT 10/20
//                webinar 1 - Copy")
//   S_HOOKSUM    the hook rows plus organic add up to the webinar row for every count (a person with no hook is in
//                organic)
//   Friday report (roi.ts readiness, frequencyAtLeast, csvCell):
//   R_MARKS      1,000 impressions is an early read (999 is not); 19 leads with $150 is decision ready, 19 leads with
//                $149.99 is not, 20 leads with $0 is; frequency 3 is not fatigue watch, 3.01 is
//   R_FREQ       frequency (at least) is impressions over the SUM of daily reach (two days: 1200 / (300 + 100) = 3),
//                also through the by ad table
//   R_CSV        a cell with a comma, a quote or a line break round-trips through a CSV parser
//   P_SPEED      a first call exactly 24 hours after sign-up is within 24 h; a person not yet called counts the
//                minutes waited so far in the median
//   M_MARGIN     one Phase 1 buyer plus one series buyer cost 550 plus 550 plus 850 to deliver (cohort costs divided
//                by cohort size); a buyer with no amount adds no revenue, is costed as Phase 1 and is counted
//   Conversions API (src/lib/ads/capi.ts, fake fetch, fake table):
//   C_OFF        with capi_enabled false, or dataset_id empty, no row is read for sending and fetch is never called
//   C_HASH       email is trimmed and lowercased before SHA-256; phone becomes digits with country code
//   C_CLEAN      a contact carrying q2 tags, booking answers and a name yields a payload with only the hashed email
//                and phone (and value and USD for Purchase)
//   C_MARK       sent_to_meta_at is set only after Meta accepts the batch, and never with a test event code
//   P_SPEEDWHO   persons tagged do_not_call or existing_client, or with no phone, are left out and counted as such
//   Scorecard second pass (roi.ts scoreState, personRevenue, the giveaway rule, attendance detail, walkIns):
//   S_ATTSTATE   at or after start_at with registrants and no attended event the state is waiting_attendance (so
//                show rate never reads 0%); with one attended event it is ready
//   S_PRESTATE   before start_at with registrants the state is registered (also when an attended row exists); no
//                person is waiting
//   S_REVDUP     one purchase written as payment:<id> and as the University's id counts once (3297, not 6594); two
//                payment: rows add up; with no payment: row the other rows add up; one payment: id counts once
//   S_WINNER     a giveaway_winner:phase1 person with no amount is not a buyer and not in close rate (1 buyer over 2
//                held is 0.5); Giveaway delivery is 550 and the winner is counted as left out
//   S_STAYED     stayed to end counts only attended rows whose metadata has stayed_to_end true
//   S_WALKIN     an attendee with no registrant source on any card is counted as attended without registering (1)
//                and leaves registrants unchanged
//   S_QUALAGREE  the scorecard's qualified count equals isQualifiedLead (contract.ts) over attended and not, each of
//                the three q2 values and no q2 (2 of 8)
//   Broadcasts (src/lib/ads/broadcasts.ts, hand-written sends, no database):
//   B_DRY        a broadcast with only dry run messages is a dry run row: its would-send count, no sent, no rate
//   B_DELIV      300 sent, 290 delivered, 6 bounced: delivered rate 290 over 300
//   B_BOUNCE     the same fixture: bounce rate 6 over 300
//   B_COMPLAINT  a broadcast's own threshold (1%) wins over hub_ads (0.1%): 1 complaint in 200 delivered is no alert;
//                with no threshold of its own the hub_ads rate alerts; nothing delivered never alerts
//   B_OPEN       no open stamp reads "not tracked" (count and rate); one stamp in 10 delivered reads 1 and 10%
//   B_UNSUB      a revoke before the send, after 14 days, one belonging to a later broadcast, and a complaint revoke
//                are not counted for the first broadcast; the later broadcast gets its one
//   B_BOOKED     a booking before the send, after 14 days, or without booking:, is not counted; two bookings of one
//                contact count once
//   B_SIGNUP     SENSORIUM_DEC9 matches sensorium_dec9; a broadcast with no hook key shows a dash (null); while the
//                scorecard waits on import the cell reads "waiting on import"
//   B_CSV        "not tracked" and "waiting on import" are exported as those words; a rate as a percent number
//   Ads page audit fixes (hub-analytics inbox 007; fixed today Dec 4 2026 and a fixed now):
//   L_LIVETODAY  an ad whose last spend was Nov 17 reads not live with today Dec 4, even though the rows run to
//                Nov 18; an ad that spent Dec 3 reads live
//   L_STALE      the newest import exactly 36 hours old is recent; 36 hours and 1 minute, or none, reads
//                "no recent import" in By ad
//   L_CTRMARK    an ad-day of 202 link clicks against 122 clicks over 1,015 impressions carries the mark (1 day),
//                link CTR stays 202 over 1,015; an ad-day of 88 over 140 carries none
//   X_EXCLUDE    a "marketplace LISTING boosted" campaign that the include list matches is left out (exclude wins,
//                case ignored) and the left-out amount equals its spend, in 1 campaign
//   X_EXCDEFAULT a missing campaign_name_exclude key gives ["Marketplace listing boosted"]; an empty list saved on
//                purpose stays empty and excludes nothing
//   N_NOLEAD     50 landing page views over the last 3 days with spend and no lead flags; 49 does not; 2 days of
//                spend never flags; 1 lead in the 3 days does not flag
//   N_NOLEADWHERE  a campaign that last spent Nov 17 is flagged (its row mark) with no banner on Dec 4; one that
//                spent Dec 2 is in the banner
//   Dec 9 hook test (hub-analytics inbox 008):
//   H_H7ROW      H7 is a row between H6 and W1; NP_Live_H7_Overstimulated_US-CA_woodsvideo's spend lands in H7 in Spend by
//                hook and webinar spend exactly as an H6 ad's lands in H6, never in baseline (compared with H6, so a
//                break of the H token itself, rowparse, is not this check's defect)
//   W_WORKBOOK   workbook downloads count persons with a np-cyy-workbook request: two cards of one person count once,
//                a person who had a lead row before (an ad first touch) counts under that hook, a repeat request
//                counts once, another source (holiday-checklist) is not counted; a first touch with a utm_content that
//                is not a hook is "other", none is "organic"; an archived contact and a merged contact that
//                requested are left out (4 people: W1 2, other 1, organic 1)
//   O_CALLS      a call belongs to the hook of the person's first touch: a W1 first touch that booked from an H5 link
//                counts under W1, never H5; a booking 32 days after the first touch is not counted (outcomes.ts)
//   O_COST       cost per call and per enrolment divide spend by that count: spend 300 with 2 calls is 150; with 0
//                calls it is null (a dash), never 0 and never divided by leads
//   O_L2C        lead-to-call reads "waiting on import" on a row with spend and no Hub lead, never 0%; 1 call of 2
//                leads is 0.5
//   O_ENROL      one person with two payment: enrolled rows counts once; a giveaway winner with no amount is left out
//   O_GOOGLE     a person whose first touch has utm_source Google (case ignored) and utm_content W1 is a Google row
//                under its keyword, never in W1, and the hook Total leaves them out
//   O_GSPEND     a Google row's cost per call and per enrolment read "spend not imported", never 0
//   O_WNW        a person with a card in a WNW pipeline is left out of every count and counted in wnw_left_out
//   G_GUARD      the Google import refuses before any database call when the WNW id is not among the manager's
//                customer_client rows, and names the ids it found (google-spend.ts)
//   G_MICROS     12,340,000 cost micros store 12.34
//   G_TOTAL      a day whose rows do not add up to the account's cost writes nothing and records the difference
//   G_BRAND      WNW Google spend stays out of the NP keyword rows and NP total, and is reported on its own
//   G_JOIN       Google spend on "Neurofeedback Asheville" joins the Hub keyword row "neurofeedback asheville"
//   G_SECRET     Google's error text is recorded without a planted private key, OIDC token, STS token or access token
//   G_OIDC       with no Vercel OIDC token the import is skipped with NO_OIDC: no request (fetch never called), no write
//   G_STS        the STS audience is the provider's full name by project NUMBER, and generateAccessToken asks for the
//                adwords scope (a fake fetch records both)
//   G_BRANDUTM   a Google visitor's brand from their utm_campaign: "wnw-search-local" is WNW (in the left-out count, in
//                no NP row); an NP campaign id is NP and joins NP spend; an unrecognised campaign is NP and counted
//   O_LEADSREG   Hub leads are registrants (registrantsOf): a workbook-only person and a hub_cyy.test_emails person are
//                not Hub leads; a person with two registrations is one Hub lead on the earlier one's hook (W1)
//   B_HOOKMAP    each of "CYY Dec 9 H0/H1/H4/H5/H6/H7", and each with " (nonprod)", maps to its own email_dec9 key
//   B_HOOKBOUND  "CYY Dec 9 H10" matches nothing; "CYY Dec 9 H1 (nonprod)", "cyy dec 9 h1" and a padded name match
//                H1; "Sensorium, Dec 9 (nonprod test send)" still matches sensorium_dec9
//   B_HOOKTEST   hand-written rows in mixed order give H0, H1, H5, H6, H7 (an H4 row is left out); click rate over delivered, sign-up rate
//                over sent; a dry run row is not used; a missing hook is a row of dashes; no real send, no summary
//
//   rowparse    the H# token match is broken                           {A_HOOK}
//   w1first     an H# token wins over W1                               {A_W1}
//   baseline    an unmatched spend name is called organic              {A_BASELINE}
//   include     an empty include list keeps nothing                    {A_INCLUDE}
//   divzero     the ratio helper divides by 0                          {A_RATIO}
//   leadaction  every lead action type present is summed               {A_LEADS}
//   upsertkey   the import's conflict key drops date                   {A_UPSERT}
//   nygate      the hour gate runs at 5 AM New York                    {A_NYGATE}
//   complaint   the alert fires at the rate, not only above it         {A_COMPLAINT}
//   settings    parseHubAds passes cohort_size through unchecked       {A_SETTINGS}
//   tokenleak   Meta error text is recorded without scrubbing          {A_SECRET}
//   window      the window test drops the boundary instant             {S_WINDOW}
//   once        same-person grouping is skipped                        {S_ONCE}
//   rowsource   the source filter lets participant_import and university in  {S_ROWSOURCE}
//   qualified   q2 is read from the earliest card even when it has none  {S_QUALIFIED}
//               (re-anchored on the scorecard's own q2 read: the local tag rule it was anchored on is gone, Part 2)
//   closerate   close rate with no held call is 0                      {S_CLOSERATE}
//   webspend    webinar spend keeps only the include test              {S_WEBSPEND}
//   hooksum     a person with no hook is dropped, not put in organic   {S_HOOKSUM}
//   marks       decision ready needs leads AND spend                   {R_MARKS}
//   freq        frequency divides by the largest daily reach           {R_FREQ}
//   csv         cells are written unescaped                            {R_CSV}
//   capioff     the capi_enabled check is gone                         {C_OFF}
//   capihash    the email is hashed without trim and lowercase         {C_HASH}
//   capiclean   the contact's own fields are copied into user_data     {C_CLEAN}
//   capimark    rows are marked whatever Meta answers, test or not     {C_MARK}
//   margin      the cohort cost is not divided by cohort size          {M_MARGIN}
//   speed       the 24 hour boundary drops out                         {P_SPEED}
//   speedwho    the do_not_call and existing_client exclusion is gone  {P_SPEEDWHO}
//   attstate    after start_at with no attended event the state is ready  {S_ATTSTATE}
//   prestate    before start_at the registered state is skipped        {S_PRESTATE}
//   revdup      payment: rows and the other enrolled rows are both summed  {S_REVDUP}
//   winner      a giveaway winner with no amount is counted as a buyer {S_WINNER}
//   stayed      stayed to end counts every attendee                    {S_STAYED}
//   walkin      an attendee with no attribution row is dropped from the count  {S_WALKIN}
//   qualagree   the scorecard applies a rule of its own in place of isQualifiedLead  {S_QUALAGREE}
//   bdry        dry run messages are counted as sent                   {B_DRY}
//   bdeliv      delivered rate divides by delivered                    {B_DELIV}
//   bbounce     bounce rate divides by delivered                       {B_BOUNCE}
//   bcomplaint  the broadcast's own threshold is ignored               {B_COMPLAINT}
//   bopen       an untracked open or click shows as 0                  {B_OPEN}
//   bunsub      any revoke of an audience contact counts for every broadcast they got  {B_UNSUB}
//   bbooked     any booking of an audience contact counts, every time  {B_BOOKED}
//   bsignup     the hook match is case sensitive and no hook key shows 0  {B_SIGNUP}
//   bcsv        word cells are exported empty                          {B_CSV}
//   livetoday   live is measured against the last date in the rows, not today  {L_LIVETODAY}
//   stale       exactly 36 hours reads no recent import (boundary off)  {L_STALE}
//   ctrmark     the mark is dropped where link clicks exceed clicks    {L_CTRMARK}
//   exclude     an exclude-list match is case sensitive                {X_EXCLUDE}
//   excdefault  an empty saved exclude list still gets the default     {X_EXCDEFAULT}
//   nolead      the 3-day minimum and the 50-view boundary drop out    {N_NOLEAD}
//   noleadwhere an old flagged campaign raises the banner             {N_NOLEADWHERE}
//   h7row       H7 is dropped from HOOK_ROWS                           {H_H7ROW}
//   workbook    grouping is skipped, "other" is folded into organic, and archived and merged contacts count  {W_WORKBOOK}
//   hcalls      calls are credited to the booking's own utm_content, and the 30-day window is dropped  {O_CALLS}
//   hcost       cost per call divides spend by leads                                                {O_COST}
//   hl2c        lead-to-call reads 0 when the row has no Hub lead                                   {O_L2C}
//   genrol      every enrolled row counts, so two rows of one person count twice and a winner counts {O_ENROL}
//   google      the Google test is skipped, so a Google visitor lands in a Meta hook row            {O_GOOGLE}
//   gspend      a Google row's cost reads 0 instead of spend not imported                           {O_GSPEND}
//   wnw         WNW persons are counted                                                             {O_WNW}
//   gguard      the guard always passes                                                              {G_GUARD}
//   gmicros     spend is cost_micros without the division                                           {G_MICROS}
//   gtotal      an unbalanced day is still written                                                  {G_TOTAL}
//   gbrand      WNW spend is counted as NP                                                          {G_BRAND}
//   gjoin       the keyword join is case sensitive                                                  {G_JOIN}
//   gsecret     Google's error message is recorded unscrubbed                                       {G_SECRET}
//   goidc       with no OIDC token the import goes on                                               {G_OIDC}
//   gsts        the STS audience is built from the project id                                       {G_STS}
//   gbrandutm   utm_campaign "wnw-search-local" is counted as NP                                    {G_BRANDUTM}
//   hleadsreg   Hub leads count every registration source and ignore hub_cyy.test_emails           {O_LEADSREG}
//   bhookmap    one of the five Dec 9 entries maps to the wrong key    {B_HOOKMAP}
//   bhookbound  the name match goes back to a bare prefix             {B_HOOKBOUND}
//   hooktest    the summary sorts by clicks and divides sign-ups by delivered  {B_HOOKTEST}
// TAMPER=1 reddens the union.
//
// src/lib/ads is not in the shared harness tree (scripts/agent/lib/harness.cjs DIRS), so the shared tree is
// compiled untampered with H.compile and this harness compiles its own two files into it, tampers applied, with
// the same dead-anchor rule. No network call and no database: fetch and the client are fakes. roi.ts imports
// groupPeople from lib/contacts/same-person, which is in the shared tree (untampered).
const fs = require('fs'), path = require('path')
const ts = require('typescript')
const H = require('../agent/lib/harness.cjs')

const OUT = 'lib/ads/outcomes.ts', REG = 'lib/ads/registrations.ts', GSP = 'lib/ads/google-spend.ts', ROI = 'lib/ads/roi.ts', SP = 'lib/ads/spend.ts', CAPI = 'lib/ads/capi.ts', CONTRACT = 'lib/ads/contract.ts', BC = 'lib/ads/broadcasts.ts'
const TAMPERS = {
  rowparse: [[ROI, 'const H_TOKEN = /^H[0-9]$/', 'const H_TOKEN = /^h[0-9]$/']],
  // its own H pattern, so the defect shows even when rowparse has broken H_TOKEN (TAMPER=1)
  w1first: [[ROI, "includes('W1')) return 'W1'\n", "includes('W1')) return (own.find((t) => /^H[0-7]$/.test(t)) ?? 'W1') as AdsRow\n"]],
  baseline: [[ROI, "  return kind === 'spend' ? 'baseline' : 'organic'\n", "  return 'organic'\n"]],
  include: [[ROI, '  if (!list.length) return true\n', '  if (!list.length) return false\n']],
  divzero: [[ROI, '  if (!Number.isFinite(n) || !Number.isFinite(d) || d === 0) return null\n  const r = n / d\n  return Number.isFinite(r) ? r : null\n', '  return n / d\n']],
  leadaction: [[SP, '  return picked.length ? int(picked[0].value) : 0\n', '  return picked.reduce((s, a) => s + int(a.value), 0)\n']],
  upsertkey: [[SP, "export const SPEND_CONFLICT = 'org_id,platform,date,ad_id'", "export const SPEND_CONFLICT = 'org_id,platform,ad_id'"]],
  nygate: [[SP, 'export const SPEND_HOUR = 6', 'export const SPEND_HOUR = 5']],
  complaint: [[ROI, '  return r !== null && delivered > 0 && r > rate\n', '  return r !== null && delivered > 0 && r >= rate\n']],
  settings: [[ROI, '    cohort_size: num(v.cohort_size, HUB_ADS_VALID.cohort_size, d.cohort_size),\n', '    cohort_size: v.cohort_size as number,\n']],
  tokenleak: [[SP, "  if (token) s = s.split(token).join('[token]')\n  return s.replace(/access_token=[^&\\s\"']+/gi, 'access_token=[token]').slice(0, 500)\n", '  return s.slice(0, 500)\n']],
  window: [[ROI, '  return Date.parse(at) <= Date.parse(firstTouch) + days * DAY_MS\n', '  return Date.parse(at) < Date.parse(firstTouch) + days * DAY_MS\n']],
  once: [[ROI, '  const groups = groupPeople([...contacts])\n', '  const groups = contacts.map((c) => [c])\n']],
  rowsource: [[ROI, "export const ROW_SOURCES: readonly string[] = ['klaviyo_cyy', 'zoom_direct', 'meta_lead_form', 'live_page']", "export const ROW_SOURCES: readonly string[] = ['klaviyo_cyy', 'zoom_direct', 'meta_lead_form', 'live_page', 'participant_import', 'university']"]],
  qualified: [[ROI, ".filter((a): a is ScoreAttribution => !!a && !!String(a.q2 ?? '').trim())", '.filter((a): a is ScoreAttribution => !!a)']],
  closerate: [[ROI, "  if (!(held > 0)) return 'n/a'\n", '  if (!(held > 0)) return 0\n']],
  webspend: [[ROI, "    if (!(r.date <= lastDate && (firstDate == null || r.date >= firstDate) && countsCampaign(r.campaign_name, lists) && row !== 'baseline' && row !== 'organic')) continue\n", '    if (!countsCampaign(r.campaign_name, lists)) continue\n']],
  hooksum: [[ROI, '  for (const p of people) byHook.get(p.hook)!.push(p)\n', "  for (const p of people) if (p.hook !== 'organic') byHook.get(p.hook)!.push(p)\n"]],
  marks: [[ROI, '  if (l.leads_reported >= DECISION_LEADS || l.spend >= DECISION_SPEND)', '  if (l.leads_reported >= DECISION_LEADS && l.spend >= DECISION_SPEND)']],
  freq: [[ROI, '  const reached = dailyReach.reduce((sum, r) => sum + r, 0)\n', '  const reached = Math.max(0, ...dailyReach)\n']],
  capioff: [[CAPI, "  if (!ads.capi_enabled) return 'capi_enabled is off'\n", '']],
  capihash: [[CAPI, "  const e = String(email ?? '').trim().toLowerCase()\n", "  const e = String(email ?? '')\n"]],
  capiclean: [[CAPI, '  const user_data: Record<string, string[]> = {}\n', '  const user_data: Record<string, any> = { ...(contact as any) }\n']],
  capimark: [[CAPI, '    if (ok && !test) {\n', '    if (true) {\n']],
  margin: [[ROI, "  const later = program === 'series' ? (ads.phase2_cohort_cost + ads.phase3_cohort_cost) / ads.cohort_size : 0\n", "  const later = program === 'series' ? (ads.phase2_cohort_cost + ads.phase3_cohort_cost) : 0\n"]],
  speed: [[ROI, '  return { minutes, within: first !== null && first - start <= H24_MS, called: first !== null }\n', '  return { minutes, within: first !== null && first - start < H24_MS, called: first !== null }\n']],
  speedwho: [[ROI, '    const excluded = SPEED_EXCLUDE_TAGS.some((t) => tags.has(t)) || noPhone\n', '    const excluded = noPhone\n']],
  qualagree: [[ROI, 'const QUAL: (attended: boolean, q2: string | null) => boolean = isQualifiedLead', "const QUAL: (attended: boolean, q2: string | null) => boolean = (a, q) => a && /ready/i.test(String(q ?? ''))"]],
  bdry: [[BC, "const real = (m: BMessage | null): m is BMessage => !!m && !m.dry_run && m.status !== 'dry_run' && !!m.sent_at", 'const real = (m: BMessage | null): m is BMessage => !!m']],
  bdeliv: [[BC, 'delivered, delivered_rate: ratio(delivered, sent),', 'delivered, delivered_rate: ratio(delivered, delivered),']],
  bbounce: [[BC, 'bounced, bounce_rate: ratio(bounced, sent),', 'bounced, bounce_rate: ratio(bounced, delivered),']],
  bcomplaint: [[BC, '    const threshold = b.complaint_threshold != null && Number.isFinite(own) && own > 0 ? own : opts.fallbackRate\n', '    const threshold = opts.fallbackRate\n']],
  bopen: [[BC, "  return stamped > 0 ? stamped : 'not tracked'\n", '  return stamped\n']],
  bunsub: [[BC, "  for (const r of revokes) if (r.basis !== 'bounce' && r.basis !== 'complaint') credit(unsubBy, r.contact_id, t(r.occurred_at))\n",
    '  for (const r of revokes) for (const s of perContact.get(r.contact_id) ?? []) unsubBy.set(s.broadcast_id, new Set([...(unsubBy.get(s.broadcast_id) ?? []), r.contact_id]))\n']],
  bbooked: [[BC, '  for (const b of bookings) if (String(b.external_id ?? \'\').startsWith(BOOKING_PREFIX)) credit(bookedBy, b.contact_id, t(b.at))\n',
    '  for (const b of bookings) for (const s of perContact.get(b.contact_id) ?? []) bookedBy.set(s.broadcast_id, new Set([...(bookedBy.get(s.broadcast_id) ?? []), b.contact_id + b.at]))\n']],
  bsignup: [
    [BC, "opts.signupHooks.filter((h) => String(h ?? '').trim().toLowerCase() === hook.toLowerCase()).length", 'opts.signupHooks.filter((h) => h === hook).length'],
    [BC, "      signups: hook === null ? null : opts.signupsWaiting", "      signups: hook === null ? 0 : opts.signupsWaiting"],
  ],
  bcsv: [[BC, "  if (typeof v === 'string') return v\n", "  if (typeof v === 'string') return null\n"]],
  attstate: [[ROI, "  if (!(attendees > 0)) return 'waiting_attendance'\n", '']],
  prestate: [[ROI, "  if (now.getTime() < Date.parse(startAt)) return 'registered'\n", '']],
  revdup: [[ROI, '  const use = derived.length ? derived : enrolled\n', '  const use = enrolled\n']],
  winner: [[ROI, '    const winnerFree = isGiveawayWinner(tags) && !(value !== null && value > 0)\n', '    const winnerFree = false\n']],
  stayed: [[ROI, "e.event === 'attended' && isObj(e.metadata) && e.metadata.stayed_to_end === true", "e.event === 'attended'"]],
  walkin: [[ROI, '    if (g.some((c) => attendedIds.has(c.id))) n++\n', '    if (g.some((c) => attendedIds.has(c.id) && attrOf.has(c.id))) n++\n']],
  livetoday: [[ROI, 'live: liveState(a.lastDay, clock)', "live: liveState(a.lastDay, { ...clock, today: kept.reduce((m, r) => (r.date > m ? r.date : m), '') })"]],
  stale: [[ROI, '  return now.getTime() - at <= STALE_IMPORT_HOURS * 3_600_000\n', '  return now.getTime() - at < STALE_IMPORT_HOURS * 3_600_000\n']],
  ctrmark: [[ROI, "  if (r.link_clicks != null && r.link_clicks !== '' && r.clicks != null && r.clicks !== '' && n0(r.link_clicks) > n0(r.clicks)) s.link_over_clicks = (s.link_over_clicks ?? 0) + 1\n", '']],
  exclude: [[ROI, '  const lowered = campaignName.trim().toLowerCase()\n  return entries.some((x) => lowered.includes(x))\n', '  return excludeList.some((x) => campaignName.includes(String(x)))\n']],
  excdefault: [[ROI, '    campaign_name_exclude: Array.isArray(v.campaign_name_exclude)\n', '    campaign_name_exclude: Array.isArray(v.campaign_name_exclude) && v.campaign_name_exclude.length\n']],
  nolead: [
    [ROI, '    if (spent.length < NOLEAD_DAYS) return\n', ''],
    [ROI, '    if (!(views >= NOLEAD_VIEWS && leads === 0)) return\n', '    if (!(views > NOLEAD_VIEWS && leads === 0)) return\n'],
  ],
  noleadwhere: [[ROI, 'banner: lastSpend >= recentFrom', 'banner: true']],
  h7row: [[ROI, "export const HOOK_ROWS = ['H0', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'H7', 'H8', 'H9', 'W1'] as const", "export const HOOK_ROWS = ['H0', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'H8', 'H9', 'W1'] as const"]],
  workbook: [
    [ROI, '  for (const person of groupPeople(cards.slice())) {\n', '  for (const person of cards.map((c) => [c])) {\n'],
    [ROI, "    byHook[hook !== 'organic' ? hook : named ? 'other' : 'organic']++\n", "    byHook[hook !== 'organic' ? hook : 'organic']++\n"],
    [ROI, '    .filter((c) => c.archived_at == null && c.merged_into_id == null)\n', ''],
  ],
  hcalls: [
    [OUT, "    const call = counted('booked').length > 0\n",
      "    let call = counted('booked').length > 0\n    const bk = counted('booked')[0]; const bh = bk && (bk.metadata as any)?.utm_content ? personHook({ utm_content: (bk.metadata as any).utm_content } as any) : null\n    if (bh && first && bh !== personHook(first)) { byHook[bh].calls++; call = false }\n"],
    [OUT, 'inRange(e.at, range) && inWindow(e.at, start, range.windowDays)', 'inRange(e.at, range)'],
  ],
  hcost: [[OUT, 'cost_per_call: cost(c.calls)', 'cost_per_call: cost(c.leads)']],
  hl2c: [[OUT, 'lead_to_call: waiting ? WAITING_ON_IMPORT : per(c.calls, c.leads)', 'lead_to_call: per(c.calls, c.leads) ?? 0']],
  genrol: [[OUT, 'if (enrol) c.enrolments++', 'c.enrolments += enrolled.length']],
  google: [[OUT, '    if (isGoogle(first)) {\n', '    if (false) {\n']],
  gspend: [[OUT, "(spend === 'not imported' ? SPEND_NOT_IMPORTED :", "(spend === 'not imported' ? 0 :"]],
  wnw: [[OUT, '    if (g.some((c) => wnwContactIds.has(c.id))) { wnw++; continue }\n', '    if (g.some((c) => wnwContactIds.has(c.id))) { wnw++ }\n']],
  gguard: [[GSP, '  return missing.length ? { ok: false, found: Array.from(have).sort(), missing } : { ok: true }\n', '  return { ok: true }\n']],
  gmicros: [[GSP, '  return Number.isFinite(m) ? Math.round(m / 10_000) / 100 : 0\n', '  return Number.isFinite(m) ? m : 0\n']],
  gtotal: [[GSP, '  return { rows: rows.filter((r) => !bad.has(r.date)), unbalanced }\n', '  return { rows, unbalanced: [] }\n']],
  gbrand: [[OUT, "    const b = brands[String(r.ad_id ?? '').split(':')[0]]\n",
    "    const b0 = brands[String(r.ad_id ?? '').split(':')[0]]\n    if (b0 === 'wnw') wnw += sp\n    const b = b0 === 'wnw' ? 'np' : b0\n"]],
  gjoin: [[OUT, "const keyOf = (v: unknown) => String(v ?? '').trim().toLowerCase()", "const keyOf = (v: unknown) => String(v ?? '').trim()"]],
  gsecret: [[GSP, '    message: scrubGoogle(String(first?.message ?? err.message ?? `HTTP ${http}`), secrets),', '    message: String(first?.message ?? err.message ?? `HTTP ${http}`),']],
  goidc: [[GSP, '  if (!oidc && !opts.tokenImpl) return { rows: 0, detail: { skipped: NO_OIDC } }\n', '']],
  gsts: [[GSP, '`//iam.googleapis.com/projects/${String(env.GCP_PROJECT_NUMBER', '`//iam.googleapis.com/projects/${String(env.GCP_PROJECT_ID']],
  gbrandutm: [[OUT, "  if (v.toLowerCase() === WNW_UTM_CAMPAIGN) return 'wnw'\n", '']],
  hleadsreg: [[OUT, 'registrantsOf(regRows, g, { testEmails: reg.testEmails })',
    "registrantsOf(regRows, g, { sources: ['klaviyo_cyy', 'zoom_direct', 'meta_lead_form', 'live_page', 'website_workbook'], testEmails: [] })"]],
  bhookmap: [[BC, "{ name: 'CYY Dec 9 H5', hook: 'email_dec9_h5' }", "{ name: 'CYY Dec 9 H5', hook: 'email_dec9_h4' }"]],
  bhookbound: [[BC, 'const hit = n === e || (n.startsWith(e) && /[^a-z0-9]/.test(n.charAt(e.length)))', 'const hit = n.startsWith(e)']],
  hooktest: [
    [BC, "signups === 'waiting on import' ? 'waiting on import' : ratio(signups, r.sent ?? 0)", "signups === 'waiting on import' ? 'waiting on import' : ratio(signups, r.delivered ?? 0)"],
    [BC, '  return out.some((x) => x.broadcast !== null) ? out : null\n', '  out.sort((a, b) => Number(b.clicked) - Number(a.clicked))\n  return out.some((x) => x.broadcast !== null) ? out : null\n'],
  ],
  csv: [[ROI, "  return /[\",\\r\\n]/.test(s) ? `\"${s.replace(/\"/g, '\"\"')}\"` : s\n", '  return s\n']],
}
const RED_OF = {
  rowparse: ['A_HOOK'], w1first: ['A_W1'], baseline: ['A_BASELINE'], include: ['A_INCLUDE'], divzero: ['A_RATIO'],
  leadaction: ['A_LEADS'], upsertkey: ['A_UPSERT'], nygate: ['A_NYGATE'], complaint: ['A_COMPLAINT'], settings: ['A_SETTINGS'],
  tokenleak: ['A_SECRET'], window: ['S_WINDOW'], once: ['S_ONCE'], rowsource: ['S_ROWSOURCE'], qualified: ['S_QUALIFIED'],
  closerate: ['S_CLOSERATE'], webspend: ['S_WEBSPEND'], hooksum: ['S_HOOKSUM'],
  marks: ['R_MARKS'], freq: ['R_FREQ'], csv: ['R_CSV'], speed: ['P_SPEED'], speedwho: ['P_SPEEDWHO'], margin: ['M_MARGIN'],
  capioff: ['C_OFF'], capihash: ['C_HASH'], capiclean: ['C_CLEAN'], capimark: ['C_MARK'],
  attstate: ['S_ATTSTATE'], prestate: ['S_PRESTATE'], revdup: ['S_REVDUP'], winner: ['S_WINNER'], stayed: ['S_STAYED'], walkin: ['S_WALKIN'],
  qualagree: ['S_QUALAGREE'], bdry: ['B_DRY'], bdeliv: ['B_DELIV'], bbounce: ['B_BOUNCE'], bcomplaint: ['B_COMPLAINT'], bopen: ['B_OPEN'],
  bunsub: ['B_UNSUB'], bbooked: ['B_BOOKED'], bsignup: ['B_SIGNUP'], bcsv: ['B_CSV'],
  livetoday: ['L_LIVETODAY'], stale: ['L_STALE'], ctrmark: ['L_CTRMARK'], exclude: ['X_EXCLUDE'], excdefault: ['X_EXCDEFAULT'],
  nolead: ['N_NOLEAD'], noleadwhere: ['N_NOLEADWHERE'],
  h7row: ['H_H7ROW'], workbook: ['W_WORKBOOK'],
  hcalls: ['O_CALLS'], hcost: ['O_COST'], hl2c: ['O_L2C'], genrol: ['O_ENROL'], google: ['O_GOOGLE'], gspend: ['O_GSPEND'], wnw: ['O_WNW'], hleadsreg: ['O_LEADSREG'],
  gguard: ['G_GUARD'], gmicros: ['G_MICROS'], gtotal: ['G_TOTAL'], gbrand: ['G_BRAND'], gjoin: ['G_JOIN'], gsecret: ['G_SECRET'], goidc: ['G_OIDC'], gsts: ['G_STS'], gbrandutm: ['G_BRANDUTM'], bhookmap: ['B_HOOKMAP'], bhookbound: ['B_HOOKBOUND'], hooktest: ['B_HOOKTEST'],
}

const active = H.selectors(TAMPERS)
for (const t of active) if (!TAMPERS[t]) { console.error(`unknown selector ${t}`); process.exit(2) }
const out = H.compile({}, [], 'hub-ads-analytics')
const hits = Object.fromEntries(active.map((t) => [t, 0]))
for (const rel of [ROI, OUT, REG, SP, GSP, CAPI, CONTRACT, BC]) {
  let src = fs.readFileSync(path.join(H.SRC, rel), 'utf8').replace(/\r\n/g, '\n')
  for (const t of active) for (const [file, from, to] of TAMPERS[t]) {
    if (file !== rel) continue
    if (!src.includes(from)) { console.error(`dead anchor: ${t} in ${file}`); process.exit(2) }
    src = src.split(from).join(to); hits[t]++
  }
  const js = ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true } }).outputText
  const dest = path.join(out, rel.replace(/\.ts$/, '.js'))
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  fs.writeFileSync(dest, js)
}
for (const t of active) if (hits[t] < TAMPERS[t].length) { console.error(`dead anchor: ${t} matched ${hits[t]} of ${TAMPERS[t].length}`); process.exit(2) }
const load = H.install(out)
const roi = load(ROI)
const spend = load(SP)
const capi = load(CAPI)
const contract = load(CONTRACT)
const bc = load(BC)
const outc = load(OUT)
const gsp = load(GSP)

const rows = []
const check = (id, ok, got) => rows.push({ id, ok: !!ok, got })
// exact: a number must be that number (Infinity and NaN are not null), an object must match field for field
const same = (got, want) => (want !== null && typeof want === 'object' ? JSON.stringify(got) === JSON.stringify(want) : Object.is(got, want))
const all = (cases) => cases.every(([, got, want]) => same(got, want))
const bad = (cases) => cases.filter(([, got, want]) => !same(got, want)).map(([name, got]) => ({ name, got: typeof got === 'number' ? String(got) : got }))
const run = (id, cases) => check(id, all(cases), bad(cases))
// hub_ads include and exclude lists as the roi.ts spend functions take them
const LISTS = (include, exclude = []) => ({ campaign_name_include: include, campaign_name_exclude: exclude })

;(async () => {
  const { rowOf, includeCampaign, ratio, line, perPerson, complaintAlert, parseHubAds, HUB_ADS_DEFAULTS } = roi

  run('A_HOOK', [
    ['ad name H3', rowOf('NP_Live_H3_cold_video', null, 'spend'), 'H3'],
    ['bare H0 (Klaviyo form)', rowOf('H0', null, 'contact'), 'H0'],
    ['lower case', rowOf('np_live_h5_warm_static', null, 'spend'), 'H5'],
    ['H7 (Dec 5 ads)', rowOf('NP_Live_H7_Overstimulated_US-CA_woodsvideo', null, 'spend'), 'H7'],
    ['H10 is not a hook', rowOf('NP_Live_H10_cold_video', null, 'contact'), 'organic'],
    ['H8 and H9 are hooks', [rowOf('NP_Live_H8_cold_video', null, 'contact'), rowOf('control_h9', null, 'spend')], ['H8', 'H9']],
    ['H10 is not a hook', rowOf('H10', null, 'contact'), 'organic'],
    ['W12 is not W1', rowOf('W12', null, 'contact'), 'organic'],
  ])

  run('A_W1', [
    ['W1 in the ad name beats H3', rowOf('NP_Live_H3_W1_video', null, 'spend'), 'W1'],
    ['W1 in the ad set name beats H3', rowOf('NP_Live_H3_cold_video', 'CYY_W1_retarget', 'spend'), 'W1'],
    ['bare W1 (Klaviyo form)', rowOf('W1', null, 'contact'), 'W1'],
  ])

  run('A_BASELINE', [
    ['October webinar copy', rowOf('OCT 10/20 webinar 1 - Copy', null, 'spend'), 'baseline'],
    ['DM webinar', rowOf('DM | Nov webinar', 'Broad', 'spend'), 'baseline'],
    ['contact, empty name', rowOf('', null, 'contact'), 'organic'],
    ['contact, no ad', rowOf(null, null, 'contact'), 'organic'],
  ])

  run('A_INCLUDE', [
    ['empty list keeps all', includeCampaign('NP Choose Your Year Dec 15', []), true],
    ['empty list keeps a null name', includeCampaign(null, []), true],
    ['blank entries are an empty list', includeCampaign('Anything', ['  ', '']), true],
    ['entry matches, case and spaces ignored', includeCampaign('NP Choose Your Year Dec 15', ['  choose your YEAR ']), true],
    ['other campaign left out', includeCampaign('Sensorium retarget', ['choose your year']), false],
    ['null name left out by a list', includeCampaign(null, ['choose your year']), false],
  ])

  const zero = line({ spend: 100, impressions: 0, link_clicks: 0, leads_reported: 0 })
  run('A_RATIO', [
    ['cost per lead, 0 leads', zero.cost_per_lead, null],
    ['CPM, 0 impressions', zero.cpm, null],
    ['link CTR, 0 impressions', zero.link_ctr, null],
    ['5 / 0', ratio(5, 0), null],
    ['0 / 0', ratio(0, 0), null],
    ['10 / 4', ratio(10, 4), 2.5],
    ['per person, 1250 / 5', perPerson(1250, 5), 250],
    ['CPM, 12.5 on 5000', line({ spend: 12.5, impressions: 5000, link_clicks: 50, leads_reported: 2 }).cpm, 2.5],
  ])

  const { leadsFromActions, mapInsightRow, spendDue } = spend
  const fixture = {
    campaign_id: '120200000000003', campaign_name: 'NP Choose Your Year Dec 15', adset_id: '120200000000002', adset_name: 'CYY_cold',
    ad_id: '120200000000001', ad_name: 'NP_Live_H3_cold_video', date_start: '2026-12-04', date_stop: '2026-12-04',
    spend: '41.37', impressions: '5210', clicks: '140', inline_link_clicks: '88', reach: '4302',
    actions: [{ action_type: 'link_click', value: '88' }, { action_type: 'video_view', value: '1902' },
      { action_type: 'lead', value: '3' }, { action_type: 'offsite_conversion.fb_pixel_lead', value: '3' }],
  }
  const mapped = mapInsightRow(fixture, 'ORG', '2026-12-05T11:05:00.000Z')
  run('A_LEADS', [
    ['lead and pixel lead count once', leadsFromActions(fixture.actions), 3],
    ['pixel lead alone', leadsFromActions([{ action_type: 'offsite_conversion.fb_pixel_lead', value: '2' }]), 2],
    ['on-Facebook grouped and leadgen count once', leadsFromActions([{ action_type: 'onsite_conversion.lead_grouped', value: '4' }, { action_type: 'leadgen_grouped', value: '4' }]), 4],
    ['no lead action', leadsFromActions([{ action_type: 'link_click', value: '9' }]), 0],
    ['no actions', leadsFromActions(undefined), 0],
    ['mapped leads', mapped && mapped.leads_reported, 3],
    ['mapped spend', mapped && mapped.spend, 41.37],
    ['mapped link clicks', mapped && mapped.link_clicks, 88],
    ['mapped 3 second plays', mapped && mapped.video_3s_plays, 1902],
    ['raw is the row as sent', mapped && mapped.raw === fixture, true],
    ['no ad id, no row', mapInsightRow({ date_start: '2026-12-04' }, 'ORG', 'x'), null],
  ])

  // the import, against a fake Graph API and a fake table keyed by whatever conflict key the import sends
  process.env.META_SYSTEM_USER_TOKEN = 'TESTTOKEN0123456789'
  process.env.META_AD_ACCOUNT_ID = '1234567890'
  const sleep = () => Promise.resolve()
  const insight = (ad, day) => ({ ...fixture, ad_id: ad, ad_name: `NP_Live_H${ad === 'A' ? 1 : 2}_cold_video`, date_start: day, date_stop: day })
  const pages = (url) => {
    if (url.includes('after=p2')) return { data: [insight('B', '2026-12-10')] }
    return { data: [insight('A', '2026-12-09'), insight('A', '2026-12-10')], paging: { next: 'https://graph.facebook.com/v25.0/act_1234567890/insights?access_token=TESTTOKEN0123456789&after=p2' } }
  }
  const okFetch = async (url) => ({ status: 200, json: async () => pages(url) })
  const table = new Map(), keys = []
  const db = H.stubDb({}, {
    table: (name, ops) => {
      const up = ops.find((o) => o[0] === 'upsert')
      if (name === 'ad_spend_daily' && up) {
        const [batch, opt] = up[1]; keys.push(opt.onConflict)
        for (const r of batch) table.set(opt.onConflict.split(',').map((c) => r[c]).join('|'), r)
        return { error: null }
      }
      if (name === 'ad_spend_daily') return { data: null, count: table.size, error: null }
      if (name === 'job_runs') return { data: [], error: null }
      return undefined
    },
  })
  const now = new Date('2026-12-10T16:00:00Z')
  const first = await spend.importSpend(db, { days: 2, now, fetchImpl: okFetch, sleep })
  const second = await spend.importSpend(db, { days: 2, now, fetchImpl: okFetch, sleep })
  run('A_UPSERT', [
    ['first run rows', first.rows, 3],
    ['second run rows', second.rows, 3],
    ['table rows after two runs', table.size, 3],
    ['conflict key', Array.from(new Set(keys)), ['org_id,platform,date,ad_id']],
    ['window', first.detail.window, { since: '2026-12-09', until: '2026-12-10' }],
  ])

  run('A_NYGATE', [
    ['10:05 UTC in winter is 5:05 AM', spendDue(new Date('2026-01-15T10:05:00Z')), false],
    ['11:05 UTC in winter is 6:05 AM', spendDue(new Date('2026-01-15T11:05:00Z')), true],
    ['10:05 UTC in summer is 6:05 AM', spendDue(new Date('2026-07-15T10:05:00Z')), true],
    ['11:05 UTC in summer is 7:05 AM', spendDue(new Date('2026-07-15T11:05:00Z')), false],
  ])

  run('A_COMPLAINT', [
    ['at the rate (1 in 1000)', complaintAlert(1, 1000, 0.001), false],
    ['over the rate (2 in 1000)', complaintAlert(2, 1000, 0.001), true],
    ['nothing delivered', complaintAlert(1, 0, 0.001), false],
    ['nothing at all', complaintAlert(0, 0, 0.001), false],
  ])

  const kept = parseHubAds({ extra: 'x', program_prices: { phase1: -1, other: 2 } })
  run('A_SETTINGS', [
    ['cohort_size 0 is invalid', parseHubAds({ cohort_size: 0 }).cohort_size, 5],
    ['missing key gets its default', parseHubAds({}).phase1_cost, 550],
    ['missing cohort_size gets its default', parseHubAds({ phase1_cost: 600 }).cohort_size, 5],
    ['a valid value passes', parseHubAds({ cohort_size: 3 }).cohort_size, 3],
    ['not an object is all defaults', parseHubAds(null), HUB_ADS_DEFAULTS],
    ['unknown key kept', kept.extra, 'x'],
    ['negative price replaced', kept.program_prices.phase1, 3297],
    ['unknown price key kept', kept.program_prices.other, 2],
    ['rate above 1 replaced', parseHubAds({ complaint_alert_rate: 2 }).complaint_alert_rate, 0.001],
    ['window 0 replaced', parseHubAds({ attribution_window_days: 0 }).attribution_window_days, 30],
    ['include list not an array', parseHubAds({ campaign_name_include: 'x' }).campaign_name_include, []],
  ])

  const refuse = async () => ({ status: 400, json: async () => ({ error: { message: 'Invalid OAuth access token TESTTOKEN0123456789 (access_token=TESTTOKEN0123456789). Requires Advanced Access.', type: 'OAuthException', code: 190, fbtrace_id: 'x' } }) })
  const failed = await spend.importSpend(H.stubDb({}, { table: (name) => (name === 'ad_spend_daily' ? { data: null, count: 0, error: null } : { data: [], error: null }) }), { days: 1, now, fetchImpl: refuse, sleep })
  const text = JSON.stringify(failed.detail)
  run('A_SECRET', [
    ['code recorded', failed.detail.meta_error && failed.detail.meta_error.code, 190],
    ['type recorded', failed.detail.meta_error && failed.detail.meta_error.type, 'OAuthException'],
    ['access tier refusal flagged', failed.detail.meta_error && failed.detail.meta_error.access_mode, true],
    ['token absent', text.includes('TESTTOKEN0123456789'), false],
    ['no access_token value', /access_token=(?!\[token\])/.test(text), false],
  ])

  // ── Friday report: readiness marks, frequency, CSV ──
  {
    const { readiness, frequencyAtLeast, adTable } = roi
    const mk = (impressions, leads_reported, spend, frequency = null) => readiness({ impressions, leads_reported, spend, frequency })
    run('R_MARKS', [
      ['1,000 impressions is an early read', mk(1000, 0, 0), ['Early read']],
      ['999 is not', mk(999, 0, 0), []],
      ['19 leads with $150 is decision ready', mk(0, 19, 150), ['Decision ready']],
      ['19 leads with $149.99 is not', mk(0, 19, 149.99), []],
      ['20 leads with $0 is', mk(0, 20, 0), ['Decision ready']],
      ['frequency 3 is not fatigue', mk(0, 0, 0, 3), []],
      ['frequency 3.01 is fatigue watch', mk(0, 0, 0, 3.01), ['Fatigue watch']],
    ])
    const day = (date, reach) => ({ date, ad_id: 'AD1', campaign_name: 'C', adset_name: 'S', ad_name: 'NP_Live_W1_video', spend: 10, impressions: 600, link_clicks: 0, leads_reported: 0, reach, video_3s_plays: null })
    const ads = adTable([day('2026-12-04', 300), day('2026-12-05', 100)], LISTS(['c']), { today: '2026-12-05', lastImportedAt: '2026-12-05T11:05:00.000Z', now: new Date('2026-12-05T15:00:00.000Z') })
    run('R_FREQ', [
      ['two days, 1200 over 300 plus 100', frequencyAtLeast(1200, [300, 100]), 3],
      ['by ad table', ads[0] && ads[0].frequency, 3],
    ])
    const { csvCell, toCsv } = roi
    // a minimal RFC 4180 reader, to prove what was written reads back as it was
    const parse = (text) => {
      const out = [[]]; let cell = '', q = false
      for (let i = 0; i < text.length; i++) {
        const ch = text[i]
        if (q) { if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++ } else if (ch === '"') q = false; else cell += ch }
        else if (ch === '"') q = true
        else if (ch === ',') { out[out.length - 1].push(cell); cell = '' }
        else if (ch === '\r' && text[i + 1] === '\n') { out[out.length - 1].push(cell); cell = ''; out.push([]); i++ }
        else cell += ch
      }
      if (cell || out[out.length - 1].length) out[out.length - 1].push(cell)
      if (!out[out.length - 1].length) out.pop()
      return out
    }
    const name = 'NP_Live_H3_cold, "big" hook\nsecond line'
    const back = parse(toCsv([['Ad name', 'Spend'], [name, 12.5], ['plain', null]]))
    run('R_CSV', [
      ['ad name round-trips', back[1] && back[1][0], name],
      ['the row keeps two cells', back[1] && back[1].length, 2],
      ['three lines', back.length, 3],
      ['a plain cell is not quoted', csvCell('plain'), 'plain'],
      ['null is empty', csvCell(null), ''],
    ])
  }

  // ── webinar scorecard: hand-written rows ──
  const { scorecard, inWindow, inWebinarRow, closeRate, webinarSpend } = roi
  const NOSPEND = webinarSpend([], LISTS([]), '2026-12-15')
  const T0 = '2026-12-01T12:00:00.000Z'
  // one card per person unless a test says otherwise: its own email, no phone
  const person = (id, extra = {}) => ({ id, email: `${id}@example.com`, phone: null, tags: [], ...extra })
  const attr = (contact_id, source = 'klaviyo_cyy', extra = {}) => ({ contact_id, source, first_touch_at: T0, ad_name: null, adset_name: null, utm_content: null, ...extra })
  const ev = (contact_id, event, at = T0) => ({ contact_id, event, at })

  {
    const cs = [person('wa'), person('wb')]
    const r = scorecard(cs, [attr('wa'), attr('wb')], [ev('wa', 'booked', '2026-12-31T12:00:00.000Z'), ev('wb', 'booked', '2026-12-31T12:00:01.000Z')], 30, NOSPEND).row
    run('S_WINDOW', [
      ['boundary instant counts', inWindow('2026-12-31T12:00:00.000Z', T0, 30), true],
      ['a second later does not', inWindow('2026-12-31T12:00:01.000Z', T0, 30), false],
      ['calls booked', r.booked, 1],
      ['booked outside the window', r.outside.booked, 1],
    ])
  }

  {
    const cs = [
      { id: 'o1', email: 'pat@example.com', phone: '+1 (828) 421-5174', tags: [] },
      { id: 'o2', email: 'pat.work@example.com', phone: '8284215174', tags: [] },
      person('o3'),
    ]
    const r = scorecard(cs, [attr('o1'), attr('o2', 'zoom_direct'), attr('o3')], [], 30, NOSPEND).row
    run('S_ONCE', [['registrants (two cards of one person, one other)', r.registrants, 2]])
  }

  {
    const cs = [person('r1'), person('r2'), person('r3'), person('r4')]
    const r = scorecard(cs, [attr('r1', 'meta_lead_form'), attr('r2', 'participant_import'), attr('r3', 'university')], [], 30, NOSPEND).row
    run('S_ROWSOURCE', [
      ['registrants (meta lead only)', r.registrants, 1],
      ['participant_import is not a registrant source', inWebinarRow('participant_import'), false],
      ['university is not a registrant source', inWebinarRow('university'), false],
      ['live_page is', inWebinarRow('live_page'), true],
    ])
  }

  {
    const LATER = '2026-12-01T13:00:00.000Z'
    // qa1 and qa2 are one person (same phone): the first card has no q2, the second answered ready_now and attended
    const cs = [
      person('qa1', { phone: '+1 828 555 7001' }), person('qa2', { email: 'qa.other@example.com', phone: '8285557001' }),
      person('qb'), person('qc'),
    ]
    const at = [attr('qa1'), attr('qa2', 'zoom_direct', { first_touch_at: LATER, q2: 'ready_now' }), attr('qb', 'klaviyo_cyy', { q2: 'Ready now' }), attr('qc', 'klaviyo_cyy', { q2: 'just_exploring' })]
    const r = scorecard(cs, at, [ev('qa2', 'attended'), ev('qc', 'attended')], 30, NOSPEND).row
    run('S_QUALIFIED', [
      ['personQ2: the earliest card that has a q2', roi.personQ2([at[0], at[1]]), 'ready_now'],
      ['personQ2: none', roi.personQ2([at[0], undefined]), null],
      ['qualified leads (q2 from the second card; not attended and just exploring are not)', r.qualified, 1],
    ])
  }

  {
    // Part 2: the scorecard's count equals isQualifiedLead (src/lib/ads/contract.ts) on the same rows
    const Q2S = ['ready_now', 'in_the_next_few_months', 'just_exploring', null]
    const cs = [], at = [], evs = [], direct = []
    Q2S.forEach((q2, i) => [true, false].forEach((went) => {
      const id = `qq${i}${went ? 'a' : 'n'}`
      cs.push(person(id)); at.push(attr(id, 'klaviyo_cyy', { q2 }))
      if (went) evs.push(ev(id, 'attended'))
      direct.push(contract.isQualifiedLead(went, q2))
    }))
    const r = scorecard(cs, at, evs, 30, NOSPEND).row
    run('S_QUALAGREE', [
      ['scorecard count equals isQualifiedLead count', r.qualified, direct.filter(Boolean).length],
      ['two qualify', r.qualified, 2],
    ])
  }

  {
    const cs = [person('c1'), person('c2'), person('c3')]
    const none = scorecard(cs, [attr('c1'), attr('c2'), attr('c3')], [ev('c1', 'booked')], 30, NOSPEND).row
    const some = scorecard(cs, [attr('c1'), attr('c2'), attr('c3')], [ev('c1', 'held'), ev('c2', 'held'), ev('c1', 'enrolled')], 30, NOSPEND).row
    run('S_CLOSERATE', [
      ['no held call', closeRate(0, 0), 'n/a'],
      ['a buyer with no held call', closeRate(1, 0), 'n/a'],
      ['1 buyer over 2 held', closeRate(1, 2), 0.5],
      ['row, no held call', none.close_rate, 'n/a'],
      ['row, 1 buyer over 2 held', some.close_rate, 0.5],
    ])
  }

  {
    const C = 'NP Choose Your Year Dec 15'
    const sp = (date, ad_name, spend) => ({ date, campaign_name: C, adset_name: 'CYY_warm', ad_name, spend, impressions: 0, link_clicks: 0, leads_reported: 0 })
    const w = webinarSpend([
      sp('2026-12-14', 'NP_Live_W1_video', 10), sp('2026-12-15', 'NP_Live_W1_static', 5),
      sp('2026-12-16', 'NP_Live_W1_video', 7), sp('2026-12-10', 'OCT 10/20 webinar 1 - Copy', 20),
    ], LISTS(['choose your year']), '2026-12-15')
    run('S_WEBSPEND', [
      ['total through Dec 15, hook ads only', w.total, 15],
      ['W1', w.byHook.W1, 15],
    ])
  }

  {
    const cs = [person('h1'), person('h2'), person('h3'), person('h4')]
    const at = [attr('h1', 'meta_lead_form', { ad_name: 'NP_Live_H3_cold_video' }), attr('h2', 'klaviyo_cyy', { utm_content: 'W1' }), attr('h3'), attr('h4', 'live_page', { utm_content: 'spring' })]
    const evs = [ev('h3', 'attended'), ev('h3', 'booked'), ev('h3', 'held'), ev('h3', 'enrolled'), ev('h1', 'attended'), ev('h4', 'booked', '2027-03-01T00:00:00.000Z')]
    const card = scorecard(cs, at, evs, 30, NOSPEND)
    const sum = (k) => card.hooks.reduce((n, h) => n + h[k], 0)
    const sumOut = (k) => card.hooks.reduce((n, h) => n + h.outside[k], 0)
    run('S_HOOKSUM', [
      ['one row per HOOK_ROWS entry plus organic', card.hooks.length, roi.HOOK_ROWS.length + 1],
      ...['registrants', 'attendees', 'qualified', 'booked', 'held', 'buyers'].map((k) => [`${k} add up`, sum(k), card.row[k]]),
      ...['booked', 'held', 'buyers'].map((k) => [`outside ${k} add up`, sumOut(k), card.row.outside[k]]),
    ])
  }

  // ── scorecard second pass ──
  {
    const { scoreState } = roi
    const START = '2026-12-15T17:00:00.000Z'
    const after = new Date('2026-12-15T19:00:00.000Z'), atStart = new Date(START), before = new Date('2026-12-14T19:00:00.000Z')
    const cs = [person('t1'), person('t2')]
    const noAtt = scorecard(cs, [attr('t1'), attr('t2')], [ev('t1', 'booked')], 30, NOSPEND).row
    const oneAtt = scorecard(cs, [attr('t1'), attr('t2')], [ev('t1', 'attended')], 30, NOSPEND).row
    run('S_ATTSTATE', [
      ['after start, no attended event', scoreState(noAtt.registrants, noAtt.attendees, START, after), 'waiting_attendance'],
      ['at the start instant, no attended event', scoreState(noAtt.registrants, noAtt.attendees, START, atStart), 'waiting_attendance'],
      ['after start, one attended', scoreState(oneAtt.registrants, oneAtt.attendees, START, after), 'ready'],
    ])
    run('S_PRESTATE', [
      ['before start, registrants', scoreState(noAtt.registrants, noAtt.attendees, START, before), 'registered'],
      ['before start, an attended row', scoreState(oneAtt.registrants, oneAtt.attendees, START, before), 'registered'],
      ['no person', scoreState(0, 0, START, before), 'waiting'],
    ])
  }

  {
    const enr = (contact_id, external_id, value) => ({ contact_id, event: 'enrolled', at: T0, external_id, value })
    const cs = [person('d1'), person('d2'), person('d3')]
    const at3 = [attr('d1'), attr('d2'), attr('d3')]
    const twice = scorecard([cs[0]], [at3[0]], [enr('d1', 'payment:p1', 3297), enr('d1', 'univ-pay-000456', 3297)], 30, NOSPEND).row
    const two = scorecard([cs[1]], [at3[1]], [enr('d2', 'payment:p2', 550), enr('d2', 'payment:p3', '2747')], 30, NOSPEND).row
    const plain = scorecard([cs[2]], [at3[2]], [enr('d3', 'univ-pay-1', 1000), enr('d3', null, 500)], 30, NOSPEND).row
    run('S_REVDUP', [
      ['one purchase written twice', twice.margin.revenue, 3297],
      ['one buyer', twice.buyers, 1],
      ['two payment: rows add up', two.margin.revenue, 3297],
      ['no payment: row, the others add up', plain.margin.revenue, 1500],
      ['one payment: id on two cards counts once', roi.personRevenue([{ external_id: 'payment:p9', value: 3297 }, { external_id: 'payment:p9', value: 3297 }]), 3297],
    ])
  }

  {
    const cs = [person('g1', { tags: ['giveaway_winner:phase1'] }), person('g2')]
    const evs = [ev('g1', 'held'), { contact_id: 'g1', event: 'enrolled', at: T0, value: null }, ev('g2', 'held'), { contact_id: 'g2', event: 'enrolled', at: T0, value: 3297 }]
    const r = scorecard(cs, [attr('g1'), attr('g2')], evs, 30, NOSPEND, roi.HUB_ADS_DEFAULTS).row
    run('S_WINNER', [
      ['buyers', r.buyers, 1],
      ['close rate, 1 buyer over 2 held', r.close_rate, 0.5],
      ['Giveaway delivery', r.margin.giveaway_delivery, 550],
      ['winners left out', r.winners_left_out, 1],
      ['revenue', r.margin.revenue, 3297],
    ])
  }

  {
    const att = (contact_id, stayed) => ({ contact_id, event: 'attended', at: T0, metadata: { minutes: 45, stayed_to_end: stayed, matched_by: 'email', meeting_id: 'm1' } })
    const cs = [person('y1'), person('y2'), person('y3')]
    const r = scorecard(cs, [attr('y1'), attr('y2'), attr('y3', 'zoom_direct', { zoom_registrant_id: 'zr1' })], [att('y1', true), att('y2', false)], 30, NOSPEND).row
    run('S_STAYED', [
      ['stayed to end', r.stayed, 1],
      ['live attendees', r.attendees, 2],
      ['registered on Zoom', r.zoom_registered, 1],
    ])
  }

  {
    const cs = [person('k1'), person('k2'), person('k3')]
    const card = scorecard(cs, [attr('k1'), attr('k2')], [ev('k1', 'attended'), ev('k3', 'attended')], 30, NOSPEND)
    run('S_WALKIN', [
      ['registrants unchanged', card.row.registrants, 2],
      ['attended without registering', card.walk_ins, 1],
      ['not in live attendees', card.row.attendees, 1],
    ])
  }

  // ── Broadcasts ──
  {
    const { broadcastRows, broadcastCsvLines, BROADCAST_CSV_HEAD } = bc
    const B0 = Date.parse('2026-12-09T15:00:00.000Z'), D = 86_400_000
    const iso = (ms) => new Date(ms).toISOString()
    const msg = (sentMs, extra = {}) => ({ dry_run: false, status: 'sent', claimed_at: iso(sentMs), sent_at: iso(sentMs), delivered_at: null, bounced_at: null, complained_at: null, opened_at: null, clicked_at: null, ...extra })
    const snd = (broadcast_id, contact_id, m) => ({ broadcast_id, contact_id, status: 'sent', message: m })
    const bcast = (id, name, extra = {}) => ({ id, name, kind: 'one_off', status: 'sent', complaint_threshold: 0.001, campaign_id: `camp-${id}`, dry_run_result: null, ...extra })
    const OPTS = { fallbackRate: 0.001, signupsWaiting: false, signupHooks: [] }
    const rowOf = (rows, id) => rows.find((r) => r.id === id)

    // dry run only
    {
      const dry = (c) => ({ broadcast_id: 'DR', contact_id: c, status: 'dry_run', message: { ...msg(B0), dry_run: true, status: 'dry_run' } })
      const r = rowOf(broadcastRows([bcast('DR', 'Nonprod rehearsal', { status: 'dry_run', dry_run_result: { counts: { audience: 4, would_send: 3 } } })], [dry('a'), dry('b'), dry('c')], [], [], OPTS), 'DR')
      run('B_DRY', [
        ['a dry run row', r && r.dry_run, true],
        ['would send', r && r.would_send, 3],
        ['no sent count', r && r.sent, null],
        ['no rate', r && r.delivered_rate, null],
      ])
    }

    // 300 sent, 290 delivered, 6 bounced
    {
      const sends = Array.from({ length: 300 }, (_, i) => snd('F', `f${i}`, msg(B0 + i * 1000, i < 290 ? { delivered_at: iso(B0 + i * 1000 + 60_000) } : i < 296 ? { bounced_at: iso(B0 + i * 1000 + 60_000) } : {})))
      const r = rowOf(broadcastRows([bcast('F', 'Three hundred')], sends, [], [], OPTS), 'F')
      run('B_DELIV', [['delivered', r.delivered, 290], ['delivered rate over sent', r.delivered_rate, 290 / 300]])
      run('B_BOUNCE', [['bounced', r.bounced, 6], ['bounce rate over sent', r.bounce_rate, 6 / 300]])
      const tenSends = Array.from({ length: 10 }, (_, i) => snd('O', `o${i}`, msg(B0, { delivered_at: iso(B0 + 1000), opened_at: i === 0 ? iso(B0 + 5000) : null })))
      const o = rowOf(broadcastRows([bcast('O', 'Opened once')], tenSends, [], [], OPTS), 'O')
      run('B_OPEN', [
        ['no open stamp: not tracked', r.opened, 'not tracked'], ['open rate not tracked', r.open_rate, 'not tracked'],
        ['no click stamp: not tracked', r.clicked, 'not tracked'], ['click rate not tracked', r.click_rate, 'not tracked'],
        ['one open', o.opened, 1], ['open rate', o.open_rate, 0.1],
      ])
    }

    // complaint thresholds
    {
      const many = (id, n, complaints) => Array.from({ length: n }, (_, i) => snd(id, `${id}${i}`, msg(B0, { delivered_at: iso(B0 + 1000), complained_at: i < complaints ? iso(B0 + 2000) : null })))
      const none = Array.from({ length: 5 }, (_, i) => snd('N', `n${i}`, msg(B0, { complained_at: i === 0 ? iso(B0 + 2000) : null })))
      const rows = broadcastRows([bcast('T', 'Own threshold', { complaint_threshold: 0.01 }), bcast('U', 'No threshold', { complaint_threshold: null }), bcast('N', 'Nothing delivered')],
        [...many('T', 200, 1), ...many('U', 200, 1), ...none], [], [], OPTS)
      run('B_COMPLAINT', [
        ['own 1% threshold: 0.5% is no alert', rowOf(rows, 'T').complaint_alert, false],
        ['threshold shown is its own', rowOf(rows, 'T').complaint_threshold, 0.01],
        ['no own threshold: hub_ads 0.1% alerts', rowOf(rows, 'U').complaint_alert, true],
        ['nothing delivered never alerts', rowOf(rows, 'N').complaint_alert, false],
      ])
    }

    // unsubscribes: A at day 0, B at day 5 (u3 only)
    {
      const sends = ['u1', 'u2', 'u3', 'u4', 'u5'].map((c) => snd('A', c, msg(B0))).concat([snd('B', 'u3', msg(B0 + 5 * D))])
      const rv = (contact_id, ms, basis = 'unsubscribe') => ({ contact_id, occurred_at: iso(ms), basis })
      const rows = broadcastRows([bcast('A', 'First'), bcast('B', 'Second')], sends,
        [rv('u1', B0 - D), rv('u2', B0 + 15 * D), rv('u3', B0 + 6 * D), rv('u4', B0 + 2 * D), rv('u5', B0 + D, 'complaint')], [], OPTS)
      run('B_UNSUB', [['first broadcast: u4 only', rowOf(rows, 'A').unsubscribed, 1], ['second broadcast: u3', rowOf(rows, 'B').unsubscribed, 1]])
    }

    // bookings
    {
      const sends = ['k1', 'k2', 'k3', 'k4', 'k5'].map((c) => snd('K', c, msg(B0)))
      const bk = (contact_id, ms, external_id = `booking:${contact_id}-${ms}`) => ({ contact_id, at: iso(ms), external_id })
      const rows = broadcastRows([bcast('K', 'Bookings')], sends,
        [], [bk('k1', B0 - D), bk('k2', B0 + 15 * D), bk('k3', B0 + D, 'univ-123'), bk('k4', B0 + D), bk('k4', B0 + 2 * D), bk('k5', B0 + 3 * D)], OPTS)
      run('B_BOOKED', [['booked (k4 once, k5)', rowOf(rows, 'K').booked, 2]])
    }

    // sign-ups
    {
      const one = (id) => [snd(id, `${id}c`, msg(B0))]
      const hooks = ['SENSORIUM_DEC9', 'sensorium_dec9', ' Sensorium_Dec9 ', 'other', null]
      const rows = broadcastRows([bcast('S', 'Sensorium, Dec 9'), bcast('X', 'Other news')], [...one('S'), ...one('X')], [], [], { ...OPTS, signupHooks: hooks })
      const waiting = broadcastRows([bcast('S', 'Sensorium, Dec 9')], one('S'), [], [], { ...OPTS, signupsWaiting: true, signupHooks: hooks })
      run('B_SIGNUP', [
        ['case ignored: three sign-ups', rowOf(rows, 'S').signups, 3],
        ['the hook key', rowOf(rows, 'S').hook, 'sensorium_dec9'],
        ['no hook key: a dash', rowOf(rows, 'X').signups, null],
        ['waiting on import', rowOf(waiting, 'S').signups, 'waiting on import'],
      ])
    }

    // CSV from a hand-written row
    {
      const row = {
        id: 'R', name: 'Sensorium, Dec 9', kind: 'one_off', status: 'sent', dry_run: false, would_send: null,
        first_sent_at: '2026-12-09T15:00:00.000Z', last_sent_at: '2026-12-09T17:30:00.000Z', sending: false, sent: 300, audience: 1262,
        delivered: 290, delivered_rate: 290 / 300, bounced: 6, bounce_rate: 0.02, complained: 0, complaint_rate: 0, complaint_threshold: 0.001, complaint_alert: false,
        opened: 'not tracked', open_rate: 'not tracked', clicked: 'not tracked', click_rate: 'not tracked',
        unsubscribed: 2, booked: 1, hook: 'sensorium_dec9', signups: 'waiting on import', counter_differences: [],
      }
      const line = broadcastCsvLines([row])[0]
      const cell = (h) => line[BROADCAST_CSV_HEAD.indexOf(h)]
      run('B_CSV', [
        ['opened', cell('Opened'), 'not tracked'],
        ['open rate', cell('Open rate (%)'), 'not tracked'],
        ['click rate', cell('Click rate (%)'), 'not tracked'],
        ['sign-ups', cell('Choose Your Year sign-ups'), 'waiting on import'],
        ['delivered rate as a percent number', cell('Delivered rate (%)'), 96.67],
        ['first send in New York', cell('First send (New York)'), '2026-12-09 10:00'],
        ['one cell per header', line.length, BROADCAST_CSV_HEAD.length],
      ])
    }
  }

  // ── Conversions API ──
  {
    const crypto = require('crypto')
    const hash = (x) => crypto.createHash('sha256').update(x, 'utf8').digest('hex')
    const { sendConversions, buildEvent, normEmail, normPhone } = capi
    const ADS = { ...roi.HUB_ADS_DEFAULTS, dataset_id: '123456789', capi_enabled: true }
    const QNOW = new Date('2026-12-20T15:00:00Z')
    const queue = [
      { id: 'E1', contact_id: 'K1', event: 'booked', at: '2026-12-18T15:00:00Z', value: null },
      { id: 'E2', contact_id: 'K1', event: 'enrolled', at: '2026-12-19T15:00:00Z', value: 3297 },
    ]
    const setup = (status, body) => {
      const posts = [], updates = [], reads = []
      const db = H.stubDb({}, {
        table: (name, ops) => {
          const up = ops.find((o) => o[0] === 'update')
          if (up) { updates.push({ name, set: up[1][0], ids: (ops.find((o) => o[0] === 'in') || [])[1] }); return { error: null } }
          reads.push(name)
          if (name === 'ad_events') return { data: queue, error: null }
          if (name === 'contacts') return { data: [{ id: 'K1', email: 'pat@example.com', phone: '8284215174' }], error: null }
          return { data: [], error: null }
        },
      })
      const fetchImpl = async (url, init) => { posts.push({ url, body: JSON.parse(init.body) }); return { status, json: async () => body } }
      return { db, posts, updates, reads, fetchImpl, sleep: () => Promise.resolve() }
    }

    const off = setup(200, { events_received: 2 })
    const r1 = await sendConversions(off.db, { ...ADS, capi_enabled: false }, { now: QNOW, fetchImpl: off.fetchImpl, sleep: off.sleep })
    const r2 = await sendConversions(off.db, { ...ADS, dataset_id: '  ' }, { now: QNOW, fetchImpl: off.fetchImpl, sleep: off.sleep })
    run('C_OFF', [
      ['switch off: skipped', r1.detail.skipped, 'capi_enabled is off'],
      ['no dataset: skipped', r2.detail.skipped, 'dataset_id is empty'],
      ['fetch never called', off.posts.length, 0],
      ['no table read', off.reads.length, 0],
    ])

    const ev = buildEvent({ id: 'E9', contact_id: 'K', event: 'booked', at: '2026-12-18T15:00:00Z' }, { id: 'K', email: '  Pat.Smith@Example.COM ', phone: '(828) 421-5174' })
    run('C_HASH', [
      ['email normalised', normEmail('  Pat.Smith@Example.COM '), 'pat.smith@example.com'],
      ['email hash', ev.user_data && ev.user_data.em && ev.user_data.em[0], hash('pat.smith@example.com')],
      ['phone normalised', normPhone('(828) 421-5174'), '18284215174'],
      ['phone hash', ev.user_data && ev.user_data.ph && ev.user_data.ph[0], hash('18284215174')],
    ])

    const nosy = { id: 'K', email: 'pat@example.com', phone: '8284215174', first_name: 'Pat', tags: ['q2:ready-now', 'q1:better-sleep-and-energy'],
      booking_answers: { goal: 'sleep better' }, q2: 'ready_now', qualifiers: { q2: 'Ready now' }, metadata: { note: 'x' } }
    const buy = buildEvent({ id: 'E7', contact_id: 'K', event: 'enrolled', at: '2026-12-18T15:00:00Z', value: '5747' }, nosy)
    const sch = buildEvent({ id: 'E8', contact_id: 'K', event: 'booked', at: '2026-12-18T15:00:00Z' }, nosy)
    const text = JSON.stringify([buy, sch])
    run('C_CLEAN', [
      ['purchase keys', Object.keys(buy).sort(), ['action_source', 'custom_data', 'event_id', 'event_name', 'event_time', 'user_data']],
      ['schedule keys', Object.keys(sch).sort(), ['action_source', 'event_id', 'event_name', 'event_time', 'user_data']],
      ['user_data keys', Object.keys(buy.user_data).sort(), ['em', 'ph']],
      ['custom_data', buy.custom_data, { value: 5747, currency: 'USD' }],
      ['no q tag, answer, name or plain email', /ready|sleep|Pat|pat@|q2|q1|booking|metadata/.test(text), false],
      ['event names', [buy.event_name, sch.event_name, buy.event_id], ['Purchase', 'Schedule', 'E7']],
    ])

    const refused = setup(400, { error: { message: 'Invalid parameter', type: 'OAuthException', code: 100 } })
    const rr = await sendConversions(refused.db, ADS, { now: QNOW, fetchImpl: refused.fetchImpl, sleep: refused.sleep })
    const tested = setup(200, { events_received: 2 })
    const rt = await sendConversions(tested.db, { ...ADS, capi_test_event_code: 'TEST123' }, { now: QNOW, fetchImpl: tested.fetchImpl, sleep: tested.sleep })
    const live = setup(200, { events_received: 2 })
    await sendConversions(live.db, ADS, { now: QNOW, fetchImpl: live.fetchImpl, sleep: live.sleep })
    run('C_MARK', [
      ['refused batch: nothing marked', refused.updates.length, 0],
      ['refused batch: code recorded', rr.detail.meta_error && rr.detail.meta_error.code, 100],
      ['test code: sent with the code', tested.posts[0] && tested.posts[0].body.test_event_code, 'TEST123'],
      ['test code: nothing marked', tested.updates.length, 0],
      ['test result says test', rt.detail.test, true],
      ['accepted: both rows marked', live.updates.length === 1 && JSON.stringify(live.updates[0].ids[1]), JSON.stringify(['E1', 'E2'])],
      ['accepted: only sent_to_meta_at written', live.updates[0] && Object.keys(live.updates[0].set), ['sent_to_meta_at']],
      ['token not in the URL', live.posts.every((p) => !p.url.includes('TESTTOKEN')), true],
    ])
  }

  // ── margin ──
  {
    const { margin, HUB_ADS_DEFAULTS: D, webinarSpend: ws } = roi
    const enr = (id, value) => ({ contact_id: id, event: 'enrolled', at: T0, value })
    const cs = [person('m1'), person('m2'), person('m3')]
    const spendW1 = { total: 1000, byHook: { ...ws([], LISTS([]), '2026-12-15').byHook, W1: 1000 } }
    const card = scorecard(cs, [attr('m1', 'klaviyo_cyy', { utm_content: 'W1' }), attr('m2', 'klaviyo_cyy', { utm_content: 'W1' }), attr('m3')],
      [enr('m1', 3297), enr('m2', '5747'), enr('m3', null)], 30, spendW1, D)
    const m = margin([3297, 5747], D, 1000)
    run('M_MARGIN', [
      ['Phase 1 plus series delivery', m.delivery, 1950],
      ['kept', m.kept, 3297 + 5747 - 1950 - 1000],
      ['row delivery, a null amount costed as Phase 1', card.row.margin.delivery, 2500],
      ['row revenue', card.row.margin.revenue, 9044],
      ['no amount counted', card.row.margin.no_amount, 1],
      ['W1 hook kept', card.hooks.find((h) => h.hook === 'W1').margin.kept, 9044 - 1950 - 1000],
      ['organic has no ad spend', card.hooks.find((h) => h.hook === 'organic').margin.ad_spend, null],
    ])
  }

  // ── speed to first call ──
  {
    const { speedToFirstCall } = roi
    const T = Date.parse(T0), at = (min) => new Date(T + min * 60_000).toISOString()
    const ph = (id, n, extra = {}) => person(id, { phone: `+1 828 555 ${String(1000 + n)}`, ...extra })
    const cs = [ph('sa', 1), ph('sb', 2), ph('sc', 3)]
    const at3 = [attr('sa'), attr('sb'), attr('sc')]
    const leads = [ev('sa', 'lead'), ev('sb', 'lead'), ev('sc', 'lead')]
    const calls = [{ contact_id: 'sa', started_at: at(1440) }, { contact_id: 'sc', started_at: at(30) }, { contact_id: 'sc', started_at: at(-5) }]
    const sp = speedToFirstCall(cs, at3, leads, calls, new Date(T + 600 * 60_000))
    run('P_SPEED', [
      ['exactly 24 hours counts as within: 2 of 3', sp.from_signup.within_24h, 2 / 3],
      ['median includes the still-waiting person (1440, 600, 30)', sp.from_signup.median_minutes, 600],
      ['called', sp.from_signup.called, 2],
    ])

    const who = [ph('w1', 11, { tags: ['do_not_call'] }), ph('w2', 12, { tags: ['existing_client'] }), person('w3'), ph('w4', 14)]
    const sw = speedToFirstCall(who, who.map((c) => attr(c.id)), [], [], new Date(T + 60_000))
    run('P_SPEEDWHO', [
      ['persons timed', sw.persons, 1],
      ['left out', sw.left_out, { total: 3, do_not_call: 1, existing_client: 1, no_phone: 1 }],
    ])
  }

  // ── Ads page audit fixes (inbox 007): fixed today and now, hand-written rows ──
  {
    const { adTable, importRecent, spendTables, countsCampaign, campaignState, leftOut, excludeCampaign, parseHubAds, HUB_ADS_DEFAULTS: D, noLeadFlags } = roi
    const TODAY = '2026-12-04', NOW = new Date('2026-12-04T19:00:00.000Z')
    const FRESH = { today: TODAY, lastImportedAt: '2026-12-04T11:05:00.000Z', now: NOW }
    const ad = (ad_id, date, extra = {}) => ({ date, ad_id, campaign_name: 'NP Menopause', adset_name: 'S', ad_name: 'NOV26 | Carousel', spend: 10, impressions: 500, clicks: 20, link_clicks: 10, leads_reported: 0, reach: null, video_3s_plays: null, ...extra })
    const NP = LISTS(['np'])
    const liveOf = (lines, id) => (lines.find((a) => a.ad_id === id) || {}).live

    // live against today, not the newest row
    const nov = adTable([ad('A17', '2026-11-16'), ad('A17', '2026-11-17'), ad('A18', '2026-11-18')], NP, FRESH)
    const dec = adTable([ad('A03', '2026-12-03')], NP, FRESH)
    run('L_LIVETODAY', [
      ['last spend Nov 17, today Dec 4', liveOf(nov, 'A17'), 'not live'],
      ['last spend Nov 18, today Dec 4', liveOf(nov, 'A18'), 'not live'],
      ['spent Dec 3 (yesterday)', liveOf(dec, 'A03'), 'live'],
    ])

    // the 36 hour boundary
    const at = (h, m = 0) => new Date(NOW.getTime() - (h * 60 + m) * 60_000).toISOString()
    run('L_STALE', [
      ['exactly 36 hours is recent', importRecent(at(36), NOW), true],
      ['36 hours and 1 minute is not', importRecent(at(36, 1), NOW), false],
      ['no import at all is not', importRecent(null, NOW), false],
      ['By ad reads no recent import', liveOf(adTable([ad('A03', '2026-12-03')], NP, { ...FRESH, lastImportedAt: at(36, 1) }), 'A03'), 'no recent import'],
      ['By ad at exactly 36 hours reads live', liveOf(adTable([ad('A03', '2026-12-03')], NP, { ...FRESH, lastImportedAt: at(36) }), 'A03'), 'live'],
    ])

    // link clicks above clicks: the audit's 202 over 122
    const ctr = adTable([
      ad('CAR', '2026-11-26', { ad_name: 'NOV26 | Carousel', adset_name: 'Broad Bio-hacking and meditation', impressions: 1015, clicks: 122, link_clicks: 202 }),
      ad('IMG', '2026-11-26', { ad_name: 'NOV26 | Static', impressions: 5210, clicks: 140, link_clicks: 88 }),
    ], NP, FRESH)
    const car = ctr.find((a) => a.ad_id === 'CAR') || {}, img = ctr.find((a) => a.ad_id === 'IMG') || {}
    run('L_CTRMARK', [
      ['202 over 122 is marked', car.link_over_clicks, 1],
      ['its link CTR is 202 over 1,015', car.link_ctr, 202 / 1015],
      ['its link clicks are kept', car.link_clicks, 202],
      ['88 over 140 is not marked', img.link_over_clicks, 0],
    ])

    // exclude wins over include, case ignored
    const MKT = 'NP marketplace LISTING boosted: Sauna'
    const exRows = [
      { date: '2026-10-01', ad_id: 'M1', campaign_name: MKT, adset_name: null, ad_name: 'Sauna', spend: 23.45, impressions: 100, clicks: 1, link_clicks: 1, leads_reported: 0 },
      { date: '2026-10-01', ad_id: 'C1', campaign_name: 'NP Choose Your Year Dec 15', adset_name: null, ad_name: 'Other', spend: 50, impressions: 100, clicks: 1, link_clicks: 1, leads_reported: 0 },
    ]
    const exLists = LISTS(['marketplace', 'choose your year'], D.campaign_name_exclude)
    const exTables = spendTables(exRows, exLists)
    run('X_EXCLUDE', [
      ['the include list matches it, the exclude list wins', countsCampaign(MKT, exLists), false],
      ['its state is excluded', campaignState(MKT, exLists), 'excluded'],
      ['left out of the spend tables', exTables.baselineTotal.spend, 50],
      ['left-out amount equals its spend', leftOut(exRows, exLists), { amount: 23.45, campaigns: 1 }],
      ['the other campaign counts', countsCampaign('NP Choose Your Year Dec 15', exLists), true],
    ])

    run('X_EXCDEFAULT', [
      ['missing key gets the default', parseHubAds({}).campaign_name_exclude, ['Marketplace listing boosted']],
      ['the default is in HUB_ADS_DEFAULTS', D.campaign_name_exclude, ['Marketplace listing boosted']],
      ['an empty list saved on purpose stays empty', parseHubAds({ campaign_name_exclude: [] }).campaign_name_exclude, []],
      ['and excludes nothing', excludeCampaign('Marketplace listing boosted: Sauna', parseHubAds({ campaign_name_exclude: [] }).campaign_name_exclude), false],
    ])

    // no leads recorded: the 50-view and 3-day boundaries
    const lp = (campaign, date, views, leads = 0, spend = 10) => ({ date, campaign_name: campaign, adset_name: null, ad_name: 'X', spend, impressions: 100, link_clicks: 5, leads_reported: leads,
      actions: [{ action_type: 'link_click', value: '5' }, ...(views === null ? [] : [{ action_type: 'landing_page_view', value: String(views) }])] })
    const nl = noLeadFlags([
      // NP A: a lead Nov 28, then 20 + 15 + 15 = 50 views over its last 3 days with spend, no lead: flagged since Nov 29
      lp('NP A', '2026-11-28', 9, 2), lp('NP A', '2026-11-29', 20), lp('NP A', '2026-11-30', 15), lp('NP A', '2026-12-01', 15), lp('NP A', '2026-12-02', 0, 0, 0),
      // NP B: 49 views
      lp('NP B', '2026-11-29', 20), lp('NP B', '2026-11-30', 15), lp('NP B', '2026-12-01', 14),
      // NP C: 2 days of spend, 200 views; a day with views and no spend does not count as a day
      lp('NP C', '2026-11-30', 100), lp('NP C', '2026-12-01', 100), lp('NP C', '2026-12-02', 50, 0, 0),
      // NP D: 60 views and 1 lead in the 3 days
      lp('NP D', '2026-11-29', 20), lp('NP D', '2026-11-30', 20, 1), lp('NP D', '2026-12-01', 20),
      // NP E: no landing_page_view action at all counts 0
      lp('NP E', '2026-11-29', null), lp('NP E', '2026-11-30', null), lp('NP E', '2026-12-01', null),
    ], NP, TODAY)
    run('N_NOLEAD', [
      ['only NP A is flagged', nl.map((f) => f.campaign_name), ['NP A']],
      ['since the day after its last lead', nl[0] && nl[0].since, '2026-11-29'],
      ['its views', nl[0] && nl[0].views, 50],
    ])

    // where it shows: a Nov 17 campaign marks its row and makes no banner on Dec 4
    const meno = []
    for (let d = 2; d <= 17; d++) meno.push(lp('NP Menopause', `2026-11-${String(d).padStart(2, '0')}`, 26))
    const where = noLeadFlags([lp('NP Menopause', '2026-11-01', 30, 12), ...meno,
      lp('NP Fresh', '2026-11-30', 30), lp('NP Fresh', '2026-12-01', 30), lp('NP Fresh', '2026-12-02', 30)], NP, TODAY)
    const of = (n) => where.find((f) => f.campaign_name === n) || {}
    run('N_NOLEADWHERE', [
      ['Menopause is flagged', of('NP Menopause').since, '2026-11-02'],
      ['Menopause last spent Nov 17', of('NP Menopause').last_spend_day, '2026-11-17'],
      ['no banner for Menopause on Dec 4', of('NP Menopause').banner, false],
      ['a campaign that spent Dec 2 is in the banner', of('NP Fresh').banner, true],
    ])
  }

  // ── Dec 9 hook test (inbox 008): names, keys and the summary rows ──
  {
    const { hookFor, hookTestRows, HOOK_TESTS } = bc
    const five = [['H0', 'email_dec9_h0'], ['H1', 'email_dec9_h1'], ['H4', 'email_dec9_h4'], ['H5', 'email_dec9_h5'], ['H6', 'email_dec9_h6'], ['H7', 'email_dec9_h7']]
    run('B_HOOKMAP', five.flatMap(([h, key]) => [
      [`CYY Dec 9 ${h}`, hookFor(`CYY Dec 9 ${h}`), key],
      [`CYY Dec 9 ${h} (nonprod)`, hookFor(`CYY Dec 9 ${h} (nonprod)`), key],
    ]))
    run('B_HOOKBOUND', [
      ['H10 matches nothing', hookFor('CYY Dec 9 H10'), null],
      ['H1x matches nothing', hookFor('CYY Dec 9 H1x'), null],
      ['H1 (nonprod) is H1', hookFor('CYY Dec 9 H1 (nonprod)'), 'email_dec9_h1'],
      ['lower case is H1', hookFor('cyy dec 9 h1'), 'email_dec9_h1'],
      ['outer spaces are H1', hookFor('  CYY Dec 9 H1  '), 'email_dec9_h1'],
      ['Sensorium nonprod name', hookFor('Sensorium, Dec 9 (nonprod test send)'), 'sensorium_dec9'],
    ])

    const brow = (id, hook, sent, delivered, clicked, signups, extra = {}) => ({
      id, name: `Row ${id}`, kind: 'one_off', status: 'sent', dry_run: false, would_send: null,
      first_sent_at: '2026-12-09T15:00:00.000Z', last_sent_at: '2026-12-09T15:05:00.000Z', sending: false,
      sent, audience: null, delivered, delivered_rate: null, bounced: 0, bounce_rate: 0, complained: 0, complaint_rate: 0,
      complaint_threshold: 0.001, complaint_alert: false, opened: 'not tracked', open_rate: 'not tracked',
      clicked, click_rate: null, unsubscribed: 0, booked: 1, hook, signups, counter_differences: [], ...extra,
    })
    const T = HOOK_TESTS[0]
    // mixed order, clicks chosen so a sort by clicks would give H1, H5, H7, H0, H6; an H4 row is listed but not in the test
    const mixed = [
      brow('6', 'email_dec9_h6', 250, 240, 1, 2), brow('1', 'email_dec9_h1', 252, 250, 30, 5),
      brow('7', 'email_dec9_h7', 252, 248, 10, 4), brow('4', 'email_dec9_h4', 252, 248, 40, 9), brow('0d', 'email_dec9_h0', null, null, null, null, { dry_run: true, would_send: 252 }),
      brow('0', 'email_dec9_h0', 254, 200, 5, 3), brow('5', 'email_dec9_h5', 252, 210, 20, 6), brow('x', 'sensorium_dec9', 10, 10, 1, 1),
    ]
    const ht = hookTestRows(mixed, T) || []
    const h0 = ht[0] || {}
    const missing = hookTestRows([brow('1', 'email_dec9_h1', 252, 250, 'not tracked', 'waiting on import')], T) || []
    run('B_HOOKTEST', [
      ['fixed order, H4 not in the test', ht.map((r) => r.hook_label), ['H0', 'H1', 'H5', 'H6', 'H7']],
      ['the dry run row is not used', h0.sent, 254],
      ['click rate over delivered', h0.click_rate, 5 / 200],
      ['sign-up rate over sent', h0.signup_rate, 3 / 254],
      ['a hook with no real send is dashes', missing[0] && [missing[0].hook_label, missing[0].sent, missing[0].clicked, missing[0].signups], ['H0', null, null, null]],
      ['not tracked stays words', missing[1] && [missing[1].clicked, missing[1].click_rate], ['not tracked', 'not tracked']],
      ['waiting stays words', missing[1] && [missing[1].signups, missing[1].signup_rate], ['waiting on import', 'waiting on import']],
      ['no real send, no summary', hookTestRows([brow('0d', 'email_dec9_h0', null, null, null, null, { dry_run: true })], T), null],
    ])
  }

  // ── H7 hook row (inbox 009) ──
  {
    const { HOOK_ROWS, spendTables, webinarSpend } = roi
    const sp = (ad_name, spend) => ({ date: '2026-12-05', campaign_name: 'NP CYY Dec 15', adset_name: 'CYY_cold', ad_name, spend, impressions: 100, clicks: 2, link_clicks: 1, leads_reported: 0 })
    const h7rows = [sp('NP_Live_H6_cold_video', 10), sp('NP_Live_H7_Overstimulated_US-CA_woodsvideo', 7)]
    const t = spendTables(h7rows, LISTS(['np cyy']))
    const w = webinarSpend(h7rows, LISTS(['np cyy']), '2026-12-15')
    const of = (row) => { const h = t.hooks.find((x) => x.row === row); return h ? h.spend : null }
    const h6 = of('H6')
    run('H_H7ROW', [
      ['H7 to H9 sit between H6 and W1', HOOK_ROWS.slice(-5), ['H6', 'H7', 'H8', 'H9', 'W1']],
      ['Spend by hook: H7 holds its spend as H6 does', of('H7') === null ? null : of('H7') * 10, h6 * 7],
      ['never in baseline while H6 is not', t.baselineTotal.spend, h6 === 10 ? 0 : 17],
      ['webinar spend: H7 as H6', w.byHook.H7 === undefined ? null : w.byHook.H7 * 10, w.byHook.H6 * 7],
    ])
  }

  // ── Workbook downloads (Shane's ruling, Dec 5 2026) ──
  {
    const { workbookDownloads } = roi
    const SRC = 'np-cyy-workbook'
    const req = (contact_id, source = SRC) => ({ contact_id, source })
    const at = (contact_id, first_touch_at, extra = {}) => ({ contact_id, first_touch_at, ad_name: null, adset_name: null, utm_content: null, ...extra })
    const wb = workbookDownloads(
      [req('a1'), req('a2'), req('b1'), req('c1'), req('d1'), req('d1'), req('e1', 'holiday-checklist'), req('f1'), req('g1')],
      SRC,
      [{ id: 'a1', email: 'ann@example.com' }, { id: 'a2', email: 'ann@example.com' }, { id: 'b1', email: 'bo@example.com' },
        { id: 'c1', email: 'cy@example.com' }, { id: 'd1', email: 'di@example.com' }, { id: 'e1', email: 'ed@example.com' },
        // a test download on a contact archived afterwards, and a card merged into another: neither counts
        { id: 'f1', email: 'test@example.com', archived_at: '2026-12-05T19:30:00.000Z', merged_into_id: null },
        { id: 'g1', email: 'gus@example.com', archived_at: null, merged_into_id: 'g2' }],
      [
        // ann: two cards; the earlier first touch (W1) wins over the later workbook one
        at('a1', '2026-11-20T12:00:00.000Z', { utm_content: 'W1' }), at('a2', '2026-12-05T12:00:00.000Z', { utm_content: 'newsletter' }),
        // bo: a workbook first touch with a utm_content that is not a hook
        at('b1', '2026-12-05T12:00:00.000Z', { utm_content: 'newsletter' }),
        // di: came from a W1 ad (had a lead row before), downloaded twice
        at('d1', '2026-11-28T12:00:00.000Z', { ad_name: 'NP_Live_W1_video' }),
        // cy: no attribution row at all
      ])
    run('W_WORKBOOK', [
      ['people (archived and merged left out)', wb.total, 4],
      ['W1 (ann once, di once)', wb.byHook.W1, 2],
      ['other', wb.byHook.other, 1],
      ['organic', wb.byHook.organic, 1],
    ])
  }

  // ── Outcome columns: calls, enrolments, lead-to-call, Google and WNW (hub-analytics inbox 011, Dec 7 2026) ──
  {
    const { outcomeTables, outcomeCells, hookTotal } = outc
    const NOLISTS = { campaign_name_include: [], campaign_name_exclude: [] }
    const R = { from: '2026-11-01T00:00:00.000Z', to: null, windowDays: 30 }
    const C = (id, email, extra = {}) => ({ id, email, archived_at: null, merged_into_id: null, ...extra })
    const A = (contact_id, extra = {}) => ({ contact_id, first_touch_at: '2026-11-02T12:00:00.000Z', ad_id: null, ad_name: null, adset_name: null, campaign_name: null, utm_source: null, utm_content: null, utm_term: null, ...extra })
    const E = (contact_id, event, at, extra = {}) => ({ contact_id, event, at, value: null, external_id: null, ...extra })
    const sumCalls = (t) => Object.values(t.byHook).reduce((n, c) => n + c.calls, 0)

    // calls: first touch W1, booked 5 days later from an H5 link; another person booked 32 days after first touch
    const firstW1 = A('p1', { utm_content: 'W1' })
    const tc = outcomeTables([C('p1', 'p1@example.com'), C('p2', 'p2@example.com')], [firstW1, A('p2', { utm_content: 'W1' })], [
      E('p1', 'lead', '2026-11-02T12:00:00.000Z'), E('p1', 'booked', '2026-11-07T12:00:00.000Z', { metadata: { utm_content: 'H5' } }),
      E('p2', 'lead', '2026-11-02T12:00:00.000Z'), E('p2', 'booked', '2026-12-04T12:00:00.000Z'),
    ], new Set(), NOLISTS, R)
    run('O_CALLS', [
      ['the call sits in the first-touch row', tc.byHook[roi.personHook(firstW1)].calls, 1],
      ['one call in all (the day-32 booking is out)', sumCalls(tc), 1],
    ])

    run('O_COST', [
      ['300 over 2 calls', outcomeCells({ leads: 3, calls: 2, enrolments: 0 }, 300).cost_per_call, 150],
      ['300 over 0 calls', outcomeCells({ leads: 3, calls: 0, enrolments: 0 }, 300).cost_per_call, null],
    ])
    run('O_L2C', [
      ['spend and no Hub lead', outcomeCells({ leads: 0, calls: 0, enrolments: 0 }, 300).lead_to_call, 'waiting on import'],
      ['1 call of 2 leads', outcomeCells({ leads: 2, calls: 1, enrolments: 0 }, 300).lead_to_call, 0.5],
    ])

    // enrolments: two payment: rows for one person; a giveaway winner with no amount
    const te = outcomeTables([C('e1', 'e1@example.com'), C('e2', 'e2@example.com', { tags: ['giveaway_winner:phase1'] })],
      [A('e1', { utm_content: 'W1' }), A('e2', { utm_content: 'W1' })], [
        E('e1', 'enrolled', '2026-11-10T12:00:00.000Z', { external_id: 'payment:a', value: 997 }),
        E('e1', 'enrolled', '2026-11-11T12:00:00.000Z', { external_id: 'payment:b', value: 500 }),
        E('e2', 'enrolled', '2026-11-10T12:00:00.000Z', { external_id: 'booking:z', value: null }),
      ], new Set(), NOLISTS, R)
    run('O_ENROL', [['W1 enrolments', te.byHook.W1.enrolments, 1]])

    // Google: utm_source "Google " with utm_content W1 and keyword neurofeedback
    const tg = outcomeTables([C('g1', 'g1@example.com')], [A('g1', { utm_source: 'Google ', utm_content: 'W1', utm_term: 'neurofeedback' })],
      [E('g1', 'lead', '2026-11-03T12:00:00.000Z', { source: 'live_page' })], new Set(), NOLISTS, R)
    run('O_GOOGLE', [
      ['keyword row', tg.google.map((g) => `${g.keyword}:${g.leads}`).join(','), 'neurofeedback:1'],
      ['not in W1', tg.byHook.W1.leads, 0],
      ['not in the hook Total', hookTotal(tg).leads, 0],
    ])
    // inbox 013: brand by utm_campaign. A WNW visitor and an NP visitor share the keyword; a third has an unknown campaign.
    const tb = outcomeTables([C('u1', 'u1@example.com'), C('u2', 'u2@example.com'), C('u3', 'u3@example.com')], [
      A('u1', { utm_source: 'google', utm_term: 'neurofeedback', utm_campaign: ' WNW-Search-Local ' }),
      A('u2', { utm_source: 'google', utm_term: 'neurofeedback', utm_campaign: '24598383741' }),
      A('u3', { utm_source: 'google', utm_term: 'brain training', utm_campaign: 'spring-promo' }),
    ], [E('u1', 'lead', '2026-11-03T12:00:00.000Z', { source: 'live_page' }), E('u2', 'lead', '2026-11-03T12:00:00.000Z', { source: 'live_page' }), E('u3', 'lead', '2026-11-03T12:00:00.000Z', { source: 'live_page' })], new Set(), NOLISTS, R)
    const leadsAll = Object.values(tb.byHook).reduce((n, c) => n + c.leads, 0) + tb.google.reduce((n, g) => n + g.leads, 0)
    const npOnly = outc.joinGoogle([{ ad_id: '9364199090:7:11', ad_name: 'neurofeedback', spend: 12, impressions: 50, clicks: 4 }], { '9364199090': 'np' }, tb.google)
    const nfRow = npOnly.rows.find((r) => r.keyword === 'neurofeedback')
    run('G_BRANDUTM', [
      ['the WNW visitor is left out', tb.wnw_left_out, 1],
      ['in no NP count (2 NP-counted leads)', leadsAll, 2],
      ['no Google row holds 2 leads', tb.google.some((g) => g.leads > 1), false],
      ['the keyword row joins NP spend with the NP lead only', nfRow ? `${nfRow.spend}:${nfRow.leads <= 1}` : 'none', '12:true'],
      ['the unrecognised campaign is counted', tb.google_unrecognised, 1],
    ])
    const gc = outcomeCells({ leads: 1, calls: 1, enrolments: 1 }, 'not imported')
    run('O_GSPEND', [
      ['cost per call', gc.cost_per_call, 'spend not imported'],
      ['cost per enrolment', gc.cost_per_enrolment, 'spend not imported'],
    ])

    // WNW: two cards of one WNW person (one in the WNW pipeline) and one Neuro Progeny person, all W1 leads
    const tw = outcomeTables([C('w1', 'wnw@example.com'), C('w2', 'wnw@example.com'), C('n1', 'np@example.com')],
      [A('w1', { utm_content: 'W1' }), A('w2', { utm_content: 'W1' }), A('n1', { utm_content: 'W1' })],
      [E('w2', 'lead', '2026-11-03T12:00:00.000Z', { source: 'live_page', metadata: { hook: 'W1' } }), E('n1', 'lead', '2026-11-03T12:00:00.000Z', { source: 'live_page', metadata: { hook: 'W1' } })], new Set(['w1']), NOLISTS, R)
    run('O_WNW', [['W1 leads', tw.byHook.W1.leads, 1], ['left out as WNW', tw.wnw_left_out, 1]])

    // Hub leads from the registration record: a workbook-only person, a staff test (hub_cyy.test_emails) and a person
    // with two registrations (W1 earlier, H5 later) give one Hub lead, on the earlier registration's row
    const tr = outcomeTables([C('r1', 'wb@example.com'), C('r2', 'qa@example.com'), C('r3', 'two@example.com')],
      [A('r1'), A('r2'), A('r3')], [
        E('r1', 'lead', '2026-11-03T12:00:00.000Z', { source: 'website_workbook', external_id: 'workbook:wb@example.com', metadata: { hook: 'W1' } }),
        E('r2', 'lead', '2026-11-03T12:00:00.000Z', { source: 'live_page', external_id: 'live:2', metadata: { hook: 'W1' } }),
        E('r3', 'lead', '2026-11-05T12:00:00.000Z', { source: 'zoom_direct', external_id: 'zoom:3', metadata: { hook: 'H5' } }),
        E('r3', 'lead', '2026-11-04T12:00:00.000Z', { source: 'klaviyo_cyy', external_id: 'klaviyo:3', metadata: { hook: 'W1' } }),
      ], new Set(), NOLISTS, R, { testEmails: ['qa@example.com'] })
    run('O_LEADSREG', [
      ['Hub leads in all', Object.values(tr.byHook).reduce((n, c) => n + c.leads, 0), 1],
      ['on the earlier registration (W1)', tr.byHook.W1.leads, 1],
    ])
  }

  // ── Google Ads spend import and the keyword join (hub-analytics inbox 012 Part B, 013, 014) ──
  const GENV = {
    GCP_PROJECT_ID: 'npu-hub-mail', GCP_PROJECT_NUMBER: '84214152839', GCP_SERVICE_ACCOUNT_EMAIL: 'reader@npu-hub-mail.iam.gserviceaccount.com',
    GCP_WORKLOAD_IDENTITY_POOL_ID: 'vercel', GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID: 'vercel',
    GOOGLE_ADS_CUSTOMER_ID_NP: '936-419-9090', GOOGLE_ADS_CUSTOMER_ID_WNW: '503-993-2468', GOOGLE_ADS_LOGIN_CUSTOMER_ID: '406-043-4519',
  }
  {
    // no OIDC token (none passed, none in env): skipped, no fetch, no database
    let fetches = 0, dbCalls = 0
    const db = new Proxy({}, { get: () => { dbCalls++; throw new Error('database touched') } })
    let res
    try { res = await gsp.importGoogleSpend(db, { env: GENV, oidcToken: null, fetchImpl: async () => { fetches++; return { status: 500, json: async () => ({}) } }, sleep: async () => {} }) } catch (e) { res = { rows: -1, detail: { thrown: String(e && e.message) } } }
    run('G_OIDC', [
      ['skipped with the reason', res.detail.skipped, gsp.NO_OIDC],
      ['fetch never called', fetches, 0],
      ['no database call', dbCalls, 0],
      ['nothing written', res.rows, 0],
    ])
  }
  {
    // the exchange, recorded: STS audience and the generateAccessToken scope
    const seen = { audience: null, scope: null, stsAuth: 'unset', genUrl: null }
    const fetchImpl = async (url, init) => {
      if (url.startsWith('https://sts.googleapis.com/')) {
        const f = new URLSearchParams(init.body)
        seen.audience = f.get('audience'); seen.stsAuth = init.headers.authorization ?? null
        return { status: 200, json: async () => ({ access_token: 'ya29.sts-federated-token', token_type: 'Bearer' }) }
      }
      if (url.startsWith('https://iamcredentials.googleapis.com/')) {
        seen.scope = JSON.parse(init.body).scope; seen.genUrl = url
        return { status: 200, json: async () => ({ accessToken: 'ya29.sa-access-token', expireTime: '2026-12-10T20:00:00Z' }) }
      }
      // the Ads API: the manager lists NP only, so the guard refuses before any database call
      return { status: 200, json: async () => [{ results: [{ customerClient: { id: '9364199090' } }] }] }
    }
    try { await gsp.importGoogleSpend(new Proxy({}, { get: () => { throw new Error('database touched') } }), { env: GENV, oidcToken: 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.c2ln', fetchImpl, sleep: async () => {} }) } catch {}
    run('G_STS', [
      ['audience by project number', seen.audience, '//iam.googleapis.com/projects/84214152839/locations/global/workloadIdentityPools/vercel/providers/vercel'],
      ['no Authorization header on STS', seen.stsAuth, null],
      ['scope adwords', JSON.stringify(seen.scope), '["https://www.googleapis.com/auth/adwords"]'],
      ['generateAccessToken URL', seen.genUrl, 'https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/reader%40npu-hub-mail.iam.gserviceaccount.com:generateAccessToken'],
    ])
  }
  {
    const ENV = GENV
    let dbCalls = 0
    const db = new Proxy({}, { get: () => { dbCalls++; throw new Error('database touched') } })
    const fetchImpl = async () => ({ status: 200, json: async () => [{ results: [{ customerClient: { id: '4060434519' } }, { customerClient: { id: '9364199090' } }] }] })
    let res
    try { res = await gsp.importGoogleSpend(db, { env: ENV, tokenImpl: async () => 'ya29.test-token-value', fetchImpl, sleep: async () => {} }) } catch (e) { res = { rows: -1, detail: { thrown: String(e && e.message) } } }
    run('G_GUARD', [
      ['no database call', dbCalls, 0],
      ['refused, nothing written', res.rows, 0],
      ['names the ids found', (res.detail.found || []).join(','), '4060434519,9364199090'],
      ['names the missing id', (res.detail.missing || []).join(','), '5039932468'],
    ])
  }

  run('G_MICROS', [['12,340,000 micros', gsp.microsToDollars(12340000), 12.34]])

  {
    const kw = (date, crit, micros) => ({ segments: { date }, campaign: { id: '1', name: 'NP Search' }, adGroup: { id: '7', name: 'Ad group' }, adGroupCriterion: { criterionId: crit, keyword: { text: 'neurofeedback' } }, metrics: { costMicros: String(micros), impressions: '10', clicks: '1' } })
    const acct = (date, micros) => ({ segments: { date }, metrics: { costMicros: String(micros) } })
    // Dec 2: keywords 5.00 against an account cost of 7.50 (and no campaign row covering the rest)
    const d = gsp.planDays('9364199090', [kw('2026-12-02', '11', 5000000)], [], [acct('2026-12-02', 7500000)], 'org', '2026-12-10T00:00:00.000Z')
    run('G_TOTAL', [
      ['the unbalanced day writes nothing', d.rows.filter((r) => r.date === '2026-12-02').length, 0],
      ['the difference is recorded', d.unbalanced.some((u) => u.date === '2026-12-02' && u.difference !== 0), true],
    ])
  }

  {
    const brands = { '9364199090': 'np', '5039932468': 'wnw' }
    const line = (ad_id, ad_name, spend) => ({ ad_id, ad_name, spend, impressions: 100, clicks: 5 })
    const j = outc.joinGoogle([line('9364199090:7:11', 'neurofeedback', 10), line('5039932468:8:12', 'neurofeedback', 5)], brands,
      [{ keyword: 'neurofeedback', leads: 1, calls: 0, enrolments: 0 }])
    run('G_BRAND', [
      ['NP keyword row spend', j.rows.find((r) => r.keyword === 'neurofeedback')?.spend, 10],
      ['NP total', j.np_spend, 10],
      ['WNW shown on its own', j.wnw_spend, 5],
    ])
    const k = outc.joinGoogle([line('9364199090:7:13', 'Neurofeedback Asheville', 20)], brands, [{ keyword: 'neurofeedback asheville', leads: 1, calls: 0, enrolments: 0 }])
    run('G_JOIN', [
      ['one row', k.rows.length, 1],
      ['spend joined to the Hub row', k.rows[0] && `${k.rows[0].keyword}:${k.rows[0].spend}:${k.rows[0].leads}`, 'neurofeedback asheville:20:1'],
    ])
  }

  {
    const planted = 'ya29.PLANTEDTOKENVALUE123'
    const oidcTok = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJQTEFOVEVET0lEQyJ9.UExBTlRFRFNJRw'
    const stsTok = 'ya29.PLANTEDSTSTOKEN456', accessTok = 'PLANTEDACCESSTOKEN789xyz'
    const info = gsp.errorInfo(400, { error: { code: 3, message: 'The request was invalid.', details: [{ errors: [{ errorCode: { authorizationError: 'USER_PERMISSION_DENIED' },
      message: `denied for Bearer ${planted} with -----BEGIN PRIVATE KEY-----MIIEplantedkey-----END PRIVATE KEY----- "private_key": "abc" subject_token=${oidcTok} sts ${stsTok} access ${accessTok}` }] }] } }, [planted, oidcTok, stsTok, accessTok])
    run('G_SECRET', [
      ['no token', info.message.includes('PLANTEDTOKENVALUE'), false],
      ['no OIDC token', /eyJzdWIiOiJQTEFOVEVET0lEQyJ9|UExBTlRFRFNJRw/.test(info.message), false],
      ['no STS token', info.message.includes('PLANTEDSTSTOKEN'), false],
      ['no access token', info.message.includes('PLANTEDACCESSTOKEN'), false],
      ['no key', /MIIEplantedkey|BEGIN PRIVATE KEY/.test(info.message), false],
      ['the code is kept', info.code, 'authorizationError.USER_PERMISSION_DENIED'],
    ])
  }

  H.report(rows, active, RED_OF, () => fs.rmSync(out, { recursive: true, force: true }))
})().catch((e) => { console.error(e); process.exit(2) })
