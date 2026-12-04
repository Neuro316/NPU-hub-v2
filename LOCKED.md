# Locked items: change only by the stated rule, and keep the named test passing

| Feature | Objects | Rule | Passed | Test |
|---|---|---|---|---|
| Smart list facts (hub_contact_facts) match the per-contact consent helpers | public.hub_contact_facts, public.hub_contact_facts_reference, public.hub_contact_facts_drift, and the nine functions hub_current_client_reasons, hub_email_marketing_allowed, hub_texting_allowed, hub_contact_has_real_dnc, hub_contact_is_blocked_test_record, consent_state, hub_resolve_contact, hub_contact_family and hub_contact_facts itself | Change any of them only together with hub_contact_facts, and run hub_contact_facts_drift for every org in the read-back | 2026-12-03, proof on all orgs on both projects (hub_256) | Guard G8 (scripts/guards/run-guards.cjs) |
