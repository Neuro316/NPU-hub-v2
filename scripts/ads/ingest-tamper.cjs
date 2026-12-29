#!/usr/bin/env node
// scripts/ads/ingest-tamper.cjs
//
// The ads ingest contract (src/lib/ads/contract.ts), the Klaviyo list import (src/lib/ads/klaviyo-import.ts), the Zoom
// imports (src/lib/ads/zoom-import.ts) and the forward-only stage move (src/lib/pipelines/live-show.ts), compiled from
// the REAL source with planted defects.
// No database, no network, no secrets. Each red set is declared from the intent of the check, before any run.
//
//   A_DEDUPE      a row matches the oldest live contact on email (or an alt email) first, then on the last 10 digits
//                 of a phone; a match never creates a contact; the same person twice in one file is skipped
//   A_FIRST_TOUCH the attribution row and the qualifier tags are written only for a contact with no attribution; a
//                 contact that has one gets the campaign tag and the sign-up's own hook tags (hook:<hook>, warm:W1), no
//                 q1 or q2 tag and no hook:organic (inbox 015); a raced attribution (23505) adds no qualifier tag
//   A_CONSENT     a grant only for a subscribed row or a ticked box; never over an opt-out, a suppression or
//                 do_not_contact; never twice; the SMS reminders box is kind service under the built-in page; a contact
//                 whose email consent was revoked (the 185 Klaviyo suppressions applied as revocations, Dec 4) gets no
//                 email grant under either page version
//   C_HOOK_AD     hookFromAdName reads H0 to H7 and W1 from NP_Live_<hook>_...; anything else (H10 too) is organic; adTags
//                 adds warm:W1 for a W1 ad or ad set and gives hook:organic for an organic lead; the live H7 ad
//                 NP_Live_H7_Overstimulated_US-CA_woodsvideo gives hook:H7 and no warm tag (inbox 012)
//   C_ATTENDED    attended is joins summed (rejoins add up) at 10 minutes or more, 10 exactly included
//   C_STAYED      stayed_to_end is any join with no leave_time or a leave_time at or after drawing_time (a late joiner too)
//   K_MAPPING     Klaviyo headers match ignoring case, spaces and underscores; quoted commas, CR LF and a BOM parse;
//                 page v6's cyy_has_question and cyy_question are recognised (inbox 012); the question, trimmed and cut
//                 to 1,000, goes only to contact_attribution.qualifiers.question (first touch), never a tag, and shows
//                 on the call task's description and the /ads/calls row; nothing logs it;
//                 unknown headers and missing expected ones are reported; no usable email skips the row; the REAL
//                 export (Klaviyo's standard columns ignored quietly, cyy_ columns missing, True and False, no email
//                 consent column, a millisecond UTC timestamp kept as that instant, Phone Number used only when
//                 cyy_mobile_phone is absent) reads correctly
//   K_TEST_PROFILE  a row whose cyy_utm_source is test (trimmed, any case) is skipped as test_profile, writes nothing
//   K_SHOWN_TEXT  each grant is recorded with the page as its source and, as text_shown, the exact words of its own
//                 grant (its channel, its page version or the profile's own text); the evidence holds list,
//                 custom_source, page, line, box or notice, the under-button line with the privacy link, the page
//                 version's effective_at and the ruling reference coordinator-inbox 033
//   K_HOOK_UTM    hookFromUtm reads H0 to H7 or W1 from cyy_utm_content (H7 from inbox 012, H8 and H9 from inbox 021, H10 is organic); W1 gives hook:W1 and warm:W1; sensorium_dec9
//                 (whole value, trimmed, any case) is a hook, hook:sensorium_dec9, not organic and not warm; a code from
//                 hub_cyy.extra_hook_codes is accepted, an unknown code is organic and listed with its count; a
//                 malformed extra_hook_codes is a problem
//   K_NO_ENROLL   (one exception, hub-campaigns inbox 023: an SMS marketing grant enrolls through src/lib/ads/cyy-sms-enroll.ts
//                 only, guarded by scripts/marketing/cyy-throughput-tamper.cjs; these recorded runs have no hub_cyy.sms_campaign_id)
//                 no import (Klaviyo, Zoom registrants, Zoom attendance) calls enroll, send or entry-event code (source
//                 scan and recorded writes); each writes only its tables and RPCs; the Zoom imports never record consent;
//                 a route listening on a tag or a stage it writes blocks the write; the workbook source (inbox 012) calls
//                 no enroll, send, entry-event or placement code, writes only its tables and record_consent, and holds
//                 back a matched contact's tag a route listens on (the contact, attribution, lead row and consent are
//                 still written; the lead row names the route)
//   K_GIVEAWAY    giveaway_eligible is attended AND stayed_to_end
//   Z_ENV         the project comes from the Supabase URL (nonprod, production, anything else unknown); nonprod writes,
//                 production only with the exact typed word PRODUCTION, unknown never; both routes ask the gate before
//                 any write
//   Z_DIRECT      registrant sync: a matched contact with attribution gets only its null zoom ids filled (never
//                 overwritten, first touch untouched); one without attribution gets a zoom_direct row (platform null,
//                 first_touch_at = registration time, ids filled) with hook:organic; no match creates the contact
//                 (source import_zoom_cyy) then the row; a fill is written only where the column is still null
//   Z_ONE_LEAD    a registrant writes its registration record (zoom_direct, zoom:<registrant id>, hook organic, no
//                 utm_content) unless that registrant's record is already in the org; a contact with another source's
//                 record (a Klaviyo sign-up) still gets its Zoom record (inbox 015: one record per sign-up per source)
//   Z_MATCH       a participant is matched by email, else registrant id, else a name held by exactly one registered
//                 contact of the campaign; an ambiguous or unknown name is unmatched, listed, never created
//   Z_REPORT_END  open joins close at the report's latest leave_time, never at the time of the import
//   Z_UPGRADE     a stored attended row only moves forward (minutes never down, stayed_to_end never unset); not attended
//                 writes nothing; Discovery Booked and later never move back; a same report again writes nothing
//   E_AUTH        POST /api/intake/events: a missing or wrong Bearer secret, or an unset or short secret, is refused before
//                 the body is read or anything is written; the right one passes; the middleware opens the exact path only
//   B_RESOLVE     a booking event lands on the contact an earlier event of the same booking went to, else cid, else email
//                 then phone, else the contact the booking sync linked; only then is one created; a match never creates
//   B_MAP         booked writes booked (scheduled_for); rescheduled patches rescheduled_to and a count on the booked row;
//                 held writes held; no_show tags no_show and marks the booked row; enrolled writes enrolled with value;
//                 a held or enrolled arriving first infers the booked row; a repeat writes nothing; a Not Now card reopens
//                 for booked, held and enrolled; Enrolled is final; first touch is never changed (booking_answers only
//                 where null)
//   B_SKIP        while an active route listens on the target stage the card stays, the event row carries
//                 stage_move_skipped with the route key, and the row and tag are still written
//   T_ELIG        a call task only for a QUALIFIED contact with a usable phone, not existing_client, not do_not_call, not
//                 do_not_contact, not at Discovery Booked or later, without a call task already; no assignee (empty,
//                 unknown or inactive, case ignored) means no task at all and the one line saying so; a recorded run: a
//                 qualified contact gets a task, an unqualified one with a phone does not, the attendance preview counts
//                 the people it is about to mark attended, and an open task of an unqualified contact is closed
//                 (cancelled, labelled not_qualified), never deleted
//   T_ORDER       the queue: Q2 readiness (Ready now first), then Q1 = Trusting my own decisions, then newest first touch
//   T_OUTCOME     the first attempt writes contacted at that time; later attempts only update its metadata (count, last
//                 outcome, last time), never its time; do not call tags, closes every open call task and revokes SMS
//                 (both kinds); voicemail and no answer leave the task open; not now never moves a card back from
//                 Discovery Booked or later; the first outcome takes a Registered card to Contacted
//   D_TYPE        derived bookings (inbox 007, 008): only a discovery call type counts, trimmed and case ignored; of the real
//                 production types only "Discovery Call" counts ("Interesting meeting" and "Discussion w/ Cameron" never);
//                 hub_cyy.discovery_appointment_types overrides the default
//   D_HELD        held: a confirmed booking past its end (or start plus 60 minutes) with no no-show mark is held and
//                 inferred (basis confirmed_and_past); one not yet past is not; a cancelled one never is; released writes
//                 nothing; a no-show mark blocks held and marks the booked row; a no-show arriving later removes only an
//                 inferred held row (a real one stays) and counts a card left at Discovery Held; a real held status clears
//                 the inferred mark and keeps the row; the events route does the same for a University held or no_show
//   D_COMP        enrolled: one row per paid Phase 1 purchase, value net of refunds; zero, comped, fully refunded, failed
//                 and non Phase 1 payments write nothing
//   D_FAMILY      a booking or purchase under another email, the profile on mastermind_user_id, or a merged contact
//                 lands on the one attributed contact (the oldest holder of the key); a stranger lands nowhere
//   D_RERUN       a second plan over the rows the first wrote writes nothing; metadata only moves forward
//   D_FORWARD     a derived card move is forward only (no move back from Discovery Held or Enrolled; Not Now reopens),
//                 and a contact with no Choose Your Year card gets no card
//   D_WINDOW      a booking or purchase before first touch, or after day 30, writes nothing; day 30 counts
//   P_QUALIFIED   isQualifiedLead (inbox 009): attended and a qualifying Q2 (ready now, in the next few months) are each
//                 necessary; just exploring, an empty and an unknown Q2 fail; a label and a slug both read; a Zoom-direct
//                 contact with no Q2 fails
//   P_VERSION     consent by page version (inbox 009, coordinator Dec 4): a sign-up before version 2's effective_at
//                 (2026-12-04T13:58:00Z) gets version 1's texts and SMS kind service; at or after it, version 2's texts
//                 and SMS kind marketing; no readable cyy_registered_at uses the built-in first version; Klaviyo's
//                 cyy_consent_version names the version and its cyy_email_notice and cyy_sms_text are preferred; an
//                 unknown consent version records nothing; a malformed page_versions is refused by planImport with the
//                 exact reason; email is marketing in every version; the preview counts grants per version
//   M_VERIFY      GET /api/intake/meta (inbox 010): the challenge is echoed only for hub.mode subscribe and the configured
//                 META_WEBHOOK_VERIFY_TOKEN (constant time); a wrong, missing or empty token, another mode, or an unset or
//                 short configured token refuses; the route answers 403 otherwise
//   M_SIGNATURE   POST /api/intake/meta: X-Hub-Signature-256 is HMAC SHA-256 of the RAW body with META_APP_SECRET; missing,
//                 malformed, wrong, or computed over a re-serialised body fails; an unset secret refuses; the route checks it
//                 on the raw bytes before parsing, reading or writing anything and answers 401
//   M_PAGE_FILTER only object page, field leadgen and the configured META_PAGE_ID give a lead; another page, another field,
//                 another object or an unset page id give none
//   M_IDEMPOTENT  a stored lead (its meta:<id> row or an attribution row with its lead_id) plans and writes nothing; the
//                 route checks the stored ids before calling Meta; a contact with another source's lead row still gets
//                 this lead's own row, keyed meta:<lead id> (inbox 015)
//   M_FORM_CAMPAIGN a lead from a form in hub_cyy.meta_form_ids gets the campaign tag and the card at Registered; any other
//                 form gets meta_form:<form id>, no campaign tag, no card, and still its contact, attribution, lead row
//                 (metadata.other_form) and consent; a malformed meta_form_ids or meta_form_sms_kinds is refused with the reason
//   M_CONSENT_SHOWN email consent (marketing, express_consent) is recorded with the form's own notice text; a form with no
//                 notice records none (form_has_no_notice); a ticked SMS box with no kind set records nothing
//                 (sms_kind_not_set); a kind set records that kind with the checkbox's exact text; an unticked box records
//                 nothing; the record_consent arguments carry the form, the lead id and the ruling
//   M_FIELD_MAP   Meta's standard questions map to name, email and phone; a question the mapping does not know is kept in
//                 qualifiers under its own key and listed, never read as q1 or q2
//   W_SOURCE      the workbook source np-cyy-workbook (inbox 012, POST /api/public/lead-capture): only
//                 https://neuroprogeny.com and https://www.neuroprogeny.com may send it (a third origin, plain http and the
//                 WNW origins are refused; the holiday checklist is still refused from neuroprogeny.com); no card and no
//                 placement call; a new contact is created with its tags in the INSERT (never hub_intake_contact, never a
//                 tag UPDATE); attribution (website_workbook, platform null, the UTMs, landed_via, first_touch_at =
//                 received, the hook through hookFromUtm with hub_cyy.extra_hook_codes) only when the contact has none;
//                 one registration record (workbook:<email>) unless that email's record is already in the org, also for a
//                 contact with another source's record; a contact with a first touch gets the hook tag (inbox 015); only
//                 the five utm_ keys are read,
//                 trimmed and cut to 200; its success message; the holiday checklist still goes through
//                 hub_intake_contact and its pipeline
//   W_CONSENT     workbook email consent: hub_cyy.workbook_notice_text absent records nothing (notice_not_set); set,
//                 records email marketing, express_consent, source website:np-cyy-workbook with exactly that text (trimmed)
//                 and the page URL, received time and ruling as evidence; a consent text in the request body is ignored;
//                 a malformed value records nothing (notice_malformed) and still writes the contact and attribution;
//                 a revocation, a suppression, do_not_contact or a grant already in force blocks it
//   BA_FIRST      booking attribution (inbox 013, 014): a contact with an attribution row never gets a first-touch value
//                 written (the planner plans no insert and no first-touch column; the sync, run end to end on an
//                 in-memory database, inserts nothing for a contact with a row and keeps its first touch; the events
//                 route plans no attribution row for a contact with one); a contact with none gets one row whose first
//                 and latest touch are the same booking
//   BA_LATEST     a newer confirmed discovery booking overwrites latest_* (the sync writes the newer booking's source,
//                 content, booking id and booked time, and clears a click id the newer one lacks); the same booking seen
//                 again only fills empty latest values; a second sync run writes no attribution
//   BA_NOT_OLDER  an older booking never overwrites a newer latest touch (the planner plans nothing; the sync leaves the
//                 stored latest touch as it was); the write is guarded in the statement (lt latest_booked_at)
//   BA_TYPE       only the discovery types (the lead routes of hub_booking_type_routes, by id) write attribution: an
//                 activity type, another University type, and a cancelled or released booking write nothing
//   R_WNW_ROUTE   with the routes the 2026-11-16 setup wrote and the wnw entry the routing fix proposes (PROPOSED_WNW;
//                 when the uncommitted fix file is in the tree, its SQL is modelled and must give exactly that entry), a
//                 wnw-discovery-call booking is placed in the WNW pipeline at that stage and never in the Sales Pipeline
//   R_NP_ROUTE    a discovery-call booking is placed in the Sales Pipeline at Discovery call Scheduled and never in the
//                 WNW pipeline; the fix (when in the tree) changes no entry but the wnw one
//   R_FORWARD     every placement the sync makes is forward only (p_only_forward true): a contact already further on in
//                 the WNW pipeline stays where it is
//   R_ONE_CONTACT the same email booking twice (another case, spaces) gives one contact, both bookings on it
//   R_PARTICIPANT no path a non-staff person can reach (login, signup, pending, policies, /a/, /r/, the public API
//                 routes, the lead capture, the SMS and email senders) names a hub_263 column; the events route answers
//                 { ok, outcome } only
//   R_CLICK_HIDDEN the staff route never selects a click id value (only has_click_id, latest_has_click_id); the card
//                 component and the board never name click_ids; a sync run logs no click id, puts none in a tag, a
//                 contact field or the timeline
//   D_BOOKED_FIRST  (inbox 015, Shane) a contact whose first touch is a booking and who signs up later is a registrant:
//                 the derivation includes them (first touch kept, registration time read); countRegistrants and the
//                 scorecard rows count them, credited to the sign-up's source, with the attribution row's q2
//   D_LOOKBACK    (inbox 018, Shane Dec 8) a discovery booking made before the sign-up is a booked call only within
//                 hub_cyy.booking_lookback_days before it; absent reads 0, so at the default it never counts (also when
//                 the first touch is the booking); at 30 the same booking counts, 31 days before does not; after the
//                 sign-up nothing changes
//   O_FILL        (inbox 017) a registration record written before PR 139 (no metadata.hook) gets only the metadata keys
//                 it lacks, plus filled_by and filled_keys, by one metadata-only update on its id in every writer; a
//                 record with a hook gets nothing; the Klaviyo planner writes no second record; a stored Meta lead gets
//                 only the fill (no contact, first touch, tag, consent or card)
//   R_BOOKING_ALONE (inbox 015, Shane) a booking with no sign-up is never a registration: a contact with only a booking
//                 (an attribution row, booked rows) is not in the derivation's people, the count or the scorecard rows
//   R_ONCE        (inbox 015, Shane) one person through two sources is one registrant, credited to the source of the
//                 EARLIEST registration; the broadcasts tile gets one sign-up for them; the scorecard one row
//   FT_SIGNUP     a later sign-up never changes the first-touch row: a Meta lead from a contact with attribution plans no
//                 attribution and writes no contact_attribution call, and still writes its registration record (meta:<id>,
//                 hook from the ad name, ad name kept, no utm_content) and its hook tag
//   R_REPEAT      the same Klaviyo sign-up delivered twice (the live webhook, or the webhook then the CSV) writes one
//                 registration record: planImport finds klaviyo:<profile id> in the org and plans no second one, and the
//                 write inserts no ad_events row; the first delivery's record carries source, source id, sign-up time,
//                 hook and raw utm_content
//   BF_NO_SEND    the backfill and the cron feed send nothing: with a route listening on a tag they write, the Zoom and
//                 Klaviyo feeds write nothing (counts only, the route named); a dry run writes nothing; registrant-feed.ts,
//                 the backfill route and the cron route import no call-task, send, enroll or entry-event code
//   R_STAFF       staff tests never count: a staff domain (neuroprogeny.com, sensoriumneuro.com, a subdomain too), a
//                 +test plus tag, hub_cyy.test_emails (case and spaces ignored) and utm_source test are not registrants;
//                 a look-alike domain and a +t tag are
//   K_BROWSER_TEXT consent text never comes from the browser: the Klaviyo webhook body's cyy_email_notice and
//                 cyy_sms_text (and email_state) are dropped, so every grant carries its page version's words; the
//                 backfill CSV loses those two columns; a body that is not an object or has no email is refused
//   O_CREDIT      a second registration never moves the credit: a Klaviyo sign-up then a later Meta form credits
//                 Klaviyo (registrationTouches), and the staff note (signupsOf) lists both, earliest first, the Klaviyo
//                 one marked credited, whatever the row order; one sign-up gives no note
//   O_STAFF_ONLY  the "other sign-ups" note is staff only: GET /api/ads/registrations is wrapped in withStaff and pinned
//                 with requireOrg, logs nothing; the card component reads only that route and sits on the staff contact
//                 card; no participant-facing path (login, signup, pending, policies, /a/, /r/, the public API routes,
//                 webhooks, the lead capture, the SMS and email senders) names the route, the component or signupsOf;
//                 the middleware does not make /api/ads public
//   K_WEBHOOK_STAFF (inbox 022, Shane's Dec 8 ruling) the Klaviyo webhook skips a staff test before planning: a staff
//                 domain (a subdomain too), a +test tag, hub_cyy.test_emails and cyy_utm_source test are skipped as
//                 staff_test and an ordinary sign-up is not, by THE rule (isStaffTest, no copy of the domains); the route
//                 reads hub_cyy.test_emails, answers {"skipped":"staff_test"} and returns before planImport and writeImport
//   K_PROFILE_NONE (inbox 022) a profile_id of "None", "null" or empty is not an id: two different people sent with
//                 profile_id "None" get two records, klaviyo:<their email> each (the CSV import's fallback), never
//                 klaviyo:None; the second is planned with its own record while the first's is in the org; a real id is kept
//   S_QUALIFIED   (inbox 025, Shane's ruling Dec 10 4:52 PM ET) a qualified attendee (attended, Q2 ready now or in the
//                 next few months) is planned for Sales and the write places them at New Lead (hub_pipeline_place, source
//                 cyy_dec15:qualified) with the marker tag "Qualified: CYY Dec 15"
//   S_UNQUAL      (inbox 025) just exploring, no Q2, an unknown Q2 and under the attendance threshold are never placed
//   S_FORWARD     (inbox 025) the placement is forward only: only_forward true, so a card that is further on in Sales when
//                 the write runs stays there, and no marker tag is written
//   S_RERUN       (inbox 025) someone already in Sales (New Lead or further) is not planned again; a re-run writes nothing;
//                 a Confirm of someone already placed records no Sales placement
//   S_NO_CALL_TASK (inbox 025) the Sales step creates no call task: its write touches only the import's tables
//   S_STAFF       (inbox 025) staff and test addresses never go to Sales; the planner asks isStaffTest with hub_cyy.test_emails
//   S_CONFIRM     (inbox 025) a person who becomes qualified through a staff Confirm is planned for Sales in the same write,
//                 and the confirm entry records it (sales true) for Undo
//   S_UNDO        (inbox 025) Undo removes the Sales card only when that confirm placed it and it is still at New Lead (the
//                 marker tag with it, hub_pipeline_remove on the Sales Pipeline only); a card that moved on is left and said
//                 so; a New Lead card the confirm did not place is never touched
//   S_GUARD       (inbox 025) an active route on the New Lead stage or the marker tag holds the Sales step (the writer places
//                 nobody), while the rest of the attendance write is not blocked by it
//   S_NOTETAKER   (inbox 026) notetaker bots (Read AI, Otter, Fathom, Fireflies, tl;dv, "... Notetaker", "... Bot") are left
//                 out before matching, so they are never unmatched, attended or eligible; real names are kept
//   A_MANUAL      (inbox 021) a person's University mark wins: 'arrived' or 'no_show' counts as itself whatever the Zoom
//                 verdict, and the readers never gate a booking that is not confirmed
//   A_STAFF_ONLY  (inbox 021) a meeting only staff joined (the host, the org's team) is missed, staff_only, never held
//   A_BUFFER      (inbox 021) no verdict before the scheduled end plus 90 minutes; due from then on
//   A_ZOOM_ERROR  (inbox 021) a Zoom error other than not found is an exception (nothing marked); not found after the
//                 buffer is missed, no_instance
//   A_RERUN       (inbox 021) a held or missed verdict is written once and never rewritten; only an exception row is
//                 updated, and the runner's update is filtered on outcome = 'exception'
//   A_STAFF_BOOKING (inbox 021) the runner writes nothing for a booking whose client is staff or test, and writes the verdict
//                 for a real client, to hub_booking_attendance only
//   A_NO_EMAIL    (inbox 021) a non-staff participant with no email, present 5 minutes or more in total, makes the call held
//   A_SYNC_WAIT   (inbox 021, ruling 3) the booking sync's completed stage waits: bookingComplete is false while waiting and
//                 after a missed verdict, unchanged without a gate; sync.ts passes the gate
//   A_LIFECYCLE   (Shane, Dec 17) a missed verdict emits no lifecycle event; a person's no_show still emits booking_no_show
//   A_MISSED_*    (Shane, Dec 17) one Slack post to #np-follow-ups, a line per missed call, once, from 8 AM ET, not over
//                 a person's mark, retried when Slack refuses; the only table written is hub_booking_attendance
//   A_CYY         (inbox 021, ruling 3) the Choose Your Year derivation infers no held while waiting, a missed verdict is a
//                 no-show, a held verdict is real; planDerivation passes the gate
//   A_KPI         (inbox 021, ruling 2) collect.ts counts a confirmed call by its verdict: held a show, missed a no-show,
//                 none not counted; collect.ts uses countedStatus
//   A_NO_MEETING  (inbox 021, Dec 11 data point) a booking with no Zoom meeting id is an exception (no_meeting_id), never
//                 missed
//   A_CHECK_NO_WRITE (the check-only tool, POST /api/cron/booking-sync/attendance-check) an authorized run writes nothing:
//                 no insert, update, upsert or delete, no rpc, no table but nr_bookings and team_profiles read, and no
//                 request anywhere but Zoom
//   A_CHECK_AUTH  the tool refuses a missing secret, a wrong secret and a host with CRON_SECRET unset (401, nothing read,
//                 nothing fetched), and answers the right secret
//   A_CHECK_NO_PII the tool's answer and its logs hold no participant name and no email address (the report's, the
//                 client's or the facilitator's); each person is exactly minutes, has_email, is_staff, is_client
//   A_CHECK_SAME_RULE the tool's verdict per item is decideAttendance's on the same report, with staff = the booking org's
//                 active team plus facilitator_email; its people are attendancePeople's; inside the 90 minute buffer
//                 nothing is fetched
//   M_NO_AUTO     (inbox 023) a suggestion never matches by itself: a display name that only a suggestion rule fits
//                 (first name + last initial, unique first name) stays unmatched in the import; the route writes
//                 attendance only from participants_write and, for one person, from participants_confirm after planConfirm
//   M_CONFIRM_SAME (inbox 023) a Confirm writes what a matched participant gets: the same attended row (minutes, stayed to
//                 end, meeting), the same giveaway tag and card moves, through the same writer, the same writes; the only
//                 addition is metadata.confirms (who, when, the rule); an upgrade likewise
//   M_CONFIRM_ONCE (inbox 023) the same pair confirmed twice writes nothing the second time; the planner reads the stored
//                 confirm, so the participant is matched as 'confirmed' and no longer unmatched
//   M_AMBIGUOUS   (inbox 023) when more than one registrant fits, up to 3 candidates are shown and none is preselected;
//                 one candidate may be preselected; a registrant already matched takes no name rule; the rules apply in
//                 order (exact name, first name + last initial, unique first name)
//   M_NORMALISE   (inbox 023) display names are compared with accents, punctuation, emoji, bracketed pronoun tags and
//                 device or app words removed; another bracket gives a second form
//   M_CHAT_UNKNOWN (inbox 023) the saved chat (old and new formats) pairs each typed email with its display name; an email
//                 with no registrant gives no suggestion and appears nowhere in the answer; two registrants' emails from
//                 one name show both, none preselected; a name that fits two unmatched participants gives nothing
//   M_CHAT_PRIVATE (inbox 023) the chat text is read in memory only: the route reads body.chat once, passes it only to
//                 parseChat, logs nothing about it, and a confirm records only the rule
//   M_ELIGIBLE_EXCLUDE (inbox 023) the eligible list leaves out staff and test addresses (isStaffTest with
//                 hub_cyy.test_emails) and hub_cyy.giveaway_excluded_emails, and counts them by rule
//   M_NO_WINNER   (inbox 023, Cameron Dec 4) nothing draws a winner: no random, shuffle or winner in the attendance code
//                 and screen; the eligible list is sorted by name whatever the read order
//   M_UNDO        (inbox 023) Undo removes only what that confirm wrote: the row it inserted, else the metadata as before;
//                 its tags unless what remains earns them; the card back only from where it put it, never below what
//                 remains earns; later confirms first; writeUndo touches only that row, those tags and that card
//   K_RERUN       (no selector) the second run of the same file writes nothing
//   S_FORWARD     (no selector) a card only moves forward; Enrolled is final; Not Now reopens only for Discovery
//                 Booked, Discovery Held and Enrolled
//
//   dedupe                     the phone fallback is dropped                                 {A_DEDUPE}
//   first-touch                a contact with a first touch gets the q1 and q2 tags again     {A_FIRST_TOUCH}
//   consent-never-downgraded   an email opt-out no longer stops a grant                       {A_CONSENT}
//   hook-from-ad-name          W1 is not read from an ad name                                 {C_HOOK_AD}
//   attended-threshold         exactly 10 minutes no longer counts                            {C_ATTENDED}
//   stayed-to-end              a join must start before drawing_time to count                 {C_STAYED}
//   klaviyo-row-mapping        headers no longer ignore spaces                                {K_MAPPING}
//   hook-from-utm              W1 no longer adds warm:W1                                      {K_HOOK_UTM}
//   import-never-enrolls       a route listening on a written tag no longer blocks the write  {K_NO_ENROLL}
//   giveaway-eligible          eligible is attended OR stayed_to_end                          {K_GIVEAWAY}
//   test-profile-skipped       a test profile is imported like any other row                  {K_TEST_PROFILE}
//   consent-shown-text         the grant is recorded without the words the person saw         {K_SHOWN_TEXT}
//   env-guard                  production writes without the typed word                       {Z_ENV}
//   zoom-direct-plan           a registrant id already on the row is overwritten              {Z_DIRECT}
//   one-lead-per-registrant    a Zoom registrant already recorded gets a second record        {Z_ONE_LEAD}
//   participant-match          a name held by several registered contacts still matches       {Z_MATCH}
//   report-end-not-now         open joins close at the time of the import                     {Z_REPORT_END}
//   attended-upgrade-only-forward  a shorter later report lowers the stored minutes           {Z_UPGRADE}
//   events-auth                a missing Authorization header passes                          {E_AUTH}
//   booking-contact-resolve    an earlier event's contact is ignored (a second contact)       {B_RESOLVE}
//   booking-event-map          a repeated held writes a second held row                       {B_MAP}
//   stage-move-skipped-on-route  a listening route no longer keeps the card back             {B_SKIP}
//   call-task-eligibility      a contact with a call task already gets another                {T_ELIG}
//   call-queue-order           Q1 = Trusting my own decisions no longer sorts first           {T_ORDER}
//   call-outcome-effects       every attempt is treated as the first (a new contacted time)   {T_OUTCOME}
//   discovery-type-filter      every appointment type counts as a discovery call              {D_TYPE}
//   held-not-noshow            a no-show mark no longer blocks held                           {D_HELD}
//   comp-excluded              any payment's gross amount counts as paid                      {D_COMP}
//   family-match               only the booking's own contact id is matched                   {D_FAMILY}
//   idempotent-rerun           an existing booked row is not seen (booked is written again)   {D_RERUN}
//   forward-only               the derived move ignores the card's current stage              {D_FORWARD}
//   window-30-days             every booking and purchase is inside the window                {D_WINDOW}
//   qualified-lead             any known Q2 answer qualifies an attendee (just exploring too)  {P_QUALIFIED}
//   consent-page-version       every sign-up gets the latest page version                     {P_VERSION}
//   meta-verify                any verify token is accepted                                   {M_VERIFY}
//   meta-signature             the signature is checked over a re-serialised body             {M_SIGNATURE}
//   meta-page-filter           a change for another page is handled                           {M_PAGE_FILTER}
//   meta-idempotent            a stored lead is planned again                                 {M_IDEMPOTENT}
//   meta-form-campaign         every form counts as a Choose Your Year form                   {M_FORM_CAMPAIGN}
//   meta-consent-shown         the email grant is recorded with a stock text, not the form's  {M_CONSENT_SHOWN}
//   meta-field-map             an unknown question is read as q1                              {M_FIELD_MAP}
//   workbook-source            attribution is written even when the contact has one           {W_SOURCE}
//   workbook-consent           notice absent: the grant is recorded with a stock text         {W_CONSENT}
//   booked-first-registered-later-counted  a contact whose first touch is a booking is not a registrant  {D_BOOKED_FIRST}
//   booking-alone-counted      a contact with only a booking is a registrant                  {R_BOOKING_ALONE}
//   registrant-counted-twice   the count counts registration rows, not persons                {R_ONCE}
//   first-touch-overwritten-by-signup  a Meta lead writes attribution for a contact that has it {FT_SIGNUP}
//   repeat-delivery-duplicates the Klaviyo sign-up's record already in the org is not seen    {R_REPEAT}
//   backfill-sends             the feed writes while a route listens on what it writes         {BF_NO_SEND}
//   staff-test-counted         a staff test sign-up is counted                                {R_STAFF}
//   consent-from-browser       the webhook keeps the profile's consent text                   {K_BROWSER_TEXT}
//   second-registration-changes-credit  the latest registration is credited, not the earliest  {O_CREDIT}
//   other-signups-shown-to-participant  the note's route answers anyone signed in (no withStaff) {O_STAFF_ONLY}
//   lookback-ignored           with booking_lookback_days 0, a booking before the sign-up still counts  {D_LOOKBACK}
//   fill-in-overwrites         a fill-in replaces a metadata key the old record already had  {O_FILL}
//   first-touch-overwritten    a latest-touch update also writes the first-touch columns      {BA_FIRST}
//   latest-touch-not-updated   the latest-touch update is never written                       {BA_LATEST}
//   latest-not-older           an older booking passes the booked-time comparison             {BA_NOT_OLDER}
//   other-type-ignored         every appointment type counts as a discovery call              {BA_TYPE}
//   wnw-in-np-pipeline         the sync sends a wnw route to the Sales Pipeline               {R_WNW_ROUTE}
//   np-in-wnw-pipeline         the route lookup sends the Sales booked stage to WNW's         {R_NP_ROUTE}
//   backwards-move             the Hub routes place with only_forward false                   {R_FORWARD}
//   duplicate-contact          the sync matches the email exactly (case and spaces count)     {R_ONE_CONTACT}
//   participant-reads-attribution  the events route answers with latest_content              {R_PARTICIPANT}
//   click-id-never-shown       the card route selects latest_click_ids                        {R_CLICK_HIDDEN}
//   webhook-staff-imported     the webhook writes a staff test (no staff skip)                {K_WEBHOOK_STAFF}
//   profile-id-none-collides   profile_id "None" is kept, so two people share klaviyo:None    {K_PROFILE_NONE}
//   suggestion-auto-matched    a unique first name matches in the import without a Confirm     {M_NO_AUTO}
//   confirm-writes-other-rows  a Confirm adds a tag a normal match would not                  {M_CONFIRM_SAME}
//   confirm-twice-writes-twice the stored confirm is not seen (a second entry is written)     {M_CONFIRM_ONCE}
//   ambiguous-name-preselected the first of several candidates is preselected                 {M_AMBIGUOUS}
//   pronoun-or-device-not-stripped  a bracketed pronoun tag is kept as a name form            {M_NORMALISE}
//   chat-email-without-registrant-writes  an email with no registrant becomes a candidate    {M_CHAT_UNKNOWN}
//   chat-text-stored-or-logged the route logs the chat text                                   {M_CHAT_PRIVATE}
//   staff-or-contractor-eligible  the eligible list keeps staff and excluded emails           {M_ELIGIBLE_EXCLUDE}
//   winner-drawn               the eligible list is shuffled at random                        {M_NO_WINNER}
//   undo-removes-other-rows    Undo deletes the attended row even when the confirm did not insert it  {M_UNDO}
//   qualified-not-in-sales     the writer places at a stage other than New Lead               {S_QUALIFIED}
//   unqualified-in-sales       every attendee counts as qualified for Sales                   {S_UNQUAL}
//   sales-moved-back           the Sales placement is made with only_forward false            {S_FORWARD}
//   rerun-places-twice         a contact already in Sales is planned again                    {S_RERUN}
//   call-task-created          the Sales step inserts a call task                             {S_NO_CALL_TASK}
//   staff-in-sales             staff and test addresses go to Sales                           {S_STAFF}
//   confirm-skips-sales        a confirmed attendee is never planned for Sales                {S_CONFIRM}
//   undo-removes-other-sales-card  Undo removes a New Lead card the confirm did not place     {S_UNDO}
//   route-guard-bypassed-for-sales  a route on New Lead or the marker tag holds nothing       {S_GUARD}
//   notetaker-counted-as-person  no display name is a notetaker                               {S_NOTETAKER}
//   manual-status-overwritten  a Zoom verdict replaces a University arrived or no_show       {A_MANUAL}
//   held-without-client        every participant counts as non-staff (staff alone makes held)  {A_STAFF_ONLY}
//   missed-before-buffer       the verdict is due at the scheduled end (no buffer)            {A_BUFFER}
//   zoom-error-marks-missed    a Zoom error is decided as missed                              {A_ZOOM_ERROR}
//   rerun-writes-twice         a held or missed row is written again                          {A_RERUN}
//   staff-booking-counted      the runner does not skip a booking whose client is staff       {A_STAFF_BOOKING}
//   email-only-match           a participant without an email is ignored                      {A_NO_EMAIL}
//   completed-before-verdict   bookingComplete ignores the gate                               {A_SYNC_WAIT}
//   missed-starts-no-show      a missed verdict emits booking_no_show again                 {A_LIFECYCLE}
//   missed-post-drops-lines    only the first missed call is in the post                   {A_MISSED_ONE}
//   missed-posts-again         a posted missed call is posted again                          {A_MISSED_RERUN}
//   missed-posts-before-8      a missed call is posted before 8 AM ET                        {A_MISSED_8AM}
//   missed-posts-over-mark     a booking a person has marked is still posted                 {A_MISSED_PERSON}
//   missed-post-lost           a refused post keeps the mark and is never retried            {A_MISSED_RETRY}
//   cyy-held-before-verdict    the derivation infers held while waiting                       {A_CYY}
//   show-rate-ignores-zoom     a held verdict is not counted as a show                        {A_KPI}
//   no-meeting-id-marked       a booking with no meeting id is marked missed                  {A_NO_MEETING}
//   check-writes               the check tool records its run in job_runs                     {A_CHECK_NO_WRITE}
//   check-no-auth              the check tool skips the CRON_SECRET check                     {A_CHECK_AUTH}
//   check-shows-email          the check tool lists each person's email                       {A_CHECK_NO_PII}
//   check-own-rule             the check tool decides with its own rule, not decideAttendance {A_CHECK_SAME_RULE}
// TAMPER=1 reddens the sum (108).
const fs = require('fs'), path = require('path'), os = require('os')
const ts = require('typescript')
const H = require('../agent/lib/harness.cjs')

const CT = 'lib/ads/contract.ts', KI = 'lib/ads/klaviyo-import.ts', LS = 'lib/pipelines/live-show.ts', ZI = 'lib/ads/zoom-import.ts'
const BE = 'lib/ads/booking-events.ts', CTK = 'lib/ads/call-tasks.ts', MG = 'lib/ads/meta.ts', ML = 'lib/ads/meta-leads.ts'
const WB = 'lib/ads/workbook.ts', LCF = 'lib/marketing/lead-capture.ts'
const RG = 'lib/ads/registrations.ts', KW = 'lib/ads/klaviyo-webhook.ts', RF = 'lib/ads/registrant-feed.ts', ZM = 'lib/ads/zoom.ts'
const BA = 'lib/ads/booking-attribution.ts', BS = 'lib/bookings/sync.ts'
const AT_F = 'lib/bookings/attendance.ts', CA_F = 'lib/ads/call-attendance.ts'
const MP_F = 'lib/bookings/missed-post.ts'
const CHK_F = 'lib/ads/call-attendance-check.ts', CHK_R = 'app/api/cron/booking-sync/attendance-check/route.ts'
// the staff note's route, component and host card are read as text (tampers apply to them too)
const OS_ROUTE = 'src/app/api/ads/registrations/route.ts', OS_CARD = 'src/components/crm/other-signups.tsx', OS_HOST = 'src/components/crm/contact-detail.tsx'
const ZMF = 'lib/ads/zoom-match.ts', ZR = 'src/app/api/intake/zoom/route.ts', ZPAGE = 'src/app/(dashboard)/ads/import/page.tsx'
const FILES = [CT, KI, LS, ZI, BE, CTK, MG, ML, WB, LCF, RG, KW, RF, ZM, ZMF, 'lib/marketing/submitted-phone.ts', 'lib/pipelines/positions.ts', 'lib/contacts/same-person.ts', 'lib/contacts/match.ts', 'lib/phone.ts', 'lib/actor.ts',
  BA, BS, 'lib/bookings/placement.ts', 'lib/lifecycle/rules.ts', 'lib/ads/cyy-sms-enroll.ts', 'lib/campaigns/active.ts', 'lib/campaigns/attribute.ts', 'lib/marketing/contact-country.ts', 'lib/marketing/opt-out-default.ts', AT_F, CA_F, 'lib/metrics/test-filter.ts', CHK_F, CHK_R, 'lib/cron-auth.ts', MP_F, 'lib/touchpoints/rules.ts', 'lib/bookings/lapsed.ts']
// text files read (not compiled), from the repo root; tampers name them the same way
const DFIX = 'supabase/data-fixes/2026-12-07_wnw_discovery_route_to_wnw.sql', ATTR_ROUTE = 'src/app/api/ads/attribution/route.ts'
const EV_ROUTE = 'src/app/api/intake/events/route.ts', AD_CARD = 'src/components/crm/ad-source.tsx', BOARD = 'src/app/(dashboard)/crm/pipelines/page.tsx'
// the routing fix is read when present, else noted
const TEXTS = [DFIX, ATTR_ROUTE, EV_ROUTE, AD_CARD, BOARD, 'supabase/data-fixes/2026-11-16_lifecycle_setup.sql', OS_ROUTE, OS_CARD, OS_HOST, ZR, ZPAGE]
const TAMPERS = {
  'dedupe': [[KI, '  return p ? idx.get(`p:${p}`) ?? null : null\n', '  return null\n']],
  'first-touch': [[KI, 'const first = signupTags(hookTags(hook), { q1: q1 ?? undefined, q2: q2 ?? undefined }, f.hasAttribution)',
    'const first = signupTags(hookTags(hook), { q1: q1 ?? undefined, q2: q2 ?? undefined }, false)']],
  'consent-never-downgraded': [[KI, "    else if (revoked(f.emailMarketing) || revoked(f.emailService)) skipped.push('email:opted_out')\n", '']],
  'hook-from-ad-name': [[CT, 'const AD_NAME_HOOK = /^NP_Live_(H[0-9]|W1)(?:_|$)/i', 'const AD_NAME_HOOK = /^NP_Live_(H[0-9])(?:_|$)/i']],
  'attended-threshold': [[CT, 'attended: minutes >= ATTENDED_MIN_MINUTES', 'attended: minutes > ATTENDED_MIN_MINUTES']],
  'stayed-to-end': [[CT, '    if (!r.leave_time || b >= draw) stayed = true', '    if (a <= draw && b >= draw) stayed = true']],
  'klaviyo-row-mapping': [[KI, ".replace(/[\\s_]+/g, '')", ".replace(/_+/g, '')"]],
  'hook-from-utm': [[CT, "[`hook:${hook}`, ...(hook === 'W1' ? [TAGS.warmW1] : [])]", '[`hook:${hook}`]']],
  'import-never-enrolls': [[KI, '  const keys = new Set([...tagsWritten.map((t) => `tag:${slugPart(t)}`), ...cyyStageIds.map((id) => `stage:${id}`)])',
    '  const keys = new Set([...cyyStageIds.map((id) => `stage:${id}`)])']],
  'giveaway-eligible': [[CT, '  return a.attended && a.stayed_to_end', '  return a.attended || a.stayed_to_end']],
  'test-profile-skipped': [[KI, "    if (String(cell(r, 'cyy_utm_source') ?? '').trim().toLowerCase() === TEST_UTM_SOURCE) { out.skipped.push({ line, reason: 'test_profile' }); continue }\n", '']],
  'consent-shown-text': [[KI, 'p_source: CONSENT_SOURCE, p_text_shown: g.text,', 'p_source: CONSENT_SOURCE, p_text_shown: null,']],
  'env-guard': [[CT, "if (project.kind === 'production') return typed === PRODUCTION_WORD ? { ok: true } : { ok: false, reason: 'production_needs_word' }",
    "if (project.kind === 'production') return { ok: true }"]],
  'zoom-direct-plan': [[ZI, 'if (!f.attribution.zoom_registrant_id && r.id) x.zoom_registrant_id = r.id', 'if (r.id) x.zoom_registrant_id = r.id']],
  'one-lead-per-registrant': [[ZI, '    leadEvent: f.leadRecorded ? null : record,', '    leadEvent: false ? null : record,']],
  'participant-match': [[ZI, 'if (ids && ids.length === 1) return', 'if (ids && ids.length >= 1) return']],
  'report-end-not-now': [[ZI, 'if (best !== -Infinity) return { end: new Date(best).toISOString(), noLeaveTimes: false }',
    'if (best !== -Infinity) return { end: new Date().toISOString(), noLeaveTimes: false }']],
  'attended-upgrade-only-forward': [[ZI, 'const effMinutes = f.stored && Number.isFinite(storedMin) ? Math.max(storedMin, minutes) : minutes', 'const effMinutes = minutes']],
  'events-auth': [[BE, '  if (!auth) return false\n', '  if (!auth) return true\n']],
  'booking-contact-resolve': [[BE, "  if (f.prior) return { contactId: f.prior, by: 'prior_event' }\n", '']],
  'booking-event-map': [[BE, "  if (ev.kind === 'held' && !f.has.held) inserts.push(row('held', {}))", "  if (ev.kind === 'held') inserts.push(row('held', {}))"]],
  'stage-move-skipped-on-route': [[BE, '  const hit = stageId ? listeningRoutes(routeKeys, [], [stageId])[0] ?? null : null', '  const hit: string | null = null']],
  'call-task-eligibility': [[CTK, "  if (c.hasTask) return 'already_has_task'\n", '']],
  'call-queue-order': [[CTK, '    || Number(isPriorityQ1(b.q1)) - Number(isPriorityQ1(a.q1))\n', '']],
  'call-outcome-effects': [[CTK, '  const first = !s.contacted\n', '  const first = true\n']],
  'discovery-type-filter': [[BE, '  return list.some((t) => norm(t) === norm(type))', '  return true']],
  'held-not-noshow': [[BE, '  if (!cancelled && !noShow) {', '  if (!cancelled) {']],
  'comp-excluded': [[CT, '  return Number(p.amount_cents ?? 0) > 0 && net > 0 ? net : 0', '  return Number(p.amount_cents ?? 0)']],
  'family-match': [[BE, "  const keys = [w.id ? `c:${w.id}` : '', w.merged_into_id ? `c:${w.merged_into_id}` : '', w.user_id ? `u:${w.user_id}` : '', ...personKeys(w as any)]",
    "  const keys = [w.id ? `c:${w.id}` : '']"]],
  'idempotent-rerun': [[BE, "  const bookedRow = mine.find((r) => r.event === 'booked'), heldRow", "  const bookedRow = undefined as ExistingRow | undefined, heldRow"]],
  'forward-only': [[BE, 'target && !noCard ? cardMove(person.card, target,', 'target && !noCard ? cardMove(null, target,']],
  'window-30-days': [[BE, '  return at >= ft && at <= ft + ATTRIBUTION.windowDays * DAY_MS', '  return true']],
  'qualified-lead': [[CT, '  return !!o && (QUALIFIED_Q2 as readonly string[]).includes(o.slug)', '  return !!o']],
  'consent-page-version': [[CT, '  for (const x of versions) if (Date.parse(x.effective_at) <= t) pick = x', '  for (const x of versions) pick = x']],
  'meta-verify': [[ML, '  const ok = sameHash(q.token, want)', '  const ok = true']],
  'meta-signature': [[ML, "createHmac('sha256', key).update(raw).digest()", "createHmac('sha256', key).update(JSON.stringify(JSON.parse(String(raw)))).digest()"]],
  'meta-page-filter': [[ML, "      if (page !== want || String(e?.id ?? page) !== want) { ignored.push('other_page'); continue }\n", '']],
  'meta-idempotent': [[ML, '  if (f.stored) return base\n', '']],
  'meta-form-campaign': [[ML, '  const cyy = ctx.settings.formIds.includes(formId)', '  const cyy = true']],
  'meta-consent-shown': [[ML, 'text: form.notice.text, ref: form.notice.id', "text: 'I agree to receive emails.', ref: form.notice.id"]],
  'meta-field-map': [[ML, '    if (!field) { qualifiers[k] = v; unknown.push(k); continue }', '    if (!field) { if (!got.q1) got.q1 = v; else qualifiers[k] = v; unknown.push(k); continue }']],
  'workbook-source': [[WB, '  const attribution = f.hasAttribution ? null : {', '  const attribution = {']],
  'first-touch-overwritten': [[BA, "  return { write: true, kind: 'latest', latest, olderThan:", "  return { write: true, kind: 'latest', latest: { ...firstTouchColumns(i.touch), ...latest } as any, olderThan:"]],
  'latest-touch-not-updated': [[BA, "    let q = db.from('contact_attribution').update({ ...plan.latest })", "    if (1) return { wrote: null, code: null }\n    let q = db.from('contact_attribution').update({ ...plan.latest })"]],
  'latest-not-older': [[BA, '  if (Number.isFinite(was) && at <= was) return', '  if (Number.isFinite(was) && at < 0) return']],
  'other-type-ignored': [[BA, "  if (i.typeId !== null && !i.discoveryTypes.has(i.typeId.toLowerCase())) return { write: false, reason: 'other_type' }\n", '']],
  'wnw-in-np-pipeline': [[BS, 'org_id: life.org_id, pipeline_id: r.pipeline!,', "org_id: life.org_id, pipeline_id: r.brand === 'wnw' ? 'default' : r.pipeline!,"]],
  'np-in-wnw-pipeline': [['lib/bookings/placement.ts', '  const pipeline = pipelines.find(p => p.id === route.pipeline_id)',
    "  if (route.stage_name === 'Discovery call Scheduled') route = { pipeline_id: 'pipeline-1790143608575', stage_name: 'Scheduled discovery call' }\n  const pipeline = pipelines.find(p => p.id === route.pipeline_id)"]],
  'backwards-move': [[BS, 'stage_name: r.stage!, move_earlier_stages_only: true,', 'stage_name: r.stage!, move_earlier_stages_only: false,']],
  'duplicate-contact': [[BS, ".eq('org_id', orgId).ilike('email', escapeLike(email.trim())).is('merged_into_id', null)", ".eq('org_id', orgId).eq('email', email).is('merged_into_id', null)"]],
  'participant-reads-attribution': [[EV_ROUTE, "return NextResponse.json({ ok: true, outcome: r.outcome })", "return NextResponse.json({ ok: true, outcome: r.outcome, latest_content: null })"]],
  'click-id-never-shown': [[ATTR_ROUTE, "latest_landing_page, latest_has_click_id, latest_booked_at'", "latest_landing_page, latest_has_click_id, latest_click_ids, latest_booked_at'"]],
  'workbook-consent': [[WB, "  if (!n.text) return { grant: null, skipped: 'notice_not_set', problem: null }",
    "  if (!n.text) return { grant: { channel: 'email', kind: EMAIL_CONSENT_KIND, text: 'I agree to receive emails.' }, skipped: null, problem: null }"]],
  // inbox 015: registrations
  'booked-first-registered-later-counted': [[RG, '    const a = attrOf.get(contactId)\n', "    const a = attrOf.get(contactId)\n    if (a && a.source === 'university_booking') return\n"]],
  'lookback-ignored': [[BE, '  return at < reg && at >= reg - days * DAY_MS', '  return at < reg && at >= reg - ATTRIBUTION.windowDays * DAY_MS']],
  'fill-in-overwrites': [[RG, '    if (!(k in m) && v !== undefined) add[k] = v', '    if (v !== undefined) add[k] = v']],
  'booking-alone-counted': [[BE, "    if ((r.event ?? REGISTRATION_EVENT) !== REGISTRATION_EVENT || !(REGISTRATION_SOURCES as readonly string[]).includes(r.source)) continue\n", '']],
  'registrant-counted-twice': [[RG, '  const regs = registrantsOf(rows, contacts, o)\n',
    '  const regs = new Map(rows.filter((r) => isCountedRegistration(r, contacts.find((c) => c.id === r.contact_id)?.email, o)).map((r, i) => [String(i), r]))\n']],
  'first-touch-overwritten-by-signup': [[ML, '  const attribution = f.hasAttribution ? null : {', '  const attribution = {']],
  'repeat-delivery-duplicates': [[KI, 'leadRecorded: leads.has(scopedExternalId(klaviyoExternalId(p.row))),', 'leadRecorded: false,']],
  'backfill-sends': [[RF, '  if (o.dryRun || plan.blockedBy.length) return out', '  if (o.dryRun) return out']],
  'staff-test-counted': [[RG, '  return !isStaffTest(email, { testEmails: o.testEmails, utmSource:', '  return true || !isStaffTest(email, { testEmails: o.testEmails, utmSource:']],
  'second-registration-changes-credit': [[RG, '    if (!had || before(r, had)) out.set(r.contact_id, r)', '    if (!had || !before(r, had)) out.set(r.contact_id, r)']],
  'other-signups-shown-to-participant': [[OS_ROUTE, 'export const GET = withStaff(async (req: NextRequest, ctx) => {', 'export const GET = (async (req: NextRequest, ctx: any) => {']],
  'consent-from-browser': [[KW, '    if (!f || WEBHOOK_DROPPED_FIELDS.includes(f) || got.has(f)) continue', '    if (!f || got.has(f)) continue']],
  'qualified-not-in-sales': [[ZI, 'placeContact(db, p.contactId, plan.salesStageId,', "placeContact(db, p.contactId, plan.salesStageId + ':other',"]],
  'unqualified-in-sales': [[ZI, 'return isQualifiedLead(attended, f.q2) && ', 'return true && ']],
  'sales-moved-back': [[ZI, ', true, SALES_SOURCE)', ', false, SALES_SOURCE)']],
  'rerun-places-twice': [[ZI, ' && (f.salesCard == null || f.salesCard === LAPSED_STAGE)', '']],
  'call-task-created': [[ZI, '          res.salesPlaced++\n', "          res.salesPlaced++\n          await db.from('tasks').insert({ org_id: orgId, contact_id: p.contactId, source: 'campaign', title: 'Choose Your Year call', status: 'todo' })\n"]],
  'staff-in-sales': [[ZI, ' && !f.staffTest', '']],
  'confirm-skips-sales': [[ZI, '  const sales = !!s.sales && salesPlacement(true, f)', "  const sales = !!s.sales && person.matchedBy !== 'confirmed' && salesPlacement(true, f)"]],
  'undo-removes-other-sales-card': [[ZMF, '  const salesRemove = entry.sales === true && now.salesCard === SALES_NEW_LEAD', '  const salesRemove = now.salesCard === SALES_NEW_LEAD']],
  'route-guard-bypassed-for-sales': [[ZI, '  return listeningRoutes(routeKeys, [QUALIFIED_MARKER_TAG], [newLeadStageId])', '  return []']],
  'notetaker-counted-as-person': [[ZMF, '  return NOTETAKER.test(normText(display))', '  return false']],
  'manual-status-overwritten': [[AT_F, "  if (status === 'arrived' || status === 'no_show') return status\n", "  if ((status === 'arrived' || status === 'no_show') && !outcome) return status\n"]],
  'held-without-client': [[AT_F, '.filter((p) => !(p.email && staffEmails.has(p.email)))', '.filter(() => true)']],
  'missed-before-buffer': [[AT_F, '  return now >= endOf(b) + ATTENDANCE_BUFFER_MINUTES * MIN\n}', '  return now >= endOf(b)\n}']],
  'zoom-error-marks-missed': [[AT_F, "  if ('error' in report) return verdict('exception', 'zoom_error', { errorCode: report.error || 'ZOOM_ERROR' })", "  if ('error' in report) return verdict('missed', 'no_instance')"]],
  'rerun-writes-twice': [[AT_F, "  if (existing && existing.outcome !== 'exception') return { kind: 'none' }\n", '']],
  'staff-booking-counted': [[CA_F, '    if (client && staff.has(client)) { counts.skipped_staff++; continue }\n', '']],
  'email-only-match': [[AT_F, 'const present = nonStaff.filter((p) => p.minutes >= PRESENT_MINUTES)', 'const present = nonStaff.filter((p) => !!p.email && p.minutes >= PRESENT_MINUTES)']],
  'completed-before-verdict': [['lib/bookings/placement.ts', "  if (gate === 'waiting' || gate === 'missed') return false\n", '']],
  'missed-starts-no-show': [[AT_F, "  if (b.status === 'no_show') return 'no_show'", "  if (b.status === 'no_show' || gate === 'missed') return 'no_show'"]],
  'missed-post-drops-lines': [[MP_F, "  }).join('\\n')", "  }).slice(0, 1).join('\\n')"]],
  'missed-posts-again': [[MP_F, ".is('missed_posted_at', null)", '']],
  'missed-posts-before-8': [[MP_F, '  if (nyDayHour(nowMs).hour < DIGEST_HOUR_ET) { counts.waiting_8am = rows.length; return counts }\n', '']],
  'missed-posts-over-mark': [[MP_F, "!b || b.status !== 'confirmed' || !c", '!b || !c']],
  'missed-post-lost': [[MP_F, ".update({ missed_posted_at: null }).in('booking_id', claimed)", ".update({}).in('booking_id', claimed)"]],
  'cyy-held-before-verdict': [[BE, "else if (confirmed && gate !== 'waiting' && st.now >= heldAfter(b)) held = 'inferred'", "else if (confirmed && st.now >= heldAfter(b)) held = 'inferred'"]],
  'show-rate-ignores-zoom': [[AT_F, "  if (status === 'confirmed' && outcome === 'held') return 'arrived'\n", '']],
  'check-writes': [[CHK_F, '  return out\n}\n', "  await db.from('job_runs').insert({ job: 'attendance-check', rows: out.length })\n  return out\n}\n"]],
  'check-no-auth': [[CHK_R, "  if (!cronAuthorized(req, 'cron/booking-sync/attendance-check')) return", '  if (false) return']],
  'check-shows-email': [[CHK_F, '.map((p) => ({ minutes: Math.round(p.minutes * 10) / 10,', '.map((p) => ({ email: p.email, minutes: Math.round(p.minutes * 10) / 10,']],
  'check-own-rule': [[CHK_F, '  const v = decideAttendance(item.zoom_meeting_id, report, item.client_email, staff)',
    "  const v: any = { outcome: 'rows' in report && report.rows.length ? 'held' : 'missed', reason: 'client_present', evidence: null, nonStaffMinutes: null, errorCode: null }"]],
  'no-meeting-id-marked': [[AT_F, "  if (!lower(meetingId)) return verdict('exception', 'no_meeting_id', { errorCode: 'NO_MEETING_ID' })", "  if (!lower(meetingId)) return verdict('missed', 'no_instance')"]],
  'webhook-staff-imported': [[KW, "  return isStaffTest(m.email, { testEmails, utmSource: m.utmSource }) ? 'staff_test' : null", '  return null']],
  'profile-id-none-collides': [[KW, "    if (f === 'profile_id' && notAProfileId(asText(v))) continue\n", '']],
  'suggestion-auto-matched': [[ZI, "  if (confirmed) return { contactId: confirmed, by: 'confirmed' }\n",
    "  if (confirmed) return { contactId: confirmed, by: 'confirmed' }\n  const auto = Array.from(ix.byName.entries()).find(([n, ids]) => ids.length === 1 && !!full && n.split(' ')[0] === full.split(' ')[0])\n  if (auto) return { contactId: auto[1][0], by: 'name' }\n"]],
  'confirm-writes-other-rows': [[ZMF, "    return { plan: { ...p, insert: { ...p.insert, metadata: { ...md, confirms: [entry] } } }, outcome: 'confirm' }",
    "    return { plan: { ...p, tagsToAdd: [...p.tagsToAdd, 'zoom_confirmed'], insert: { ...p.insert, metadata: { ...md, confirms: [entry] } } }, outcome: 'confirm' }"]],
  'confirm-twice-writes-twice': [[ZMF, "  if (have.some((c) => c.key === e.key)) return { plan: null, outcome: 'already_confirmed' }\n", '']],
  'ambiguous-name-preselected': [[ZMF, 'preselect: uniq.length === 1 ? uniq[0].id : null }', 'preselect: uniq[0].id }']],
  'pronoun-or-device-not-stripped': [[ZMF, '    if (!PRONOUN_TAG.test(g.trim())) inner.push(g)', '    inner.push(g)']],
  'chat-email-without-registrant-writes': [[ZMF, '    const reg = byEmail.get(p.email)\n    if (!reg) continue',
    '    const reg = byEmail.get(p.email) ?? { id: `email:${p.email}`, first_name: null, last_name: null, email: p.email }']],
  'chat-text-stored-or-logged': [[ZR, "    const chatText = typeof body?.chat === 'string' ? body.chat.slice(0, MAX_CHAT_CHARS) : ''\n",
    "    const chatText = typeof body?.chat === 'string' ? body.chat.slice(0, MAX_CHAT_CHARS) : ''\n    console.info(`[zoom-intake] chat ${chatText}`)\n"]],
  'staff-or-contractor-eligible': [[ZI, '      if (why) { leftOut[why]++; continue }\n', '']],
  'winner-drawn': [[ZI, '  return { rows: out.sort((a, b) => a.name.localeCompare(b.name)), leftOut }', '  return { rows: out.sort(() => Math.random() - 0.5), leftOut }']],
  'undo-removes-other-rows': [[ZMF, '  if (entry.inserted && !rest.length) deleteId = row.id', '  if (!rest.length) deleteId = row.id']],
}
const RED_OF = {
  'dedupe': ['A_DEDUPE'], 'first-touch': ['A_FIRST_TOUCH'], 'consent-never-downgraded': ['A_CONSENT'],
  'hook-from-ad-name': ['C_HOOK_AD'], 'attended-threshold': ['C_ATTENDED'], 'stayed-to-end': ['C_STAYED'],
  'klaviyo-row-mapping': ['K_MAPPING'], 'hook-from-utm': ['K_HOOK_UTM'], 'import-never-enrolls': ['K_NO_ENROLL'], 'giveaway-eligible': ['K_GIVEAWAY'],
  'test-profile-skipped': ['K_TEST_PROFILE'], 'consent-shown-text': ['K_SHOWN_TEXT'],
  'env-guard': ['Z_ENV'], 'zoom-direct-plan': ['Z_DIRECT'], 'one-lead-per-registrant': ['Z_ONE_LEAD'], 'participant-match': ['Z_MATCH'],
  'report-end-not-now': ['Z_REPORT_END'], 'attended-upgrade-only-forward': ['Z_UPGRADE'],
  'events-auth': ['E_AUTH'], 'booking-contact-resolve': ['B_RESOLVE'], 'booking-event-map': ['B_MAP'], 'stage-move-skipped-on-route': ['B_SKIP'],
  'call-task-eligibility': ['T_ELIG'], 'call-queue-order': ['T_ORDER'], 'call-outcome-effects': ['T_OUTCOME'],
  'discovery-type-filter': ['D_TYPE'], 'held-not-noshow': ['D_HELD'], 'comp-excluded': ['D_COMP'], 'family-match': ['D_FAMILY'],
  'idempotent-rerun': ['D_RERUN'], 'forward-only': ['D_FORWARD'], 'window-30-days': ['D_WINDOW'],
  'qualified-lead': ['P_QUALIFIED'], 'consent-page-version': ['P_VERSION'],
  'meta-verify': ['M_VERIFY'], 'meta-signature': ['M_SIGNATURE'], 'meta-page-filter': ['M_PAGE_FILTER'], 'meta-idempotent': ['M_IDEMPOTENT'],
  'meta-form-campaign': ['M_FORM_CAMPAIGN'], 'meta-consent-shown': ['M_CONSENT_SHOWN'], 'meta-field-map': ['M_FIELD_MAP'],
  'workbook-source': ['W_SOURCE'], 'workbook-consent': ['W_CONSENT'],
  'booked-first-registered-later-counted': ['D_BOOKED_FIRST'], 'booking-alone-counted': ['R_BOOKING_ALONE'], 'registrant-counted-twice': ['R_ONCE'],
  'first-touch-overwritten-by-signup': ['FT_SIGNUP'], 'repeat-delivery-duplicates': ['R_REPEAT'], 'backfill-sends': ['BF_NO_SEND'],
  'staff-test-counted': ['R_STAFF'], 'consent-from-browser': ['K_BROWSER_TEXT'],
  'second-registration-changes-credit': ['O_CREDIT'], 'other-signups-shown-to-participant': ['O_STAFF_ONLY'],
  'lookback-ignored': ['D_LOOKBACK'], 'fill-in-overwrites': ['O_FILL'],
  'first-touch-overwritten': ['BA_FIRST'], 'latest-touch-not-updated': ['BA_LATEST'], 'latest-not-older': ['BA_NOT_OLDER'], 'other-type-ignored': ['BA_TYPE'],
  'wnw-in-np-pipeline': ['R_WNW_ROUTE'], 'np-in-wnw-pipeline': ['R_NP_ROUTE'], 'backwards-move': ['R_FORWARD'], 'duplicate-contact': ['R_ONE_CONTACT'],
  'participant-reads-attribution': ['R_PARTICIPANT'], 'click-id-never-shown': ['R_CLICK_HIDDEN'],
  'qualified-not-in-sales': ['S_QUALIFIED'], 'unqualified-in-sales': ['S_UNQUAL'], 'sales-moved-back': ['S_FORWARD'], 'rerun-places-twice': ['S_RERUN'],
  'call-task-created': ['S_NO_CALL_TASK'], 'staff-in-sales': ['S_STAFF'], 'confirm-skips-sales': ['S_CONFIRM'],
  'undo-removes-other-sales-card': ['S_UNDO'], 'route-guard-bypassed-for-sales': ['S_GUARD'], 'notetaker-counted-as-person': ['S_NOTETAKER'],
  'manual-status-overwritten': ['A_MANUAL'], 'held-without-client': ['A_STAFF_ONLY'], 'missed-before-buffer': ['A_BUFFER'],
  'zoom-error-marks-missed': ['A_ZOOM_ERROR'], 'rerun-writes-twice': ['A_RERUN'], 'staff-booking-counted': ['A_STAFF_BOOKING'],
  'email-only-match': ['A_NO_EMAIL'], 'completed-before-verdict': ['A_SYNC_WAIT'], 'missed-starts-no-show': ['A_LIFECYCLE'],
  'missed-post-drops-lines': ['A_MISSED_ONE'], 'missed-posts-again': ['A_MISSED_RERUN'], 'missed-posts-before-8': ['A_MISSED_8AM'], 'missed-posts-over-mark': ['A_MISSED_PERSON'], 'missed-post-lost': ['A_MISSED_RETRY'],
  'cyy-held-before-verdict': ['A_CYY'], 'show-rate-ignores-zoom': ['A_KPI'], 'no-meeting-id-marked': ['A_NO_MEETING'],
  'check-writes': ['A_CHECK_NO_WRITE'], 'check-no-auth': ['A_CHECK_AUTH'], 'check-shows-email': ['A_CHECK_NO_PII'], 'check-own-rule': ['A_CHECK_SAME_RULE'],
  'webhook-staff-imported': ['K_WEBHOOK_STAFF'], 'profile-id-none-collides': ['K_PROFILE_NONE'],
  'suggestion-auto-matched': ['M_NO_AUTO'], 'confirm-writes-other-rows': ['M_CONFIRM_SAME'], 'confirm-twice-writes-twice': ['M_CONFIRM_ONCE'],
  'ambiguous-name-preselected': ['M_AMBIGUOUS'], 'pronoun-or-device-not-stripped': ['M_NORMALISE'],
  'chat-email-without-registrant-writes': ['M_CHAT_UNKNOWN'], 'chat-text-stored-or-logged': ['M_CHAT_PRIVATE'],
  'staff-or-contractor-eligible': ['M_ELIGIBLE_EXCLUDE'], 'winner-drawn': ['M_NO_WINNER'], 'undo-removes-other-rows': ['M_UNDO'],
}

// ── compile only the files this harness needs (the shared compiler's folder list does not include lib/ads) ──
const active = H.selectors(TAMPERS)
for (const t of active) if (!TAMPERS[t]) { console.error(`unknown selector ${t}`); process.exit(2) }
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-ads-ingest-'))
for (const rel of FILES) {
  let src = fs.readFileSync(path.join(H.SRC, rel), 'utf8').replace(/\r\n/g, '\n')
  for (const t of active) for (const [file, from, to] of TAMPERS[t]) {
    if (file !== rel) continue
    if (!src.includes(from)) { console.error(`dead anchor: ${t} in ${file}`); process.exit(2) }
    src = src.split(from).join(to)
  }
  const js = ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true } }).outputText
  const dest = path.join(out, rel.replace(/\.ts$/, '.js'))
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  fs.writeFileSync(dest, js)
}
const TEXT = {}
for (const rel of TEXTS) {
  if (rel === DFIX && !fs.existsSync(path.join(H.ROOT, rel))) { console.log(`note: ${DFIX} not in the tree (uncommitted until applied); its SQL model is skipped`); continue }
  let src = fs.readFileSync(path.join(H.ROOT, rel), 'utf8').replace(/\r\n/g, '\n')
  for (const t of active) for (const [file, from, to] of TAMPERS[t]) {
    if (file !== rel) continue
    if (!src.includes(from)) { console.error(`dead anchor: ${t} in ${file}`); process.exit(2) }
    src = src.split(from).join(to)
  }
  TEXT[rel] = src
}
// the zoom-import source as compiled (tampers applied), for the Sales and notetaker wiring checks (inbox 025, 026)
let TEXT_SRC_ZI = fs.readFileSync(path.join(H.ROOT, 'src', ZI), 'utf8').replace(/\r\n/g, '\n')
for (const t of active) for (const [file, from, to] of TAMPERS[t]) if (file === ZI) TEXT_SRC_ZI = TEXT_SRC_ZI.split(from).join(to)
const load = H.install(out, { '@/lib/crm-server': { findContactByPhoneNormalized: async () => null },
  '@/lib/supabase': { createAdminSupabase: () => global.__checkDb } })
const C = load(CT), K = load(KI), L = load(LS), Z = load(ZI), B = load(BE), T = load(CTK), MGc = load(MG), M = load(ML)
const BAm = load(BA), BSm = load(BS)
const W = load(WB), LC = load(LCF), RGm = load(RG), KWm = load(KW), RFm = load(RF), ZMm = load(ZMF)


const rows = []
const check = (id, ok, got) => rows.push({ id, ok: !!ok, got })
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const ORG = '00000000-0000-0000-0000-000000000001'
const NOW = '2026-12-16T15:00:00.000Z'

// Workbook fixtures (inbox 012): a lead-capture request run end to end through captureLead against a recording database
const NPO = 'https://neuroprogeny.com', NPW = 'https://www.neuroprogeny.com'
const wbody = (o = {}) => ({ source: 'np-cyy-workbook', name: 'Ana Rivera', email: 'Ana@Example.com', resource: 'Choose Your Year workbook', bot: '',
  utm: { utm_source: ' facebook ', utm_medium: 'paid', utm_campaign: 'cyy', utm_content: 'H3', utm_term: 'x'.repeat(300), gclid: 'G1', fbclid: 'F1' }, ...o })
const WCONTACT = { id: 'E', org_id: ORG, email: 'ana@example.com', first_name: 'Ana', last_name: 'Rivera', tags: [], do_not_contact: false }
async function wrun(o = {}) {
  const v = LC.validateLead(o.body || wbody(), NPO)
  const data = {
    contacts: o.contact ? [o.contact] : [],
    org_settings: o.hub === undefined ? [] : [{ org_id: ORG, setting_key: 'hub_cyy', setting_value: o.hub }],
    campaign_routes: (o.routes || []).map((k) => ({ org_id: ORG, active: true, source_key: k })),
    suppressions: o.suppressed ? [{ org_id: ORG, channel: 'email', lifted_at: null, address: 'ana@example.com' }] : [],
    contact_attribution: o.hasAttribution ? [{ contact_id: 'E' }] : [],
    ad_events: o.leadRecorded ? [{ id: 'L1', org_id: ORG, contact_id: 'E', event: 'lead', external_id: 'workbook:ana@example.com' }]
      : o.otherLead ? [{ id: 'L2', org_id: ORG, contact_id: 'E', event: 'lead', external_id: 'klaviyo:01ANA' }] : [],
  }
  const db = H.stubDb(data, { rpc: (name, args) => (name === 'consent_state' ? { data: { reason: (o.reasons || {})[args.p_kind] ?? null }, error: null } : undefined) })
  let r
  try { r = await LC.captureLead(db, v, 'iphash') } catch (e) { r = { error: String((e && e.message) || e), note: '', placed: null } }
  const writes = db.calls.filter((c) => c.table && c.ops.some((x) => ['insert', 'update', 'upsert', 'delete'].includes(x[0])))
  const ins = (t) => writes.filter((c) => c.table === t && c.ops.some((x) => x[0] === 'insert')).map((c) => c.ops.find((x) => x[0] === 'insert')[1][0])
  const upd = (t) => writes.filter((c) => c.table === t && c.ops.some((x) => x[0] === 'update')).map((c) => c.ops.find((x) => x[0] === 'update')[1][0])
  return { v, r, db, writes, ins, upd, rpcs: db.calls.filter((c) => c.rpc) }
}
const noConsent = { emailMarketing: null, smsMarketing: null, smsService: null, suppressedEmail: false, suppressedSms: false, doNotContact: false, phoneMatches: true }
const facts = (o = {}) => ({ contact: null, hasAttribution: false, card: null, enrolled: false, leadRecorded: false, consent: noConsent, ...o })
const parsed = (row, line = 2, phone = null) => ({ line, phone, row: { email_state: null, ...row } })

// Zoom fixtures (drawing 12:50 ET = 17:50Z)
const MEET = '99911122233'
const REG = { id: 'RG1', email: 'zed@x.com', first_name: 'Zed', last_name: 'Ray', create_time: '2026-12-04T15:00:00Z', join_url: 'https://zoom.us/w/99911122233?tk=abc' }
const rfacts = (o = {}) => ({ contact: null, attribution: null, card: null, enrolled: false, leadRecorded: false, ...o })
const pj = (a, b, o = {}) => ({ line: 2, name: null, email: 'e@x.com', registrant_id: null, join_time: `2026-12-15T${a}:00.000Z`, leave_time: b ? `2026-12-15T${b}:00.000Z` : null, ...o })
const SET = { drawingTime: '2026-12-15T17:50:00Z', end: '2026-12-15T18:30:00.000Z', meetingId: MEET, orgId: ORG }
const STAGE_ROWS = [['stage-cyy-registered', 'Registered'], ['stage-cyy-contacted', 'Contacted'], ['stage-cyy-attended', 'Attended'], ['stage-cyy-stayed-to-end', 'Stayed to End'],
  ['stage-cyy-discovery-booked', 'Discovery Booked'], ['stage-cyy-discovery-held', 'Discovery Held'], ['stage-cyy-enrolled', 'Enrolled'], ['stage-cyy-not-now', 'Not Now']]
  .map(([k, n], i) => ({ id: `S${i}`, pipeline_id: 'P-CYY', legacy_key: k, name: n, position: i, org_id: ORG }))
const CYY_DB = { pipelines: [{ id: 'P-CYY', legacy_key: 'pipeline-cyy-dec15', name: 'Choose Your Year Dec 15', position: 9, org_id: ORG }], pipeline_stages: STAGE_ROWS,
  contacts: [{ id: 'E', tags: [] }] }

// derived (inbox 007, 008): first touch Dec 2, the booking made Dec 4 for Dec 10 15:00 to 15:30, NOW Dec 16
const FT = '2026-12-02T12:00:00.000Z'
const DB_ = (o) => ({ booking_id: 'BK9', contact_id: 'A', appointment_type: 'Discovery Call', status: 'confirmed', starts_at: '2026-12-10T15:00:00.000Z',
  ends_at: '2026-12-10T15:30:00.000Z', made_at: '2026-12-04T10:00:00.000Z', ...o })
const DST = B.deriveSettings(null, new Date(NOW))
const DCLS = (o, mark = false) => B.classifyBooking(DB_(o), mark, DST)
const DP = (o) => ({ id: 'A', firstTouchAt: FT, tags: [], card: 'Registered', created_at: '2026-12-02T12:00:00.000Z', email: 'a@x.com', phone: null, custom_fields: null, mastermind_user_id: null, ...o })
const DC = { orgId: ORG, routeKeys: [], stageIds: Object.fromEntries(STAGE_ROWS.map((r) => [r.name, r.id])) }
const derive = (b, p, existing = [], mark = false) => { const cls = B.classifyBooking(DB_(b), mark, DST); return cls.counts ? B.planDerivedBooking(DB_(b), cls, DP(p), existing, DC) : cls }
const asRows = (plan) => plan.inserts.map((r, i) => ({ id: `X${i}`, event: r.event, external_id: r.external_id, metadata: r.metadata }))
// Meta (inbox 010): a lead from the Graph API, a form with a notice and an SMS checkbox, the planner's context
const MFORM = { id: '777', name: 'NP Choose Your Year Dec 15 | Registration v1', questions: [{ key: 'full_name', label: null, type: 'FULL_NAME' }],
  notice: { id: 'LC1', text: 'By submitting, you agree to receive emails from Neuro Progeny about this session and future webinars. Unsubscribe any time.' },
  checkboxes: [{ key: 'sms_ok', text: 'Text me reminders about this session. Msg and data rates may apply. Reply STOP to opt out.' }] }
const GLEAD = (o = {}) => ({ id: '9001', created_time: '2026-12-05T15:00:00.000Z', answers: { full_name: 'Mia Lane', email: 'Mia@X.com', phone_number: '(828) 555-0177' },
  ad_id: 'AD1', ad_name: 'NP_Live_H3_cold_video', adset_id: 'AS1', adset_name: 'cold', campaign_id: 'C1', campaign_name: 'CYY', form_id: '777', platform: 'ig',
  is_organic: false, checkboxes: [{ key: 'sms_ok', checked: true }], ...o })
const MSET = { formIds: ['777'], smsKinds: { '777': 'service' } }
const MCTX = (o = {}) => ({ orgId: ORG, settings: MSET, routeKeys: [], registeredStageId: 'S0', nowIso: NOW, ...o })
const mfacts = (o = {}) => ({ contact: null, hasAttribution: false, card: null, enrolled: false, stored: false, consent: noConsent, ...o })
const mplan = (g = {}, f = {}, c = {}, form = MFORM) => M.planMetaLead(M.mapLead(GLEAD(g), form), form.name, form, mfacts(f), MCTX(c))
const PAY = (o) => ({ id: 'PY1', participant_id: 'U1', amount_cents: 329700, amount_refunded_cents: 0, status: 'succeeded', description: 'Paywall: capacity-protocol',
  paid_at: '2026-12-12T10:00:00.000Z', created_at: '2026-12-12T10:00:00.000Z', ...o })

;(async () => {
  // ── A_DEDUPE ──
  {
    const A = { id: 'A', email: 'a@x.com', phone: null, tags: [], created_at: '2020-01-01T00:00:00Z' }
    const B = { id: 'B', email: 'b@x.com', phone: '+18285550101', tags: [], created_at: '2021-01-01T00:00:00Z' }
    const Cc = { id: 'C', email: null, phone: '(828) 555-0101', tags: [], created_at: '2022-01-01T00:00:00Z' }
    const D = { id: 'D', email: 'd@x.com', phone: null, custom_fields: { alt_emails: ['alt@x.com'] }, tags: [], created_at: '2023-01-01T00:00:00Z' }
    const idx = K.buildIndex([D, Cc, B, A])
    const m = (e, p) => (K.matchRow(idx, e, p) || {}).id || null
    const cases = [m('a@x.com', null) === 'A', m('new@x.com', '828.555.0101') === 'B', m(' B@X.com ', null) === 'B', m('alt@x.com', null) === 'D',
      m('none@x.com', null) === null, m('a@x.com', '+18285550101') === 'A', m('none@x.com', '+15555550000') === null]
    const plan = K.planRow(parsed({ email: 'new@x.com' }, 2, '+18285550101'), ORG, facts({ contact: B }), NOW)
    const read = K.readRows('email,cyy_mobile_phone\none@x.com,8285550111\ntwo@x.com,(828) 555-0111\nthree@x.com,\n')
    check('A_DEDUPE', cases.every(Boolean) && plan.match === 'matched' && plan.create === null && plan.contactId === 'B'
      && read.rows.length === 2 && eq(read.skipped, [{ line: 3, reason: 'same_person_in_file' }]),
    { cases: cases.map((x) => (x ? 1 : 0)).join(''), create: plan.create, skipped: read.skipped })
  }

  // ── A_FIRST_TOUCH ──
  {
    const row = { email: 'p@x.com', cyy_utm_content: 'NP_Live_H3_cold_video', cyy_q1: 'Trusting my own decisions', cyy_q2_slug: 'ready_now' }
    const existing = { id: 'E', email: 'p@x.com', phone: null, tags: ['sensorium'], created_at: '2020-01-01T00:00:00Z' }
    const had = K.planRow(parsed(row), ORG, facts({ contact: existing, hasAttribution: true }), NOW)
    const fresh = K.planRow(parsed(row), ORG, facts({ contact: existing, hasAttribution: false }), NOW)
    const isFirst = (t) => /^(q1|q2):/.test(t)
    const want = ['Choose Your Year Dec 15', 'hook:H3', 'q1:trusting-my-own-decisions', 'q2:ready-now']
    // inbox 015: an organic sign-up adds no hook:organic to a contact that already has a first touch
    const organicHad = K.planRow(parsed({ email: 'p@x.com' }), ORG, facts({ contact: existing, hasAttribution: true }), NOW)
    // a raced attribution: the insert answers 23505, and no first-touch tag is added
    const db = H.stubDb({ contacts: [{ id: 'E', tags: ['sensorium'] }] }, {
      table: (t, ops) => (t === 'contact_attribution' && ops.some((o) => o[0] === 'insert') ? { data: null, error: { code: '23505' } } : undefined),
    })
    const plan = { problem: null, blockedBy: [], registeredStageId: 'S-REG', read: { rows: [parsed(row)] }, plans: [fresh] }
    await K.writeImport(db, ORG, plan, null)
    const upd = db.calls.find((c) => c.table === 'contacts' && c.ops.some((o) => o[0] === 'update'))
    const written = upd ? upd.ops.find((o) => o[0] === 'update')[1][0].tags : []
    check('A_FIRST_TOUCH', had.attribution === null && eq(had.tagsToAdd, ['Choose Your Year Dec 15', 'hook:H3']) && !had.tagsWritten.some(isFirst)
      && eq(organicHad.tagsToAdd, ['Choose Your Year Dec 15'])
      && fresh.attribution && fresh.attribution.source === 'klaviyo_cyy' && fresh.attribution.q2 === 'ready-now' && want.every((t) => fresh.tagsToAdd.includes(t))
      && !written.some(isFirst) && written.includes('Choose Your Year Dec 15') && written.includes('hook:H3'),
    { had: had.tagsToAdd, organicHad: organicHad.tagsToAdd, fresh: fresh.tagsToAdd, raced: written })
  }

  // ── A_CONSENT ──
  {
    const d = (row, f = {}) => K.decideConsent({ email: 'c@x.com', email_state: null, ...row }, { ...noConsent, ...f })
    const g = (r) => r.grants.map((x) => `${x.channel}:${x.kind}`).join(',')
    const cases = [
      g(d({ email_state: 'subscribed' })) === 'email:marketing',
      g(d({}, { emailMarketing: 'marketing_revoked' })) === '',
      g(d({ email_state: 'unsubscribed' })) === '',
      g(d({ email_state: 'never_subscribed' })) === '',
      g(d({ email_state: null })) === 'email:marketing',
      g(d({ email_state: 'unsubscribed', cyy_sms_reminders_opt_in: true })) === 'sms:service',
      g(d({ email_state: 'unsubscribed', cyy_sms_reminders_opt_in: true }, { smsMarketing: 'marketing_revoked' })) === '',
      g(d({ email_state: 'unsubscribed', cyy_sms_reminders_opt_in: true }, { smsService: 'service_revoked' })) === '',
      g(d({ email_state: 'unsubscribed', cyy_sms_reminders_opt_in: false })) === '',
      g(d({ email_state: 'unsubscribed', cyy_sms_reminders_opt_in: true }, { phoneMatches: false })) === '',
      g(d({}, { suppressedEmail: true })) === '',
      g(d({}, { emailMarketing: 'marketing_granted' })) === '',
      g(d({ cyy_sms_reminders_opt_in: true }, { doNotContact: true })) === '',
      g(d({ email_state: 'unsubscribed', cyy_sms_reminders_opt_in: true }, { smsService: 'marketing_grant_covers_service' })) === '',
      // inbox 009 section 3 item 6: a Klaviyo suppression applied as a revocation stops the grant under either page version
      g(d({ cyy_registered_at: '2026-12-04T15:00:00Z' }, { emailMarketing: 'marketing_revoked' })) === '',
      g(d({ cyy_registered_at: '2026-12-04T15:00:00Z', cyy_consent_version: '2026-12-04' }, { emailMarketing: 'marketing_revoked' })) === '',
      g(d({ cyy_registered_at: '2026-12-01T15:00:00Z' }, { emailMarketing: 'marketing_revoked' })) === '',
      g(d({ email_state: 'unsubscribed', cyy_registered_at: '2026-12-04T15:00:00Z', cyy_sms_reminders_opt_in: true }, { smsMarketing: 'marketing_revoked' })) === '',
    ]
    check('A_CONSENT', cases.every(Boolean), cases.map((x) => (x ? 1 : 0)).join(''))
  }

  // ── C_HOOK_AD ──
  {
    const h = C.hookFromAdName
    const cases = [h('NP_Live_H3_cold_video') === 'hook:H3', h('np_live_h0_x') === 'hook:H0', h('NP_Live_W1_retarget_img') === 'hook:W1',
      h('NP_Live_H3') === 'hook:H3', h('NP_Live_H7_x') === 'hook:H7', h('NP_Live_H8_x') === 'hook:H8', h('NP_Live_H9_x') === 'hook:H9', h('NP_Live_H10_x') === 'hook:organic', h(null) === 'hook:organic', h('Other ad') === 'hook:organic',
      eq(C.adTags({ ad_name: 'NP_Live_W1_x' }), ['hook:W1', 'warm:W1']), eq(C.adTags({ ad_name: 'NP_Live_H2_x', adset_name: 'CYY_W1_retarget' }), ['hook:H2', 'warm:W1']),
      eq(C.adTags({ ad_name: 'NP_Live_H2_x', is_organic: true }), ['hook:organic']), eq(C.adTags({ ad_name: 'NP_Live_H2_x', adset_name: 'cold' }), ['hook:H2']),
      // inbox 012: the live H7 ad (it replaced H4 on Dec 5) is its own hook, no warm tag
      h('NP_Live_H7_Overstimulated_US-CA_woodsvideo') === 'hook:H7', eq(C.adTags({ ad_name: 'NP_Live_H7_Overstimulated_US-CA_woodsvideo' }), ['hook:H7'])]
    // inbox 010: a Meta lead's hook through the planner: is_organic true or no matching ad name is organic; W1 adds warm:W1
    const mh = (g) => { const p = mplan(g); return [p.hook, ...p.create.tags.filter((t) => /^(hook|warm):/.test(t))].join(',') }
    const meta = [mh({}) === 'hook:H3,hook:H3', mh({ is_organic: true }) === 'hook:organic,hook:organic', mh({ ad_name: 'Spring promo' }) === 'hook:organic,hook:organic',
      mh({ ad_name: null }) === 'hook:organic,hook:organic', mh({ ad_name: 'NP_Live_W1_retarget' }) === 'hook:W1,hook:W1,warm:W1',
      mh({ ad_name: 'NP_Live_W1_retarget', is_organic: true }) === 'hook:organic,hook:organic',
      mh({ ad_name: 'NP_Live_H7_Overstimulated_US-CA_woodsvideo' }) === 'hook:H7,hook:H7']
    check('C_HOOK_AD', cases.every(Boolean) && meta.every(Boolean), { cases: cases.map((x) => (x ? 1 : 0)).join(''), meta: meta.map((x) => (x ? 1 : 0)).join('') })
  }

  // ── C_ATTENDED and C_STAYED ── (drawing 12:50 ET = 17:50Z; report at 18:30Z)
  const DRAW = '2026-12-15T17:50:00Z', END = '2026-12-15T18:30:00Z'
  const j = (a, b) => ({ email: 'z@x.com', join_time: `2026-12-15T${a}:00Z`, leave_time: b ? `2026-12-15T${b}:00Z` : null })
  {
    const at = (rs) => C.attendance(rs, DRAW, END)
    const cases = [at([j('17:00', '17:04'), j('17:10', '17:16')]).attended === true, at([j('17:00', '17:10')]).attended === true,
      at([{ ...j('17:00', null), leave_time: '2026-12-15T17:09:54Z' }]).attended === false, at([j('18:00', null)]).attended === true,
      Math.round(at([j('17:00', '17:04'), j('17:10', '17:16')]).minutes) === 10]
    check('C_ATTENDED', cases.every(Boolean), cases.map((x) => (x ? 1 : 0)).join(''))
  }
  {
    const st = (rs) => C.attendance(rs, DRAW, END).stayed_to_end
    const cases = [st([j('17:00', '17:49')]) === false, st([j('17:00', '17:50')]) === true, st([j('17:00', null)]) === true,
      st([j('17:55', '18:00')]) === true, st([j('17:00', '17:30'), j('17:40', '17:45')]) === false]
    check('C_STAYED', cases.every(Boolean), cases.map((x) => (x ? 1 : 0)).join(''))
  }

  // ── K_MAPPING ──
  {
    const csv = '﻿Email,First Name,Last Name,CYY_Q1,cyy q1 slug,cyy_q2,CYY Q2 Slug,cyy_mobile_phone,cyy_sms_reminders_opt_in,cyy_utm_content,cyy_registered_at,cyy_signup_page,Klaviyo ID,Email Marketing Consent,Favorite Color\r\n'
      + 'Jane@Example.com,Jane,"Doe, Jr",Trusting my own decisions,trusting_my_own_decisions,Ready now,ready_now,(828) 555-0199,TRUE,NP_Live_H3_cold_video,2026-12-03T14:05:00-05:00,https://chooseyouryear.neuroprogeny.com/,01ABC,SUBSCRIBED,blue\r\n'
      + 'test,,,,,,,,,,,,,,\r\n'
      + 'sam@example.com,Sam,,,,,,,no,,,,,NEVER_SUBSCRIBED,\n'
    const r = K.readRows(csv)
    const a = r.rows[0] && r.rows[0].row, b = r.rows[1] && r.rows[1].row
    const none = K.readRows('Name,Phone\nx,1\n')
    // the REAL export's columns (Klaviyo export screen, Dec 3 2026): standard columns, then only the cyy_ properties present
    const std = ['Organization', 'Locale', 'Title', 'Phone Number', 'WhatsApp BSUID', 'WhatsApp Username', 'WhatsApp Display Name', 'WhatsApp Country Code',
      'Address', 'Address 2', 'City', 'State / Region', 'Country', 'Zip Code', 'Latitude', 'Longitude']
    const cyy = ['cyy_q1', 'cyy_q1_slug', 'cyy_q2', 'cyy_q2_slug', 'cyy_registered_at', 'cyy_signup_page', 'cyy_sms_reminders_opt_in', 'cyy_utm_campaign', 'cyy_utm_source']
    const line = (e, id, fn, ln, phone, q, sms) => [e, id, fn, ln, ...std.map((h) => (h === 'Phone Number' ? phone : '')),
      ...q, '2026-12-02T15:33:55.942Z', 'https://chooseyouryear.neuroprogeny.com/', sms, 'cyy_dec15', 'facebook'].join(',')
    const real = K.readRows([['Email', 'Klaviyo ID', 'First Name', 'Last Name', ...std, ...cyy].join(','),
      line('ann@example.com', '01KX1', 'Ann', 'Lee', '', ['Focus and follow-through', 'focus_and_follow_through', 'Ready now', 'ready_now'], 'True'),
      line('bob@example.com', '01KX2', 'Bob', 'Ng', '+1 828 555 0142', ['', '', '', ''], 'False')].join('\n') + '\n')
    const ra = real.rows[0], rb = real.rows[1]
    const rp = ra && K.planRow(ra, ORG, facts({ consent: { ...noConsent, phoneMatches: false } }), NOW)  // no phone: planImport finds no match
    const realOk = real.rows.length === 2 && real.headers.unrecognised.length === 0 && real.headers.ignored.length === 15 && !real.hasEmailStateColumn
      && ['cyy_mobile_phone', 'cyy_utm_medium', 'cyy_utm_content', 'cyy_utm_term', 'cyy_referrer'].every((f) => real.headers.missingExpected.includes(f))
      && real.headers.missingRequired.length === 0 && ra.row.cyy_sms_reminders_opt_in === true && rb.row.cyy_sms_reminders_opt_in === false
      && ra.row.email_state === null && ra.row.profile_id === '01KX1' && ra.phone === null && rb.phone === '+18285550142'
      && K.isoOrNull(ra.row.cyy_registered_at) === '2026-12-02T15:33:55.942Z' && rp.attribution.first_touch_at === '2026-12-02T15:33:55.942Z'
      && rp.leadEvent.at === '2026-12-02T15:33:55.942Z' && rp.hook === 'organic' && rp.attribution.q1 === 'focus-and-follow-through'
      && eq(rp.consent.map((g) => g.channel), ['email']) && K.parseBool('True') === true && K.parseBool('False') === false
    // inbox 012: page v6's question properties (coordinator-inbox 045 item 1)
    const long = 'Q'.repeat(1500)
    const v6 = K.readRows(['Email,cyy_has_question,cyy_question,cyy_utm_content', 'q@x.com,True,"  How do I start, really?  ",H3', `r@x.com,False,${long},`, 's@x.com,,,'].join('\n') + '\n')
    const [qa, qb, qc] = v6.rows
    const qp = K.planRow(qa, ORG, facts(), NOW), qpHas = K.planRow(qa, ORG, facts({ hasAttribution: true, contact: { id: 'E', email: 'q@x.com', phone: null, tags: [], created_at: '2020-01-01T00:00:00Z' } }), NOW)
    const qn = K.planRow(qc, ORG, facts(), NOW)
    const task = T.taskFields(ORG, { contactId: 'E', firstName: 'Q', lastName: 'A', phone: '+18285550123', q1: null, q2: null, hook: 'H7', question: T.questionFrom(qp.attribution.qualifiers) }, 'U1', 'P', new Date(NOW))
    const noQ = T.taskFields(ORG, { contactId: 'E', firstName: 'Q', lastName: 'A', phone: '+18285550123', q1: null, q2: null, hook: 'H7' }, 'U1', 'P', new Date(NOW))
    const quiet = ['src/lib/ads/klaviyo-import.ts', 'src/lib/ads/call-tasks.ts', 'src/app/api/intake/klaviyo/route.ts', 'src/app/api/intake/calls/route.ts']
      .flatMap((f) => fs.readFileSync(path.join(H.ROOT, f), 'utf8').split('\n')).filter((l) => /console\./.test(l) && /question/i.test(l))
    const v6Ok = v6.headers.unrecognised.length === 0 && qa.row.cyy_has_question === true && qb.row.cyy_has_question === false && qc.row.cyy_has_question === null
      && qa.row.cyy_question === 'How do I start, really?' && qb.row.cyy_question.length === 1000 && qc.row.cyy_question === null
      && qp.attribution.qualifiers.question === 'How do I start, really?' && qpHas.attribution === null && !('question' in qn.attribution.qualifiers)
      && !qp.create.tags.some((t) => /question|really/i.test(t)) && qp.hook === 'H3'
      && task.description.includes('Their question: How do I start, really?') && !noQ.description.includes('question')
      && T.questionFrom({ question: '  ' }) === null && T.questionFrom(null) === null && !quiet.length
    check('K_MAPPING', v6Ok && realOk && r.rows.length === 2 && a.email === 'jane@example.com' && a.last_name === 'Doe, Jr' && a.cyy_q1_slug === 'trusting_my_own_decisions'
      && a.cyy_q2_slug === 'ready_now' && r.rows[0].phone === '+18285550199' && a.cyy_sms_reminders_opt_in === true && a.profile_id === '01ABC'
      && a.email_state === 'subscribed' && b.cyy_sms_reminders_opt_in === false && b.email_state === 'never_subscribed'
      && eq(r.skipped, [{ line: 3, reason: 'no_email' }]) && eq(r.headers.unrecognised, ['Favorite Color'])
      && r.headers.missingExpected.includes('cyy_utm_source') && !r.headers.missingExpected.includes('cyy_q1_slug') && r.hasEmailStateColumn
      && eq(none.headers.missingRequired, ['email']) && none.rows.length === 0,
    { v6Ok, v6unrecognised: v6.headers.unrecognised, quiet: quiet.length, realOk, rows: r.rows.length, unrecognised: r.headers.unrecognised, missing: r.headers.missingExpected, skipped: r.skipped,
      real: { rows: real.rows.length, unrecognised: real.headers.unrecognised, ignored: real.headers.ignored.length } })
  }

  // ── K_TEST_PROFILE ──
  {
    const csv = 'Email,cyy_utm_source\nt1@example.com,test\nt2@example.com, TEST \nt3@example.com,Test\nr1@example.com,testing\nr2@example.com,facebook\nr3@example.com,\n'
    const r = K.readRows(csv)
    const sum = K.summarise(r, r.rows.map((p) => K.planRow(p, ORG, facts(), NOW)))
    check('K_TEST_PROFILE', eq(r.rows.map((x) => x.row.email), ['r1@example.com', 'r2@example.com', 'r3@example.com'])
      && eq(r.skipped, [{ line: 2, reason: 'test_profile' }, { line: 3, reason: 'test_profile' }, { line: 4, reason: 'test_profile' }])
      && sum.skipped.test_profile === 3 && sum.newContacts === 3 && sum.rowsRead === 6,
    { rows: r.rows.map((x) => x.line), skipped: r.skipped })
  }

  // ── K_SHOWN_TEXT ──
  {
    const EMAIL = 'Email me my join link, reminders and the replay.'
    const SMS = 'Text me reminders about this session. Message and data rates may apply. Reply STOP to opt out.'
    const row = { email: 'n@example.com', email_state: null, cyy_sms_reminders_opt_in: true, cyy_registered_at: '2026-12-02T15:33:55.942Z' }
    // grants built by hand, so this check does not depend on which page version is picked (P_VERSION owns that)
    const G = (channel, kind, text, shown_as = 'checkbox') => ({ channel, kind, text, version: '1970-01-01T00:00:00Z', consent_version: null, by: 'registered_at', text_from: 'page_version', shown_as })
    const e = K.consentArgs(G('email', 'marketing', EMAIL), 'X', 7, row, null)
    const sm = K.consentArgs(G('sms', 'service', SMS), 'X', 7, row, null)
    const notice = K.consentArgs(G('email', 'marketing', 'By registering, you agree.', 'notice'), 'X', 7, row, null)
    const ev = e.p_evidence
    const args = e.p_source === 'page:chooseyouryear.neuroprogeny.com' && e.p_text_shown === EMAIL && sm.p_text_shown === SMS && sm.p_source === e.p_source
      && e.p_kind === 'marketing' && sm.p_kind === 'service' && ev.list_id === 'Ry8nWX' && ev.custom_source === 'Choose Your Year landing page'
      && ev.page_url === 'https://chooseyouryear.neuroprogeny.com' && ev.line === 7 && ev.box === 'email_consent' && sm.p_evidence.box === 'sms_consent'
      && ev.under_button === 'Free. We never sell your information.' && ev.privacy_url === 'https://neuroprogeny.com/privacy-policy'
      && ev.page_version_effective_at === '1970-01-01T00:00:00Z' && ev.ruling === 'coordinator-inbox 033, Dec 4 2026' && e.p_basis === 'express_consent'
      && notice.p_text_shown === 'By registering, you agree.' && notice.p_evidence.box === 'email_notice'
    // a recorded run: every record_consent call carries the page source and the text of its own channel's box
    const db = H.stubDb({})
    const p1 = K.planRow(parsed(row, 2, '+18285550123'), ORG, facts(), NOW)
    await K.writeImport(db, ORG, { problem: null, blockedBy: [], registeredStageId: 'S-REG', read: { rows: [parsed(row, 2, '+18285550123')] }, plans: [p1] }, null)
    const calls = db.calls.filter((c) => c.rpc === 'record_consent').map((c) => c.args)
    const own = (ch) => p1.consent.find((x) => x.channel === ch).text
    const recorded = calls.length === 2 && calls.every((a) => a.p_source === 'page:chooseyouryear.neuroprogeny.com' && !!a.p_text_shown && a.p_text_shown === own(a.p_channel))
    check('K_SHOWN_TEXT', args && recorded, { args, recorded: calls.map((a) => `${a.p_channel}:${a.p_kind}:${String(a.p_text_shown).slice(0, 12)}`) })
  }

  // ── K_HOOK_UTM ──
  {
    const u = C.hookFromUtm
    const cases = [u('NP_Live_H3_cold') === 'H3', u('h5') === 'H5', u('W1') === 'W1', u('NP_Live_W1_x') === 'W1', u('') === 'organic', u(null) === 'organic',
      u('H7') === 'H7', u('NP_Live_H7_Overstimulated_US-CA_woodsvideo') === 'H7', eq(C.hookTags(u('H7')), ['hook:H7']), u('control_h8') === 'H8', u('control_h9') === 'H9', u('H10') === 'organic', u('spring_sale') === 'organic', eq(C.hookTags('W1'), ['hook:W1', 'warm:W1']), eq(C.hookTags('H2'), ['hook:H2']), eq(C.hookTags('organic'), ['hook:organic']),
      // inbox 009 section 4: the sensorium_dec9 code, extra codes from hub_cyy, unknown codes organic
      u('sensorium_dec9') === 'sensorium_dec9', u(' Sensorium_DEC9 ') === 'sensorium_dec9', eq(C.hookTags(u('sensorium_dec9')), ['hook:sensorium_dec9']),
      u('sensorium_dec9_extra') === 'organic', u('spring_dec10') === 'organic', u('Spring_Dec10', ['spring_dec10']) === 'spring_dec10',
      eq(C.hookCodes([' Spring_Dec10 ', 7, '']), [...C.HOOK_CODES, 'spring_dec10']),
      eq(C.readExtraHookCodes(['A1', ' b2 ']), { codes: ['a1', 'b2'], problem: null }), C.readExtraHookCodes('a1').problem !== null,
      C.readExtraHookCodes(['ok', '']).problem !== null, eq(C.readExtraHookCodes(undefined), { codes: [], problem: null })]
    // through the import: the tag as written, utm_content kept as received, organic values listed with their counts
    const kr = (utm, line) => parsed({ email: `h${line}@x.com`, cyy_utm_content: utm }, line)
    const reads = [kr('sensorium_dec9', 2), kr('spring_dec10', 3), kr('spring_dec10', 4), kr('NP_Live_H3_x', 5), kr(null, 6)]
    const cfg = { versions: C.CYY_PAGE_VERSIONS, extraHookCodes: [] }
    const plans = reads.map((p) => K.planRow(p, ORG, facts(), NOW, cfg))
    const sum = K.summarise({ rows: reads, skipped: [], unrecognisedEmailState: 0 }, plans)
    const withExtra = K.planRow(kr('spring_dec10', 3), ORG, facts(), NOW, { versions: C.CYY_PAGE_VERSIONS, extraHookCodes: ['spring_dec10'] })
    const viaImport = plans[0].hook === 'sensorium_dec9' && plans[0].create.tags.includes('hook:sensorium_dec9') && !plans[0].create.tags.includes('warm:W1')
      && !plans[0].create.tags.includes('hook:organic') && plans[0].attribution.utm_content === 'sensorium_dec9'
      && eq(sum.organicUtm, { spring_dec10: 2 }) && sum.hooks.sensorium_dec9 === 1 && withExtra.hook === 'spring_dec10'
    // the University events route reads the same codes through the same function
    const bev = B.planBookingEvent({ kind: 'booked', external_id: 'booking:BKH', email: 'u@x.com', at: '2026-12-05T10:00:00Z', utm_content: 'sensorium_dec9' }, ORG,
      { contact: null, attribution: null, card: null, booked: null, has: { held: false, enrolled: false }, routeKeys: [], stageIds: {} }, NOW)
    const viaEvents = bev.create && bev.create.tags.includes('hook:sensorium_dec9')
    // inbox 011 and 012: the Dec 9 email's batches (h7 replaced h4, which stays) keep their own hook, with or without
    // hub_cyy.extra_hook_codes, never H0 to H7
    const DEC9 = ['email_dec9_h0', 'email_dec9_h1', 'email_dec9_h4', 'email_dec9_h5', 'email_dec9_h6', 'email_dec9_h7']
    const adHooks = ['H0', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'H7', 'H8', 'H9', 'W1']
    const dec9 = DEC9.flatMap((v) => [u(v) === v, u(v, DEC9) === v, u(v.toUpperCase()) === v, !adHooks.includes(u(v)), eq(C.hookTags(u(v, DEC9)), [`hook:${v}`])])
    const dec9Row = K.planRow(kr('email_dec9_h0', 7), ORG, facts(), NOW, cfg)
    const dec9Ev = B.planBookingEvent({ kind: 'booked', external_id: 'booking:BKD', email: 'd9@x.com', at: '2026-12-10T10:00:00Z', utm_content: 'email_dec9_h4' }, ORG,
      { contact: null, attribution: null, card: null, booked: null, has: { held: false, enrolled: false }, routeKeys: [], stageIds: {} }, NOW)
    const dec9Paths = dec9Row.hook === 'email_dec9_h0' && dec9Row.create.tags.includes('hook:email_dec9_h0') && !dec9Row.create.tags.includes('hook:H0')
      && !dec9Row.create.tags.includes('warm:W1') && dec9Ev.create.tags.includes('hook:email_dec9_h4') && !dec9Ev.create.tags.includes('hook:H4')
      && u('email_dec9_h3') === 'H3' && u('h0') === 'H0'
      && K.planRow(kr('email_dec9_h7', 8), ORG, facts(), NOW, cfg).create.tags.includes('hook:email_dec9_h7')
      && !K.planRow(kr('email_dec9_h7', 8), ORG, facts(), NOW, cfg).create.tags.includes('hook:H7')
      && K.planRow(kr('H7', 9), ORG, facts(), NOW, cfg).create.tags.includes('hook:H7')
    check('K_HOOK_UTM', cases.every(Boolean) && viaImport && viaEvents && dec9.every(Boolean) && dec9Paths,
      { cases: cases.map((x) => (x ? 1 : 0)).join(''), viaImport, viaEvents, organic: sum.organicUtm, dec9: dec9.map((x) => (x ? 1 : 0)).join(''), dec9Paths, h0: u('email_dec9_h0'), h7: u('email_dec9_h7'), H7: u('H7') })
  }

  // ── K_NO_ENROLL ──
  {
    const strip = (s) => s.split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n')
    const srcs = ['src/lib/ads/klaviyo-import.ts', 'src/app/api/intake/klaviyo/route.ts'].map((f) => strip(fs.readFileSync(path.join(H.ROOT, f), 'utf8')))
    const code = srcs.join('\n')
    const zcode = ['src/lib/ads/zoom-import.ts', 'src/app/api/intake/zoom/route.ts'].map((f) => strip(fs.readFileSync(path.join(H.ROOT, f), 'utf8'))).join('\n')
    const banned = ['route_and_enroll', "'enroll'", 'raise_entry_event', 'claim_send', 'gate_check', 'campaign_enrollments', 'sequence_enrollments',
      'entry_events', 'hub_lead_alerts', 'form_submissions', 'lead_device_submissions', 'fetch(', 'process_entry_events', 'import-events']
    const hits = banned.filter((b) => code.includes(b) || zcode.includes(b))
    const zConsent = ['record_consent', 'consent_events'].filter((b) => zcode.includes(b))
    const zRpcs = Array.from(zcode.matchAll(/\.rpc\('([a-z_]+)'/g)).map((m) => m[1])
    const zWrites = Array.from(zcode.matchAll(/from\('([a-z_]+)'\)\.(insert|update|upsert|delete)/g)).map((m) => m[1]).filter((t) => !Z.ZOOM_WRITE_TABLES.includes(t))
    const rpcs = Array.from(code.matchAll(/\.rpc\('([a-z_]+)'/g)).map((m) => m[1]).filter((n) => !['record_consent', 'consent_state'].includes(n))
    const writes = Array.from(code.matchAll(/from\('([a-z_]+)'\)\.(insert|update|upsert|delete)/g)).map((m) => m[1]).filter((t) => !K.WRITE_TABLES.includes(t))
    // recorded run: a new contact and a matched one, through the real writeImport
    const db = H.stubDb({ contacts: [{ id: 'E', tags: [] }] })
    const p1 = K.planRow(parsed({ email: 'n@x.com', cyy_sms_reminders_opt_in: true }, 2, '+18285550123'), ORG, facts(), NOW)
    const p2 = K.planRow(parsed({ email: 'e@x.com' }, 3), ORG, facts({ contact: { id: 'E', email: 'e@x.com', phone: null, tags: [], created_at: '2020-01-01T00:00:00Z' } }), NOW)
    await K.writeImport(db, ORG, { problem: null, blockedBy: [], registeredStageId: 'S-REG',
      read: { rows: [parsed({ email: 'n@x.com', cyy_sms_reminders_opt_in: true }, 2, '+18285550123'), parsed({ email: 'e@x.com' }, 3)] }, plans: [p1, p2] }, null)
    const wroteTables = Array.from(new Set(db.calls.filter((c) => c.table && c.ops.some((o) => ['insert', 'update', 'upsert', 'delete'].includes(o[0]))).map((c) => c.table)))
    const calledRpcs = Array.from(new Set(db.calls.filter((c) => c.rpc).map((c) => c.rpc)))
    const stages = ['s-reg', 's-con']
    const route = K.listeningRoutes(['tag:choose-your-year-dec-15', 'form:webinar'], ['Choose Your Year Dec 15', 'hook:H3'], stages)
    const stageRoute = K.listeningRoutes(['stage:s-con'], ['x'], stages)
    const none = K.listeningRoutes(['form:webinar', 'tag:other'], ['Choose Your Year Dec 15'], stages)
    let refused = false
    try { await K.writeImport(H.stubDb(), ORG, { problem: null, blockedBy: ['tag:x'], registeredStageId: 'S', read: { rows: [] }, plans: [] }, null) } catch { refused = true }
    // the Zoom imports: recorded runs through the real writers, and both refuse while a route listens
    const zdb = H.stubDb(CYY_DB)
    const rp = Z.planRegistrant(REG, 0, ORG, rfacts(), MEET, NOW)
    await Z.writeRegistrantSync(zdb, { problem: null, blockedBy: [], registeredStageId: 'S-REG', plans: [rp] })
    const ap = Z.planAttendee({ contactId: 'E', matchedBy: 'email', rows: [pj('17:00', '18:00')] }, { stored: null, tags: [], card: null }, SET)
    await Z.writeParticipantImport(zdb, ORG, { problem: null, blockedBy: [], plans: [ap] })
    const zTables = Array.from(new Set(zdb.calls.filter((c) => c.table && c.ops.some((o) => ['insert', 'update', 'upsert', 'delete'].includes(o[0]))).map((c) => c.table)))
    const zCalled = Array.from(new Set(zdb.calls.filter((c) => c.rpc).map((c) => c.rpc)))
    let zRefused = 0
    try { await Z.writeRegistrantSync(H.stubDb(), { problem: null, blockedBy: ['tag:x'], registeredStageId: 'S', plans: [] }) } catch { zRefused++ }
    try { await Z.writeParticipantImport(H.stubDb(), ORG, { problem: null, blockedBy: ['stage:x'], plans: [] }) } catch { zRefused++ }
    const zRoute = K.listeningRoutes(['tag:giveaway-eligible', 'tag:hook-organic', 'stage:s-att'], [C.TAGS.giveawayEligible], ['s-att', 's-stay'])
    // inbox 006: the booking events and the call tasks (with the imports' call-task step) send nothing and enroll no one;
    // each writes only its own tables and RPCs; the only RPC that records consent is the do-not-call revocation
    const bcode = ['src/lib/ads/booking-events.ts', 'src/app/api/intake/events/route.ts', 'src/app/api/cron/ads-events/route.ts'].map((f) => strip(fs.readFileSync(path.join(H.ROOT, f), 'utf8'))).join('\n')
    const tcode = ['src/lib/ads/call-tasks.ts', 'src/app/api/intake/calls/route.ts'].map((f) => strip(fs.readFileSync(path.join(H.ROOT, f), 'utf8'))).join('\n')
    const newHits = banned.filter((b) => bcode.includes(b) || tcode.includes(b))
    const bOut = Array.from(bcode.matchAll(/\.rpc\('([a-z_]+)'/g)).map((m) => m[1]).concat(['record_consent', 'consent_events'].filter((b) => bcode.includes(b)))
    const bWrites = Array.from(bcode.matchAll(/from\('([a-z_]+)'\)\.(insert|update|upsert|delete)/g)).map((m) => m[1]).filter((t) => !B.BOOKING_WRITE_TABLES.includes(t))
    const tRpcs = Array.from(tcode.matchAll(/\.rpc\('([a-z_]+)'/g)).map((m) => m[1]).filter((r) => !T.CALL_WRITE_RPCS.includes(r))
    const tWrites = Array.from(tcode.matchAll(/from\('([a-z_]+)'\)\.(insert|update|upsert|delete)/g)).map((m) => m[1]).filter((t) => !T.CALL_WRITE_TABLES.includes(t))
    // the imports' call-task step writes tasks only
    const tdb = H.stubDb({})
    await T.writeCallTasks(tdb, { rows: [{ org_id: ORG, contact_id: 'E', source: 'campaign', source_id: 'P-CYY' }], close: [{ id: 'T9', labels: [] }] })
    const taskTables = Array.from(new Set(tdb.calls.filter((c) => c.table && c.ops.some((o) => ['insert', 'update', 'upsert', 'delete'].includes(o[0]))).map((c) => c.table)))
    // inbox 007: the derivation writes only ad_events, contacts (no_show tag) and the card; its one delete is an inferred held row
    const ddb = H.stubDb({ ...CYY_DB, contacts: [{ id: 'A', tags: [] }] })
    const dplan = derive({}, {}, [], true), dlate = derive({}, { card: 'Discovery Held' }, [{ id: 'B1', event: 'booked', external_id: 'booking:BK9', metadata: {} },
      { id: 'H1', event: 'held', external_id: 'booking:BK9', metadata: { inferred: true } }], true), dmove = derive({ status: 'confirmed' }, { card: 'Registered' })
    await B.writeDerivation(ddb, ORG, { problem: null, plans: [dplan, dlate, dmove], hash: '', summary: {}, settings: DST })
    const dTables = Array.from(new Set(ddb.calls.filter((c) => c.table && c.ops.some((o) => ['insert', 'update', 'upsert', 'delete'].includes(o[0]))).map((c) => c.table)))
    const dRpcs = Array.from(new Set(ddb.calls.filter((c) => c.rpc).map((c) => c.rpc)))
    const dDeletes = ddb.calls.filter((c) => c.ops && c.ops.some((o) => o[0] === 'delete'))
    const dDelOk = dDeletes.length === 1 && dDeletes[0].table === 'ad_events' && dDeletes[0].ops.some((o) => o[0] === 'eq' && o[1][0] === 'metadata->>inferred' && o[1][1] === 'true')
    const derivedOk = dTables.every((t) => B.DERIVE_WRITE_TABLES.includes(t)) && dRpcs.every((r) => B.DERIVE_WRITE_RPCS.includes(r)) && dDelOk
      && !dTables.includes('contact_attribution') && !dTables.includes('tasks')
    const newOk = derivedOk && !newHits.length && !bOut.length && !bWrites.length && !tRpcs.length && !tWrites.length && eq(taskTables, ['tasks']) && !tdb.calls.some((c) => c.rpc)
    // inbox 010: the Meta lead path (the Graph client, the planner, the webhook and both staff routes) sends nothing and
    // enrolls no one; its only outbound POST is the Page subscription; it writes only its tables and RPCs; a tag or card a
    // route listens on is held back (the lead is still written) and recorded on the lead row for /ads/calls
    const mfiles = ['src/lib/ads/meta-leads.ts', 'src/app/api/intake/meta/route.ts', 'src/app/api/intake/meta/subscribe/route.ts', 'src/app/api/intake/meta/pull/route.ts']
    const mcode = mfiles.map((f) => strip(fs.readFileSync(path.join(H.ROOT, f), 'utf8'))).join('\n')
    const gcode = strip(fs.readFileSync(path.join(H.ROOT, 'src/lib/ads/meta.ts'), 'utf8'))
    const mHits = banned.filter((b) => mcode.includes(b) || (b !== 'fetch(' && gcode.includes(b)))
    const mRpcs = Array.from(mcode.matchAll(/\.rpc\('([a-z_]+)'/g)).map((m) => m[1]).filter((r) => ![...M.META_WRITE_RPCS, 'consent_state'].includes(r))
    const mWrites = Array.from(mcode.matchAll(/from\('([a-z_]+)'\)\.(insert|update|upsert|delete)/g)).map((m) => m[1]).filter((t) => !M.META_WRITE_TABLES.includes(t))
    const posts = Array.from(gcode.matchAll(/call\('POST', ([^,]+),/g)).map((m) => m[1])
    const gOk = eq(posts, ['META.subscribedAppsPath(env(\'META_PAGE_ID\'))']) && (gcode.match(/await f\(/g) || []).length === 2 && !/\.rpc\(|from\('/.test(gcode)
      && !/console\./.test(gcode)
    const mdb = H.stubDb({})
    const mItems = [{ mapped: M.mapLead(GLEAD(), MFORM), form: MFORM }, { mapped: M.mapLead(GLEAD({ id: '9002', answers: { email: 'old@x.com' } }), MFORM), form: MFORM }]
    const old = { id: 'E', email: 'old@x.com', phone: null, tags: [], created_at: '2020-01-01T00:00:00Z' }
    const mPlans = [M.planMetaLead(mItems[0].mapped, MFORM.name, MFORM, mfacts(), MCTX()),
      M.planMetaLead(mItems[1].mapped, MFORM.name, MFORM, mfacts({ contact: old }), MCTX())]
    const mr = await M.writeMetaPlans(mdb, { registeredStageId: 'S0' }, mPlans, mItems, null)
    const mTables = Array.from(new Set(mdb.calls.filter((c) => c.table && c.ops.some((o) => ['insert', 'update', 'upsert', 'delete'].includes(o[0]))).map((c) => c.table)))
    const mCalled = Array.from(new Set(mdb.calls.filter((c) => c.rpc).map((c) => c.rpc)))
    // held back: an existing contact's campaign tag and the Registered card while routes listen; the lead row says so
    const heldP = M.planMetaLead(mItems[1].mapped, MFORM.name, MFORM, mfacts({ contact: old }), MCTX({ routeKeys: ['tag:choose-your-year-dec-15', 'stage:S0'] }))
    const heldNew = M.planMetaLead(mItems[0].mapped, MFORM.name, MFORM, mfacts(), MCTX({ routeKeys: ['stage:S0'] }))
    const heldOk = eq(heldP.tagsHeld, ['Choose Your Year Dec 15']) && !heldP.tagsToAdd.includes('Choose Your Year Dec 15') && heldP.place === false
      && heldP.placeHeld === 'stage:S0' && !!heldP.leadEvent && heldP.leadEvent.metadata.stage_move_skipped && eq(heldP.leadEvent.metadata.held_back.routes, ['stage:S0', 'tag:choose-your-year-dec-15'])
      && !!heldP.attribution && heldP.consent.length > 0 && heldNew.place === false && heldNew.placeHeld === 'stage:S0' && heldNew.create.tags.includes('Choose Your Year Dec 15')
    const metaOk = !mHits.length && !mRpcs.length && !mWrites.length && gOk && mTables.every((t) => M.META_WRITE_TABLES.includes(t))
      && mCalled.every((r) => M.META_WRITE_RPCS.includes(r)) && mCalled.includes('record_consent') && mCalled.includes('hub_pipeline_place') && !mr.errors.length && heldOk
    // inbox 012: the workbook source. workbook.ts and lead-capture's workbook branch call no enroll, send, entry-event,
    // placement or hub_intake_contact code; recorded runs write only its tables and record_consent; a matched contact's
    // tag a route listens on is held back and named on the lead row
    const wcode = strip(fs.readFileSync(path.join(H.ROOT, 'src/lib/ads/workbook.ts'), 'utf8'))
    const lcode = strip(fs.readFileSync(path.join(H.ROOT, 'src/lib/marketing/lead-capture.ts'), 'utf8'))
    const branch = lcode.slice(lcode.indexOf('async function captureWorkbook'))
    const wHits = banned.filter((b) => wcode.includes(b) || branch.includes(b))
      .concat(['placeContact', 'hub_pipeline_place', 'hub_intake_contact', 'resolveStage', 'settleSubmittedPhone'].filter((b) => wcode.includes(b) || branch.includes(b)))
    const wRpcs = Array.from((wcode + branch).matchAll(/\.rpc\('([a-z_]+)'/g)).map((m) => m[1]).filter((r) => ![...W.WORKBOOK_WRITE_RPCS, 'consent_state'].includes(r))
    const wWrites = Array.from(wcode.matchAll(/from\('([a-z_]+)'\)\.(insert|update|upsert|delete)/g)).map((m) => m[1]).filter((t) => !W.WORKBOOK_WRITE_TABLES.includes(t))
      .concat(Array.from(branch.matchAll(/from\('([a-z_]+)'\)\.(insert|update|upsert|delete)/g)).map((m) => m[1]).filter((t) => !['contacts', 'contact_timeline'].includes(t)))
    const wNew = await wrun({ hub: { workbook_notice_text: 'Notice.' } })
    const wHeld = await wrun({ contact: WCONTACT, hub: { workbook_notice_text: 'Notice.' }, routes: ['tag:choose-your-year-workbook'] })
    const tablesOf = (x) => Array.from(new Set(x.writes.map((c) => c.table)))
    const heldLead = wHeld.ins('ad_events')[0]
    const wOk = !wHits.length && !wRpcs.length && !wWrites.length
      && [wNew, wHeld].every((x) => tablesOf(x).every((t) => [...W.WORKBOOK_WRITE_TABLES, 'contact_timeline'].includes(t)) && x.rpcs.every((c) => ['record_consent', 'consent_state'].includes(c.rpc)))
      && wNew.ins('contacts')[0]?.tags?.includes('Choose Your Year workbook') && !wNew.upd('contacts').some((u) => u.tags)
      && !wHeld.upd('contacts').some((u) => u.tags && u.tags.includes('Choose Your Year workbook')) && wHeld.upd('contacts').some((u) => u.tags && u.tags.includes('hook:H3')) && !!heldLead && heldLead.metadata.stage_move_skipped === 'tag:choose-your-year-workbook'
      && eq(heldLead.metadata.held_back.tags, ['Choose Your Year workbook']) && wHeld.ins('contact_attribution').length === 1
      && wHeld.rpcs.some((c) => c.rpc === 'record_consent') && wHeld.ins('contact_timeline')[0]?.metadata?.held_back?.[0] === 'tag:choose-your-year-workbook'
    check('K_NO_ENROLL', wOk && metaOk && !hits.length && !rpcs.length && !writes.length && wroteTables.every((t) => K.WRITE_TABLES.includes(t))
      && calledRpcs.every((r) => K.WRITE_RPCS.includes(r)) && calledRpcs.includes('record_consent')
      && eq(route, ['tag:choose-your-year-dec-15']) && eq(stageRoute, ['stage:s-con']) && none.length === 0 && refused
      && !zConsent.length && zRpcs.every((r) => Z.ZOOM_WRITE_RPCS.includes(r)) && !zWrites.length
      && zTables.every((t) => Z.ZOOM_WRITE_TABLES.includes(t)) && zTables.includes('ad_events') && zTables.includes('contacts')
      && zCalled.every((r) => Z.ZOOM_WRITE_RPCS.includes(r)) && zCalled.includes('hub_pipeline_place') && zRefused === 2 && newOk
      && eq(zRoute, ['stage:s-att', 'tag:giveaway-eligible']),
    { hits, rpcs, writes, wroteTables, calledRpcs, route, stageRoute, refused, zConsent, zRpcs, zWrites, zTables, zCalled, zRefused, zRoute, newHits, bOut, bWrites, tRpcs, tWrites, taskTables,
      meta: { mHits, mRpcs, mWrites, gOk, posts, mTables, mCalled, errors: mr.errors, heldOk },
      workbook: { wOk, wHits, wRpcs, wWrites, held: heldLead && heldLead.metadata, newTables: tablesOf(wNew), heldTables: tablesOf(wHeld) } })
  }

  // ── K_GIVEAWAY ──
  {
    const g = C.giveawayEligible
    check('K_GIVEAWAY', g({ attended: true, stayed_to_end: true }) === true && g({ attended: true, stayed_to_end: false }) === false
      && g({ attended: false, stayed_to_end: true }) === false && g({ attended: false, stayed_to_end: false }) === false)
  }

  // ── Z_ENV ──
  {
    const P = C.supabaseProjectOf
    const proj = [P('https://cpasntagxhxitavivwlb.supabase.co').kind === 'nonprod', P('https://htfrfaxlcuyawtlztxxm.supabase.co/').kind === 'production',
      P('https://abcdefghijklmnop.supabase.co').kind === 'unknown', P('https://abcdefghijklmnop.supabase.co').ref === 'abcdefghijklmnop',
      P('').kind === 'unknown', P(undefined).kind === 'unknown', P('https://htfrfaxlcuyawtlztxxm.example.com').kind === 'unknown']
    const g = (k, w) => C.writeGate({ kind: k, ref: 'r' }, w).ok
    const gate = [g('nonprod', undefined) === true, g('production', undefined) === false, g('production', 'production') === false,
      g('production', ' PRODUCTION') === false, g('production', 'PRODUCTION') === true, g('unknown', 'PRODUCTION') === false]
    const order = (file, writers) => { const src = fs.readFileSync(path.join(H.ROOT, file), 'utf8'); const at = src.indexOf('writeGate('); return at > 0 && writers.every((w) => src.indexOf(`${w}(`) > at) }
    const routes = [order('src/app/api/intake/klaviyo/route.ts', ['writeImport']), order('src/app/api/intake/zoom/route.ts', ['writeRegistrantSync', 'writeParticipantImport'])]
    check('Z_ENV', proj.every(Boolean) && gate.every(Boolean) && routes.every(Boolean),
      { proj: proj.map((x) => (x ? 1 : 0)).join(''), gate: gate.map((x) => (x ? 1 : 0)).join(''), routes })
  }

  // ── Z_DIRECT ──
  {
    const E = { id: 'E', email: 'zed@x.com', phone: null, tags: ['sensorium'], created_at: '2020-01-01T00:00:00Z' }
    const fillOne = Z.planRegistrant(REG, 0, ORG, rfacts({ contact: E, attribution: { zoom_registrant_id: null, zoom_join_url: 'https://kept' } }), MEET, NOW)
    const full = Z.planRegistrant(REG, 0, ORG, rfacts({ contact: E, attribution: { zoom_registrant_id: 'OTHER', zoom_join_url: 'https://kept' } }), MEET, NOW)
    const noAttr = Z.planRegistrant(REG, 0, ORG, rfacts({ contact: E }), MEET, NOW)
    const fresh = Z.planRegistrant(REG, 0, ORG, rfacts(), MEET, NOW)
    const db = H.stubDb({})
    await Z.writeRegistrantSync(db, { problem: null, blockedBy: [], registeredStageId: 'S0', plans: [{ ...fillOne, leadEvent: null, place: false }] })
    const upd = db.calls.find((c) => c.table === 'contact_attribution' && c.ops.some((o) => o[0] === 'update'))
    const updOk = !!upd && eq(upd.ops.find((o) => o[0] === 'update')[1][0], { zoom_registrant_id: 'RG1' }) && upd.ops.some((o) => o[0] === 'is' && o[1][0] === 'zoom_registrant_id' && o[1][1] === null)
    const cases = [
      fillOne.attribution === null && eq(fillOne.fill, { zoom_registrant_id: 'RG1' }) && eq(fillOne.tagsToAdd, ['Choose Your Year Dec 15']),
      full.fill === null && full.attribution === null && full.create === null,
      !!noAttr.attribution && noAttr.attribution.source === 'zoom_direct' && noAttr.attribution.platform === null && noAttr.attribution.first_touch_at === '2026-12-04T15:00:00.000Z'
        && noAttr.attribution.zoom_registrant_id === 'RG1' && noAttr.attribution.zoom_join_url === REG.join_url && noAttr.tagsToAdd.includes('hook:organic') && noAttr.create === null,
      !!fresh.create && fresh.create.source === 'import_zoom_cyy' && fresh.create.acquisition_source === 'zoom_direct' && fresh.create.email === 'zed@x.com'
        && eq(fresh.create.tags, ['Choose Your Year Dec 15', 'hook:organic']) && !!fresh.attribution && fresh.attribution.zoom_registrant_id === 'RG1',
      updOk,
    ]
    check('Z_DIRECT', cases.every(Boolean), cases.map((x) => (x ? 1 : 0)).join(''))
  }

  // ── Z_ONE_LEAD ──
  {
    const E = { id: 'E', email: 'zed@x.com', phone: null, tags: [], created_at: '2020-01-01T00:00:00Z' }
    const had = Z.planRegistrant(REG, 0, ORG, rfacts({ contact: E, attribution: { zoom_registrant_id: 'RG1', zoom_join_url: 'u' }, leadRecorded: true }), MEET, NOW)
    // a contact with a first touch and another source's record (a Klaviyo sign-up): this registrant's record still comes
    const none = Z.planRegistrant(REG, 0, ORG, rfacts({ contact: E, attribution: { zoom_registrant_id: 'RG1', zoom_join_url: 'u' } }), MEET, NOW)
    const fresh = Z.planRegistrant(REG, 0, ORG, rfacts(), MEET, NOW)
    check('Z_ONE_LEAD', had.leadEvent === null && !!none.leadEvent && none.leadEvent.event === 'lead' && none.leadEvent.source === 'zoom_direct'
      && none.leadEvent.external_id === 'zoom:RG1' && none.leadEvent.at === '2026-12-04T15:00:00.000Z' && !!fresh.leadEvent
      && none.leadEvent.metadata.hook === 'organic' && none.leadEvent.metadata.utm_content === null && !none.tagsToAdd.includes('hook:organic'),
    { had: had.leadEvent, none: none.leadEvent && none.leadEvent.external_id })
  }

  // ── Z_MATCH ──
  {
    const T = 'Choose Your Year Dec 15'
    const cs = [
      { id: 'A', email: 'ann@x.com', phone: null, tags: [T], first_name: 'Ann', last_name: 'Lee', created_at: '2020-01-01T00:00:00Z' },
      { id: 'B', email: 'bo@x.com', phone: null, tags: [T], first_name: 'Sam', last_name: 'Park', created_at: '2020-01-02T00:00:00Z' },
      { id: 'C', email: 'cy@x.com', phone: null, tags: [T], first_name: 'Sam', last_name: 'Park', created_at: '2020-01-03T00:00:00Z' },
      { id: 'D', email: 'di@x.com', phone: null, tags: ['other'], first_name: 'Dee', last_name: 'Fox', created_at: '2020-01-04T00:00:00Z' },
      { id: 'F', email: 'fi@x.com', phone: null, tags: [T], first_name: 'Fi', last_name: 'Moss', created_at: '2020-01-05T00:00:00Z' },
    ]
    const ix = { people: K.buildIndex(cs), byRegistrant: new Map([['R-F', 'F']]), byName: Z.nameIndex(cs) }
    const m = (r) => { const x = Z.matchParticipant({ email: null, registrant_id: null, name: null, ...r }, ix); return `${x.contactId}/${x.by}` }
    const cases = [m({ email: 'ANN@x.com' }) === 'A/email', m({ email: 'nobody@x.com', registrant_id: 'R-F' }) === 'F/registrant',
      m({ name: '  ann   LEE ' }) === 'A/name', m({ name: 'Sam Park' }) === 'null/null', m({ name: 'Dee Fox' }) === 'null/null',
      m({ name: "Annie's iPad (Ann Lee)" }) === 'A/name', m({ name: 'Stranger' }) === 'null/null', m({}) === 'null/null']
    const g = Z.groupParticipants([pj('17:00', '17:30', { email: null, name: 'Sam Park', line: 5 }), pj('17:00', '17:20', { email: 'ann@x.com', line: 6 }),
      pj('17:25', '17:45', { email: null, name: 'Ann Lee', line: 7 })], ix, SET.end)
    const grouped = g.people.length === 1 && g.people[0].contactId === 'A' && g.people[0].rows.length === 2 && g.people[0].matchedBy === 'email'
      && g.unmatched.length === 1 && g.unmatched[0].name === 'Sam Park' && eq(g.unmatched[0].lines, [5]) && g.unmatched[0].minutes === 30
    check('Z_MATCH', cases.every(Boolean) && grouped, { cases: cases.map((x) => (x ? 1 : 0)).join(''), people: g.people.length, unmatched: g.unmatched.length })
  }

  // ── Z_REPORT_END ──
  {
    const rows = [pj('17:00', null, { line: 2 }), pj('17:05', '18:20', { email: 'b@x.com', line: 3 }), pj('17:10', '18:31', { email: 'c@x.com', line: 4 })]
    const e = Z.reportEnd(rows)
    const p = Z.planAttendee({ contactId: 'E', matchedBy: 'email', rows: [rows[0]] }, { stored: null, tags: [], card: null }, { ...SET, end: e.end })
    const noLeave = Z.reportEnd([pj('17:00', null), pj('17:40', null)])
    check('Z_REPORT_END', e.end === '2026-12-15T18:31:00.000Z' && e.noLeaveTimes === false && p.minutes === 91 && p.insert.metadata.minutes === 91
      && noLeave.end === '2026-12-15T17:40:00.000Z' && noLeave.noLeaveTimes === true, { end: e.end, minutes: p.minutes })
  }

  // ── Z_UPGRADE ──
  {
    const person = (rows) => ({ contactId: 'E', matchedBy: 'email', rows })
    const st = (minutes, stayed) => ({ id: 'AE1', metadata: { minutes, stayed_to_end: stayed, matched_by: 'email', meeting_id: MEET } })
    const G = 'giveaway_eligible'
    const shorter = Z.planAttendee(person([pj('17:00', '17:30')]), { stored: st(50, true), tags: [G], card: 'Stayed to End' }, SET)
    const mixed = Z.planAttendee(person([pj('17:40', '17:55')]), { stored: st(20, false), tags: [], card: 'Attended' }, SET)
    const same = Z.planAttendee(person([pj('17:00', '17:40')]), { stored: st(40, false), tags: [G], card: 'Attended' }, SET)
    const brief = Z.planAttendee(person([pj('17:00', '17:05')]), { stored: null, tags: [], card: 'Registered' }, SET)
    const booked = Z.planAttendee(person([pj('17:00', '18:00')]), { stored: null, tags: [], card: 'Discovery Booked' }, SET)
    const nocard = Z.planAttendee(person([pj('17:00', '18:00')]), { stored: null, tags: [], card: null }, SET)
    const cases = [
      shorter.upgrade === null && shorter.insert === null && shorter.tagsToAdd.length === 0 && shorter.moves.length === 0 && shorter.minutes === 50 && shorter.stayedToEnd === true,
      !!mixed.upgrade && mixed.upgrade.metadata.minutes === 20 && mixed.upgrade.metadata.stayed_to_end === true && eq(mixed.tagsToAdd, [G]) && eq(mixed.moves, ['Stayed to End']),
      Z.attendeeWritesNothing(same),
      Z.attendeeWritesNothing(brief) && brief.attended === false,
      booked.moves.length === 0 && !!booked.insert && eq(booked.tagsToAdd, [G]),
      eq(nocard.moves, ['Attended', 'Stayed to End']) && nocard.insert.source === 'zoom_participants' && nocard.insert.external_id === `zoom:${MEET}` && nocard.insert.at === '2026-12-15T17:00:00.000Z',
    ]
    check('Z_UPGRADE', cases.every(Boolean), { cases: cases.map((x) => (x ? 1 : 0)).join(''), mixed: mixed.upgrade && mixed.upgrade.metadata })
  }

  // ── K_RERUN ── (the second run of the same file writes nothing)
  {
    const p = parsed({ email: 'r@x.com', email_state: 'subscribed', cyy_sms_reminders_opt_in: true, cyy_utm_content: 'NP_Live_H4_x', cyy_q2_slug: 'just_exploring', profile_id: 'P9' }, 2, '+18285550177')
    const first = K.planRow(p, ORG, facts(), NOW)
    const after = { id: 'R', email: 'r@x.com', phone: '+18285550177', tags: first.create.tags, created_at: NOW }
    const second = K.planRow(p, ORG, facts({ contact: after, hasAttribution: true, card: 'Registered', leadRecorded: true,
      consent: { ...noConsent, emailMarketing: 'marketing_granted', smsService: 'service_granted' } }), NOW)
    const sum = K.summarise({ rows: [p], skipped: [], unrecognisedEmailState: 0 }, [second])
    check('K_RERUN', !K.writesNothing(first) && K.writesNothing(second) && sum.nothingToWrite === 1, { second })
  }

  // ── University booking events and call tasks (inbox 006) ──
  const SECRET = 's'.repeat(40)
  const EV = (o = {}) => ({ kind: 'booked', cid: null, email: 'b@x.com', phone: null, utm_source: null, utm_medium: null, utm_campaign: null,
    utm_content: null, utm_term: null, booking_answers: null, scheduled_for: '2026-12-18T15:00:00.000Z', external_id: 'BK1', value: null, ...o })
  const STAGE_IDS = Object.fromEntries(STAGE_ROWS.map((r) => [r.name, r.id]))
  const bf = (o = {}) => ({ contact: { id: 'E', tags: [C.TAGS.campaign] }, attribution: { booking_answers: null }, card: 'Registered', booked: null,
    has: { held: false, enrolled: false }, routeKeys: [], stageIds: STAGE_IDS, ...o })
  const plan = (ev, f) => B.planBookingEvent(EV(ev), ORG, bf(f), NOW)
  const BOOKED = { id: 'R-B', metadata: { scheduled_for: '2026-12-18T15:00:00.000Z' } }

  // ── E_AUTH ──
  {
    const a = B.intakeAuthorized
    const cases = [a(null, SECRET) === false, a(undefined, SECRET) === false, a('', SECRET) === false, a(`Bearer ${SECRET}x`, SECRET) === false,
      a(SECRET, SECRET) === false, a(`Bearer ${SECRET}`, SECRET) === true, a(`Bearer ${SECRET}`, undefined) === false, a('Bearer short', 'short') === false]
    const route = fs.readFileSync(path.join(H.ROOT, 'src/app/api/intake/events/route.ts'), 'utf8')
    const at = route.indexOf('if (!intakeAuthorized(')
    const first = at > 0 && ['req.json(', 'validateBookingEvent(', 'handleBookingEvent(', 'createAdminSupabase('].every((w) => route.indexOf(w, at) > at && route.indexOf(w) > at)
      && /if \(!intakeAuthorized\([^)]*\), process\.env\.HUB_INTAKE_SERVER_SECRET\)\) \{\s*return NextResponse\.json\(\{ error: 'unauthorized' \}, \{ status: 401 \}\)/.test(route)
    const mw = fs.readFileSync(path.join(H.SRC, 'lib/supabase-middleware.ts'), 'utf8')
    const exact = mw.includes("pathname === '/api/intake/events' ||") && mw.includes("pathname === '/api/intake/meta' ||") && !/startsWith\('\/api\/intake/.test(mw)
      && !/'\/api\/intake\/meta\//.test(mw)
    const v = B.validateBookingEvent({ kind: 'held', email: 'not-an-email', external_id: 'BK 1' })
    const bad = !v.ok && eq(v.fields, ['email', 'external_id']) && !B.validateBookingEvent({ kind: 'booked', email: 'a@x.com', external_id: 'B1' }).ok
      && B.validateBookingEvent(EV()).ok
    check('E_AUTH', cases.every(Boolean) && first && exact && bad, { cases: cases.map((x) => (x ? 1 : 0)).join(''), first, exact, bad })
  }

  // ── B_RESOLVE ──
  {
    const r = (o) => B.resolveBookingContact({ prior: null, cid: null, matched: null, bookingSync: null, ...o })
    const cases = [r({ prior: 'P', cid: 'C', matched: 'M', bookingSync: 'S' }).contactId === 'P', r({ cid: 'C', matched: 'M', bookingSync: 'S' }).contactId === 'C',
      r({ matched: 'M', bookingSync: 'S' }).contactId === 'M', r({ bookingSync: 'S' }).contactId === 'S', r({}).by === 'new' && r({}).contactId === null]
    // email and phone matching is the imports' matchRow, proved by A_DEDUPE (kept disjoint); here only that a match is used
    const idx = K.buildIndex([{ id: 'EM', email: 'b@x.com', phone: null, tags: [], created_at: '2020-01-01T00:00:00Z' }])
    const m = [(K.matchRow(idx, 'b@x.com', null) || {}).id === 'EM']
    const matchedPlan = plan({}, {}), newPlan = plan({}, { contact: null, attribution: null, card: null })
    const create = matchedPlan.create === null && !!newPlan.create && newPlan.create.source === 'import_university_cyy'
    check('B_RESOLVE', cases.every(Boolean) && m.every(Boolean) && create, { cases: cases.map((x) => (x ? 1 : 0)).join(''), m, create })
  }

  // ── B_MAP ──
  {
    const ev = (p) => p.inserts.map((r) => `${r.event}${r.metadata.inferred ? '*' : ''}`).join(',')
    const booked = plan({}, {}), again = plan({}, { booked: BOOKED, card: 'Discovery Booked',
      // the row as the first booked event left it: its latest touch is this booking (inbox 014)
      attribution: { booking_answers: null, latest_booking_id: 'BK1', latest_booked_at: NOW, latest_source: null } })
    const resched = plan({ kind: 'rescheduled', scheduled_for: '2026-12-19T15:00:00.000Z' }, { booked: BOOKED, card: 'Discovery Booked' })
    const reschedAgain = plan({ kind: 'rescheduled', scheduled_for: '2026-12-19T15:00:00.000Z' },
      { booked: { id: 'R-B', metadata: { ...BOOKED.metadata, rescheduled_to: '2026-12-19T15:00:00.000Z', reschedules: 1 } }, card: 'Discovery Booked' })
    const held = plan({ kind: 'held' }, { booked: BOOKED, card: 'Discovery Booked' })
    const heldAgain = plan({ kind: 'held' }, { booked: BOOKED, card: 'Discovery Held', has: { held: true, enrolled: false } })
    const heldFirst = plan({ kind: 'held', scheduled_for: null }, { card: 'Registered' })
    const noShow = plan({ kind: 'no_show', scheduled_for: null }, { booked: BOOKED, card: 'Discovery Booked' })
    const enrolled = plan({ kind: 'enrolled', value: 4000, scheduled_for: null }, { booked: BOOKED, card: 'Discovery Held', has: { held: true, enrolled: false } })
    const reopen = plan({}, { card: 'Not Now' }), finalE = plan({ kind: 'held' }, { booked: BOOKED, card: 'Enrolled', has: { held: false, enrolled: true } })
    const answers = plan({ booking_answers: { goal: 'sleep' } }, {}), keep = plan({ booking_answers: { goal: 'sleep' } }, { attribution: { booking_answers: { goal: 'x' } } })
    const cases = [
      ev(booked) === 'booked' && booked.inserts[0].metadata.scheduled_for === '2026-12-18T15:00:00.000Z' && booked.inserts[0].external_id === 'BK1'
        && booked.inserts[0].source === 'university' && booked.move === 'Discovery Booked',
      again.duplicate === true,
      !resched.inserts.length && resched.bookedPatch && resched.bookedPatch.metadata.rescheduled_to === '2026-12-19T15:00:00.000Z' && resched.bookedPatch.metadata.reschedules === 1 && resched.move === null,
      reschedAgain.duplicate === true,
      ev(held) === 'held' && held.move === 'Discovery Held',
      heldAgain.duplicate === true,
      ev(heldFirst) === 'booked*,held' && heldFirst.move === 'Discovery Held',
      !noShow.inserts.length && noShow.tagsToAdd.includes('no_show') && noShow.bookedPatch && noShow.bookedPatch.metadata.no_show === true && noShow.move === null,
      ev(enrolled) === 'enrolled' && enrolled.inserts[0].value === 4000 && enrolled.move === 'Enrolled',
      reopen.move === 'Discovery Booked',
      finalE.move === null && ev(finalE) === 'held',
      booked.attribution === null && eq(answers.fillAnswers, { goal: 'sleep' }) && keep.fillAnswers === null,
    ]
    // one id per booking: the route stores booking:<id> and payment:<id>, and keeps an id that already has the prefix
    const v = (o) => B.validateBookingEvent({ ...EV(), ...o })
    const ids = [v({}).event && v({}).event.external_id === 'booking:BK1', v({ kind: 'held' }).event.external_id === 'booking:BK1',
      v({ external_id: 'booking:BK1' }).event.external_id === 'booking:BK1', v({ kind: 'enrolled', external_id: 'PY1' }).event.external_id === 'payment:PY1',
      v({ kind: 'enrolled', external_id: 'payment:PY1' }).event.external_id === 'payment:PY1']
    cases.push(...ids)
    check('B_MAP', cases.every(Boolean), cases.map((x) => (x ? 1 : 0)).join(''))
  }

  // ── B_SKIP ──
  {
    const key = `stage:${STAGE_IDS['Discovery Booked']}`
    const p = plan({}, { routeKeys: [key, 'tag:other'], contact: { id: 'E', tags: [] } })
    const other = plan({}, { routeKeys: [`stage:${STAGE_IDS['Registered']}`] })
    const ok = p.move === null && p.moveSkipped === key && p.inserts.length === 1 && p.inserts[0].metadata.stage_move_skipped === key
      && p.tagsToAdd.includes(C.TAGS.campaign) && p.duplicate === false && other.move === 'Discovery Booked' && other.moveSkipped === null
    // the derivation uses the same rule
    const dp = B.planDerivedBooking(DB_({ starts_at: '2026-12-17T15:00:00.000Z', ends_at: '2026-12-17T15:30:00.000Z' }), DCLS({ starts_at: '2026-12-17T15:00:00.000Z', ends_at: '2026-12-17T15:30:00.000Z' }), DP({}), [], { orgId: ORG, routeKeys: [key], stageIds: STAGE_IDS })
    const dOk = dp.move === null && dp.moveSkipped === key && dp.inserts[0].metadata.stage_move_skipped === key && dp.inserts[0].event === 'booked'
    check('B_SKIP', ok && dOk, { move: p.move, skipped: p.moveSkipped, meta: p.inserts[0] && p.inserts[0].metadata, other: other.move, dOk })
  }

  // ── T_ELIG ──
  {
    const c = (o = {}) => T.callTaskBlock({ contactId: 'E', phone: '+18285550123', tags: [], doNotContact: false, card: 'Registered', hasTask: false, qualified: true, ...o })
    const cases = [c() === null, c({ qualified: false }) === 'not_qualified', c({ qualified: false, hasTask: true }) === 'already_has_task', c({ phone: null }) === 'no_phone', c({ phone: '555' }) === 'no_phone', c({ tags: ['existing_client'] }) === 'existing_client',
      c({ tags: ['do_not_call'] }) === 'do_not_call', c({ doNotContact: true }) === 'do_not_contact', c({ card: 'Discovery Booked' }) === 'booked_or_later',
      c({ card: 'Enrolled' }) === 'booked_or_later', c({ card: 'Not Now' }) === null, c({ card: 'Stayed to End' }) === null, c({ hasTask: true }) === 'already_has_task']
    const M = [{ id: 'M1', user_id: 'U1', email: 'Shane@Example.com', is_active: true }, { id: 'M2', user_id: 'U2', email: 'gone@example.com', is_active: false }]
    const who = [(T.resolveAssignee(' shane@example.COM ', M) || {}).id === 'M1', T.resolveAssignee('', M) === null, T.resolveAssignee(null, M) === null,
      T.resolveAssignee('gone@example.com', M) === null, T.resolveAssignee('nobody@example.com', M) === null]
    // no assignee: nothing planned, and the one line
    const db = H.stubDb({ ...CYY_DB, team_members: [{ id: 'M1', user_id: 'U1', email: 'shane@example.com', is_active: true, org_id: ORG }] })
    const off = await T.planCallTasks(db, ORG, { call_assignee_email: '' }, ['E'])
    const offOk = off.assignee === null && off.rows.length === 0 && off.off === T.NO_ASSIGNEE_TEXT && !db.calls.some((x) => x.table === 'contacts')
    // a recorded run (inbox 009): Q attended and is ready now; U has a phone and is ready now but did not attend; X did
    // not attend and has an open task made under the old rule
    const qdb = () => H.stubDb({ ...CYY_DB, team_members: [{ id: 'M1', user_id: 'U1', email: 'shane@example.com', is_active: true, org_id: ORG }],
      contacts: ['Q', 'U', 'X'].map((id) => ({ id, first_name: id, last_name: 'Test', phone: '+1828555012' + id.charCodeAt(0) % 10, tags: [], do_not_contact: false })),
      contact_attribution: ['Q', 'U', 'X'].map((id) => ({ contact_id: id, q1: null, q2: 'ready-now', first_touch_at: '2026-12-02T12:00:00Z' })),
      ad_events: [{ contact_id: 'Q', event: 'attended', external_id: `zoom:${MEET}`, metadata: { minutes: 42, stayed_to_end: true } },
        { contact_id: 'U', event: 'attended', external_id: 'zoom:00000000000', metadata: { minutes: 50 } }],
      tasks: [{ id: 'T-X', org_id: ORG, contact_id: 'X', source: 'campaign', source_id: 'P-CYY', status: 'todo', labels: ['mine'] }] })
    const ST = { call_assignee_email: 'shane@example.com', meeting_id: MEET }
    const db1 = qdb()
    const p1 = await T.planCallTasks(db1, ORG, ST, ['Q', 'U'])
    const p2 = await T.planCallTasks(qdb(), ORG, ST, ['Q', 'U'], { attendedNow: ['U'] })
    const w = await T.writeCallTasks(db1, p1)
    const upd = db1.calls.find((x) => x.table === 'tasks' && x.ops.some((o) => o[0] === 'update'))
    const set = upd ? upd.ops.find((o) => o[0] === 'update')[1][0] : {}
    const runOk = eq(p1.rows.map((r) => r.contact_id), ['Q']) && p1.blocked.not_qualified === 1 && eq(p1.close.map((t) => t.id), ['T-X'])
      && eq(p2.rows.map((r) => r.contact_id).sort(), ['Q', 'U']) && w.closed === 1 && w.created === 1 && set.status === 'cancelled'
      && eq(set.labels, ['mine', 'not_qualified']) && !db1.calls.some((x) => x.ops && x.ops.some((o) => o[0] === 'delete'))
    check('T_ELIG', cases.every(Boolean) && who.every(Boolean) && offOk && runOk, { cases: cases.map((x) => (x ? 1 : 0)).join(''), who: who.map((x) => (x ? 1 : 0)).join(''), offOk, runOk,
      rows: p1.rows.map((r) => r.contact_id), blocked: p1.blocked, close: p1.close, closed: w.closed })
  }

  // ── T_ORDER ──
  {
    const it = (taskId, q2, q1, at) => ({ taskId, q2, q1, firstTouchAt: at })
    const items = [it('a', 'just-exploring', 'trusting-my-own-decisions', '2026-12-05T00:00:00Z'), it('b', 'ready-now', 'my-relationships', '2026-12-01T00:00:00Z'),
      it('c', 'ready-now', 'trusting-my-own-decisions', '2026-12-01T00:00:00Z'), it('d', 'ready-now', 'my-relationships', '2026-12-04T00:00:00Z'),
      it('e', null, null, '2026-12-09T00:00:00Z'), it('f', 'in-the-next-few-months', null, '2026-12-02T00:00:00Z')]
    const order = T.sortQueue(items).map((x) => x.taskId).join('')
    const pri = [T.taskPriority('ready_now'), T.taskPriority('In the next few months'), T.taskPriority('just-exploring'), T.taskPriority(null)].join(',')
    const row = T.taskFields(ORG, { contactId: 'E', firstName: 'Jamie', lastName: 'Rivera', phone: '+18285550123', q1: 'trusting-my-own-decisions', q2: 'ready-now', hook: 'H3' },
      'M1', 'P-CYY', new Date(NOW))
    const rowOk = row.source === 'campaign' && row.source_id === 'P-CYY' && row.assigned_to === 'M1' && row.priority === 'urgent' && row.title === 'Jamie Rivera: Choose Your Year call'
      && row.due_date === '2026-12-17T15:00:00.000Z' && /\+18285550123/.test(row.description) && /Hook: H3/.test(row.description)
    check('T_ORDER', order === 'cdbfae' && pri === 'urgent,high,medium,medium' && rowOk, { order, pri, rowOk })
  }

  // ── T_OUTCOME ──
  {
    const S = (o = {}) => ({ taskId: 'T1', card: 'Contacted', contacted: null, ...o })
    const LATER = '2026-12-17T10:00:00.000Z'
    const first = T.outcomeEffects('voicemail', S(), ORG, NOW)
    const second = T.outcomeEffects('no_answer', S({ contacted: { id: 'R-C', metadata: { outcome: 'voicemail', attempts: 1, last_outcome: 'voicemail', last_attempt_at: NOW } } }), ORG, LATER)
    const dnc = T.outcomeEffects('do_not_call', S({ contacted: { id: 'R-C', metadata: { attempts: 2 } } }), ORG, LATER)
    const rv = T.revokeArgs('E', 'T1', 'U1')
    const notNowHeld = T.outcomeEffects('connected_not_now', S({ card: 'Discovery Held' }), ORG, NOW)
    const notNow = T.outcomeEffects('connected_not_now', S({ card: 'Attended' }), ORG, NOW)
    const booked = T.outcomeEffects('connected_booked', S({ card: 'Not Now' }), ORG, NOW)
    const reg = T.outcomeEffects('wrong_number', S({ card: 'Registered' }), ORG, NOW)
    const cases = [
      first.contactedInsert && first.contactedInsert.at === NOW && first.contactedInsert.source === 'call_task' && first.contactedInsert.external_id === 'task:T1' && !first.taskDone,
      second.contactedInsert === null && second.contactedPatch && second.contactedPatch.metadata.attempts === 2 && second.contactedPatch.metadata.last_outcome === 'no_answer'
        && second.contactedPatch.metadata.last_attempt_at === LATER && !('at' in second.contactedPatch) && !second.taskDone,
      dnc.taskDone && dnc.closeAllOpen && dnc.addTag === 'do_not_call' && dnc.revokeSms && rv.p_channel === 'sms' && rv.p_kind === 'all' && rv.p_action === 'revoked'
        && rv.p_evidence.task_id === 'T1' && rv.p_evidence.staff_user_id === 'U1',
      notNowHeld.moveTo === null && !!notNowHeld.notNowInsert && notNow.moveTo === 'Not Now' && notNow.taskDone,
      booked.moveTo === 'Discovery Booked' && booked.taskDone && booked.notNowInsert === null,
      reg.moveTo === 'Contacted' && reg.taskDone && reg.contactedInsert.metadata.wrong_number === true && reg.addTag === null,
    ]
    // a recorded do-not-call run through the real applyOutcome: the revocation, the tag, every open task closed
    const TID = '11111111-1111-1111-1111-111111111111'
    const db = H.stubDb({ ...CYY_DB, tasks: [{ id: TID, contact_id: 'E', status: 'todo', org_id: ORG, source: 'campaign', source_id: 'P-CYY' }],
      contact_pipeline_positions: [{ contact_id: 'E', pipeline_id: 'P-CYY', stage_id: 'S1' }], ad_events: [], campaign_routes: [] })
    const r = await T.applyOutcome(db, ORG, TID, 'do_not_call', 'U1', new Date(NOW))
    const rpc = db.calls.filter((x) => x.rpc).map((x) => x.rpc)
    const closeAll = db.calls.some((x) => x.table === 'tasks' && x.ops.some((o) => o[0] === 'update') && x.ops.some((o) => o[0] === 'in' && o[1][0] === 'status'))
    const tagged = db.calls.some((x) => x.table === 'contacts' && x.ops.some((o) => o[0] === 'update' && (o[1][0].tags || []).includes('do_not_call')))
    const recorded = rpc.includes('record_consent') && closeAll && tagged && r.contacted === 'first'
    check('T_OUTCOME', cases.every(Boolean) && recorded, { cases: cases.map((x) => (x ? 1 : 0)).join(''), rpc, closeAll, tagged })
  }

  // ── D_TYPE ──
  {
    const t = (type, st = DST) => B.classifyBooking(DB_({ appointment_type: type }), false, st)
    const over = B.deriveSettings({ discovery_appointment_types: ['Interesting meeting'] }, new Date(NOW))
    const cases = [t('Discovery Call').counts === true, t('  discovery call ').counts === true, t('Interesting meeting').reason === 'not_discovery',
      t('Discussion w/ Cameron').reason === 'not_discovery', t(null).reason === 'not_discovery', t('WNW Discovery Call').reason === 'not_discovery',
      t('Interesting meeting', over).counts === true, t('Discovery Call', over).reason === 'not_discovery', eq(DST.discoveryTypes, ['Discovery Call'])]
    check('D_TYPE', cases.every(Boolean), cases.map((x) => (x ? 1 : 0)).join(''))
  }

  // ── D_HELD ──
  {
    const ev = (p) => (p.inserts || []).map((r) => `${r.event}${r.metadata.inferred ? '*' : ''}`).join(',')
    const past = derive({}, {}), future = derive({ starts_at: '2026-12-16T14:30:00.000Z', ends_at: '2026-12-16T15:30:00.000Z' }, {})
    const noEnd = derive({ starts_at: '2026-12-16T13:30:00.000Z', ends_at: null }, {}), noEndSoon = derive({ starts_at: '2026-12-16T14:30:00.000Z', ends_at: null }, {})
    const cancelled = derive({ status: 'cancelled' }, {}), released = derive({ status: 'released' }, {}), odd = derive({ status: 'completed' }, {})
    const marked = derive({}, {}, [], true), nsStatus = derive({ status: 'no_show' }, {})
    const inferredHeld = { id: 'H1', event: 'held', external_id: 'booking:BK9', metadata: { inferred: true, basis: 'confirmed_and_past' } }
    const bookedRow = { id: 'B1', event: 'booked', external_id: 'booking:BK9', metadata: { scheduled_for: '2026-12-10T15:00:00.000Z' } }
    const lateMark = derive({}, { card: 'Discovery Held' }, [bookedRow, inferredHeld], true)
    const realHeld = { ...inferredHeld, id: 'H2', metadata: {} }
    const lateMarkReal = derive({}, { card: 'Discovery Held' }, [bookedRow, realHeld], true)
    const realSt = B.deriveSettings({ held_statuses: ['held'] }, new Date(NOW))
    const real = B.planDerivedBooking(DB_({ status: 'held' }), B.classifyBooking(DB_({ status: 'held' }), false, realSt), DP({ card: 'Discovery Held' }), [bookedRow, inferredHeld], DC)
    const realNew = B.planDerivedBooking(DB_({ status: 'held' }), B.classifyBooking(DB_({ status: 'held' }), false, realSt), DP({}), [], DC)
    // the events route: a University held clears an inferred mark; a University no_show removes an inferred held row
    const uHeld = plan({ kind: 'held', external_id: 'booking:BK9' }, { booked: BOOKED, card: 'Discovery Held', has: { held: true, enrolled: false }, heldRow: { id: 'H1', metadata: { inferred: true, basis: 'confirmed_and_past' } } })
    const uNs = plan({ kind: 'no_show', external_id: 'booking:BK9' }, { booked: BOOKED, card: 'Discovery Held', has: { held: true, enrolled: false }, heldRow: { id: 'H1', metadata: { inferred: true } } })
    const uNsReal = plan({ kind: 'no_show', external_id: 'booking:BK9' }, { booked: BOOKED, card: 'Discovery Held', has: { held: true, enrolled: false }, heldRow: { id: 'H2', metadata: {} } })
    const cases = [
      ev(past) === 'booked,held*' && past.inserts[1].metadata.basis === 'confirmed_and_past' && past.inserts[1].at === '2026-12-10T15:00:00.000Z' && past.heldKind === 'inferred',
      ev(future) === 'booked',
      ev(noEnd) === 'booked,held*' && ev(noEndSoon) === 'booked',
      ev(cancelled) === 'booked' && cancelled.inserts[0].metadata.cancelled === true,
      released.counts === false && released.reason === 'not_a_booking' && odd.counts === false && odd.reason === 'unknown_status',
      ev(marked) === 'booked' && marked.inserts[0].metadata.no_show === true && eq(marked.tagsToAdd, ['no_show']),
      ev(nsStatus) === 'booked' && nsStatus.inserts[0].metadata.no_show === true,
      eq(lateMark.deleteInferredHeld, ['H1']) && lateMark.heldCardStays === true && !lateMark.inserts.some((r) => r.event === 'held') && lateMark.move === null,
      eq(lateMarkReal.deleteInferredHeld, []) && !lateMarkReal.heldCardStays,
      real.rowPatches.length === 1 && real.rowPatches[0].id === 'H1' && real.rowPatches[0].metadata.inferred === undefined && !real.deleteInferredHeld.length && !real.inserts.some((r) => r.event === 'held'),
      ev(realNew) === 'booked,held' && realNew.heldKind === 'real',
      uHeld.rowPatches.length === 1 && uHeld.rowPatches[0].metadata.inferred === undefined && uHeld.rowPatches[0].id === 'H1',
      eq(uNs.deleteInferredHeld, ['H1']) && eq(uNsReal.deleteInferredHeld, []),
      eq(DST.heldStatuses, []),
    ]
    check('D_HELD', cases.every(Boolean), cases.map((x) => (x ? 1 : 0)).join(''))
  }

  // ── D_COMP ──
  {
    const pp = (o) => B.planDerivedPurchase(PAY(o), DP({ card: 'Discovery Held' }), [], DC)
    const ok = pp({}), part = pp({ status: 'partially_refunded', amount_refunded_cents: 29700 }), bundle = pp({ description: 'Paywall: capacity-protocol-phases-1-2-3' })
    const cases = [
      ok.inserts.length === 1 && ok.inserts[0].event === 'enrolled' && ok.inserts[0].value === 3297 && ok.inserts[0].external_id === 'payment:PY1' && ok.inserts[0].source === 'platform_sync' && ok.move === 'Enrolled',
      part.inserts[0].value === 3000, bundle.inserts.length === 1,
      pp({ amount_cents: 0 }) === 'not_paid', pp({ amount_refunded_cents: 329700, status: 'partially_refunded' }) === 'not_paid', pp({ status: 'refunded', amount_refunded_cents: 329700 }) === 'not_paid',
      pp({ status: 'failed' }) === 'not_paid', pp({ description: 'Paywall: capacity-protocol-phase-2' }) === 'not_phase1', pp({ description: 'Fresh Air' }) === 'not_phase1',
    ]
    check('D_COMP', cases.every(Boolean), cases.map((x) => (x ? 1 : 0)).join(''))
  }

  // ── D_FAMILY ──
  {
    const older = DP({ id: 'A', email: 'a@x.com', created_at: '2026-01-01T00:00:00Z', mastermind_user_id: 'U1' })
    const newer = DP({ id: 'N', email: 'other@x.com', created_at: '2026-12-01T00:00:00Z', custom_fields: { alt_emails: ['a@x.com'] } })
    const ix = B.familyIndex([newer, older])
    const cases = [
      (B.familyOf(ix, { id: 'Z', email: 'A@X.com ' }) || {}).id === 'A',
      (B.familyOf(ix, { id: 'Z', email: 'other@x.com' }) || {}).id === 'N',
      (B.familyOf(ix, { user_id: 'U1' }) || {}).id === 'A',
      (B.familyOf(ix, { id: 'Z', merged_into_id: 'A' }) || {}).id === 'A',
      (B.familyOf(ix, { id: 'Z', phone: null, email: 'stranger@x.com' })) === null,
      (B.familyOf(ix, { id: 'A' }) || {}).id === 'A',
    ]
    check('D_FAMILY', cases.every(Boolean), cases.map((x) => (x ? 1 : 0)).join(''))
  }

  // ── D_RERUN ──
  {
    const first = derive({}, {}), second = derive({}, { card: 'Discovery Held' }, asRows(first))
    const c1 = derive({ status: 'cancelled' }, {}), c2 = derive({ status: 'cancelled' }, {}, asRows(c1))
    const pay1 = B.planDerivedPurchase(PAY({}), DP({ card: 'Enrolled' }), [], DC), pay2 = B.planDerivedPurchase(PAY({}), DP({ card: 'Enrolled' }), asRows(pay1), DC)
    // metadata only moves forward: a cancelled mark stays when the status reads confirmed again; a reschedule is added once
    const back = derive({ starts_at: '2026-12-10T15:00:00.000Z' }, { card: 'Discovery Held' }, [{ id: 'B1', event: 'booked', external_id: 'booking:BK9', metadata: { scheduled_for: '2026-12-10T15:00:00.000Z', cancelled: true } },
      { id: 'H1', event: 'held', external_id: 'booking:BK9', metadata: { inferred: true } }])
    const moved = derive({ starts_at: '2026-12-11T15:00:00.000Z', ends_at: '2026-12-11T15:30:00.000Z' }, { card: 'Discovery Held' }, asRows(first))
    const movedAgain = derive({ starts_at: '2026-12-11T15:00:00.000Z', ends_at: '2026-12-11T15:30:00.000Z' }, { card: 'Discovery Held' },
      [{ id: 'X0', event: 'booked', external_id: 'booking:BK9', metadata: moved.bookedPatch ? moved.bookedPatch.metadata : {} }, asRows(first)[1]])
    // rows only: whether the card moves again is D_FORWARD's
    const none = (p) => !p.inserts.length && !p.bookedPatch && !p.rowPatches.length && !p.deleteInferredHeld.length && !p.tagsToAdd.length
    const cases = [none(second), none(c2), pay1.inserts.length === 1 && none(pay2), none(back),
      !!moved.bookedPatch && moved.bookedPatch.metadata.rescheduled_to === '2026-12-11T15:00:00.000Z' && moved.bookedPatch.metadata.reschedules === 1 && !moved.inserts.length,
      none(movedAgain)]
    check('D_RERUN', cases.every(Boolean), cases.map((x) => (x ? 1 : 0)).join(''))
  }

  // ── D_FORWARD ──
  {
    const fut = { starts_at: '2026-12-17T15:00:00.000Z', ends_at: '2026-12-17T15:30:00.000Z' }
    const cases = [
      derive(fut, { card: 'Registered' }).move === 'Discovery Booked', derive({}, { card: 'Contacted' }).move === 'Discovery Held',
      derive(fut, { card: 'Discovery Held' }).move === null, derive({}, { card: 'Enrolled' }).move === null, derive(fut, { card: 'Not Now' }).move === 'Discovery Booked',
      derive(fut, { card: 'Discovery Booked' }).move === null,
      (() => { const p = derive({}, { card: null }); return p.move === null && p.noCard === true && p.inserts.length === 2 })(),
      derive({ status: 'cancelled' }, { card: 'Registered' }).move === null,
    ]
    check('D_FORWARD', cases.every(Boolean), cases.map((x) => (x ? 1 : 0)).join(''))
  }

  // ── D_WINDOW ──
  {
    const day = (n) => new Date(Date.parse(FT) + n * 86400000).toISOString()
    const cases = [
      derive({ made_at: day(31), starts_at: day(32), ends_at: day(32) }, {}) === null,
      derive({ made_at: '2026-12-01T00:00:00.000Z' }, {}) === null,
      derive({ made_at: day(30), starts_at: day(40), ends_at: null }, {}) !== null,
      (() => { const p = derive({ made_at: day(29), starts_at: day(31), ends_at: day(31) }, {}); return p && p.inserts.length === 1 && p.inserts[0].event === 'booked' })(),
      B.planDerivedPurchase(PAY({ paid_at: day(31) }), DP({}), [], DC) === 'outside_window',
      B.planDerivedPurchase(PAY({ paid_at: '2026-12-01T00:00:00.000Z' }), DP({}), [], DC) === 'outside_window',
      typeof B.planDerivedPurchase(PAY({ paid_at: day(30) }), DP({}), [], DC) === 'object',
    ]
    check('D_WINDOW', cases.every(Boolean), cases.map((x) => (x ? 1 : 0)).join(''))
  }

  // ── S_FORWARD ──
  {
    const f = L.forwardMove
    check('S_FORWARD', f(null, 'Registered') === 'add' && f('Registered', 'Registered') === null && f('Attended', 'Contacted') === null
      && f('Contacted', 'Attended') === 'move' && f('Enrolled', 'Not Now') === null && f('Discovery Held', 'Enrolled') === 'move'
      && f('Not Now', 'Discovery Booked') === 'move' && f('Not Now', 'Discovery Held') === 'move' && f('Not Now', 'Enrolled') === 'move'
      && f('Not Now', 'Contacted') === null && f('Not Now', 'Stayed to End') === null && f('Enrolled', 'Discovery Booked') === null)
  }

  // ── P_QUALIFIED ──
  {
    const q = C.isQualifiedLead
    const cases = [q(true, 'ready_now') === true, q(true, 'Ready now') === true, q(true, 'in_the_next_few_months') === true, q(true, 'In the next few months') === true,
      q(true, 'ready-now') === true, q(true, 'just_exploring') === false, q(true, 'Just exploring') === false, q(true, '') === false, q(true, null) === false,
      q(true, 'someday') === false, q(false, 'ready_now') === false, q(false, null) === false, eq(Array.from(C.QUALIFIED_Q2), ['ready_now', 'in_the_next_few_months'])]
    // a Zoom-direct contact: attended, no attribution answers, so no Q2
    const zoomDirect = q(true, undefined) === false
    check('P_QUALIFIED', cases.every(Boolean) && zoomDirect, { cases: cases.map((x) => (x ? 1 : 0)).join(''), zoomDirect })
  }

  // ── P_VERSION ──
  {
    const V1E = 'Email me my join link, reminders and the replay.'
    const V1S = 'Text me reminders about this session. Message and data rates may apply. Reply STOP to opt out.'
    const V2E = "By registering, you'll receive emails from Neuro Progeny about this session, future webinars and occasional updates. You can unsubscribe at any time."
    const V2S = 'Text me reminders about this and future webinars. Message and data rates may apply. Reply STOP to opt out.'
    const d = (row, versions) => K.decideConsent({ email: 'v@x.com', email_state: null, cyy_sms_reminders_opt_in: true, ...row }, noConsent, versions)
    const sig = (r) => r.grants.map((x) => `${x.channel}:${x.kind}:${x.text === V1E || x.text === V1S ? 1 : x.text === V2E || x.text === V2S ? 2 : x.text}:${x.version.slice(0, 4)}`).join(',')
    const builtIn = C.readPageVersions(undefined)
    const cases = [
      builtIn.problem === null && builtIn.versions.length === 2 && builtIn.versions[1].effective_at === '2026-12-04T13:58:00Z',
      sig(d({ cyy_registered_at: '2026-12-04T13:57:59.999Z' })) === 'email:marketing:1:1970,sms:service:1:1970',
      sig(d({ cyy_registered_at: '2026-12-04T13:58:00.000Z' })) === 'email:marketing:2:2026,sms:marketing:2:2026',
      sig(d({ cyy_registered_at: '2026-12-04T08:59:00-05:00' })) === 'email:marketing:2:2026,sms:marketing:2:2026',
      sig(d({ cyy_registered_at: '2026-12-02T15:33:55.942Z' })) === 'email:marketing:1:1970,sms:service:1:1970',
      sig(d({})) === 'email:marketing:1:1970,sms:service:1:1970' && d({}).grants[0].by === 'no_time',
      sig(d({ cyy_registered_at: 'soon' })) === 'email:marketing:1:1970,sms:service:1:1970',
      // Klaviyo's own properties: the version by name, and its texts preferred
      sig(d({ cyy_registered_at: '2026-12-04T13:00:00Z', cyy_consent_version: '2026-12-04' })) === 'email:marketing:2:2026,sms:marketing:2:2026',
      d({ cyy_consent_version: '2026-12-04', cyy_email_notice: 'Notice as sent.', cyy_sms_text: 'Box as sent.' }).grants.map((x) => `${x.text}|${x.text_from}`).join(',') === 'Notice as sent.|profile,Box as sent.|profile',
      d({ cyy_consent_version: '2027-01-01' }).grants.length === 0 && eq(d({ cyy_consent_version: '2027-01-01' }).skipped, ['email:consent_version_unknown', 'sms:consent_version_unknown']),
      // a hub_cyy list of its own
      sig(d({ cyy_registered_at: '2026-12-20T00:00:00Z' }, C.readPageVersions([{ effective_at: '2026-01-01T00:00:00Z', email_text: 'E1', sms_text: 'S1', sms_kind: 'marketing' }]).versions)) === 'email:marketing:E1:2026,sms:marketing:S1:2026',
    ]
    const bad = [
      C.readPageVersions([]), C.readPageVersions('x'), C.readPageVersions([{ effective_at: 'later', email_text: 'E', sms_text: 'S', sms_kind: 'service' }]),
      C.readPageVersions([{ effective_at: '2026-01-01T00:00:00Z', email_text: 'E', sms_kind: 'service' }]),
      C.readPageVersions([{ effective_at: '2026-01-01T00:00:00Z', email_text: 'E', sms_text: 'S', sms_kind: 'promo' }]),
      C.readPageVersions([{ effective_at: '2026-02-01T00:00:00Z', email_text: 'E', sms_text: 'S', sms_kind: 'service' }, { effective_at: '2026-01-01T00:00:00Z', email_text: 'E', sms_text: 'S', sms_kind: 'service' }]),
      C.readPageVersions([{ effective_at: '2026-01-01T00:00:00Z', email_text: 'E', sms_text: 'S', sms_kind: 'service', consent_version: 'a' }, { effective_at: '2026-02-01T00:00:00Z', email_text: 'E', sms_text: 'S', sms_kind: 'service', consent_version: 'a' }]),
    ]
    const badOk = bad.every((r) => r.problem && !r.versions.length) && /sms_kind must be service or marketing/.test(bad[4].problem) && /out of order/.test(bad[5].problem)
    // the import refuses, saying exactly what is wrong
    const sdb = H.stubDb({ org_settings: [{ org_id: ORG, setting_key: 'hub_cyy', setting_value: { meeting_id: MEET, page_versions: [{ effective_at: '2026-01-01T00:00:00Z', email_text: 'E', sms_text: 'S', sms_kind: 'promo' }] } }] })
    const refused = await K.planImport(sdb, ORG, 'email\nr@x.com\n')
    const refusedOk = refused.problem === 'settings_malformed' && /page_versions\[0\]\.sms_kind/.test(refused.problemDetail) && refused.plans.length === 0
    // email is marketing in every version; the preview counts grants per version
    const reads = [['2026-12-03T10:00:00Z', 2], ['2026-12-04T14:00:00Z', 3], ['2026-12-04T15:00:00Z', 4]].map(([t, line]) => parsed({ email: `v${line}@x.com`, cyy_registered_at: t, cyy_sms_reminders_opt_in: true }, line, `+1828555013${line}`))
    const plans = reads.map((p) => K.planRow(p, ORG, facts(), NOW))
    const sum = K.summarise({ rows: reads, skipped: [], unrecognisedEmailState: 0 }, plans)
    const perVersion = eq(sum.consent.byVersion.map((v) => [v.email, v.sms_service, v.sms_marketing]), [[1, 1, 0], [2, 0, 2]])
      && plans.every((p) => p.consent.filter((g) => g.channel === 'email').every((g) => g.kind === 'marketing'))
    check('P_VERSION', cases.every(Boolean) && badOk && refusedOk && perVersion,
      { cases: cases.map((x) => (x ? 1 : 0)).join(''), badOk, refused: [refused.problem, refused.problemDetail], byVersion: sum.consent.byVersion })
  }

  const crypto = require('crypto')
  const TOKEN = 'v'.repeat(40), APPSECRET = 's'.repeat(32)
  const sign = (body, key = APPSECRET) => `sha256=${crypto.createHmac('sha256', key).update(body).digest('hex')}`
  const mroute = fs.readFileSync(path.join(H.ROOT, 'src/app/api/intake/meta/route.ts'), 'utf8')

  // ── M_VERIFY ──
  {
    const v = (q, t = TOKEN) => M.verifyChallenge({ mode: 'subscribe', token: TOKEN, challenge: '1158201444', ...q }, t)
    const cases = [v({}) === '1158201444', v({ token: TOKEN + 'x' }) === null, v({ token: 'wrong' }) === null, v({ token: null }) === null, v({ token: '' }) === null,
      v({ mode: 'unsubscribe' }) === null, v({ mode: null }) === null, v({}, null) === null, v({}, '') === null,
      v({ token: 'short' }, 'short') === null, v({ challenge: '<script>' }) === null]
    const at = mroute.indexOf('export async function GET')
    const route = at >= 0 && /verifyChallenge\([\s\S]*?process\.env\.META_WEBHOOK_VERIFY_TOKEN\)/.test(mroute.slice(at))
      && /if \(challenge === null\) \{[\s\S]*?status: 403/.test(mroute.slice(at)) && /'Content-Type': 'text\/plain'/.test(mroute)
    check('M_VERIFY', cases.every(Boolean) && route, { cases: cases.map((x) => (x ? 1 : 0)).join(''), route })
  }

  // ── M_SIGNATURE ──
  {
    const raw = '{"object": "page",  "entry": [ {"id": "794811620392651", "changes": [{"field": "leadgen", "value": {"leadgen_id": "9001"}}]} ]}'
    const reser = JSON.stringify(JSON.parse(raw))
    const s = M.signatureValid
    const cases = [s(Buffer.from(raw), sign(raw), APPSECRET) === true, s(raw, sign(raw).toUpperCase().replace('SHA256=', 'sha256='), APPSECRET) === true,
      s(Buffer.from(raw), sign(reser), APPSECRET) === false, s(Buffer.from(raw), null, APPSECRET) === false, s(Buffer.from(raw), '', APPSECRET) === false,
      s(Buffer.from(raw), sign(raw).slice(7), APPSECRET) === false, s(Buffer.from(raw), 'sha1=' + sign(raw).slice(7), APPSECRET) === false,
      s(Buffer.from(raw), sign(raw, 'other-secret-other-secret'), APPSECRET) === false, s(Buffer.from(raw + ' '), sign(raw), APPSECRET) === false,
      s(Buffer.from(raw), sign(raw, ''), '') === false, s(Buffer.from(raw), sign(raw, 'short'), 'short') === false]
    // the route: raw bytes first, the signature on them before parsing, reading or writing anything, 401 when it fails
    const at = mroute.indexOf('export async function POST'), body = mroute.slice(at)
    const iRaw = body.indexOf('Buffer.from(await req.arrayBuffer())'), iSig = body.indexOf('signatureValid(raw, req.headers.get(\'x-hub-signature-256\'), process.env.META_APP_SECRET)')
    const after = ['JSON.parse(', 'leadgenChanges(', 'createAdminSupabase(', 'fetchLeads(', 'writeMetaPlans(']
    const order = at > 0 && iRaw > 0 && iSig > iRaw && after.every((w) => body.indexOf(w) > iSig) && !/req\.json\(|req\.text\(/.test(body)
      && /process\.env\.META_APP_SECRET\)\) \{[\s\S]{0,120}status: 401/.test(body)
    check('M_SIGNATURE', cases.every(Boolean) && order, { cases: cases.map((x) => (x ? 1 : 0)).join(''), order })
  }

  // ── M_PAGE_FILTER ──
  {
    const PAGE = '794811620392651'
    const body = (o = {}, ch = {}, val = {}) => ({ object: 'page', entry: [{ id: PAGE, changes: [{ field: 'leadgen', value: { leadgen_id: '9001', form_id: '777', page_id: PAGE, ...val }, ...ch }] }], ...o })
    const ids = (b, p = PAGE) => M.leadgenChanges(b, p).leads.map((l) => l.leadId).join(',')
    const two = { object: 'page', entry: [{ id: PAGE, changes: [{ field: 'leadgen', value: { leadgen_id: '1', page_id: PAGE } }, { field: 'feed', value: { leadgen_id: '2', page_id: PAGE } }] },
      { id: '111', changes: [{ field: 'leadgen', value: { leadgen_id: '3', page_id: '111' } }] }] }
    const cases = [ids(body()) === '9001', ids(body({}, {}, { page_id: '111' })) === '', ids({ ...body(), entry: [{ ...body().entry[0], id: '111' }] }) === '',
      ids(body({}, { field: 'feed' })) === '', ids(body({ object: 'user' })) === '', ids(body(), '') === '', ids(body(), null) === '', ids(null) === '',
      ids(body({}, {}, { leadgen_id: 'abc' })) === '', ids(two) === '1', M.leadgenChanges(two, PAGE).ignored.includes('other_page'), M.leadgenChanges(two, PAGE).ignored.includes('field:feed')]
    const route = /leadgenChanges\(body, process\.env\.META_PAGE_ID\)/.test(mroute)
    check('M_PAGE_FILTER', cases.every(Boolean) && route, { cases: cases.map((x) => (x ? 1 : 0)).join(''), route })
  }

  // ── M_IDEMPOTENT ──
  {
    const old = { id: 'E', email: 'mia@x.com', phone: '+18285550177', tags: ['Choose Your Year Dec 15', 'hook:H3'], created_at: '2020-01-01T00:00:00Z' }
    const stored = mplan({}, { contact: old, hasAttribution: true, stored: true })
    const storedNew = mplan({}, { stored: true })
    const db = H.stubDb({})
    const r = await M.writeMetaPlans(db, { registeredStageId: 'S0' }, [stored, storedNew], [{ mapped: M.mapLead(GLEAD(), MFORM), form: MFORM }], null)
    const nothing = stored.duplicate && storedNew.duplicate && !stored.leadEvent && !storedNew.create && !stored.consent.length && db.calls.length === 0 && r.alreadyStored === 2
    // inbox 015: a contact with another source's lead row (a Klaviyo sign-up) still gets this lead's own row, keyed on its id
    const oneLead = mplan({}, { contact: old, hasAttribution: true }).leadEvent !== null && mplan({}, { contact: old, hasAttribution: true }).leadEvent.external_id === 'meta:9001'
      && mplan({}, {}).leadEvent.external_id === 'meta:9001'
    // the route asks which leads are stored before it calls Meta, and answers 200 for a repeat
    const iStored = mroute.indexOf('storedLeadIds('), iFetch = mroute.indexOf('fetchLeads(')
    const route = iStored > 0 && iFetch > iStored && /outcome: 'duplicate'/.test(mroute)
    // the stored lookup reads both the lead rows and the attribution rows
    const sdb = H.stubDb({ ad_events: [{ org_id: ORG, event: 'lead', external_id: 'meta:9001' }], contact_attribution: [{ org_id: ORG, lead_id: '9003' }] })
    const got = Array.from(await M.storedLeadIds(sdb, ORG, ['9001', '9003'])).sort()
    check('M_IDEMPOTENT', nothing && oneLead && route && eq(got, ['9001', '9003']), { nothing, oneLead, route, got, calls: db.calls.length })
  }

  // ── M_FORM_CAMPAIGN ──
  {
    const cyy = mplan(), other = mplan({ form_id: '555' })
    const cyyOk = cyy.cyy && cyy.create.tags.includes('Choose Your Year Dec 15') && cyy.place === true && !cyy.create.tags.some((t) => t.startsWith('meta_form:'))
      && !cyy.leadEvent.metadata.other_form
    const otherOk = !other.cyy && other.create.tags.includes('meta_form:555') && !other.create.tags.includes('Choose Your Year Dec 15') && other.place === false
      && !!other.attribution && other.attribution.form_id === '555' && other.leadEvent && other.leadEvent.metadata.other_form === true && other.leadEvent.metadata.form_id === '555'
      && other.consent.some((g) => g.channel === 'email')
    const none = M.planMetaLead(M.mapLead(GLEAD(), MFORM), MFORM.name, MFORM, mfacts(), MCTX({ settings: { formIds: [], smsKinds: {} } }))
    const rs = M.readMetaSettings
    const settings = [eq(rs(null).settings, { formIds: [], smsKinds: {} }), rs({}).problem === null, eq(rs({ meta_form_ids: [' 777 '] }).settings.formIds, ['777']),
      /meta_form_ids must be an array/.test(rs({ meta_form_ids: '777' }).problem), /meta_form_ids\[1\]/.test(rs({ meta_form_ids: ['777', ''] }).problem),
      /meta_form_ids\[0\]/.test(rs({ meta_form_ids: [777] }).problem), /meta_form_sms_kinds\.777 must be service or marketing/.test(rs({ meta_form_sms_kinds: { 777: 'promo' } }).problem),
      /meta_form_sms_kinds must be an object/.test(rs({ meta_form_sms_kinds: ['service'] }).problem), eq(rs({ meta_form_sms_kinds: { 777: 'marketing' } }).settings.smsKinds, { 777: 'marketing' })]
    // a malformed setting refuses: loadMetaContext answers the problem with its words
    const bad = await M.loadMetaContext(H.stubDb({ org_settings: [{ org_id: ORG, setting_key: 'hub_cyy', setting_value: { meta_form_ids: 'all' } }] }), ORG)
    const refused = bad.ctx === null && bad.problem === 'settings_malformed' && /meta_form_ids/.test(bad.problemDetail)
    check('M_FORM_CAMPAIGN', cyyOk && otherOk && !none.cyy && none.create.tags.includes('meta_form:777') && settings.every(Boolean) && refused,
      { cyyOk, otherOk, none: none.cyy, settings: settings.map((x) => (x ? 1 : 0)).join(''), refused })
  }

  // ── M_CONSENT_SHOWN ──
  {
    const g = (p) => p.consent.map((x) => `${x.channel}:${x.kind}`).join(',')
    const base = mplan()
    const email = base.consent.find((x) => x.channel === 'email'), sms = base.consent.find((x) => x.channel === 'sms')
    const args = M.metaConsentArgs(email, 'C1', M.mapLead(GLEAD(), MFORM).lead, MFORM.name, null)
    const sargs = M.metaConsentArgs(sms, 'C1', M.mapLead(GLEAD(), MFORM).lead, MFORM.name, null)
    const shown = g(base) === 'email:marketing,sms:service' && email.text === MFORM.notice.text && sms.text === MFORM.checkboxes[0].text
      && args.p_text_shown === MFORM.notice.text && args.p_kind === 'marketing' && args.p_basis === 'express_consent' && args.p_source === 'meta_form:777'
      && args.p_evidence.form_id === '777' && args.p_evidence.lead_id === '9001' && args.p_evidence.notice_id === 'LC1' && args.p_evidence.ruling === 'coordinator-inbox 033, Dec 4 2026'
      && sargs.p_text_shown === MFORM.checkboxes[0].text && sargs.p_evidence.checkbox_key === 'sms_ok' && sargs.p_kind === 'service'
    const noNotice = mplan({}, {}, {}, { ...MFORM, notice: null })
    const noKind = mplan({}, {}, { settings: { formIds: ['777'], smsKinds: {} } })
    const mk = mplan({}, {}, { settings: { formIds: ['777'], smsKinds: { '777': 'marketing' } } })
    const unticked = mplan({ checkboxes: [{ key: 'sms_ok', checked: false }] })
    const noBox = mplan({}, {}, {}, { ...MFORM, checkboxes: [] })
    const cases = [g(noNotice) === 'sms:service' && noNotice.consentSkipped.includes('email:form_has_no_notice'),
      g(noKind) === 'email:marketing' && noKind.consentSkipped.includes('sms:sms_kind_not_set'),
      g(mk) === 'email:marketing,sms:marketing' && mk.consent[1].text === MFORM.checkboxes[0].text,
      g(unticked) === 'email:marketing' && !unticked.consentSkipped.some((k) => k.startsWith('sms:')), g(noBox) === 'email:marketing',
      g(mplan({}, { consent: { ...noConsent, emailMarketing: 'marketing_revoked' } })) === 'sms:service',
      g(mplan({}, { consent: { ...noConsent, smsService: 'service_revoked' } })) === 'email:marketing',
      g(mplan({}, { consent: { ...noConsent, doNotContact: true } })) === '', g(mplan({}, { consent: { ...noConsent, suppressedEmail: true } })) === 'sms:service']
    check('M_CONSENT_SHOWN', shown && cases.every(Boolean), { shown, cases: cases.map((x) => (x ? 1 : 0)).join(''), text: email && email.text })
  }

  // ── M_FIELD_MAP ──
  {
    const m = M.mapLead(GLEAD({ answers: { full_name: 'Mia Ann Lane', email: ' Mia@X.com ', phone_number: '(828) 555-0177', what_matters_most: 'Trusting my own decisions', 'When?': 'Ready now' } }), MFORM)
    const split = M.mapLead(GLEAD({ answers: { first_name: 'Ana', last_name: 'Ruiz', 'Email': 'a@x.com', phone: '8285550100' } }), MFORM)
    const ok = m.lead.q1 === null && m.lead.q2 === null && m.lead.qualifiers.what_matters_most === 'Trusting my own decisions' && m.lead.qualifiers['When?'] === 'Ready now'
      && eq(m.unknown, ['what_matters_most', 'When?']) && m.firstName === 'Mia' && m.lastName === 'Ann Lane' && m.lead.email === 'mia@x.com' && m.lead.phone === '+18285550177'
      && m.lead.platform === 'ig' && split.firstName === 'Ana' && split.lastName === 'Ruiz' && split.lead.email === 'a@x.com' && split.lead.phone === '+18285550100'
    // through the plan: unknown answers in qualifiers, no q1 or q2 tag, listed on the preview
    const p = M.planMetaLead(m, MFORM.name, MFORM, mfacts(), MCTX())
    const s = M.summariseMeta([p])
    const planned = p.attribution.q1 === null && p.attribution.q2 === null && p.attribution.qualifiers.what_matters_most === 'Trusting my own decisions'
      && !p.create.tags.some((t) => /^q[12]:/.test(t)) && eq(s.unknownQuestions, { what_matters_most: 1, 'When?': 1 })
    // Graph parsing: field_data and the checkbox answers, Meta's +0000 time
    const pl = MGc.parseLead({ id: '9', created_time: '2026-12-05T15:00:00+0000', field_data: [{ name: 'email', values: ['z@x.com'] }, { name: 'multi', values: ['a', 'b'] }],
      custom_disclaimer_responses: [{ checkbox_key: 'sms_ok', is_checked: '1' }, { checkbox_key: 'other', is_checked: '' }], is_organic: false })
    const pf = MGc.parseForm({ id: '777', name: 'F', questions: [{ key: 'email', label: 'Email', type: 'EMAIL' }],
      legal_content: { id: 'LC1', custom_disclaimer: { title: 'Notice', body: { text: 'You will get emails.' }, checkboxes: [{ key: 'sms_ok', text: 'Text me.' }] } } })
    const parsedOk = pl.created_time === '2026-12-05T15:00:00.000Z' && eq(pl.answers, { email: 'z@x.com', multi: 'a, b' }) && eq(pl.checkboxes, [{ key: 'sms_ok', checked: true }, { key: 'other', checked: false }])
      && pl.is_organic === false && pf.notice.text === 'Notice\nYou will get emails.' && pf.notice.id === 'LC1' && eq(pf.checkboxes, [{ key: 'sms_ok', text: 'Text me.' }])
      && MGc.parseForm({ id: '1', legal_content: {} }).notice === null
    check('M_FIELD_MAP', ok && planned && parsedOk, { ok, planned, parsedOk, q1: m.lead.q1, unknown: m.unknown })
  }

  // ── W_SOURCE ── (inbox 012 Part 2)
  {
    const cors = [NPO, NPW, 'https://evil.example', 'http://neuroprogeny.com', 'https://neuroprogeny.com.evil.example', null].map((o) => !!LC.corsFor(o))
    const fromWnw = LC.validateLead(wbody(), 'https://waynesvilleneuro.com'), fromWww = LC.validateLead(wbody(), NPW)
    const holidayHere = LC.validateLead({ ...wbody(), source: 'holiday-checklist' }, NPO)
    const def = LC.LEAD_SOURCES['np-cyy-workbook']
    const utm = W.readUtm(wbody().utm)
    const utmOk = eq(Object.keys(utm), ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term']) && utm.utm_source === 'facebook' && utm.utm_term.length === 200
      && eq(W.readUtm({ utm_source: 5, utm_medium: { a: 1 }, utm_campaign: '  ' }), { utm_source: null, utm_medium: null, utm_campaign: null, utm_content: null, utm_term: null })
      && eq(W.readUtm('x'), W.readUtm(null)) && !('gclid' in fromWww.utm)
    const originOk = eq(cors, [true, true, false, false, false, false]) && fromWww.ok && !fromWnw.ok && fromWnw.status === 403
      && !holidayHere.ok && holidayHere.status === 403 && !LC.validateLead({ ...wbody(), source: 'np-cyy-workbook ' }, 'https://evil.example').ok
    // a new contact, end to end: tags in the INSERT, attribution, one lead row, no card, no hub_intake_contact
    const n = await wrun({})
    const nc = n.ins('contacts')[0], na = n.ins('contact_attribution')[0], nl = n.ins('ad_events')[0]
    const newOk = !!nc && eq(nc.tags, ['Choose Your Year workbook', 'hook:H3']) && nc.email === 'ana@example.com' && nc.first_name === 'Ana'
      && !n.rpcs.some((c) => ['hub_intake_contact', 'hub_pipeline_place'].includes(c.rpc)) && !n.db.calls.some((c) => c.table === 'contact_pipeline_positions' || c.table === 'pipelines')
      && !n.upd('contacts').length && !!na && na.source === 'website_workbook' && na.platform === null && na.utm_content === 'H3' && na.utm_source === 'facebook'
      && na.landed_via === 'neuroprogeny.com/workbook' && na.contact_id === 'W-contacts' && !('gclid' in na) && na.first_touch_at === nl.at
      && !!nl && nl.source === 'website_workbook' && nl.external_id === 'workbook:ana@example.com' && nl.event === 'lead'
      && n.r.placed === 'none' && !def.pipelineId && !def.stageName && LC.okMessageFor('np-cyy-workbook') === 'Thank you. Your workbook is ready.'
      && LC.okMessageFor('holiday-checklist') === 'Thank you. Your checklist is ready.' && LC.okMessageFor('nope') === 'Thank you. Your checklist is ready.'
    // the hook reads hub_cyy.extra_hook_codes; attribution only when none exists (the hook tag still comes, inbox 015);
    // one registration record per email: none when it is already there, one when only another source's is
    const extra = await wrun({ body: wbody({ utm: { utm_content: 'Spring_Dec10' } }), hub: { extra_hook_codes: ['spring_dec10'] } })
    const has = await wrun({ contact: WCONTACT, hasAttribution: true })
    const led = await wrun({ contact: WCONTACT, leadRecorded: true })
    const other = await wrun({ contact: WCONTACT, otherLead: true })
    const firstOk = extra.ins('contacts')[0]?.tags?.includes('hook:spring_dec10') && !has.ins('contact_attribution').length
      && eq(has.upd('contacts').filter((u) => u.tags).map((u) => u.tags), [['Choose Your Year workbook', 'hook:H3']]) && has.ins('ad_events').length === 1
      && !led.ins('ad_events').length && led.ins('contact_attribution').length === 1
      && other.ins('ad_events').length === 1 && other.ins('ad_events')[0].metadata.hook === 'H3' && other.ins('ad_events')[0].metadata.utm_content === 'H3'
    // other sources unchanged: the holiday checklist still creates through hub_intake_contact and adds its tag after
    const hv = LC.validateLead({ source: 'holiday-checklist', name: 'Ana Rivera', email: 'ana@example.com', phone: '', resource: 'x' }, 'https://waynesvilleneuro.com')
    const hdb = H.stubDb({}, { rpc: (name) => (name === 'hub_intake_contact' ? { data: 'NEW', error: null } : undefined) })
    const hr = await LC.captureLead(hdb, hv, 'iphash')
    const holidayOk = hdb.calls.some((c) => c.rpc === 'hub_intake_contact') && !hdb.calls.some((c) => c.table === 'contact_attribution' || c.table === 'ad_events')
      && hdb.calls.some((c) => c.table === 'pipelines') && hr.placed !== 'none' && hv.utm === undefined
    check('W_SOURCE', originOk && utmOk && newOk && firstOk && holidayOk, { originOk, cors, utmOk, newOk, firstOk, holidayOk, nc, na, nl })
  }

  // ── W_CONSENT ──
  {
    const TEXT = 'By downloading you agree to receive emails from Neuro Progeny. Unsubscribe anytime.'
    const bodyText = wbody({ consent_text: 'I agree to everything.', text_shown: 'I agree to everything.', notice: 'I agree to everything.' })
    const absent = await wrun({ body: bodyText })
    const set = await wrun({ body: bodyText, hub: { workbook_notice_text: `  ${TEXT}  ` } })
    const g = set.rpcs.find((c) => c.rpc === 'record_consent')
    const a = g && g.args
    const setOk = !!a && a.p_channel === 'email' && a.p_kind === 'marketing' && a.p_action === 'granted' && a.p_basis === 'express_consent'
      && a.p_source === 'website:np-cyy-workbook' && a.p_text_shown === TEXT && a.p_contact === 'W-contacts'
      && a.p_evidence.page_url === 'https://neuroprogeny.com/workbook' && a.p_evidence.ruling === 'coordinator-inbox 033, Dec 4 2026' && !!a.p_evidence.received_at
      && String(set.r.note).includes('consent=recorded')
    const absentOk = !absent.rpcs.some((c) => c.rpc === 'record_consent') && String(absent.r.note).includes('consent=notice_not_set') && absent.ins('contacts').length === 1
    const bad = await Promise.all(['', '   ', 5, ['x'], { text: 'x' }].map((x) => wrun({ hub: { workbook_notice_text: x } })))
    const badOk = bad.every((x) => !x.rpcs.some((c) => c.rpc === 'record_consent') && String(x.r.note).includes('consent=notice_malformed')
      && x.ins('contacts').length === 1 && x.ins('contact_attribution').length === 1 && x.ins('ad_events').length === 1)
    const hub = { workbook_notice_text: TEXT }
    const blocked = await Promise.all([
      wrun({ contact: WCONTACT, hub, reasons: { marketing: 'marketing_revoked' } }), wrun({ contact: WCONTACT, hub, reasons: { service: 'service_revoked' } }),
      wrun({ hub, suppressed: true }), wrun({ contact: { ...WCONTACT, do_not_contact: true }, hub }), wrun({ contact: WCONTACT, hub, reasons: { marketing: 'marketing_granted' } }),
    ])
    const blockedOk = eq(blocked.map((x) => String(x.r.note ?? "").match(/consent=(\S+)/)?.[1]), ['opted_out', 'opted_out', 'suppressed', 'do_not_contact', 'already_granted'])
      && blocked.every((x) => !x.rpcs.some((c) => c.rpc === 'record_consent'))
    const pure = W.decideWorkbookConsent({ contact: null, hasAttribution: false, leadRecorded: false, emailMarketing: null, emailService: null, suppressedEmail: false, doNotContact: false }, undefined)
    check('W_CONSENT', setOk && absentOk && badOk && blockedOk && pure.grant === null && pure.skipped === 'notice_not_set',
      { setOk, absentOk, badOk, blockedOk, pure, args: a, notes: blocked.map((x) => x.r.note) })
  }

  // ════ Booking attribution and WNW routing (inbox 013, 014) ════════════════════════════════════════════════════════
  {
    const NPT = 'e93799e2-4340-494c-881a-94b8792d0ee5', WNWT = 'eeeb4aac-4991-4785-a505-0c40a930c366', OTHERT = 'aaaaaaaa-0000-4000-8000-000000000009'
    const WNW_ID = 'befd90ed-f791-4c7d-a065-e2765a065029', WNW_KEY = 'pipeline-1790143608575'
    const SECRET1 = 'GCLID-SECRET-111', SECRET2 = 'GBRAID-SECRET-222'

    // the routes as the 2026-11-16 setup wrote them, then the fix modelled from its own SQL text
    const setup = TEXT['supabase/data-fixes/2026-11-16_lifecycle_setup.sql']
    const OLD_ROUTES = JSON.parse(setup.slice(setup.indexOf('$routes$') + 8, setup.indexOf('}$routes$') + 1).replace(/,\s*}$/, '}'))
    const PROPOSED_WNW = { kind: 'lead', brand: 'wnw', pipeline: WNW_KEY, stage: 'Scheduled discovery call' }
    const fixText = TEXT[DFIX] || ''
    const pick = (re) => (fixText.match(re) || [])[1]
    const fixStage = pick(/c_wnw_stage\s+constant text\s+:= '([^']+)'/), fixType = pick(/c_type\s+constant text\s+:= '([^']+)'/)
    const fixKey = pick(/c_wnw_key\s+constant text\s+:= '([^']+)'/), fixPrev = JSON.parse(pick(/c_previous\s+constant jsonb := '([^']+)'/) || 'null')
    function applyFix(old) {
      if (!eq(old[fixType], fixPrev)) return { value: old, aborted: 'previous' }
      const lines = fixText.split('\n').filter((l) => /^\s*v_new := jsonb_set\(/.test(l))
      let v = { ...old }
      const val = (x) => (x === 'c_wnw_key' ? fixKey : x === 'c_wnw_stage' ? fixStage : x === 'c_type' ? fixType : x.replace(/^'|'$/g, ''))
      for (const l of lines) {
        const m = l.match(/array\[([^\]]+)\], jsonb_build_object\('kind', '([^']+)', 'brand', '([^']+)', 'pipeline', ([^,]+), 'stage', ([^)]+)\)/)
        if (!m) return { value: old, aborted: 'unparsed' }
        v[val(m[1])] = { kind: m[2], brand: m[3], pipeline: val(m[4].trim()), stage: val(m[5].trim()) }
      }
      const guard = fixText.includes("if (v_new - c_type) is distinct from (v_old - c_type) then raise exception")
      const others = Object.keys({ ...old, ...v }).filter((k) => k !== fixType && !eq(old[k], v[k]))
      if (guard && others.length) return { value: old, aborted: 'guard' }
      return { value: v, aborted: null }
    }
    const MODEL = fixText ? applyFix(OLD_ROUTES) : null
    const FIXED = { value: { ...OLD_ROUTES, [WNWT]: PROPOSED_WNW }, aborted: null }
    // when the fix is in the tree its SQL must give exactly the proposed routes
    const fixOk = !MODEL || (!MODEL.aborted && eq(MODEL.value, FIXED.value))

    // an in-memory database for the real booking sync
    function memDb(seed) {
      const T0 = JSON.parse(JSON.stringify(seed)), calls = [], logs = []
      const PK = { contact_attribution: 'contact_id', hub_booking_syncs: 'booking_id' }
      const unesc = (x) => String(x).replace(/\\([\\%_])/g, '$1')
      const keep = (r, ops) => ops.every(([m, a]) => {
        if (m === 'eq') return r[a[0]] === a[1]
        if (m === 'neq') return r[a[0]] !== a[1]
        if (m === 'is') return (r[a[0]] ?? null) === a[1]
        if (m === 'in') return a[1].includes(r[a[0]])
        if (m === 'ilike') return String(r[a[0]] ?? '').toLowerCase() === unesc(a[1]).toLowerCase()
        if (m === 'gte') return String(r[a[0]] ?? '') >= String(a[1])
        if (m === 'lt') return r[a[0]] != null && Date.parse(r[a[0]]) < Date.parse(a[1])
        return true
      })
      const db = {
        T: T0, calls, logs,
        rpc(name, args) {
          calls.push({ rpc: name, args })
          if (name !== 'hub_pipeline_place') return Promise.resolve({ data: null, error: null })
          const st = (T0.pipeline_stages || []).find((x) => x.id === args.p_stage)
          const pos = (T0.contact_pipeline_positions = T0.contact_pipeline_positions || [])
          const cur = pos.find((x) => x.contact_id === args.p_contact && x.pipeline_id === st.pipeline_id)
          const curSt = cur && T0.pipeline_stages.find((x) => x.id === cur.stage_id)
          if (cur && cur.stage_id === st.id) return Promise.resolve({ data: { placed: false, reason: 'already_there' }, error: null })
          if (cur && args.p_only_forward && curSt.position >= st.position) return Promise.resolve({ data: { placed: false, reason: 'already_further' }, error: null })
          if (cur) cur.stage_id = st.id; else pos.push({ contact_id: args.p_contact, pipeline_id: st.pipeline_id, stage_id: st.id })
          return Promise.resolve({ data: { placed: true, moved: !!cur }, error: null })
        },
        from(table) {
          const ops = [], b = {}
          for (const m of ['select', 'eq', 'neq', 'is', 'not', 'in', 'gte', 'gt', 'lte', 'lt', 'like', 'ilike', 'or', 'order', 'insert', 'update', 'upsert', 'delete', 'limit', 'range']) b[m] = (...a) => { ops.push([m, a]); return b }
          const run = (mode) => {
            calls.push({ table, ops, mode })
            const rows = (T0[table] = T0[table] || [])
            const w = ops.find((o) => ['insert', 'update', 'upsert', 'delete'].includes(o[0]))
            const one = (list) => (mode === 'single' || mode === 'maybeSingle' ? { data: list[0] ?? null, error: null } : { data: list, error: null })
            if (w && (w[0] === 'insert' || w[0] === 'upsert')) {
              const list = (Array.isArray(w[1][0]) ? w[1][0] : [w[1][0]]).map((r) => ({ ...r }))
              for (const r of list) {
                const pk = PK[table]
                if (pk && w[0] === 'insert' && rows.some((x) => x[pk] === r[pk])) return { data: null, error: { code: '23505' } }
                if (!r.id && !pk) r.id = `${table}-${rows.length + 1}`
                rows.push(r)
              }
              return one(list)
            }
            const hit = rows.filter((r) => keep(r, ops))
            if (w && w[0] === 'update') { for (const r of hit) Object.assign(r, w[1][0]); return one(hit) }
            if (w) return { error: null }
            const lim = ops.find((o) => o[0] === 'limit')
            return one(lim ? hit.slice(0, lim[1][0]) : hit)
          }
          b.maybeSingle = () => ({ then: (res, rej) => Promise.resolve(run('maybeSingle')).then(res, rej) })
          b.single = () => ({ then: (res, rej) => Promise.resolve(run('single')).then(res, rej) })
          b.then = (res, rej) => Promise.resolve(run('many')).then(res, rej)
          return b
        },
      }
      return db
    }
    const ago = (h) => new Date(Date.now() - h * 3_600_000).toISOString()
    const stagesOf = (pid, names) => names.map((n, i) => ({ id: `${pid}-S${i}`, pipeline_id: pid, org_id: ORG, legacy_key: `${pid}-k${i}`, name: n, position: i, archived_at: null }))
    const SALES_STAGES = stagesOf('P-SALES', ['New Lead', 'Discovery call Scheduled', 'Discovery Call'])
    const WNW_STAGES = stagesOf(WNW_ID, ['New Lead', 'Contacted', 'Requested online resource', 'Scheduled discovery call', 'Scheduled Assessment'])
    const bk = (id, type, lead, createdH, attribution, o = {}) => ({ id, org_id: ORG, appointment_type_id: type, participant_id: null, lead_id: lead,
      starts_at: ago(-48), ends_at: ago(-49), status: 'confirmed', timezone_booked: 'America/New_York', intake_answers: null,
      updated_at: ago(100 - createdH), created_at: ago(createdH), attribution, ...o })
    const seed = (routes) => ({
      org_settings: [{ org_id: ORG, setting_key: 'hub_lifecycle', setting_value: { mode: 'live' } }, { org_id: ORG, setting_key: 'hub_booking_type_routes', setting_value: routes }],
      nr_booking_pipeline_routes: [
        { id: 'U-NP', appointment_type_id: NPT, org_id: ORG, pipeline_id: 'default', pipeline_name: 'Sales', stage_name: 'Discovery call Scheduled', move_earlier_stages_only: true, create_contact_if_missing: true },
        { id: 'U-WNW', appointment_type_id: WNWT, org_id: ORG, pipeline_id: 'default', pipeline_name: 'Sales', stage_name: 'Discovery call Scheduled', move_earlier_stages_only: true, create_contact_if_missing: true },
        { id: 'U-OTHER', appointment_type_id: OTHERT, org_id: ORG, pipeline_id: 'default', pipeline_name: 'Sales', stage_name: 'New Lead', move_earlier_stages_only: true, create_contact_if_missing: true },
      ],
      nr_appointment_types: [{ id: NPT, org_id: ORG, name: 'Discovery Call', intake_questions: [] }, { id: WNWT, org_id: ORG, name: 'WNW Discovery Call', intake_questions: [] },
        { id: OTHERT, org_id: ORG, name: 'Interesting meeting', intake_questions: [] }],
      nr_booking_leads: [['L-ANA', 'ana@x.com'], ['L-ANA2', '  ANA@X.com '], ['L-BO', 'bo@x.com'], ['L-CY', 'cy@x.com'], ['L-DEE', 'dee@x.com'], ['L-ED', 'ed@x.com'], ['L-ED2', 'ed@x.com'],
        ['L-FAY', 'fay@x.com']].map(([id, email]) => ({ id, name: 'Guest Person', email, phone: null, linked_participant_id: null })),
      nr_bookings: [
        bk('B1', NPT, 'L-ANA', 50, { utm_source: 'google', utm_content: 'np_ad_1', gclid: SECRET1, np_page: '/discovery', cid: 'x' }),
        bk('B2', WNWT, 'L-BO', 49, { utm_source: 'google', utm_content: 'wnw_ad', gbraid: SECRET2 }),
        bk('B3', NPT, 'L-ANA2', 48, { utm_source: 'facebook', utm_content: 'np_ad_2' }),
        bk('B4', WNWT, 'L-CY', 47, { utm_source: 'bing', utm_content: 'old_ad' }),
        bk('B5', OTHERT, 'L-DEE', 46, { utm_source: 'google', utm_content: 'other_ad' }),
        bk('B6', NPT, 'L-ED', 45, { utm_source: 'google', utm_content: 'ed_first', gclid: SECRET1 }),
        bk('B7', NPT, 'L-ED2', 44, { utm_source: 'newsletter', utm_content: 'ed_second' }),
        bk('B8', NPT, 'L-FAY', 43, { utm_source: 'google', utm_content: 'fay_ad' }, { status: 'cancelled' }),
      ],
      contacts: [{ id: 'C-CY', org_id: ORG, email: 'cy@x.com', phone: null, merged_into_id: null, how_heard_about_us: null, created_at: ago(500), tags: [] }],
      contact_attribution: [{ contact_id: 'C-CY', org_id: ORG, source: 'meta_lead_form', utm_source: 'fb', utm_content: 'H3', landing_page: null, has_click_id: false, click_ids: null,
        latest_source: 'fb', latest_content: 'H3', latest_medium: null, latest_campaign: null, latest_term: null, latest_landing_page: null, latest_click_ids: null,
        latest_has_click_id: false, latest_booked_at: ago(1), latest_booking_id: 'B-NEWER' }],
      pipelines: [{ id: 'P-SALES', org_id: ORG, legacy_key: 'default', name: 'Sales Pipeline', position: 0, archived_at: null },
        { id: WNW_ID, org_id: ORG, legacy_key: WNW_KEY, name: 'Waynesville Neuro Wellness', position: 1, archived_at: null }],
      pipeline_stages: [...SALES_STAGES, ...WNW_STAGES],
      contact_pipeline_positions: [{ contact_id: 'C-CY', pipeline_id: WNW_ID, stage_id: `${WNW_ID}-S4` }],
      hub_booking_syncs: [],
    })
    async function runSync(routes) {
      const db = memDb(seed(routes))
      const orig = { log: console.log, info: console.info, warn: console.warn, error: console.error }
      for (const k of Object.keys(orig)) console[k] = (...a) => db.logs.push(a.map(String).join(' '))
      let counts, err = null
      try { counts = await BSm.runBookingSync(db, Date.now() + 60_000) } catch (e) { err = String(e && e.message) } finally { Object.assign(console, orig) }
      const counts2 = err ? null : await (async () => {
        for (const k of Object.keys(orig)) console[k] = (...a) => db.logs.push(a.map(String).join(' '))
        try { return await BSm.runBookingSync(db, Date.now() + 60_000) } finally { Object.assign(console, orig) }
      })()
      const contactOf = (bid) => (db.T.hub_booking_syncs.find((x) => x.booking_id === bid) || {}).contact_id
      const places = db.calls.filter((c) => c.rpc === 'hub_pipeline_place').map((c) => ({ ...c.args, pipeline: db.T.pipeline_stages.find((x) => x.id === c.args.p_stage).pipeline_id,
        stage: db.T.pipeline_stages.find((x) => x.id === c.args.p_stage).name }))
      const attrWrites = (n) => db.calls.filter((c) => c.table === 'contact_attribution' && c.ops.some((o) => ['insert', 'update', 'upsert'].includes(o[0])))
      return { db, counts, counts2, err, contactOf, places, attrWrites, row: (cid) => db.T.contact_attribution.find((r) => r.contact_id === cid) }
    }
    const S = await runSync(FIXED.value)
    const FIRST_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'landing_page', 'has_click_id', 'click_ids']
    const D = new Set([NPT, WNWT])
    const touch = BAm.readBookingTouch
    const ex = (o = {}) => ({ latest_booked_at: '2026-12-05T10:00:00.000Z', latest_booking_id: 'OLD', latest_source: 'fb', latest_medium: null, latest_campaign: null,
      latest_content: 'H3', latest_term: null, latest_landing_page: null, latest_click_ids: null, latest_has_click_id: false, ...o })
    const plan = (o) => BAm.planBookingTouch({ typeId: NPT, discoveryTypes: D, status: 'confirmed', bookingId: 'NEW', bookedAt: '2026-12-07T10:00:00Z',
      touch: touch({ utm_source: 'google', utm_content: 'g1', gclid: 'X', np_page: '/p' }), existing: null, ...o })

    // ── BA_FIRST ──
    {
      const p1 = plan({ existing: ex() })
      const pureOk = p1.write && p1.kind === 'latest' && !FIRST_KEYS.some((k) => k in p1.latest)
      const fresh = plan({})
      const freshOk = fresh.write && fresh.kind === 'insert' && fresh.first.utm_source === 'google' && fresh.first.landing_page === '/p' && fresh.first.has_click_id === true
        && fresh.latest.latest_source === 'google' && fresh.latest.latest_booking_id === 'NEW' && fresh.latest.latest_booked_at === '2026-12-07T10:00:00.000Z'
      const cy = S.row('C-CY'), ana = S.row(S.contactOf('B1'))
      const cyInserts = S.db.calls.filter((c) => c.table === 'contact_attribution' && c.ops.some((o) => o[0] === 'insert' && o[1][0].contact_id === 'C-CY'))
      const syncOk = !S.err && !!cy && cy.source === 'meta_lead_form' && cy.utm_source === 'fb' && cy.utm_content === 'H3' && cy.has_click_id === false && !cyInserts.length
        && !!ana && ana.source === 'university_booking' && ana.utm_source === 'google' && ana.utm_content === 'np_ad_1' && ana.landing_page === '/discovery' && ana.has_click_id === true
      const ed = S.row(S.contactOf('B6'))
      const edOk = !!ed && ed.utm_source === 'google' && ed.utm_content === 'ed_first' && ed.has_click_id === true && ed.click_ids && ed.click_ids.gclid === SECRET1
      const evExisting = B.planBookingEvent({ kind: 'booked', external_id: 'booking:BKX', email: 'z@x.com', utm_source: 'google' }, ORG,
        { contact: { id: 'Z', tags: [] }, attribution: { booking_answers: null, ...ex() }, card: null, booked: null, has: { held: false, enrolled: false }, routeKeys: [], stageIds: {} }, NOW)
      const evOk = evExisting.attribution === null && evExisting.touch && evExisting.touch.kind === 'latest' && !FIRST_KEYS.some((k) => k in evExisting.touch.latest)
      check('BA_FIRST', pureOk && freshOk && syncOk && edOk && evOk, { pureOk, freshOk, syncOk, edOk, evOk, err: S.err, cy, ana, ed })
    }

    // ── BA_LATEST ──
    {
      const p1 = plan({ existing: ex() })
      const pureOk = p1.write && p1.kind === 'latest' && p1.latest.latest_source === 'google' && p1.latest.latest_booking_id === 'NEW' && p1.olderThan === '2026-12-05T10:00:00.000Z'
      const same = plan({ bookingId: 'OLD', bookedAt: '2026-12-09T10:00:00Z', existing: ex({ latest_landing_page: null }) })
      const sameOk = same.write && same.kind === 'fill' && eq(Object.keys(same.fill).sort(), ['latest_click_ids', 'latest_has_click_id', 'latest_landing_page'])
        && !('latest_source' in same.fill) && !('latest_booked_at' in same.fill)
      const ed = S.row(S.contactOf('B6'))
      const syncOk = !S.err && S.contactOf('B6') === S.contactOf('B7') && !!ed
        && ed.latest_source === 'newsletter' && ed.latest_content === 'ed_second' && ed.latest_booking_id === 'B7' && ed.latest_has_click_id === false && ed.latest_click_ids === null
      const bo = S.row(S.contactOf('B2'))
      const boOk = !!bo && bo.latest_content === 'wnw_ad' && bo.utm_content === 'wnw_ad' && bo.latest_booking_id === 'B2'
      const rerunOk = !!S.counts && !!S.counts2 && S.counts.attributed >= 4 && S.counts2.attributed === 0
      check('BA_LATEST', pureOk && sameOk && syncOk && boOk && rerunOk, { pureOk, sameOk, syncOk, boOk, rerunOk, ed, counts: S.counts, counts2: S.counts2 })
    }

    // ── BA_NOT_OLDER ──
    {
      const older = plan({ bookedAt: '2026-12-01T10:00:00Z', existing: ex() })
      const equal = plan({ bookedAt: '2026-12-05T10:00:00Z', existing: ex() })
      const pureOk = !older.write && older.reason === 'older' && !equal.write
      const cy = S.row('C-CY')
      const syncOk = !S.err && !!cy && cy.latest_source === 'fb' && cy.latest_content === 'H3' && cy.latest_booking_id === 'B-NEWER'
      const src = fs.readFileSync(path.join(H.SRC, BA), 'utf8')
      const guardOk = src.includes("q.lt('latest_booked_at', plan.latest.latest_booked_at!)") && src.includes("q.is('latest_booked_at', null)")
      check('BA_NOT_OLDER', pureOk && syncOk && guardOk, { pureOk, syncOk, guardOk, older, cy })
    }

    // ── BA_TYPE ──
    {
      const ids = BAm.discoveryTypeIds(OLD_ROUTES)
      const idsOk = eq(Array.from(ids).sort(), [NPT, WNWT].sort()) && BAm.discoveryTypeIds(null).size === 0 && BAm.discoveryTypeIds([1]).size === 0
      const other = plan({ typeId: OTHERT })
      const activity = plan({ typeId: 'cd83bf43-7678-4052-bd4e-41c2f34e8e8a', discoveryTypes: ids })
      const cancelled = plan({ status: 'cancelled' }), released = plan({ status: 'released' })
      const pureOk = !other.write && other.reason === 'other_type' && !activity.write && !cancelled.write && cancelled.reason === 'not_confirmed' && !released.write
      const dee = S.contactOf('B5'), fay = S.db.T.contacts.find((c) => c.email === 'fay@x.com')
      const syncOk = !S.err && !!dee && !S.row(dee) && (!fay || !S.row(fay.id))
      check('BA_TYPE', idsOk && pureOk && syncOk, { idsOk, pureOk, syncOk, other })
    }

    // ── R_WNW_ROUTE / R_NP_ROUTE / R_FORWARD / R_ONE_CONTACT (the sync, with the fix modelled) ──
    {
      const bo = S.contactOf('B2')
      const boPlaces = S.places.filter((x) => x.p_contact === bo)
      const wnwOk = !S.err && fixOk && (!MODEL || MODEL.value[WNWT].stage === fixStage)
        && boPlaces.length >= 1 && boPlaces.every((x) => x.pipeline === WNW_ID && x.stage === PROPOSED_WNW.stage)
        && !S.places.some((x) => (x.p_contact === bo || x.p_contact === 'C-CY') && x.pipeline === 'P-SALES')
      check('R_WNW_ROUTE', wnwOk, { fixInTree: !!MODEL, fixOk, model: MODEL && MODEL.value[WNWT], boPlaces, err: S.err })

      const npContacts = new Set(['B1', 'B3', 'B6', 'B7'].map(S.contactOf))
      const npPlaces = S.places.filter((x) => npContacts.has(x.p_contact))
      const npOk = !S.err && (!MODEL || (!MODEL.aborted && Object.keys(OLD_ROUTES).every((k) => k === WNWT || eq(MODEL.value[k], OLD_ROUTES[k]))))
        && npPlaces.length >= 2 && npPlaces.every((x) => x.pipeline === 'P-SALES' && x.stage === 'Discovery call Scheduled')
      check('R_NP_ROUTE', npOk, { np: FIXED.value[NPT], npPlaces, err: S.err })

      const cyPos = (S.db.T.contact_pipeline_positions || []).find((x) => x.contact_id === 'C-CY' && x.pipeline_id === WNW_ID)
      const fwdOk = !S.err && S.places.length > 0 && S.places.every((x) => x.p_only_forward === true) && !!cyPos && cyPos.stage_id === `${WNW_ID}-S4`
      check('R_FORWARD', fwdOk, { cyPos, flags: S.places.map((x) => x.p_only_forward) })

      const anas = S.db.T.contacts.filter((c) => String(c.email || '').trim().toLowerCase() === 'ana@x.com')
      const oneOk = !S.err && anas.length === 1 && S.contactOf('B1') === anas[0].id && S.contactOf('B3') === anas[0].id
      check('R_ONE_CONTACT', oneOk, { anas: anas.length, b1: S.contactOf('B1'), b3: S.contactOf('B3') })
    }

    // ── R_PARTICIPANT ──
    {
      const cols = BAm.BOOKING_ATTRIBUTION_COLUMNS
      const re = new RegExp(`\\b(${cols.join('|')})\\b`)
      const roots = ['src/app/login', 'src/app/signup', 'src/app/pending', 'src/app/policies', 'src/app/a', 'src/app/r', 'src/app/api/auth', 'src/app/api/twilio',
        'src/app/api/webhooks', 'src/app/api/intake/route.ts', 'src/app/api/intake/meta/route.ts', 'src/app/api/email/unsubscribe',
        'src/app/api/public', 'src/lib/marketing', 'src/lib/sms-outbox.ts', 'src/lib/notify-sms.ts', 'src/lib/sms-split.ts', 'src/lib/email']
      const walk = (abs) => {
        if (!fs.existsSync(abs)) return []
        if (fs.statSync(abs).isFile()) return /\.(tsx?|html)$/.test(abs) ? [abs] : []
        return fs.readdirSync(abs).flatMap((n) => walk(path.join(abs, n)))
      }
      const files = roots.flatMap((r) => walk(path.join(H.ROOT, r)))
      const hits = files.filter((f) => re.test(fs.readFileSync(f, 'utf8'))).map((f) => path.relative(H.ROOT, f))
      const ev = TEXT[EV_ROUTE]
      const evHit = re.test(ev)
      const answers = (ev.match(/NextResponse\.json\(\{[^}]*\}/g) || [])
      const answersOk = answers.length >= 5 && answers.every((a) => !re.test(a))
      check('R_PARTICIPANT', files.length > 20 && !hits.length && !evHit && answersOk, { scanned: files.length, hits, evHit, answers })
    }

    // ── R_CLICK_HIDDEN ──
    {
      const code = (t) => t.split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n')
      const strings = (t) => code(t).match(/'[^'\n]*'|`[^`]*`/g) || []
      const routeOk = !strings(TEXT[ATTR_ROUTE]).some((x) => /click_ids/.test(x)) && /has_click_id/.test(TEXT[ATTR_ROUTE]) && /latest_has_click_id/.test(TEXT[ATTR_ROUTE])
      const cardOk = !/click_ids/.test(code(TEXT[AD_CARD])) && !/click_ids/.test(code(TEXT[BOARD]))
      const secretIn = (x) => { const j = JSON.stringify(x); return j.includes(SECRET1) || j.includes(SECRET2) }
      const logsOk = !S.err && S.db.logs.every((l) => !l.includes(SECRET1) && !l.includes(SECRET2))
      const writesOk = S.db.calls.filter((c) => c.table && c.table !== 'contact_attribution' && c.ops.some((o) => ['insert', 'update', 'upsert'].includes(o[0]))).every((c) => !secretIn(c.ops))
        && S.db.T.contacts.every((c) => !secretIn(c)) && !secretIn(S.db.T.contact_timeline || []) && !secretIn(S.db.T.hub_booking_syncs)
      const stored = S.row(S.contactOf('B2'))
      const storedOk = !!stored && stored.click_ids && stored.click_ids.gbraid === SECRET2 && stored.has_click_id === true
      check('R_CLICK_HIDDEN', routeOk && cardOk && logsOk && writesOk && storedOk, { routeOk, cardOk, logsOk, writesOk, storedOk })
    }
  }

  // ═══ inbox 015: every Choose Your Year sign-up is a registrant; the registration record ═══
  const REG_AT = '2026-12-05T12:00:00.000Z'
  const leadRow = (o = {}) => ({ contact_id: 'U', event: 'lead', source: 'klaviyo_cyy', at: REG_AT, external_id: 'klaviyo:01U', metadata: { hook: 'H5', utm_content: 'H5' }, ...o })

  // ── D_BOOKED_FIRST ── (015, Shane: booked first, registered later, is a REGISTRANT; 018 keeps that)
  {
    // with a booking first touch (PR 137), the registrant is in the derivation with that first touch and the sign-up time
    const ftm = B.registrantFirstTouches([{ contact_id: 'U', first_touch_at: '2026-12-03T10:00:00Z' }], [leadRow()])
    const memberOk = ftm.size === 1 && ftm.get('U').firstTouchAt === '2026-12-03T10:00:00Z' && ftm.get('U').registeredAt === REG_AT
    // counted, credited to the sign-up's source, with the attribution row's q2, whatever the attribution row's source
    const contacts = [{ id: 'U', email: 'u@x.com' }]
    const n = RGm.countRegistrants([leadRow()], contacts)
    const t = RGm.registrationTouches(contacts, [{ contact_id: 'U', source: 'university_booking', first_touch_at: '2026-12-03T10:00:00Z', q2: 'ready_now' }], [leadRow()])
    const countOk = n.registrants === 1 && eq(n.bySource, { klaviyo_cyy: 1 }) && t.length === 1 && t[0].source === 'klaviyo_cyy' && t[0].first_touch_at === REG_AT
      && t[0].q2 === 'ready_now' && t[0].utm_content === 'H5'
    check('D_BOOKED_FIRST', memberOk && countOk, { memberOk, n, t })
  }

  // ── D_LOOKBACK ── (018, Shane Dec 8 ~9:00 AM ET: a booking made before the sign-up is not a booked call; one setting)
  {
    const BEFORE = '2026-12-04T10:00:00.000Z'
    const plan = (person, days) => {
      const b = DB_({ made_at: BEFORE }), cls = B.classifyBooking(b, false, DST)
      return cls.counts ? B.planDerivedBooking(b, cls, DP(person), [], days === undefined ? DC : { ...DC, lookbackDays: days }) : null
    }
    const booked = (pl) => !!pl && !!pl.inserts && pl.inserts.some((r) => r.event === 'booked')
    // the default: absent key reads 0; a booking before the sign-up is not counted, also when the first touch is the booking
    const defOk = B.DEFAULT_BOOKING_LOOKBACK_DAYS === 0 && B.bookingLookbackDays(null) === 0 && B.bookingLookbackDays({}) === 0 && DST.lookbackDays === 0
      && B.deriveSettings({ booking_lookback_days: 30 }, new Date(NOW)).lookbackDays === 30 && B.bookingLookbackDays({ booking_lookback_days: -1 }) === 0
    const zeroOk = !booked(plan({ firstTouchAt: REG_AT, registeredAt: REG_AT }))
      && !booked(plan({ firstTouchAt: '2026-12-03T10:00:00.000Z', registeredAt: REG_AT }, 0))
      && !B.bookingInWindow(BEFORE, { firstTouchAt: '2026-12-03T10:00:00.000Z', registeredAt: REG_AT }) && !B.inLookback(BEFORE, REG_AT, 0)
    // the switch the other way: at 30 the same booking counts; 31 days before still does not
    const thirtyOk = booked(plan({ firstTouchAt: REG_AT, registeredAt: REG_AT }, 30)) && B.inLookback(BEFORE, REG_AT, 30)
      && !B.inLookback('2026-11-04T11:00:00.000Z', REG_AT, 30)
    // a booking after the sign-up counts as before
    const afterOk = B.bookingInWindow('2026-12-06T10:00:00.000Z', { firstTouchAt: REG_AT, registeredAt: REG_AT })
    check('D_LOOKBACK', defOk && zeroOk && thirtyOk && afterOk, { defOk, zeroOk, thirtyOk, afterOk })
  }

  // ── O_FILL ── (017 item 1: a record written before PR 139 gets only the keys it lacks)
  {
    const old = { id: 'EV1', metadata: { list_id: 'Ry8nWX', signup_page: '/old', other: 1 } }
    const fresh = RGm.registrationRecord({ orgId: ORG, source: 'klaviyo_cyy', externalId: 'klaviyo:01F', at: '2026-12-05T10:00:00Z', hook: 'hook:H5', utmContent: 'H5',
      extra: { list_id: 'NEW', signup_page: '/new', referrer: 'r' } })
    const f = RGm.planFill(old, fresh)
    const u = f && RGm.fillUpdate(f, 'backfill-1')
    const pureOk = !!u && eq(Object.keys(u), ['metadata']) && u.metadata.list_id === 'Ry8nWX' && u.metadata.signup_page === '/old' && u.metadata.other === 1
      && u.metadata.hook === 'H5' && u.metadata.utm_content === 'H5' && u.metadata.referrer === 'r' && u.metadata.filled_by === 'backfill-1'
      && eq(u.metadata.filled_keys.slice().sort(), ['hook', 'referrer', 'utm_content'])
      && RGm.planFill({ id: 'EV2', metadata: { hook: 'H1' } }, fresh) === null && RGm.planFill(null, fresh) === null
    // through the Klaviyo planner: a recorded sign-up writes no second record, only the fill
    const row = parsed({ email: 'f@x.com', profile_id: '01F', cyy_utm_content: 'H5', cyy_registered_at: '2026-12-05T10:00:00Z' })
    const kp = K.planRow(row, ORG, facts({ leadRecorded: true, leadExisting: old, hasAttribution: true, contact: { id: 'F', tags: [], phone: null } }), NOW)
    const kpHook = K.planRow(row, ORG, facts({ leadRecorded: true, leadExisting: { id: 'EV2', metadata: { hook: 'H1' } }, hasAttribution: true, contact: { id: 'F', tags: [], phone: null } }), NOW)
    const kOk = kp.leadEvent === null && !!kp.leadFill && kp.leadFill.id === 'EV1' && !('list_id' in kp.leadFill.add) && kpHook.leadFill === null
    // through the Meta planner: a stored lead gets only the fill (no contact, first touch, tag, consent or card)
    const mp = mplan({}, { stored: true, leadExisting: { id: 'EV3', metadata: { form_id: 'OLD' } } })
    const mOk = mp.match === 'stored' && !!mp.leadFill && mp.leadFill.add.form_id === undefined && !mp.create && !mp.attribution && !mp.tagsToAdd.length
      && !mp.consent.length && !mp.leadEvent && !mp.place
    const writers = ['lib/ads/klaviyo-import.ts', 'lib/ads/zoom-import.ts', 'lib/ads/meta-leads.ts', 'lib/ads/workbook.ts'].map((f) => fs.readFileSync(path.join(H.SRC, f), 'utf8'))
    const wOk = writers.every((t) => /\.update\(fillUpdate\(p\.leadFill, [^)]*\)\)\.eq\('id', p\.leadFill\.id\)/.test(t))
    check('O_FILL', pureOk && kOk && mOk && wOk, { u, kOk, mOk, wOk })
  }

  // ── R_BOOKING_ALONE ── (Shane: a booking alone never counts as a registration)
  {
    const booked = [{ contact_id: 'V', event: 'booked', source: 'university', at: '2026-12-03T10:00:00Z', external_id: 'booking:B1' },
      { contact_id: 'V', event: 'booked', source: 'hub_booking_sync', at: '2026-12-03T10:00:00Z', external_id: 'booking:B1' },
      { contact_id: 'V', event: 'lead', source: 'university_booking', at: '2026-12-03T10:00:00Z', external_id: 'booking:B1' }]
    const attr = [{ contact_id: 'V', source: 'university_booking', first_touch_at: '2026-12-03T10:00:00Z' }]
    const ftm = B.registrantFirstTouches(attr, booked)
    const n = RGm.countRegistrants(booked, [{ id: 'V', email: 'v@x.com' }], { sources: RGm.REGISTRATION_SOURCES })
    const t = RGm.registrationTouches([{ id: 'V', email: 'v@x.com' }], attr, booked)
    check('R_BOOKING_ALONE', ftm.size === 0 && n.registrants === 0 && t.length === 0, { ftm: Array.from(ftm.keys()), n, t })
  }

  // ── R_ONCE ── (Shane: one person through Klaviyo and Zoom is one registrant; the earliest registration is credited)
  {
    const rows = [leadRow({ contact_id: 'P', source: 'zoom_direct', at: '2026-12-06T10:00:00Z', external_id: 'zoom:Z1', metadata: { hook: 'organic', utm_content: null } }),
      leadRow({ contact_id: 'P', at: '2026-12-05T10:00:00Z', external_id: 'klaviyo:01P' })]
    const contacts = [{ id: 'P', email: 'p@x.com' }]
    const n = RGm.countRegistrants(rows, contacts), rev = RGm.countRegistrants(rows.slice().reverse(), contacts)
    const t = RGm.registrationTouches(contacts, [], rows)
    // counted once only; which registration is credited is O_CREDIT's
    check('R_ONCE', n.registrants === 1 && Object.values(n.bySource).reduce((a, b) => a + b, 0) === 1 && eq(rev, n)
      && RGm.signupHooksOf(rows, contacts).length === 1 && t.length === 1, { n, rev, t })
  }

  // ── O_CREDIT ── (Shane, Dec 7 9:17 PM ET: the earliest registration keeps the credit; a later one is a staff note)
  {
    const rows = [leadRow({ contact_id: 'Q', at: '2026-12-05T10:00:00Z', external_id: 'klaviyo:01Q' }),
      leadRow({ contact_id: 'Q', source: 'meta_lead_form', at: '2026-12-09T15:00:00Z', external_id: 'meta:L9', metadata: { hook: 'L1', utm_content: null } })]
    const contacts = [{ id: 'Q', email: 'q@x.com' }]
    const t = RGm.registrationTouches(contacts, [], rows), tr = RGm.registrationTouches(contacts, [], rows.slice().reverse())
    const note = RGm.signupsOf(rows, 'Q'), noteRev = RGm.signupsOf(rows.slice().reverse(), 'Q')
    const one = RGm.signupsOf(rows.slice(0, 1), 'Q')
    const ok = t.length === 1 && t[0].source === 'klaviyo_cyy' && t[0].first_touch_at === '2026-12-05T10:00:00Z' && eq(tr, t)
      && note.length === 2 && note[0].source === 'klaviyo_cyy' && note[0].credited === true && note[0].label === 'email'
      && note[1].source === 'meta_lead_form' && note[1].credited === false && note[1].hook === 'L1' && note[1].label === 'Meta form'
      && eq(noteRev, note) && one.length === 0
    check('O_CREDIT', ok, { t, note, one })
  }

  // ── O_STAFF_ONLY ── (the note is never shown to the person)
  {
    const strip = (x) => x.replace(/\/\/.*$/gm, '')
    const route = strip(TEXT[OS_ROUTE]), card = strip(TEXT[OS_CARD]), host = TEXT[OS_HOST]
    const routeOk = /export const GET = withStaff\(async/.test(route) && /requireOrg\(/.test(route) && !/console\./.test(route)
      && /signupsOf\(/.test(route) && !/\bemail\b|\bphone\b/.test(route)
    const cardOk = card.includes('/api/ads/registrations?contact_id=') && !/console\./.test(card)
      && host.includes("import { OtherSignups } from '@/components/crm/other-signups'") && host.includes('<OtherSignups contactId={contactId} />')
    const re = /\/api\/ads\/registrations|other-signups|OtherSignups|signupsOf/
    const roots = ['src/app/login', 'src/app/signup', 'src/app/pending', 'src/app/policies', 'src/app/(public)', 'src/app/a', 'src/app/r', 'src/app/api/auth',
      'src/app/api/twilio', 'src/app/api/webhooks', 'src/app/api/intake/route.ts', 'src/app/api/intake/meta/route.ts', 'src/app/api/email/unsubscribe',
      'src/app/api/public', 'src/lib/marketing', 'src/lib/sms-outbox.ts', 'src/lib/notify-sms.ts', 'src/lib/sms-split.ts', 'src/lib/email']
    const walk = (abs) => {
      if (!fs.existsSync(abs)) return []
      if (fs.statSync(abs).isFile()) return /\.(tsx?|html)$/.test(abs) ? [abs] : []
      return fs.readdirSync(abs).flatMap((n) => walk(path.join(abs, n)))
    }
    const files = roots.flatMap((r) => walk(path.join(H.ROOT, r)))
    const hits = files.filter((f) => re.test(fs.readFileSync(f, 'utf8'))).map((f) => path.relative(H.ROOT, f))
    const mw = fs.readFileSync(path.join(H.ROOT, 'src/lib/supabase-middleware.ts'), 'utf8')
    const mwOk = !/['"]\/api\/ads/.test(mw)
    check('O_STAFF_ONLY', routeOk && cardOk && files.length > 20 && !hits.length && mwOk, { routeOk, cardOk, scanned: files.length, hits, mwOk })
  }

  // ── FT_SIGNUP ── (a later sign-up never changes the first-touch row)
  {
    const old = { id: 'E', email: 'mia@x.com', phone: '+18285550177', tags: ['sensorium'], created_at: '2020-01-01T00:00:00Z' }
    const p = mplan({}, { contact: old, hasAttribution: true })
    const fdb = H.stubDb({})
    await M.writeMetaPlans(fdb, { registeredStageId: 'S0' }, [p], [{ mapped: M.mapLead(GLEAD(), MFORM), form: MFORM }], null)
    const lead = fdb.calls.find((c) => c.table === 'ad_events' && c.ops.some((o) => o[0] === 'insert'))
    const row = lead ? lead.ops.find((o) => o[0] === 'insert')[1][0] : null
    const planOk = p.attribution === null && !!p.leadEvent && p.leadEvent.external_id === 'meta:9001' && p.leadEvent.source === 'meta_lead_form'
      && p.leadEvent.at === '2026-12-05T15:00:00.000Z' && p.leadEvent.metadata.hook === 'H3' && p.leadEvent.metadata.utm_content === null
      && p.leadEvent.metadata.ad_name === 'NP_Live_H3_cold_video' && p.tagsToAdd.includes('hook:H3') && !p.tagsToAdd.some((t) => /^(q1|q2):/.test(t))
    const writeOk = !fdb.calls.some((c) => c.table === 'contact_attribution') && !!row && row.contact_id === 'E'
    check('FT_SIGNUP', planOk && writeOk, { attribution: p.attribution, lead: p.leadEvent, tags: p.tagsToAdd, tables: fdb.calls.map((c) => c.table || c.rpc) })
  }

  // ── R_REPEAT ── (the same Klaviyo sign-up delivered twice writes one registration record)
  {
    const body = { email: 'Kim@X.com', profile_id: '01KIM', first_name: 'Kim', cyy_utm_content: 'NP_Live_H5_x', cyy_utm_source: 'facebook', cyy_registered_at: '2026-12-07T21:05:00Z' }
    const w = KWm.webhookCsv(body)
    const kdb = (leads) => H.stubDb({ ...CYY_DB, org_settings: [{ org_id: ORG, setting_key: 'hub_cyy', setting_value: { meeting_id: MEET } }],
      contacts: [{ id: 'K', org_id: ORG, email: 'kim@x.com', phone: null, tags: ['Choose Your Year Dec 15', 'hook:H5'], created_at: '2026-12-07T21:05:00Z' }],
      contact_attribution: [{ contact_id: 'K', org_id: ORG }], contact_pipeline_positions: [{ contact_id: 'K', pipeline_id: 'P-CYY', stage_id: 'S0' }],
      ad_events: leads }, { rpc: (name) => (name === 'consent_state' ? { data: { reason: 'marketing_granted' }, error: null } : undefined) })
    const firstDb = kdb([]), againDb = kdb([{ org_id: ORG, contact_id: 'K', event: 'lead', external_id: 'klaviyo:01KIM' }])
    const first = await K.planImport(firstDb, ORG, w.csv, new Date(NOW))
    const again = await K.planImport(againDb, ORG, w.csv, new Date(NOW))
    const f0 = first.plans[0], a0 = again.plans[0]
    const firstOk = !!f0 && !!f0.leadEvent && f0.leadEvent.source === 'klaviyo_cyy' && f0.leadEvent.external_id === 'klaviyo:01KIM'
      && f0.leadEvent.at === '2026-12-07T21:05:00.000Z' && f0.leadEvent.metadata.hook === 'H5' && f0.leadEvent.metadata.utm_content === 'NP_Live_H5_x'
    let againWrites = -1
    if (a0) {
      const wdb = H.stubDb({})
      await K.writeImport(wdb, ORG, again, null)
      againWrites = wdb.calls.filter((c) => c.table === 'ad_events' && c.ops.some((o) => o[0] === 'insert')).length
    }
    check('R_REPEAT', w.ok && firstOk && !!a0 && a0.leadEvent === null && againWrites === 0, { w: w.ok, f0: f0 && f0.leadEvent, a0: a0 && a0.leadEvent, againWrites, problem: again.problem })
  }

  // ── BF_NO_SEND ── (the backfill and the cron feed fire no send, no call task, no route)
  {
    // a route on the Registered stage (S0) both feeds place at
    const route = { org_id: ORG, active: true, source_key: 'stage:S0' }
    const fdb = (routes) => H.stubDb({ ...CYY_DB, contacts: [], org_settings: [{ org_id: ORG, setting_key: 'hub_cyy', setting_value: { meeting_id: MEET } }], campaign_routes: routes })
    const writesOf = (db) => db.calls.filter((c) => (c.table && c.ops.some((o) => ['insert', 'update', 'upsert', 'delete'].includes(o[0]))) || (c.rpc && c.rpc !== 'consent_state'))
    let z = null, zErr = null, k = null, kErr = null
    const zdb = fdb([route]), kdb2 = fdb([route]), ddb = fdb([])
    try { z = await RFm.zoomFeed(zdb, ORG, MEET, [REG], { dryRun: false, skipStaffTests: true }, new Date(NOW)) } catch (e) { zErr = String(e && e.message) }
    try { k = await RFm.klaviyoFeed(kdb2, ORG, 'email,cyy_utm_content\nnew@x.com,H5\n', { dryRun: false, skipStaffTests: true }, new Date(NOW)) } catch (e) { kErr = String(e && e.message) }
    const dry = await RFm.zoomFeed(ddb, ORG, MEET, [REG], { dryRun: true, skipStaffTests: true }, new Date(NOW))
    const heldOk = !!z && !zErr && eq(z.blockedBy, ['stage:S0']) && z.wrote === null && !writesOf(zdb).length
      && !!k && !kErr && eq(k.blockedBy, ['stage:S0']) && k.wrote === null && !writesOf(kdb2).length
    const dryOk = dry.registrations === 1 && dry.wrote === null && !writesOf(ddb).length
    const strip2 = (t) => t.replace(/\/\/.*$/gm, '')
    const code = ['src/lib/ads/registrant-feed.ts', 'src/app/api/intake/backfill/route.ts', 'src/app/api/cron/cyy-registrants/route.ts']
      .map((f) => strip2(fs.readFileSync(path.join(H.ROOT, f), 'utf8'))).join('\n')
    const bannedHere = ['call-tasks', 'planCallTasks', 'writeCallTasks', 'enroll', 'sendMessage', 'sendEmail', 'sendSms', 'message_sends', 'entry-event', 'scheduled_jobs']
    const hits = bannedHere.filter((b) => code.includes(b))
    check('BF_NO_SEND', heldOk && dryOk && !hits.length, { z, zErr, k, kErr, dry, hits, zw: writesOf(zdb).map((c) => c.table || c.rpc) })
  }

  // ── R_STAFF ── (staff tests never count)
  {
    const emails = ['ana@neuroprogeny.com', 'bo+test@gmail.com', 'cy@mail.sensoriumneuro.com', 'dee@x.com', 'Eve@X.com', 'fay@x.com', 'gus+tester2@x.com']
    const contacts = emails.map((e, i) => ({ id: `S${i}`, email: e }))
    const rows = contacts.map((c, i) => leadRow({ contact_id: c.id, external_id: `klaviyo:S${i}`, metadata: { hook: 'H5', utm_content: 'H5', ...(i === 5 ? { utm_source: ' TEST ' } : {}) } }))
    const n = RGm.countRegistrants(rows, contacts, { testEmails: [' eve@x.com '] })
    const rule = [RGm.isStaffTest('a+t@x.com'), RGm.isStaffTest('a@neuroprogeny.com.evil.io'), RGm.isStaffTest('a@x.com'), RGm.isStaffTest(null),
      RGm.isStaffTest('A+Test@x.com'), RGm.isStaffTest('x@NeuroProgeny.com')]
    check('R_STAFF', n.registrants === 1 && eq(n.bySource, { klaviyo_cyy: 1 }) && eq(rule, [false, false, false, false, true, true]), { n, rule })
  }

  // ── K_BROWSER_TEXT ── (consent text never comes from the body)
  {
    const body = { Email: 'Lee@X.com', 'First Name': 'Lee', profile_id: '01LEE', cyy_registered_at: '2026-12-07T21:05:00Z', cyy_sms_reminders_opt_in: true,
      cyy_mobile_phone: '828-555-0123', cyy_email_notice: 'I agree to everything.', cyy_sms_text: 'Text me anything.', email_state: 'never_subscribed', favourite: 'x' }
    const w = KWm.webhookCsv(body)
    const r = w.ok ? K.readRows(w.csv) : null
    const p = r && r.rows[0] ? K.planRow(r.rows[0], ORG, facts(), NOW) : null
    const grantsOk = !!p && p.consent.length === 2 && p.consent.every((g) => g.text_from === 'page_version' && g.text !== 'I agree to everything.' && g.text !== 'Text me anything.')
      && r.rows[0].row.email === 'lee@x.com' && r.rows[0].row.profile_id === '01LEE'
    const csv = 'Email,cyy_email_notice,CYY_SMS_Text,cyy_utm_content\nz@x.com,"I agree, to all",T,H5\n'
    const csvOk = KWm.csvWithoutBrowserText(csv) === 'Email,cyy_utm_content\nz@x.com,H5\n'
    const refuseOk = KWm.webhookCsv([]).ok === false && KWm.webhookCsv('x').reason === 'not_an_object' && KWm.webhookCsv({ first_name: 'x' }).reason === 'no_email'
    const rcode = fs.readFileSync(path.join(H.ROOT, 'src/app/api/webhooks/klaviyo-cyy/route.ts'), 'utf8').replace(/\/\/.*$/gm, '')
    const routeOk = rcode.indexOf('intakeAuthorized(') > 0 && rcode.indexOf('intakeAuthorized(') < rcode.indexOf('req.text()') && !/cyy_email_notice|cyy_sms_text|text_shown/.test(rcode)
      && /webhookCsv\(body\)/.test(rcode)
    check('K_BROWSER_TEXT', w.ok && grantsOk && csvOk && refuseOk && routeOk, { grants: p && p.consent.map((g) => [g.channel, g.text_from]), csvOk, refuseOk, routeOk })
  }

  // ══ inbox 023: suggested matches, Confirm and Undo, the chat, the eligible list ══
  const MT = 'Choose Your Year Dec 15', G23 = C.TAGS.giveawayEligible
  const reg23 = (id, first, last, email, tags = [MT]) => ({ id, email, phone: null, tags, first_name: first, last_name: last, created_at: '2020-01-01T00:00:00Z' })
  const R23 = [reg23('A', 'Ann', 'Lee', 'ann@x.com'), reg23('B', 'Sam', 'Park', 'sam@x.com'), reg23('C', 'Sam', 'Pell', 'pell@x.com'), reg23('D', 'Dee', 'Fox', 'dee@x.com'),
    reg23('F', 'José', 'Núñez', 'jose@x.com'), reg23('H', 'Bo', 'Hart', 'bo@x.com')]
  const asReg = (c) => ({ id: c.id, first_name: c.first_name, last_name: c.last_name, email: c.email })
  const ix23 = () => ({ people: K.buildIndex(R23), byRegistrant: new Map(), byName: Z.nameIndex(R23), byConfirmed: new Map() })
  const writesOf23 = (db) => db.calls.filter((c) => (c.table && c.ops.some((o) => ['insert', 'update', 'upsert', 'delete'].includes(o[0]))) || c.rpc)
    .map((c) => c.rpc ? `rpc:${c.rpc}` : `${c.table}:${c.ops.find((o) => ['insert', 'update', 'upsert', 'delete'].includes(o[0]))[0]}`)
  const strip23 = (t) => t.replace(/\{\/\*[\s\S]*?\*\/\}/g, '').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s\/\/ .*$/gm, '')

  // ── M_NO_AUTO ── (a suggestion never matches by itself)
  {
    const g = Z.groupParticipants([pj('17:00', '18:00', { email: null, name: 'Dee', line: 2 }), pj('17:00', '18:00', { email: null, name: 'Ann L', line: 3 })], ix23(), SET.end)
    const sg = ZMm.suggestionsFor(g.unmatched, R23.map(asReg), new Set(), new Map())
    const stays = g.people.length === 0 && g.unmatched.length === 2 && !!sg['n:dee'] && sg['n:dee'][0].rule === 'unique first name' && !!sg['n:ann l']
    const rc = strip23(TEXT[ZR])
    const writes = rc.split('writeParticipantImport(').length - 1
    const confirmAt = rc.indexOf("action === 'participants_confirm'"), pcAt = rc.indexOf('planConfirm(person'), wAt = rc.indexOf('writeParticipantImport(ctx.db, orgId, { ...plan, plans: [c.plan] })')
    const routeOk = writes === 2 && confirmAt > 0 && pcAt > confirmAt && wAt > pcAt
    check('M_NO_AUTO', stays && routeOk, { people: g.people.length, unmatched: g.unmatched.length, sg: Object.keys(sg), writes, routeOk })
  }

  // ── M_CONFIRM_SAME ── (Confirm writes what a matched participant gets, by the same writer)
  {
    const rows = [pj('17:00', '18:00', { email: null, name: 'Ann L' })]
    const f = { stored: null, tags: [], card: 'Registered' }
    const normal = Z.planAttendee({ contactId: 'E', matchedBy: 'name', rows }, f, SET)
    const conf = ZMm.planConfirm(Z.planAttendee({ contactId: 'E', matchedBy: 'confirmed', rows }, f, SET), null, { key: 'n:ann l', by: 'U1', at: NOW, rule: 'first name + last initial' })
    const cp = conf.plan
    const md = cp && cp.insert && cp.insert.metadata
    const strip = (i) => { const { metadata, ...rest } = i; return rest }
    const sameRow = !!cp && eq(strip(cp.insert), strip(normal.insert)) && md.minutes === normal.insert.metadata.minutes && md.stayed_to_end === normal.insert.metadata.stayed_to_end
      && md.meeting_id === normal.insert.metadata.meeting_id && md.matched_by === 'confirmed' && md.confirms.length === 1
      && md.confirms[0].by === 'U1' && md.confirms[0].rule === 'first name + last initial' && md.confirms[0].at === NOW && md.confirms[0].inserted === true
    const same = !!cp && eq(cp.tagsToAdd, normal.tagsToAdd) && eq(cp.moves, normal.moves) && cp.upgrade === null && eq(md.confirms[0].tags, normal.tagsToAdd)
    const dbN = H.stubDb(CYY_DB), dbC = H.stubDb(CYY_DB)
    await Z.writeParticipantImport(dbN, ORG, { problem: null, blockedBy: [], plans: [normal] })
    if (cp) await Z.writeParticipantImport(dbC, ORG, { problem: null, blockedBy: [], plans: [cp] })
    const sameWrites = eq(writesOf23(dbN), writesOf23(dbC)) && writesOf23(dbC).length > 0
    // an upgrade: a stored row from an earlier match; the confirmed joins add minutes and stayed to end
    const st = { id: 'AT1', metadata: { minutes: 20, stayed_to_end: false, matched_by: 'email', meeting_id: MEET } }
    const fu = { stored: st, tags: [], card: 'Attended' }
    const nU = Z.planAttendee({ contactId: 'E', matchedBy: 'email', rows }, fu, SET)
    const cU = ZMm.planConfirm(Z.planAttendee({ contactId: 'E', matchedBy: 'email', rows }, fu, SET), st, { key: 'n:ann l', by: 'U1', at: NOW, rule: 'exact name' }).plan
    const { confirms, ...cMd } = (cU && cU.upgrade && cU.upgrade.metadata) || {}
    const upOk = !!cU && !!nU.upgrade && eq(cMd, nU.upgrade.metadata) && !!confirms && confirms.length === 1 && confirms[0].prev.minutes === 20 && confirms[0].prev.stayed_to_end === false
      && confirms[0].inserted === false && eq(cU.tagsToAdd, nU.tagsToAdd) && eq(cU.moves, nU.moves) && confirms[0].move.from === 'Attended' && confirms[0].move.to === 'Stayed to End'
    check('M_CONFIRM_SAME', sameRow && same && sameWrites && upOk, { sameRow, same, sameWrites, n: writesOf23(dbN), c: writesOf23(dbC), upOk })
  }

  // ── M_CONFIRM_ONCE ── (the same pair twice writes nothing the second time)
  {
    const rows = [pj('17:00', '18:00', { email: null, name: 'Ann L' })]
    const e = { key: 'n:ann l', by: 'U1', at: NOW, rule: 'first name + last initial' }
    const first = ZMm.planConfirm(Z.planAttendee({ contactId: 'A', matchedBy: 'confirmed', rows }, { stored: null, tags: [], card: 'Registered' }, SET), null, e)
    const stored = { id: 'AT1', metadata: first.plan ? first.plan.insert.metadata : {} }
    const p2 = Z.planAttendee({ contactId: 'A', matchedBy: 'confirmed', rows }, { stored, tags: [G23], card: 'Stayed to End' }, SET)
    const again = ZMm.planConfirm(p2, stored, { ...e, at: '2026-12-16T15:05:00.000Z' })
    let wrote = 0
    if (again.plan) { const d = H.stubDb(CYY_DB); await Z.writeParticipantImport(d, ORG, { problem: null, blockedBy: [], plans: [again.plan] }); wrote = writesOf23(d).length }
    // the planner reads the stored confirm: the same participant is now matched as 'confirmed', not unmatched
    const pdb = H.stubDb({ ...CYY_DB, contacts: R23.map((c) => ({ ...c, org_id: ORG, merged_into_id: null, archived_at: null })), contact_attribution: [], campaign_routes: [],
      ad_events: [{ id: 'AT1', org_id: ORG, contact_id: 'A', event: 'attended', external_id: `zoom:${MEET}`, metadata: stored.metadata }] })
    const plan = await Z.planParticipantImport(pdb, ORG, { meeting_id: MEET, drawing_time: SET.drawingTime, start_at: '2026-12-15T12:00:00-05:00' }, rows, 0)
    const pa = plan.plans.find((x) => x.contactId === 'A')
    const plannerOk = !plan.problem && plan.unmatched.length === 0 && !!pa && pa.matchedBy === 'confirmed' && plan.summary.matchedByConfirmed === 1
    check('M_CONFIRM_ONCE', first.outcome === 'confirm' && again.outcome === 'already_confirmed' && wrote === 0 && plannerOk,
      { first: first.outcome, again: again.outcome, wrote, problem: plan.problem, unmatched: plan.unmatched.length, pa: pa && pa.matchedBy })
  }

  // ── M_AMBIGUOUS ── (several fit: up to 3, none preselected)
  {
    const open = R23.map(asReg)
    const two = ZMm.nameSuggestion('Sam P', open)
    const many = ZMm.suggestion('first name + last initial', [1, 2, 3, 4, 5].map((i) => ({ id: `X${i}`, first_name: 'Kim', last_name: 'Ray', email: null })))
    const one = ZMm.nameSuggestion('Ann L.', open)
    const exactFirst = ZMm.nameSuggestion('Sam Park', open)
    const uniqueFirst = ZMm.nameSuggestion('Bo', open)
    const notUniqueFirst = ZMm.nameSuggestion('Sam', open)
    const matchedOut = ZMm.suggestionsFor([{ key: 'n:ann l', name: 'Ann L' }], open, new Set(['A']), new Map())
    // two registrants' emails typed by one chat name: both shown, none preselected
    const chatTwo = ZMm.chatSuggestions([{ name: 'Sam P', email: 'sam@x.com' }, { name: 'Sam P', email: 'pell@x.com' }], [{ key: 'n:sam p', name: 'Sam P' }], open).get('n:sam p')
    const ok = !!two && two.rule === 'first name + last initial' && two.candidates.length === 2 && two.preselect === null
      && many.candidates.length === 3 && many.preselect === null && !!one && one.rule === 'first name + last initial' && one.preselect === 'A'
      && !!exactFirst && exactFirst.rule === 'exact name' && exactFirst.preselect === 'B' && !!uniqueFirst && uniqueFirst.rule === 'unique first name' && uniqueFirst.preselect === 'H'
      && notUniqueFirst === null && !matchedOut['n:ann l'] && !!chatTwo && chatTwo.candidates.length === 2 && chatTwo.preselect === null
    check('M_AMBIGUOUS', ok, { two, many: many.preselect, one: one && one.preselect, exactFirst: exactFirst && exactFirst.rule, uniqueFirst: uniqueFirst && uniqueFirst.rule, notUniqueFirst })
  }

  // ── M_NORMALISE ── (accents, punctuation, emoji, pronoun tags and device words)
  {
    const v = (s) => ZMm.nameVariants(s)
    const cases = [
      eq(v('Ann Lee (she/her)'), ['ann lee']), eq(v('[he / him] Bo Hart'), ['bo hart']), eq(v("Ann's iPhone"), ['ann']), eq(v('Bo Hart iPad'), ['bo hart']),
      eq(v('José  Núñez \u{1F389}'), ['jose nunez']), eq(v('Zoom user'), []), eq(v('Galaxy S21'), ['s21']), eq(v('Android'), []),
      eq(v("Annie's iPad (Ann Lee)"), ['annie', 'ann lee']), eq(v('ANN-LEE!!'), ['ann lee']), eq(v('Dee (they/them) Fox'), ['dee fox']),
    ]
    const fx = ZMm.nameSuggestion('Jose Nunez (he/him)', R23.map(asReg))
    check('M_NORMALISE', cases.every(Boolean) && !!fx && fx.rule === 'exact name' && fx.preselect === 'F', { cases: cases.map((x) => (x ? 1 : 0)).join(''), fx: fx && fx.rule })
  }

  // ── M_CHAT_UNKNOWN ── (an email with no registrant gives nothing and is not in the answer)
  {
    const chat = [
      '12:41:07 From Ann L to Everyone: my email is Ann@X.com.',
      '12:42:10\t From  Stranger One : stranger@nowhere.io',
      '12:43:00 From Sam P to Everyone:',
      '\tsam@x.com or pell@x.com',
      '12:44:00 From Bo to Everyone : hi all',
    ].join('\n')
    const msgs = ZMm.parseChat(chat)
    const pairs = ZMm.chatEmails(msgs)
    const parseOk = msgs.length === 4 && msgs[0].name === 'Ann L' && msgs[1].name === 'Stranger One' && msgs[2].name === 'Sam P' && /sam@x\.com/.test(msgs[2].text)
      && eq(pairs.map((x) => x.email), ['ann@x.com', 'stranger@nowhere.io', 'sam@x.com', 'pell@x.com'])
    const un = [{ key: 'n:ann l', name: 'Ann L' }, { key: 'n:stranger one', name: 'Stranger One' }, { key: 'n:sam p', name: 'Sam P (he/him)' }]
    const reg = R23.map(asReg)
    const cs = ZMm.chatSuggestions(pairs, un, reg)
    const all = ZMm.suggestionsFor(un, reg, new Set(), cs)
    const a = cs.get('n:ann l'), sp = cs.get('n:sam p')
    const ok = !!a && a.rule === 'email from chat' && a.preselect === 'A' && !cs.has('n:stranger one') && !!sp && sp.candidates.length === 2
      && all['n:ann l'][0].rule === 'email from chat' && !JSON.stringify(all).includes('nowhere.io') && !JSON.stringify(Array.from(cs.values())).includes('nowhere.io')
    const twoSame = ZMm.chatSuggestions([{ name: 'Ann L', email: 'ann@x.com' }], [{ key: 'k1', name: 'Ann L' }, { key: 'k2', name: 'ann l' }], reg)
    check('M_CHAT_UNKNOWN', parseOk && ok && twoSame.size === 0, { parseOk, msgs: msgs.map((m) => m.name), keys: Array.from(cs.keys()), all: Object.keys(all) })
  }

  // ── M_CHAT_PRIVATE ── (the chat text is read in memory only)
  {
    const rc = strip23(TEXT[ZR])
    const logs = rc.split('\n').filter((l) => /console\.(log|info|warn|error)/.test(l))
    const reads = (rc.match(/body\??\.chat\b/g) || []).length
    const uses = rc.split('\n').filter((l) => /chatText/.test(l))
    const usesOk = uses.length === 3 && /const chatText = typeof body\?\.chat === 'string'/.test(uses[0]) && /parseChat\(chatText\)/.test(uses[1]) && /chat_used: !!chatText/.test(uses[2])
    const zm = strip23(fs.readFileSync(path.join(H.SRC, 'lib/ads/zoom-match.ts'), 'utf8'))
    const pureOk = !/console\.|\bdb\b|\.rpc\(|fetch\(|insert\(|update\(/.test(zm)
    const conf = ZMm.planConfirm(Z.planAttendee({ contactId: 'E', matchedBy: 'confirmed', rows: [pj('17:00', '18:00', { email: null, name: 'Ann L' })] }, { stored: null, tags: [], card: null }, SET),
      null, { key: 'n:ann l', by: 'U1', at: NOW, rule: 'email from chat' })
    const entryKeys = conf.plan ? Object.keys(conf.plan.insert.metadata.confirms[0]).sort() : []
    const entryOk = eq(entryKeys, ['at', 'by', 'contact_id', 'inserted', 'key', 'move', 'prev', 'rule', 'sales', 'tags'])
    check('M_CHAT_PRIVATE', !logs.some((l) => /chat/i.test(l)) && reads === 2 && usesOk && pureOk && entryOk,
      { logs: logs.filter((l) => /chat/i.test(l)).length, reads, uses: uses.length, pureOk, entryKeys })
  }

  // ── M_ELIGIBLE_EXCLUDE ── (staff, test, contractors and family are left out, counted by rule)
  {
    const o = { testEmails: ['qa@x.com'], excludedEmails: ['vendor@definedmedia.com'] }
    const rule = [ZMm.giveawayExclusion('a@neuroprogeny.com', o), ZMm.giveawayExclusion('b+test@gmail.com', o), ZMm.giveawayExclusion('QA@x.com', o),
      ZMm.giveawayExclusion('Vendor@DefinedMedia.com', o), ZMm.giveawayExclusion('ok@x.com', o), ZMm.giveawayExclusion(null, o)]
    const ruleOk = eq(rule, ['staff_or_test', 'staff_or_test', 'staff_or_test', 'giveaway_excluded', null, null])
    const people = [['P1', 'a@neuroprogeny.com'], ['P2', 'b+test@gmail.com'], ['P3', 'qa@x.com'], ['P4', 'vendor@definedmedia.com'], ['P5', 'zed@x.com'], ['P6', 'amy@x.com']]
    const edb = H.stubDb({ ad_events: people.map(([id]) => ({ org_id: ORG, contact_id: id, event: 'attended', external_id: `zoom:${MEET}`, metadata: { minutes: 50, stayed_to_end: true } })),
      contacts: people.map(([id, email], i) => ({ id, email, first_name: ['Ann', 'Bo', 'Cy', 'Di', 'Zed', 'Amy'][i], last_name: 'X', tags: [G23] })) })
    const list = await Z.eligibleList(edb, ORG, MEET, { test_emails: ['qa@x.com'], giveaway_excluded_emails: [' Vendor@DefinedMedia.com '] })
    // who is on the list, whatever the order (the order is M_NO_WINNER's)
    const listOk = eq(list.rows.map((r) => r.email).sort(), ['amy@x.com', 'zed@x.com']) && eq(list.leftOut, { staff_or_test: 3, giveaway_excluded: 1 })
    const lenient = eq(ZMm.readExcludedEmails(undefined), []) && eq(ZMm.readExcludedEmails('x'), []) && eq(ZMm.readExcludedEmails([' A@B.com ', 3, '']), ['a@b.com'])
    check('M_ELIGIBLE_EXCLUDE', ruleOk && listOk && lenient, { rule, rows: list.rows.map((r) => r.email), leftOut: list.leftOut, lenient })
  }

  // ── M_NO_WINNER ── (nothing draws, ranks for selection or randomises)
  {
    const built = ['lib/ads/zoom-import.js', 'lib/ads/zoom-match.js'].map((f) => fs.readFileSync(path.join(out, f), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, ''))
    const texts = [strip23(TEXT[ZR]), strip23(TEXT[ZPAGE]), ...built]
    const banned = /Math\.random|randomInt|randomBytes|getRandomValues|shuffle|winner|giveawayWinnerPhase1|giveaway_winner/i
    const hits = texts.filter((t) => banned.test(t)).length
    const mk = (order) => H.stubDb({ ad_events: order.map((id) => ({ org_id: ORG, contact_id: id, event: 'attended', external_id: `zoom:${MEET}`, metadata: { minutes: 40, stayed_to_end: true } })),
      contacts: order.map((id) => ({ id, email: `${id.toLowerCase()}@x.com`, first_name: { Q: 'Quinn', R: 'Rae', S: 'Abe', T: 'Mo' }[id], last_name: 'Y', tags: [G23] })) })
    const l1 = await Z.eligibleList(mk(['Q', 'R', 'S', 'T']), ORG, MEET, {}), l2 = await Z.eligibleList(mk(['T', 'S', 'R', 'Q']), ORG, MEET, {})
    const want = ['Abe Y', 'Mo Y', 'Quinn Y', 'Rae Y']
    const sorted = eq(l1.rows.map((r) => r.name), want) && eq(l2.rows.map((r) => r.name), want)
    check('M_NO_WINNER', hits === 0 && sorted, { hits, l1: l1.rows.map((r) => r.name), l2: l2.rows.map((r) => r.name) })
  }

  // ── M_UNDO ── (Undo removes only what that confirm wrote)
  {
    const e = (o) => ({ key: 'k1', contact_id: 'E', by: 'U1', at: NOW, rule: 'exact name', inserted: false, prev: null, tags: [], move: null, ...o })
    // a) the confirm inserted the row: the row, its tag, the card back
    const a = ZMm.planUndo({ id: 'AT1', metadata: { minutes: 60, stayed_to_end: true, confirms: [e({ inserted: true, tags: [G23], move: { from: 'Registered', to: 'Stayed to End' } })] } }, 'k1',
      { card: 'Stayed to End', tags: ['hook:H3', G23] })
    const aOk = a.outcome === 'undo' && a.deleteId === 'AT1' && a.restore === null && eq(a.removeTags, [G23]) && a.cardTo === 'Registered'
    // b) the confirm upgraded a row the import wrote: restored, never deleted; the tag goes (no longer eligible); card back to Attended
    const b = ZMm.planUndo({ id: 'AT2', metadata: { minutes: 60, stayed_to_end: true, matched_by: 'email', confirms: [e({ prev: { minutes: 20, stayed_to_end: false }, tags: [G23], move: { from: 'Attended', to: 'Stayed to End' } })] } }, 'k1',
      { card: 'Stayed to End', tags: [G23] })
    const bOk = b.deleteId === null && !!b.restore && b.restore.metadata.minutes === 20 && b.restore.metadata.stayed_to_end === false && !('confirms' in b.restore.metadata)
      && b.restore.metadata.matched_by === 'email' && b.cardTo === 'Attended'
      // the tag follows THE eligibility rule on what remains (K_GIVEAWAY proves the rule itself)
      && eq(b.removeTags, C.giveawayEligible({ attended: true, stayed_to_end: false }) ? [] : [G23])
    // c) what remains still earns the tag and the stage: nothing removed, the card stays
    const c = ZMm.planUndo({ id: 'AT3', metadata: { minutes: 60, stayed_to_end: true, confirms: [e({ prev: { minutes: 30, stayed_to_end: true }, tags: [G23], move: { from: 'Registered', to: 'Stayed to End' } })] } }, 'k1',
      { card: 'Stayed to End', tags: [G23] })
    const cOk = c.deleteId === null && eq(c.removeTags, []) && c.cardTo === null
    // d) an earlier confirm waits for the later one; e) a card moved on since is left; a tag the confirm did not add is kept
    const d = ZMm.planUndo({ id: 'AT4', metadata: { confirms: [e({ key: 'k0' }), e({ key: 'k1' })] } }, 'k0', { card: null, tags: [] })
    const f2 = ZMm.planUndo({ id: 'AT5', metadata: { minutes: 60, stayed_to_end: true, confirms: [e({ inserted: true, tags: [], move: { from: 'Registered', to: 'Stayed to End' } })] } }, 'k1',
      { card: 'Discovery Booked', tags: [G23, 'hook:H3'] })
    const dOk = d.outcome === 'not_last' && f2.cardTo === null && eq(f2.removeTags, []) && f2.deleteId === 'AT5'
    // writeUndo touches only that row, those tags and that card
    const udb = H.stubDb({ ...CYY_DB, contacts: [{ id: 'E', tags: ['hook:H3', G23] }] })
    await Z.writeUndo(udb, ORG, 'E', a)
    const w = writesOf23(udb)
    const del = udb.calls.find((x) => x.table === 'ad_events' && x.ops.some((o) => o[0] === 'delete'))
    const tagUpd = udb.calls.find((x) => x.table === 'contacts' && x.ops.some((o) => o[0] === 'update'))
    const place = udb.calls.find((x) => x.rpc === 'hub_pipeline_place')
    const wOk = eq(w, ['ad_events:delete', 'contacts:update', 'rpc:hub_pipeline_place']) && !!del && del.ops.some((o) => o[0] === 'eq' && o[1][0] === 'id' && o[1][1] === 'AT1')
      && !!tagUpd && eq(tagUpd.ops.find((o) => o[0] === 'update')[1][0].tags, ['hook:H3']) && !!place && place.args.p_only_forward === false
    check('M_UNDO', aOk && bOk && cOk && dOk && wOk, { aOk, bOk, cOk, dOk, w, b })
  }

  // ── K_WEBHOOK_STAFF ── (the webhook skips staff tests before planning, by THE rule)
  {
    const skip = (email, extra = {}) => { const w = KWm.webhookCsv({ email, profile_id: '01S', ...extra }); return w.ok ? KWm.webhookStaffSkip(w, [' Pat@Partner.io ']) : 'refused' }
    const got = [skip('ana@neuroprogeny.com'), skip('cy@mail.sensoriumneuro.com'), skip('bo+test@gmail.com'), skip('pat@partner.io'),
      skip('dee@x.com', { cyy_utm_source: ' Test ' }), skip('dee@x.com', { cyy_utm_source: 'facebook' }), skip('a@neuroprogeny.com.evil.io')]
    const ruleOk = eq(got, ['staff_test', 'staff_test', 'staff_test', 'staff_test', 'staff_test', null, null])
    const strip = (t) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
    const kw = strip(fs.readFileSync(path.join(H.SRC, KW), 'utf8'))
    const oneRule = /isStaffTest\(/.test(kw) && !/neuroprogeny\.com|sensoriumneuro\.com/.test(kw)
    const rcode = strip(fs.readFileSync(path.join(H.ROOT, 'src/app/api/webhooks/klaviyo-cyy/route.ts'), 'utf8'))
    const at = (x) => rcode.indexOf(x)
    const routeOk = at('webhookCsv(body)') > 0 && at('webhookStaffSkip(mapped, readTestEmails(') > at('webhookCsv(body)')
      && at("NextResponse.json({ skipped: 'staff_test' })") > at('webhookStaffSkip(') && at('planImport(db') > at("NextResponse.json({ skipped: 'staff_test' })")
      && at('writeImport(') > at('planImport(db')
    check('K_WEBHOOK_STAFF', ruleOk && oneRule && routeOk, { got, oneRule, routeOk })
  }

  // ── K_PROFILE_NONE ── (profile_id "None" never collides two people)
  {
    const extOf = (body) => { const w = KWm.webhookCsv(body); const r = w.ok ? K.readRows(w.csv) : null; return r && r.rows[0] ? C.klaviyoExternalId(r.rows[0].row) : null }
    const ids = [extOf({ email: 'Amy@X.com', profile_id: 'None' }), extOf({ email: 'ben@x.com', profile_id: 'None' }), extOf({ email: 'cal@x.com', profile_id: ' null ' }),
      extOf({ email: 'dot@x.com', profile_id: '' }), extOf({ email: 'eli@x.com', profile_id: 'NONE' }), extOf({ email: 'fin@x.com', profile_id: '01KXFIN' })]
    const idsOk = eq(ids, ['klaviyo:amy@x.com', 'klaviyo:ben@x.com', 'klaviyo:cal@x.com', 'klaviyo:dot@x.com', 'klaviyo:eli@x.com', 'klaviyo:01KXFIN'])
    const w = KWm.webhookCsv({ email: 'ben@x.com', profile_id: 'None', cyy_utm_content: 'NP_Live_H5_x', cyy_registered_at: '2026-12-10T15:00:00Z' })
    const pdb = H.stubDb({ ...CYY_DB, org_settings: [{ org_id: ORG, setting_key: 'hub_cyy', setting_value: { meeting_id: MEET } }], contacts: [],
      ad_events: [{ org_id: ORG, contact_id: 'AMY', event: 'lead', external_id: 'klaviyo:amy@x.com' }] },
      { rpc: (name) => (name === 'consent_state' ? { data: { reason: 'marketing_granted' }, error: null } : undefined) })
    const plan = w.ok ? await K.planImport(pdb, ORG, w.csv, new Date(NOW)) : null
    const b0 = plan && plan.plans[0]
    const planOk = !!b0 && !!b0.leadEvent && b0.leadEvent.external_id === 'klaviyo:ben@x.com'
    check('K_PROFILE_NONE', idsOk && planOk, { ids, lead: b0 && b0.leadEvent && b0.leadEvent.external_id, problem: plan && plan.problem })
  }

  // ══ inbox 025: qualified attendees to the Sales Pipeline at New Lead; inbox 026: notetakers are not people ══
  const NL = 'S-NL', MARK = Z.QUALIFIED_MARKER_TAG
  const SALES_DB = { ...CYY_DB,
    pipelines: [...CYY_DB.pipelines, { id: 'P-SALES', legacy_key: 'default', name: 'Sales Pipeline', position: 0, org_id: ORG }],
    pipeline_stages: [...CYY_DB.pipeline_stages, { id: NL, pipeline_id: 'P-SALES', legacy_key: 'stage-0', name: 'New Lead', position: 0, org_id: ORG },
      { id: 'S-DCS', pipeline_id: 'P-SALES', legacy_key: 'stage-1', name: 'Discovery call Scheduled', position: 1, org_id: ORG }],
    contacts: [{ id: 'E', tags: [] }] }
  const sPerson = (by = 'email') => ({ contactId: 'E', matchedBy: by, rows: [pj('17:00', '18:30', { email: 'q@x.com' })] })
  const sFacts = (o = {}) => ({ stored: null, tags: [], card: 'Registered', q2: 'ready_now', staffTest: false, salesCard: null, ...o })
  const sPlan = (o = {}, by = 'email') => Z.planAttendee(sPerson(by), sFacts(o), { ...SET, sales: true })
  const sWrite = async (plans, rpc, held = []) => {
    const db = H.stubDb(SALES_DB, { rpc: rpc || (() => ({ data: { placed: true }, error: null })) })
    const res = await Z.writeParticipantImport(db, ORG, { problem: null, blockedBy: [], plans, salesStageId: NL, salesHeldBy: held })
    return { db, res, places: db.calls.filter((c) => c.rpc === 'hub_pipeline_place' && c.args.p_stage === NL),
      tagWrites: db.calls.filter((c) => c.table === 'contacts' && c.ops.some((o) => o[0] === 'update')).map((c) => c.ops.find((o) => o[0] === 'update')[1][0].tags || []) }
  }

  // ── S_QUALIFIED ── (a qualified attendee is placed in Sales at New Lead, with the marker tag)
  {
    const a = sPlan(), b = sPlan({ q2: 'In the next few months' })
    const w = await sWrite([a])
    const placed = w.places.length === 1 && w.places[0].args.p_source === 'cyy_dec15:qualified' && w.places[0].args.p_contact === 'E' && w.res.salesPlaced === 1
    const marked = w.tagWrites.some((t) => t.includes(MARK)) && MARK === 'Qualified: CYY Dec 15'
    check('S_QUALIFIED', a.sales === true && b.sales === true && placed && marked, { a: a.sales, b: b.sales, places: w.places.length, placed: w.res.salesPlaced, tags: w.tagWrites })
  }

  // ── S_UNQUAL ── (not qualified: never placed in Sales)
  {
    // the Sales step follows THE qualified rule (isQualifiedLead, checked on its own by P_QUALIFIED), never its own
    const q2s = ['just_exploring', null, 'something else', 'ready_now']
    const cases = q2s.map((q2) => sPlan({ q2 }).sales === C.isQualifiedLead(true, q2))
      .concat([Z.salesPlacement(false, { q2: 'ready_now', staffTest: false, salesCard: null }) === C.isQualifiedLead(false, 'ready_now')])
    const short = Z.planAttendee({ contactId: 'E', matchedBy: 'email', rows: [pj('18:20', '18:25', { email: 'q@x.com' })] }, sFacts(), { ...SET, sales: true })
    check('S_UNQUAL', cases.every(Boolean) && short.sales === false, { cases, short: short.sales })
  }

  // ── S_FORWARD ── (forward only: the placement never moves anyone back in Sales)
  {
    // the plan saw no Sales card, but one appeared further on before the write: hub_pipeline_place must keep it there
    const race = (name, args) => name === 'hub_pipeline_place' && args.p_source === 'cyy_dec15:qualified'
      ? { data: args.p_only_forward ? { placed: false, reason: 'already_further' } : { placed: true, moved: true }, error: null } : { data: { placed: true }, error: null }
    const w = await sWrite([sPlan()], race)
    const flag = w.db.calls.filter((c) => c.rpc === 'hub_pipeline_place' && c.args.p_source === 'cyy_dec15:qualified').every((c) => c.args.p_only_forward === true)
    check('S_FORWARD', flag && w.res.salesPlaced === 0 && !w.tagWrites.some((t) => t.includes(MARK)), { places: w.places.map((c) => c.args.p_only_forward), placed: w.res.salesPlaced })
  }

  // ── S_RERUN ── (a re-run, a second import or a Confirm of someone already in Sales writes nothing new)
  {
    const stored = { id: 'AR', metadata: { minutes: 90, stayed_to_end: true, matched_by: 'email', meeting_id: MEET } }
    const again = sPlan({ stored, tags: [C.TAGS.giveawayEligible, MARK], card: 'Stayed to End', salesCard: 'New Lead' })
    const further = sPlan({ salesCard: 'Discovery call Scheduled' })
    const conf = ZMm.planConfirm(sPlan({ salesCard: 'New Lead' }, 'confirmed'), null, { key: 'n:q', by: 'U1', at: NOW, rule: 'exact name' })
    const entry = conf.plan && conf.plan.insert.metadata.confirms[0]
    check('S_RERUN', again.sales === false && Z.attendeeWritesNothing(again) && further.sales === false && !!entry && entry.sales === false && conf.plan.sales === false,
      { again: again.sales, nothing: Z.attendeeWritesNothing(again), further: further.sales, entry: entry && entry.sales })
  }

  // ── S_NO_CALL_TASK ── (the Sales step creates no call task: it writes positions and the marker tag only)
  {
    const w = await sWrite([sPlan()])
    const tables = Array.from(new Set(w.db.calls.filter((c) => c.table && c.ops.some((o) => ['insert', 'update', 'upsert', 'delete'].includes(o[0]))).map((c) => c.table)))
    check('S_NO_CALL_TASK', !tables.includes('tasks') && tables.every((t) => Z.ZOOM_WRITE_TABLES.includes(t)), { tables, placed: w.res.salesPlaced })
  }

  // ── S_STAFF ── (staff and test addresses never go to Sales; the planner asks THE rule with hub_cyy.test_emails)
  {
    const staff = sPlan({ staffTest: true })
    const zi = TEXT_SRC_ZI
    const wired = zi.includes('staffTest: isStaffTest(emailOf.get(id), { testEmails })') && zi.includes('const testEmails = readTestEmails(settings.test_emails)')
    check('S_STAFF', staff.sales === false && Z.salesPlacement(true, { q2: 'ready_now', staffTest: true, salesCard: null }) === false && wired, { staff: staff.sales, wired })
  }

  // ── S_CONFIRM ── (a person qualified through a staff Confirm gets the same placement, recorded on the confirm)
  {
    const p = sPlan({}, 'confirmed')
    const conf = ZMm.planConfirm(p, null, { key: 'n:q', by: 'U1', at: NOW, rule: 'exact name' })
    const entry = conf.plan && conf.plan.insert.metadata.confirms[0]
    check('S_CONFIRM', p.sales === true && !!conf.plan && conf.plan.sales === true && !!entry && entry.sales === true, { planned: p.sales, entry: entry && entry.sales })
  }

  // ── S_UNDO ── (Undo removes the Sales card only if that confirm placed it and it is still at New Lead)
  {
    const ent = (sales) => ({ key: 'n:q', contact_id: 'E', by: 'U1', at: NOW, rule: 'exact name', inserted: true, prev: null, tags: [], move: null, sales })
    const row = (sales) => ({ id: 'AR', metadata: { minutes: 30, stayed_to_end: false, confirms: [ent(sales)] } })
    const placedStill = ZMm.planUndo(row(true), 'n:q', { card: null, tags: [MARK], salesCard: 'New Lead' })
    const movedOn = ZMm.planUndo(row(true), 'n:q', { card: null, tags: [MARK], salesCard: 'Discovery call Scheduled' })
    const notOurs = ZMm.planUndo(row(false), 'n:q', { card: null, tags: [], salesCard: 'New Lead' })
    const db = H.stubDb(SALES_DB, { rpc: () => ({ data: true, error: null }) })
    const res = await Z.writeUndo(db, ORG, 'E', { outcome: 'undo', deleteId: null, restore: null, removeTags: [], cardTo: null, cardLeft: false, salesRemove: true, salesLeft: false })
    const removes = db.calls.filter((c) => c.rpc === 'hub_pipeline_remove')
    const pure = placedStill.salesRemove && placedStill.removeTags.includes(MARK) && !movedOn.salesRemove && movedOn.salesLeft && !movedOn.removeTags.includes(MARK)
      && !notOurs.salesRemove && !notOurs.salesLeft
    const wrote = removes.length === 1 && removes[0].args.p_pipeline === 'P-SALES' && res.salesRemoved === true
    check('S_UNDO', pure && wrote, { placedStill: placedStill.salesRemove, movedOn: [movedOn.salesRemove, movedOn.salesLeft], notOurs: notOurs.salesRemove, removes: removes.map((c) => c.args.p_pipeline) })
  }

  // ── S_GUARD ── (an active route on Sales New Lead or the marker tag holds the Sales step; the rest of the write goes on)
  {
    const onStage = Z.salesGuard(['stage:S-NL', 'stage:OTHER'], NL), onTag = Z.salesGuard(['tag:qualified-cyy-dec-15'], NL), other = Z.salesGuard(['stage:S2', 'tag:giveaway-eligible'], NL)
    const w = await sWrite([sPlan()], null, ['stage:S-NL'])
    const wired = TEXT_SRC_ZI.includes('{ ...base, sales: !!salesStageId && !salesHeldBy.length }')
    // the guard is THE route matcher (listeningRoutes, checked on its own by K_NO_ENROLL) on New Lead and the marker tag
    const same = [['stage:S-NL', 'stage:OTHER'], ['tag:qualified-cyy-dec-15'], ['stage:S2', 'tag:giveaway-eligible']]
      .every((k) => eq(Z.salesGuard(k, NL), K.listeningRoutes(k, [MARK], [NL])))
    check('S_GUARD', eq(onStage, ['stage:S-NL']) && same && eq(other, []) && w.places.length === 0 && wired,
      { onStage, onTag, other, same, places: w.places.length, wired })
  }

  // ── S_NOTETAKER ── (inbox 026: notetaker bots are not people)
  {
    const bots = ['read.ai meeting notes', 'Read AI', 'Otter.ai', 'OtterPilot', 'Fathom Notetaker', 'Fathom', 'Fireflies.ai Notetaker', 'Fred from Fireflies.ai',
      'tl;dv Recorder', 'Notetaker', 'Shane’s Notetaker', 'Meeting Bot']
    const people = ['Fred Smith', 'Jane Otter', 'Ann Abbott', 'Talbot Ray', 'Robert Lee', 'Bo Hart', 'Readie Aiken']
    const split = ZMm.splitNotetakers([pj('17:00', '18:30', { email: null, name: 'read.ai meeting notes', line: 2 }), pj('17:00', '18:30', { email: null, name: 'Cameron Allen', line: 3 }),
      pj('17:05', '18:30', { email: null, name: 'read.ai meeting notes', line: 4 })])
    const g = Z.groupParticipants(split.people, { people: K.buildIndex([]), byRegistrant: new Map(), byName: new Map(), byConfirmed: new Map() }, SET.end)
    const wired = TEXT_SRC_ZI.includes('groupParticipants(personRows, ix, end)')
    check('S_NOTETAKER', bots.every((n) => ZMm.isNotetaker(n)) && people.every((n) => !ZMm.isNotetaker(n)) && eq(split.notetakers, ['read.ai meeting notes'])
      && g.unmatched.length === 1 && g.unmatched[0].name === 'Cameron Allen' && wired,
    { bots: bots.filter((n) => !ZMm.isNotetaker(n)), people: people.filter((n) => ZMm.isNotetaker(n)), notetakers: split.notetakers, unmatched: g.unmatched.map((u) => u.name) })
  }

  // ═══ discovery calls held or missed from Zoom (inbox 021; Shane's rulings Dec 11 2026) ═══
  {
    const AT = load(AT_F), CA = load(CA_F), PLm = load('lib/bookings/placement.ts')
    const raw = (rel) => fs.readFileSync(path.join(H.ROOT, rel), 'utf8').replace(/\r\n/g, '\n')
    const MINU = 60_000
    const END = Date.parse('2026-12-01T15:30:00Z')
    const bk = { status: 'confirmed', starts_at: '2026-12-01T15:00:00Z', ends_at: '2026-12-01T15:30:00Z' }
    const at = (min) => new Date(END + min * MINU).toISOString()
    const seg = (email, name, from, to) => ({ name, user_email: email, join_time: at(from), leave_time: at(to) })
    const STAFF = new Set(['host@np.test', 'team@np.test'])
    const zoomF = (o) => ({ zoomCall: true, outcome: o })

    // ── A_MANUAL ──
    {
      const marks = [AT.countedStatus('no_show', 'held'), AT.countedStatus('arrived', 'missed'), AT.countedStatus('arrived', null), AT.countedStatus('no_show', null)]
      const gates = [AT.attendanceGate({ ...bk, status: 'no_show' }, zoomF('held'), END + 200 * MINU), AT.attendanceGate({ ...bk, status: 'arrived' }, zoomF('missed'), END + 200 * MINU)]
      check('A_MANUAL', eq(marks, ['no_show', 'arrived', 'arrived', 'no_show']) && eq(gates, [null, null]), { marks, gates })
    }
    // ── A_STAFF_ONLY ──
    {
      const v = AT.decideAttendance('111', { rows: [seg('host@np.test', 'Host', 0, 40), seg('team@np.test', 'Team', 5, 30)] }, 'client@x.test', STAFF)
      check('A_STAFF_ONLY', v.outcome === 'missed' && v.reason === 'staff_only', v)
    }
    // ── A_BUFFER ──
    {
      const early = [30, 89].map((m) => AT.verdictDue(bk, END + m * MINU)), late = [90, 600].map((m) => AT.verdictDue(bk, END + m * MINU))
      const dueEarly = AT.dueForCheck(bk, null, END + 30 * MINU), dueLate = AT.dueForCheck(bk, null, END + 91 * MINU)
      check('A_BUFFER', eq(early, [false, false]) && eq(late, [true, true]) && !dueEarly && dueLate && AT.ATTENDANCE_BUFFER_MINUTES === 90, { early, late, dueEarly, dueLate })
    }
    // ── A_ZOOM_ERROR ──
    {
      const v = AT.decideAttendance('111', { error: 'ZOOM_HTTP_400:300' }, 'client@x.test', STAFF)
      const nf = AT.decideAttendance('111', { notFound: true }, 'client@x.test', STAFF)
      check('A_ZOOM_ERROR', v.outcome === 'exception' && v.reason === 'zoom_error' && v.errorCode === 'ZOOM_HTTP_400:300' && nf.outcome === 'missed' && nf.reason === 'no_instance',
        { error: v, notFound: nf })
    }
    // ── A_RERUN ──
    {
      const base = { booking_id: 'B1', org_id: ORG, zoom_meeting_id: '111' }
      const v = AT.decideAttendance('111', { rows: [seg('client@x.test', 'C', 0, 20)] }, 'client@x.test', STAFF)
      const kinds = ['held', 'missed', 'exception', null].map((o) => AT.planAttendanceWrite(o ? { outcome: o, attempts: 2, decided_at: at(0) } : null, v, base, at(100)).kind)
      const due = ['held', 'missed'].map((o) => AT.dueForCheck(bk, { outcome: o, attempts: 1, decided_at: at(90) }, END + 300 * MINU))
      const filtered = raw('src/lib/ads/call-attendance.ts').includes(".update(w.row).eq('booking_id', b.id).eq('outcome', 'exception')")
      check('A_RERUN', eq(kinds, ['none', 'none', 'update', 'insert']) && eq(due, [false, false]) && filtered, { kinds, due, filtered })
    }
    // ── A_STAFF_BOOKING ── (the runner on a stub database and a stub Zoom; the env names get harness placeholders, no secret)
    {
      process.env.ZOOM_ACCOUNT_ID = process.env.ZOOM_ACCOUNT_ID || 'harness-account'
      process.env.ZOOM_CLIENT_ID = process.env.ZOOM_CLIENT_ID || 'harness-client'
      process.env.ZOOM_CLIENT_SECRET = process.env.ZOOM_CLIENT_SECRET || 'harness-placeholder'
      const NOW_MS = END + 120 * MINU
      const book = (id, lead) => ({ id, org_id: ORG, appointment_type_id: 'T1', participant_id: null, lead_id: lead, facilitator_id: 'F1', status: 'confirmed',
        starts_at: bk.starts_at, ends_at: bk.ends_at, location_kind: 'zoom', zoom_meeting_id: '111' })
      const db = H.stubDb({
        nr_appointment_types: [{ id: 'T1', name: 'Discovery Call', is_public: true, requires_card: false, paywall_id: null, payment_flow: 'free' }],
        nr_bookings: [book('B-STAFF', 'L-STAFF'), book('B-TEST', 'L-TEST'), book('B-REAL', 'L-REAL')],
        hub_booking_attendance: [], profiles: [{ id: 'F1', email: 'host@np.test' }],
        nr_booking_leads: [{ id: 'L-STAFF', email: 'team@np.test' }, { id: 'L-TEST', email: 'tester@x.test' }, { id: 'L-REAL', email: 'client@x.test' }],
        team_profiles: [{ org_id: ORG, email: 'team@np.test', status: 'active' }],
        campaign_test_contacts: [{ email: 'tester@x.test', phone: null }], hub_metric_exclusions: [], contacts: [],
      })
      const f = async (url) => {
        if (String(url).startsWith('https://zoom.us/oauth/token')) return new Response(JSON.stringify({ access_token: 'harness', expires_in: 3600 }), { status: 200 })
        return new Response(JSON.stringify({ participants: [{ name: 'Host', user_email: 'host@np.test', join_time: at(0), leave_time: at(30) },
          { name: 'Client', user_email: 'client@x.test', join_time: at(0), leave_time: at(25) }], next_page_token: '' }), { status: 200 })
      }
      const c = await CA.runCallAttendance(db, Date.now() + 30_000, f, NOW_MS)
      const writes = db.calls.filter((x) => x.ops && x.ops.some((o) => ['insert', 'update', 'upsert', 'delete'].includes(o[0])))
      const ins = writes.map((x) => ({ table: x.table, id: x.ops.find((o) => o[0] === 'insert')?.[1][0]?.booking_id, outcome: x.ops.find((o) => o[0] === 'insert')?.[1][0]?.outcome }))
      check('A_STAFF_BOOKING', c.skipped_staff === 1 && c.skipped_test === 1 && c.held === 1 && eq(ins, [{ table: 'hub_booking_attendance', id: 'B-REAL', outcome: 'held' }])
        && eq(Array.from(new Set(writes.map((x) => x.table))), [...CA.ATTENDANCE_WRITE_TABLES]), { counts: c, ins })
    }
    // ── A_NO_EMAIL ──
    {
      // no staff row here: the staff rule is A_STAFF_ONLY's; this is the no-email participant alone, summed over a rejoin
      const v = AT.decideAttendance('111', { rows: [seg(null, 'iPhone', 0, 3), seg(null, 'iPhone', 10, 14)] }, 'client@x.test', STAFF)
      check('A_NO_EMAIL', v.outcome === 'held' && v.evidence === 'non_staff_no_email' && v.nonStaffMinutes === 7, v)
    }
    // ── A_SYNC_WAIT ──
    {
      const now = new Date(END + 120 * MINU)
      const got = ['waiting', 'missed', 'held', null].map((g) => PLm.bookingComplete(bk, now, g))
      const wired = raw('src/lib/bookings/sync.ts').includes('bookingComplete(b, now, attendanceGate(b, attendance.get(b.id), now.getTime()))')
      check('A_SYNC_WAIT', eq(got, [false, false, true, true]) && wired, { got, wired })
    }
    // ── A_LIFECYCLE ── (Shane, Dec 17: a Zoom-missed call emits nothing; only a person's no_show is a no-show event)
    {
      const now = new Date(END + 120 * MINU)
      const missed = AT.discoveryEvent(bk, 'missed', now)
      const same = ['waiting', 'held', null].every((g) => AT.discoveryEvent(bk, g, now) === (PLm.bookingComplete(bk, now, g) ? 'held' : null))
      const marks = [AT.discoveryEvent({ ...bk, status: 'no_show' }, null, now), AT.discoveryEvent({ ...bk, status: 'cancelled' }, null, now)]
      const wired = raw('src/lib/lifecycle/scan.ts').includes('const ev = discoveryEvent(b, attendanceGate(b, attendance.get(String(b.booking_id)), ctx.now), new Date(ctx.now))')
      check('A_LIFECYCLE', missed === null && same && eq(marks, ['no_show', 'cancelled']) && wired, { missed, same, marks, wired })
    }
    // ── A_MISSED_* ── (the Slack line of a missed call, on a stub that keeps missed_posted_at)
    {
      const MP = load(MP_F)
      const TEN = Date.parse('2026-12-18T15:00:00.000Z'), EARLY = Date.parse('2026-12-18T12:59:00.000Z') // 10:00 and 7:59 ET
      const world = (statuses) => {
        const att = statuses.map((_, i) => ({ booking_id: `M${i}`, org_id: ORG, outcome: 'missed', missed_posted_at: null }))
        const data = {
          nr_bookings: statuses.map((st, i) => ({ id: `M${i}`, status: st, starts_at: '2026-12-17T16:00:00.000Z' })),
          hub_booking_syncs: statuses.map((_, i) => ({ booking_id: `M${i}`, contact_id: `C${i}` })),
          contacts: statuses.map((_, i) => ({ id: `C${i}`, first_name: `Person${i}`, last_name: 'Test', merged_into_id: null })),
        }
        const db = H.stubDb(data, { table: (table, ops) => {
          if (table !== 'hub_booking_attendance') return undefined
          const upd = ops.find((o) => o[0] === 'update')
          let hit = att
          for (const [m, a] of ops) {
            if (m === 'eq') hit = hit.filter((r) => r[a[0]] === a[1])
            if (m === 'is') hit = hit.filter((r) => r[a[0]] === a[1])
            if (m === 'in') hit = hit.filter((r) => a[1].includes(r[a[0]]))
          }
          if (upd) for (const r of hit) Object.assign(r, upd[1][0])
          return { data: hit.map((r) => ({ ...r })), error: null }
        } })
        const posts = []
        const post = (answer) => async (orgId, channel, text) => { posts.push({ channel, text }); return answer }
        return { db, att, posts, ok: post({ ok: true, code: null }), no: post({ ok: false, code: 'slack_down' }) }
      }
      const one = world(['confirmed', 'confirmed'])
      await MP.runMissedPost(one.db, one.ok, TEN)
      const writes = Array.from(new Set(one.db.calls.filter((x) => x.ops && x.ops.some((o) => ['insert', 'update', 'upsert', 'delete'].includes(o[0]))).map((x) => x.table)))
      const lines = (one.posts[0]?.text ?? '').split('\n')
      const wired = raw('src/app/api/cron/booking-sync/route.ts').includes('runMissedPost(db, postToChannel)')
      check('A_MISSED_ONE', one.posts.length === 1 && one.posts[0].channel === 'C0CM32JD6BS' && lines.length === 2
        && lines[0].startsWith('Person0 Test did not show for their discovery call, Thu, Dec 17') && lines[0].includes('/crm/contacts?id=C0|')
        && eq(writes, ['hub_booking_attendance']) && wired, { posts: one.posts, writes, wired })
      const again = world(['confirmed'])
      await MP.runMissedPost(again.db, again.ok, TEN); await MP.runMissedPost(again.db, again.ok, TEN + 5 * MINU)
      check('A_MISSED_RERUN', again.posts.length === 1, { posts: again.posts.length })
      const early = world(['confirmed'])
      await MP.runMissedPost(early.db, early.ok, EARLY)
      const before = early.posts.length
      await MP.runMissedPost(early.db, early.ok, TEN)
      check('A_MISSED_8AM', before === 0 && early.posts.length === 1, { before, after: early.posts.length })
      const marked = world(['no_show', 'arrived', 'cancelled'])
      await MP.runMissedPost(marked.db, marked.ok, TEN)
      check('A_MISSED_PERSON', marked.posts.length === 0, { posts: marked.posts })
      const retry = world(['confirmed'])
      await MP.runMissedPost(retry.db, retry.no, TEN)
      const released = retry.att[0].missed_posted_at
      await MP.runMissedPost(retry.db, retry.ok, TEN + 5 * MINU)
      check('A_MISSED_RETRY', released === null && retry.posts.length === 2 && !!retry.att[0].missed_posted_at, { released, posts: retry.posts.length })
    }
    // ── A_CYY ──
    {
      const st = B.deriveSettings(null, new Date(END + 120 * MINU))
      const b0 = { ...bk, appointment_type: 'Discovery Call' }
      const w = B.classifyBooking(b0, false, st, 'waiting'), m = B.classifyBooking(b0, false, st, 'missed'), h = B.classifyBooking(b0, false, st, 'held'), n = B.classifyBooking(b0, false, st)
      const wired = raw('src/lib/ads/booking-events.ts').includes('classifyBooking(b, marks.has(b.booking_id), st, attendanceGate(b, attendance.get(b.booking_id), st.now))')
      // a missed verdict only has to be a no-show here; that a no-show is never held is D_HELD's rule
      check('A_CYY', w.held === null && !w.noShow && m.noShow === true && h.held === 'real' && n.held === 'inferred' && wired,
        { waiting: w.held, missed: [m.noShow, m.held], held: h.held, none: n.held, wired })
    }
    // ── A_KPI ──
    {
      const got = [AT.countedStatus('confirmed', 'held'), AT.countedStatus('confirmed', 'missed'), AT.countedStatus('confirmed', 'exception'), AT.countedStatus('confirmed', null)]
      const wired = raw('src/lib/metrics/collect.ts').includes('const status = countedStatus(b.status, zoomOutcome.get(b.id))')
      check('A_KPI', eq(got, ['arrived', 'no_show', null, null]) && wired, { got, wired })
    }
    // ── A_NO_MEETING ──
    {
      const v = AT.decideAttendance(null, null, 'client@x.test', STAFF)
      const w = AT.planAttendanceWrite(null, v, { booking_id: 'B9', org_id: ORG, zoom_meeting_id: null }, at(100))
      check('A_NO_MEETING', v.outcome === 'exception' && v.reason === 'no_meeting_id' && w.kind === 'insert' && w.row.error_code === 'NO_MEETING_ID' && w.row.zoom_meeting_id === null, { v, row: w.row })
    }

    // ═══ the check-only tool, POST /api/cron/booking-sync/attendance-check ═══
    {
      const CK = load(CHK_F), RT = load(CHK_R)
      const ORG2 = '00000000-0000-0000-0000-000000000002'
      const nowR = Date.now(), ago = (min) => new Date(nowR - min * MINU).toISOString()
      const ENDS = ago(180)
      const rowAt = (email, name, from, to) => ({ name, user_email: email, join_time: new Date(Date.parse(ENDS) - 30 * MINU + from * MINU).toISOString(),
        leave_time: to === null ? null : new Date(Date.parse(ENDS) - 30 * MINU + to * MINU).toISOString() })
      const NAMES = ['Casey Client', 'Hana Host', 'Ola Other', 'Tina Team', 'Pat Phone']
      const EMAILS = ['casey@client.test', 'hana@host.test', 'ola@other.test', 'tina@np.test', 'olga@org2.test']
      // meeting -> Zoom answer. 900000001 held by email; 900000002 a 3 minute guest (missed); 900000003 host and team only;
      // 900000004 not found; 900000005 a Zoom error; 900000006 inside the buffer (never fetched); 900000007 no booking
      const REPORTS = {
        '900000001': [rowAt('hana@host.test', 'Hana Host', 0, 30), rowAt('casey@client.test', 'Casey Client', 1, 10), rowAt('casey@client.test', 'Casey Client', 12, 28), rowAt(null, 'Pat Phone', 2, null)],
        '900000002': [rowAt('hana@host.test', 'Hana Host', 0, 30), rowAt('ola@other.test', 'Ola Other', 5, 8)],
        '900000003': [rowAt('hana@host.test', 'Hana Host', 0, 30), rowAt('tina@np.test', 'Tina Team', 0, 25)],
        '900000004': 404, '900000005': 400,
        '900000007': [rowAt('olga@org2.test', 'Olga Org', 0, 20)],
      }
      const ITEMS = [
        { zoom_meeting_id: '900000001', ends_at: ENDS, client_email: 'Casey@Client.test', facilitator_email: 'hana@host.test' },
        { zoom_meeting_id: '900000002', ends_at: ENDS, client_email: 'casey@client.test', facilitator_email: 'hana@host.test' },
        { zoom_meeting_id: '900000003', ends_at: ENDS, facilitator_email: 'hana@host.test' },
        { zoom_meeting_id: '900000004', ends_at: ENDS },
        { zoom_meeting_id: '900000005', ends_at: ENDS },
        { zoom_meeting_id: '900000006', ends_at: ago(30) },
        { zoom_meeting_id: '900000007', ends_at: ENDS },
      ]
      const team = [{ org_id: ORG, email: 'tina@np.test', status: 'active' }, { org_id: ORG2, email: 'olga@org2.test', status: 'active' }, { org_id: ORG, email: 'gone@np.test', status: 'inactive' }]
      const world = () => H.stubDb({
        nr_bookings: ['900000001', '900000002', '900000003', '900000004', '900000005', '900000006'].map((m) => ({ org_id: ORG, zoom_meeting_id: m })),
        team_profiles: team,
      }, { table: (t, ops) => {
        // the stub ignores .in and .eq on status: apply them here so the tool's reads are honoured
        let rows = t === 'nr_bookings' ? ['900000001', '900000002', '900000003', '900000004', '900000005', '900000006'].map((m) => ({ org_id: ORG, zoom_meeting_id: m })) : t === 'team_profiles' ? team : null
        if (!rows || ops.some((o) => ['insert', 'update', 'upsert', 'delete'].includes(o[0]))) return undefined
        for (const [m, a] of ops) { if (m === 'in') rows = rows.filter((r) => a[1].includes(r[a[0]])); if (m === 'eq') rows = rows.filter((r) => r[a[0]] === a[1]) }
        return { data: rows, error: null }
      } })
      const fetched = []
      const zoomFetch = async (url) => {
        const u = String(url); fetched.push(u)
        if (u.startsWith('https://zoom.us/oauth/token')) return new Response(JSON.stringify({ access_token: 'harness', expires_in: 3600 }), { status: 200 })
        const m = /\/report\/meetings\/(\d+)\/participants/.exec(u)
        const r = m ? REPORTS[m[1]] : undefined
        if (r === 404) return new Response(JSON.stringify({ code: 3001, message: 'not found' }), { status: 404 })
        if (r === 400 || r === undefined) return new Response(JSON.stringify({ code: 300, message: 'bad' }), { status: 400 })
        return new Response(JSON.stringify({ participants: r, next_page_token: '' }), { status: 200 })
      }
      const SECRET = 'harness-cron-placeholder'
      const req = (auth, body = { items: ITEMS }, qs = '') => new Request(`https://hub.test/api/cron/booking-sync/attendance-check${qs}`,
        { method: 'POST', headers: { 'content-type': 'application/json', ...(auth === null ? {} : { authorization: auth }) }, body: JSON.stringify(body) })
      const realFetch = global.fetch, realLog = console.log, realErr = console.error, realWarn = console.warn
      const logs = []
      const call = async (auth, secret = SECRET) => {
        const db = world(); global.__checkDb = db
        const before = fetched.length
        const prev = process.env.CRON_SECRET
        if (secret === null) delete process.env.CRON_SECRET; else process.env.CRON_SECRET = secret
        global.fetch = zoomFetch
        console.log = (...a) => logs.push(a.join(' ')); console.error = console.log; console.warn = console.log
        try { return { res: await RT.POST(req(auth)), db, fetched: fetched.slice(before) } }
        finally { global.fetch = realFetch; console.log = realLog; console.error = realErr; console.warn = realWarn; if (prev === undefined) delete process.env.CRON_SECRET; else process.env.CRON_SECRET = prev }
      }
      process.env.ZOOM_ACCOUNT_ID = process.env.ZOOM_ACCOUNT_ID || 'harness-account'
      process.env.ZOOM_CLIENT_ID = process.env.ZOOM_CLIENT_ID || 'harness-client'
      process.env.ZOOM_CLIENT_SECRET = process.env.ZOOM_CLIENT_SECRET || 'harness-placeholder'
      const ok = await call(`Bearer ${SECRET}`)
      const results = (ok.res.body && ok.res.body.results) || []

      // ── A_CHECK_NO_WRITE ──
      {
        const writes = ok.db.calls.filter((x) => x.rpc || (x.ops && x.ops.some((o) => ['insert', 'update', 'upsert', 'delete'].includes(o[0]))))
        const tables = Array.from(new Set(ok.db.calls.map((x) => x.table).filter(Boolean))).sort()
        const elsewhere = ok.fetched.filter((u) => !u.startsWith('https://zoom.us/oauth/token') && !u.startsWith('https://api.zoom.us/v2/'))
        check('A_CHECK_NO_WRITE', ok.res.status === 200 && writes.length === 0 && eq(tables, ['nr_bookings', 'team_profiles']) && elsewhere.length === 0,
          { status: ok.res.status, writes: writes.map((x) => x.table || x.rpc), tables, elsewhere })
      }
      // ── A_CHECK_AUTH ──
      {
        const none = await call(null), wrong = await call('Bearer not-the-secret'), unset = await call('Bearer undefined', null)
        const refused = [none, wrong, unset].map((r) => [r.res.status, r.db.calls.length, r.fetched.length])
        check('A_CHECK_AUTH', eq(refused, [[401, 0, 0], [401, 0, 0], [401, 0, 0]]) && ok.res.status === 200 && results.length === ITEMS.length, { refused, ok: ok.res.status })
      }
      // ── A_CHECK_NO_PII ──
      {
        const text = JSON.stringify(ok.res.body).toLowerCase() + '\n' + logs.join('\n').toLowerCase()
        const leaked = [...NAMES, 'Olga Org', ...EMAILS].filter((x) => text.includes(x.toLowerCase()))
        const shapes = Array.from(new Set(results.flatMap((r) => r.people.map((p) => Object.keys(p).sort().join(',')))))
        check('A_CHECK_NO_PII', leaked.length === 0 && eq(shapes, ['has_email,is_client,is_staff,minutes']) && !text.includes('@'), { leaked, shapes })
      }
      // ── A_CHECK_SAME_RULE ──
      {
        // sameness only: what the rule as compiled says (a tamper of the rule itself moves both sides; its own check reddens)
        const orgStaff = new Set(['tina@np.test']), allStaff = new Set(['tina@np.test', 'olga@org2.test'])
        const expect = ITEMS.map((i) => {
          if (!AT.verdictDue({ starts_at: i.ends_at, ends_at: i.ends_at }, Date.now())) return [i.zoom_meeting_id, 'not_due', null, null, null, null, [], false]
          const r = REPORTS[i.zoom_meeting_id]
          const report = r === 404 ? { notFound: true } : r === 400 || r === undefined ? { error: 'ZOOM_HTTP_400:300' } : { rows: r }
          const staff = new Set(i.zoom_meeting_id === '900000007' ? allStaff : orgStaff)
          if (i.facilitator_email) staff.add(i.facilitator_email)
          const v = AT.decideAttendance(i.zoom_meeting_id, report, i.client_email ? i.client_email.toLowerCase() : null, staff)
          const people = report.rows ? AT.attendancePeople(report.rows).map((p) => Math.round(p.minutes * 10) / 10).sort((a, b) => b - a) : []
          return [i.zoom_meeting_id, v.outcome, v.reason, v.evidence, v.nonStaffMinutes, v.errorCode, people, true]
        })
        const got = results.map((r) => [r.zoom_meeting_id, r.report_status === 'not_due' ? 'not_due' : r.outcome, r.reason, r.evidence, r.non_staff_minutes, r.error_code,
          r.people.map((p) => p.minutes), ok.fetched.some((u) => u.includes(`/${r.zoom_meeting_id}/`))])
        check('A_CHECK_SAME_RULE', eq(got, expect), { got, expect })
      }
    }
  }

  H.report(rows, active, RED_OF, () => fs.rmSync(out, { recursive: true, force: true }))
})()
