-- 2026-12-28_seed_send_resources_links_and_saved_emails.sql  (data, inbox 019, Running List q61)
--
-- STATUS: APPLIED 2026-12-29 (nonprod, then production) by the Hub chat, on Shane's go: "go seed, drop Cameron because
-- all of his signatures already have his name" (3:42 PM CT). One change from the proposal: the closing "Cameron" line
-- was removed from all three saved email bodies; everything else is word for word. This file matches what was applied.
-- Production read-back: 3 saved emails, each link resolving to a live checkout resource, {link} in every body, no NEWYOU;
-- 2 new checkout_link resources owned by cameron@.
-- No schema change and no migration: it adds rows to hub_resources and one org_settings value.
-- Runs on nonprod or production: the owner is looked up by email, never by a hard-coded user id, and the org is
-- Neuro Progeny (same id on both). It stops with an error, changing nothing, if Cameron's login or the Capacity
-- Protocol checkout resource is missing.
--
-- WHAT IT ADDS
--  (a) two link resources, kind checkout_link, owner Cameron:
--        "WNW In-Office Neuro Program checkout"           https://university.neuroprogeny.com/checkout/wne-in-office-neuro-program
--        "WNW Home Program with Capacity Protocol checkout" https://university.neuroprogeny.com/checkout/wnw-home-capacity-protocol
--  (b) three saved emails in org_settings hub_saved_emails (Cameron's wording, Dec 24), each with its link resource:
--        Phase 1: Capacity Protocol       (link: Capacity Protocol checkout, already in the library)
--        WNW In-Office Neuro Program      (link: the in-office checkout above)
--        WNW Home Program                 (link: the home checkout above)
--      No promo code in any of them. Cameron can edit them on the Resources page afterwards.
--
-- IDEMPOTENT: a resource is one row per (org, url) (unique index hub_resources_org_url); a saved email is added only
-- when none of that name is stored yet. A second run adds nothing and never overwrites an edit made on the page.
--
-- ROLLBACK (also at the end of the file):
--   update public.org_settings set setting_value = jsonb_set(setting_value, '{items}',
--     coalesce((select jsonb_agg(i) from jsonb_array_elements(setting_value->'items') i
--               where i->>'name' not in ('Phase 1: Capacity Protocol','WNW In-Office Neuro Program','WNW Home Program')), '[]'::jsonb))
--   where org_id = '00000000-0000-0000-0000-000000000001' and setting_key = 'hub_saved_emails';
--   delete from public.hub_resources
--   where org_id = '00000000-0000-0000-0000-000000000001'
--     and url in ('https://university.neuroprogeny.com/checkout/wne-in-office-neuro-program',
--                 'https://university.neuroprogeny.com/checkout/wnw-home-capacity-protocol')
--     and not exists (select 1 from public.hub_resource_links l where l.resource_id = hub_resources.id);
--   (A resource already shared to a contact is kept: retire it on the Resources page instead.)

do $seed$
declare
  np constant uuid := '00000000-0000-0000-0000-000000000001';
  owner uuid;
  last_order int;
  cap uuid; inoff uuid; home uuid;
  have jsonb;
  mk jsonb;
  fresh jsonb;
begin
  select id into owner from auth.users where lower(email) = 'cameron@neuroprogeny.com';
  if owner is null then
    raise exception 'saved email seed stopped: no login for cameron@neuroprogeny.com in this project';
  end if;
  select id into cap from public.hub_resources
   where org_id = np and url = 'https://university.neuroprogeny.com/checkout/capacity-protocol' and archived_at is null;
  if cap is null then
    raise exception 'saved email seed stopped: the Capacity Protocol checkout resource is missing or retired';
  end if;
  select coalesce(max(sort_order), -1) into last_order from public.hub_resources where org_id = np;

  insert into public.hub_resources (org_id, name, description, kind, url, owner_id, where_used, sort_order, created_by)
  select np, v.name, v.description, 'checkout_link', v.url, owner, v.where_used, last_order + v.n, owner
  from (values
    (1, 'WNW In-Office Neuro Program checkout', 'Checkout for the Waynesville Neuro Wellness In-Office Neuro Program.',
        'https://university.neuroprogeny.com/checkout/wne-in-office-neuro-program',
        'Send resources, saved email "WNW In-Office Neuro Program"'),
    (2, 'WNW Home Program with Capacity Protocol checkout', 'Checkout for the Waynesville Neuro Wellness Home Program with the Capacity Protocol.',
        'https://university.neuroprogeny.com/checkout/wnw-home-capacity-protocol',
        'Send resources, saved email "WNW Home Program"')
  ) as v(n, name, description, url, where_used)
  on conflict (org_id, url) where url is not null do nothing;

  select id into inoff from public.hub_resources where org_id = np and url = 'https://university.neuroprogeny.com/checkout/wne-in-office-neuro-program';
  select id into home  from public.hub_resources where org_id = np and url = 'https://university.neuroprogeny.com/checkout/wnw-home-capacity-protocol';
  if inoff is null or home is null then
    raise exception 'saved email seed stopped: a program checkout resource was not created';
  end if;

  select coalesce(setting_value->'items', '[]'::jsonb) into have
    from public.org_settings where org_id = np and setting_key = 'hub_saved_emails';
  have := coalesce(have, '[]'::jsonb);

  mk := jsonb_build_array(
    jsonb_build_object('name', 'Phase 1: Capacity Protocol', 'link_resource_id', cap,
      'subject', 'Your next step: Phase 1 of the Capacity Protocol',
      'body', $b$Hi {first_name},

Thank you for the conversation today. From what you shared, Phase 1 of the Capacity Protocol is the right place to start.

You can enroll here: {link}

If you're interested in engaging in Phase 2 and 3 or individual coaching, you can select them at checkout.

Reply here with any questions.$b$),
    jsonb_build_object('name', 'WNW In-Office Neuro Program', 'link_resource_id', inoff,
      'subject', 'Getting started: the Waynesville Neuro Wellness In-Office Program',
      'body', $b$Hi {first_name},

Thank you for the conversation today. Here is the link to enroll in the Waynesville Neuro Wellness In-Office Neuro Program: {link}

You'll set up your account, read and sign the consent, and then complete checkout.

Reply here with any questions.$b$),
    jsonb_build_object('name', 'WNW Home Program', 'link_resource_id', home,
      'subject', 'Getting started: the Waynesville Neuro Wellness Home Program',
      'body', $b$Hi {first_name},

Thank you for the conversation today. Here is the link to enroll in the Waynesville Neuro Wellness Home Program with the Capacity Protocol: {link}

You'll set up your account, read and sign the consent, and then complete checkout, including the equipment deposit.

Reply here with any questions.$b$)
  );

  -- only the ones not stored yet, each with a new id, no other resources ticked, not retired
  select coalesce(jsonb_agg(m || jsonb_build_object('id', gen_random_uuid(), 'resource_ids', '[]'::jsonb, 'archived_at', null)), '[]'::jsonb)
    into fresh
    from jsonb_array_elements(mk) m
   where not exists (select 1 from jsonb_array_elements(have) h where h->>'name' = m->>'name');

  insert into public.org_settings (org_id, setting_key, setting_value)
  values (np, 'hub_saved_emails', jsonb_build_object('items', have || fresh))
  on conflict (org_id, setting_key) do update set setting_value = jsonb_build_object('items', have || fresh), updated_at = now();
end
$seed$;

-- READ-BACK
-- (1) expect 2 new link resources, checkout_link, owner Cameron, archived_at null (and the Capacity Protocol one):
--   select r.name, r.kind, r.url, u.email as owner, r.archived_at
--   from public.hub_resources r left join auth.users u on u.id = r.owner_id
--   where r.org_id = '00000000-0000-0000-0000-000000000001' and r.kind = 'checkout_link' order by r.sort_order;
-- (2) expect 3 saved emails, each link resolving to a live link resource, no "NEWYOU" anywhere, {link} in every body:
--   select i->>'name' as name, i->>'subject' as subject, r.url as link_url, r.archived_at as link_retired,
--          position('{link}' in i->>'body') > 0 as has_link_token,
--          (i->>'body') ilike '%newyou%' as has_promo,
--          i->>'archived_at' as retired
--   from public.org_settings s, jsonb_array_elements(s.setting_value->'items') i
--   left join public.hub_resources r on r.id = (i->>'link_resource_id')::uuid
--   where s.org_id = '00000000-0000-0000-0000-000000000001' and s.setting_key = 'hub_saved_emails';
-- (3) a second run changes nothing: re-run (2); the same three ids come back.
-- NOTIFY is not needed (no schema change).
