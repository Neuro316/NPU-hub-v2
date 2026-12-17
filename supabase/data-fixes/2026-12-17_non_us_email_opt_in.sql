-- 2026-12-17_non_us_email_opt_in.sql  (hub-campaigns inbox 031; data check and a proposed revoke, no schema change)
--
-- STATUS: PROPOSED. Nothing in this file has been run anywhere. Parts 1 and 2 are read only. Part 3 is a data write
-- and runs only on a separate go from Shane or Cameron, applied by the Hub chat (nonprod first, then production).
--
-- WHY: Shane, Dec 17 2026 about 3:45 PM CST: the Dec 16 opt-out rule (email allowed unless they opted out) is for US
-- contacts only; a contact outside the US must opt in. contacts has no country column, so the code decides from
-- address_state, address_city, address_zip, phone, timezone and the email domain (src/lib/marketing/contact-country.ts).
-- The TypeScript is the rule. The SQL below approximates it with the same signals so the Hub chat can count; its numbers
-- are a close read, not a replacement for the rule (it carries the main country names, not every one).
--
-- ── PART 1. How many contacts fall in each bucket (read only) ─────────────────────────────────────────────────────
-- Answers the unknown-country question: "unknown" is the bucket Shane's ruling decides.
with c as (
  select id, org_id, email,
         btrim(coalesce(address_state, '')) as st, btrim(coalesce(address_city, '')) as city, btrim(coalesce(address_zip, '')) as zip,
         btrim(coalesce(phone, '')) as ph, btrim(coalesce(timezone, '')) as tz,
         lower(split_part(btrim(coalesce(email, '')), '@', 2)) as host,
         regexp_replace(coalesce(phone, ''), '\D', '', 'g') as dg
  from public.contacts
  where coalesce(email, '') <> ''
), s as (
  select c.*,
    -- non-US signals
    ( lower(st) in ('canada','united kingdom','uk','england','scotland','wales','ireland','australia','new zealand','germany','france','spain','italy',
                    'netherlands','mexico','india','brazil','alberta','british columbia','manitoba','new brunswick','newfoundland','nova scotia',
                    'ontario','prince edward island','quebec','saskatchewan','yukon','nunavut','northwest territories')
      or upper(st) in ('AB','BC','MB','NB','NL','NS','NT','NU','ON','PE','QC','SK','YT')
      or lower(city) in ('canada','united kingdom','uk','ireland','australia','germany','france','mexico','india')
      or (zip <> '' and zip ~ '[A-Za-z]')
      or (ph like '+%' and dg not like '1%')
      or (dg ~ '^1?[0-9]{10}$' and right(dg, 10) ~ '^(204|226|236|249|250|257|263|289|306|343|354|365|367|368|382|403|416|418|431|437|438|450|468|474|506|514|519|548|579|581|584|587|604|613|639|647|672|683|705|709|742|753|778|780|782|807|819|825|867|873|902|905|242|246|264|268|284|345|441|473|649|664|721|758|767|784|809|829|849|868|869|876)')
      or (tz ~ '^[A-Za-z_]+/' and tz !~ '^(America/(New_York|Chicago|Denver|Los_Angeles|Phoenix|Anchorage|Boise|Detroit|Juneau|Adak|Menominee|Sitka|Yakutat|Nome|Metlakatla|Indiana/|Kentucky/|North_Dakota/)|Pacific/Honolulu|US/)')
      or host ~ '\.(ca|uk|ie|au|nz|de|fr|es|it|pt|nl|be|ch|at|se|no|dk|fi|pl|gr|cz|hu|ro|mx|br|in|jp|kr|sg|hk|il|ae|za)$'
    ) as non_us,
    -- US signals
    ( upper(st) in ('AL','AK','AZ','AR','CA','CO','CT','DE','DC','FL','GA','HI','ID','IL','IN','IA','KS','KY','LA','ME','MD','MA','MI','MN','MS','MO','MT','NE','NV','NH','NJ','NM','NY','NC','ND','OH','OK','OR','PA','RI','SC','SD','TN','TX','UT','VT','VA','WA','WV','WI','WY','PR','GU','VI')
      or lower(st) in ('usa','us','united states','alabama','alaska','arizona','arkansas','california','colorado','connecticut','delaware','florida','georgia','hawaii','idaho','illinois','indiana','iowa','kansas','kentucky','louisiana','maine','maryland','massachusetts','michigan','minnesota','mississippi','missouri','montana','nebraska','nevada','new hampshire','new jersey','new mexico','new york','north carolina','north dakota','ohio','oklahoma','oregon','pennsylvania','rhode island','south carolina','south dakota','tennessee','texas','utah','vermont','virginia','washington','west virginia','wisconsin','wyoming')
      or zip ~ '^[0-9]{5}(-[0-9]{4})?$'
      or dg ~ '^1?[0-9]{10}$'
      or tz ~ '^(America/(New_York|Chicago|Denver|Los_Angeles|Phoenix|Anchorage|Boise|Detroit|Juneau|Adak|Menominee|Sitka|Yakutat|Nome|Metlakatla|Indiana/|Kentucky/|North_Dakota/)|Pacific/Honolulu|US/)'
    ) as us_sig
  from c
)
select case when non_us then 'non_us' when us_sig then 'us' else 'unknown' end as bucket, count(*) as contacts
from s group by 1 order by 1;
-- Expect three rows. non_us contacts are the ones inbox 031 now requires an opt-in from; unknown is the ruling.

-- ── PART 2. Non-US contacts that hold an opt_out_default grant (read only; the coordinator expects 0) ─────────────
-- A contact counts when the LATEST email marketing event (what consent_state reads, across merged duplicates) is an
-- opt_out_default grant. Compose Email already refuses these in code. Campaign sends do not, see Part 3.
with latest as (
  select distinct on (ce.contact_id) ce.contact_id, ce.id as event_id, ce.action, ce.basis, ce.occurred_at
  from public.consent_events ce
  where ce.channel = 'email' and ce.kind = 'marketing'
  order by ce.contact_id, ce.occurred_at desc, ce.seq desc
)
select l.contact_id, l.event_id, l.occurred_at, k.address_state, k.address_zip, k.phone, k.timezone,
       split_part(k.email, '@', 2) as email_domain
from latest l join public.contacts k on k.id = l.contact_id
where l.action = 'granted' and l.basis = 'opt_out_default'
order by l.occurred_at;
-- Review the rows against the rule by eye (or paste the ids to the Hub Campaigns session to classify with the real
-- TypeScript rule). The count of this list is the number Part 3 would act on.

-- ── PART 3. PROPOSED revoke, only if Part 2 lists a contact the rule treats as non-US ─────────────────────────────
-- consent_events is append-only and written only through public.record_consent. A revoke here is a row with basis 'admin':
-- it makes consent_state read marketing_revoked so campaign sends stop too. It does NOT say the person opted out:
-- a later express_consent grant is a newer row and wins. Run only for the ids the go names. :ids is the go's list.
--
--   select public.record_consent(<contact_id>, 'email', 'marketing', 'revoked', 'admin', 'hub:non_us_opt_in_rule',
--          'Outside the US: email needs an opt-in (Shane, Dec 17 2026, inbox 031).', jsonb_build_object('ruling','inbox 031','method','non_us_revoke'))
--   from unnest(<ids>::uuid[]) as t(<contact_id>);
--
-- (record_consent's argument order matches src/lib/marketing/opt-out-default.ts: p_contact, p_channel, p_kind, p_action,
-- p_basis, p_source, p_text_shown, p_evidence. Check the live signature before running: the arguments above are the
-- named ones the app passes.)
--
-- READ-BACK:
--   select contact_id, action, basis, source from public.consent_events
--    where source = 'hub:non_us_opt_in_rule' order by occurred_at;                       -- one 'revoked' row per id
--   select public.consent_state(<id>, 'email', 'marketing');                              -- reason marketing_revoked
--
-- ROLLBACK (consent_events is append-only, so the trigger is disabled for the delete and enabled again in the same
-- transaction, the pattern hub_266's rollback uses):
--   begin;
--   alter table public.consent_events disable trigger consent_events_append_only;
--   delete from public.consent_events where source = 'hub:non_us_opt_in_rule' and basis = 'admin' and action = 'revoked';
--   alter table public.consent_events enable trigger consent_events_append_only;
--   commit;
