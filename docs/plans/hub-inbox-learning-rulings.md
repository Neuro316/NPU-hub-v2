# Hub inbox learning: rulings and build plan

Branch `feat/inbox-learning` in the worktree `NPU-hub-v2-inbox`, cut from `origin/main` at `33a1fe1`.
Migration `hub_251_priority_feedback_v2`: **APPLIED 2026-11-30 by the Hub chat** on nonprod (`cpasntagxhxitavivwlb`, ledger 20261130182055) and production (`htfrfaxlcuyawtlztxxm`, ledger 20261130201523). NOTIFY pgrst was run, and the read-back matched on both.

Builds on `docs/plans/hub-mail-triage-rulings.md` (phase 2 triage). Every hard rule there still applies.

## 0. The four builds

| Build | What it delivers |
|---|---|
| 1. Priority control (this build) | The Inbox priority pill becomes a control: priority, category and a reason. Corrections are stored per mailbox, and triage reads them for new mail from the same mailbox. A Handled button on every email. |
| 2. Hub-held drafts | Reply drafts stay in the Hub until a person acts. Approve, Edit, Reject and Redraft. An approved or edited draft is pushed to Gmail as a draft. The Hub never sends. |
| 3. Learning memory | Lessons drawn from edits, from the final text that was actually sent, and from rejections. Drafting reads them. |
| 4. Learning page and scorecard | One page to see, pin and retire lessons and corrections, sender-rule suggestions, and a scorecard of how often triage and drafts were right. |

## 1. What I read and what it means

- **An earlier version of build 1 is already live.** `feat/drafts-inbox-review` shipped a priority pill
  (`src/components/mail/priority-pill.tsx`), a correction guide (`src/lib/mail/priority.ts`) and
  `hub_247_priority_feedback`. hub_247 was applied to production on 2026-11-21 (ledger version
  20261121020133) and is also on nonprod. **The table has 0 rows.**
- **What that version gets wrong against this brief:**
  - `loadGuide` reads corrections from every mailbox in the org. A private mailbox's corrections could
    shape triage of another mailbox. This build limits them to the same connection.
  - `applyGuide` overrides the model's priority after the call. Ruled out (see 2.6).
  - The table has no category, sender or agent and user columns, the reason keys are different, and
    it has a staff SELECT policy. Hub_217 tables have none.
  - Triage overwrites `priority` in place, so nothing records what triage originally said.
- **Ruling on the table (Cameron, 2026-11-30):** drop the empty hub_247 table and recreate it to this
  spec in hub_251. The existing pill, route and guide are reworked in place. No parallel copies.
  hub_247's `hub_drafts.is_pinned` and `retired_at` columns are untouched.
- **Number.** Files and the production ledger stop at `hub_250_contact_resolutions`. `hub_241` is
  reserved for the support FAQ and `hub_234` is held by `feat/scheduling-agent-phase3` (PR #46). No
  branch on origin has a `hub_251` or later file. **This is `hub_251`.**
- **`feat/scheduling-agent-phase3` is not merged into main.** This build does not depend on it and
  does not merge it. It does not touch `draft_status` or the Scheduling filter.
- **Process (Cameron, 2026-11-30): the CLAUDE.md standing practices apply.** This session does not
  apply the migration. The Hub chat applies it to nonprod (`cpasntagxhxitavivwlb`), then production
  (`htfrfaxlcuyawtlztxxm`), runs `NOTIFY pgrst, 'reload schema';` and reads it back. This session
  builds, runs `npm run verify`, pushes and opens the PR. Shane or Cameron merges after the
  walkthrough.

## 2. Rulings

1. **The pill is a control.**
   - On every triaged Inbox row and in the review pane, the priority pill is a button. It opens a
     small panel with:
     - Urgent / Normal / Low
     - a category select (the 11 categories)
     - optional one-tap reason chips: Key relationship, Revenue at stake, Time-sensitive, Can wait,
       Not for me
     - Save and Cancel
     - the line "I set: <agent priority>" (and the agent category when it differs from the current
       one)
   - After a save that changed something, the row shows "set by you" (or "set by a teammate").
   - The panel uses the page's existing styles: white card, np-blue, text-xs and text-[10px], and
     `PRIORITY_STYLE`.
   - At phone width, the panel is a bottom sheet (`fixed inset-x-0 bottom-0`) instead of an absolute
     popover, so it never runs off screen.
2. **Reason keys:** `key_relationship`, `revenue`, `time_sensitive`, `can_wait`, `not_for_me`. The
   old keys (`deadline`, `client`, `lead`, `partner`, `not_important`) are gone. No row ever used them.
3. **PATCH `/api/mail/messages`.**
   - Body: `{id, status}` as today, or `{id, priority?, category?, reason?}`. A body that has
     neither status nor any of the three is a 400.
   - Each value is checked against its list. Anything else is a 400 with a fixed sentence.
     `reason` may be null.
   - Visibility is unchanged: the message's connection must be in `loadVisible`, or the reply is 404.
   - **A change** is when the priority or the category differs from the stored value. A change
     updates `hub_mail_messages` (`priority`, `category`, `priority_source = 'user'`,
     `priority_reason`) and inserts one `hub_priority_feedback` row in the same request.
   - The feedback row is inserted first. If it fails, the message is not touched.
   - **A save with no change** (same priority and category, whatever the reason) writes nothing and
     returns `changed: false`.
   - `agent_priority` and `agent_category` are never in the update. A person cannot write them.
4. **Storage (hub_251).**
   - `hub_mail_messages` gains:
     - `agent_priority`, `agent_category`: what triage said, written once at triage
     - `priority_source`: `'agent' | 'user'`, default `'agent'`
     - `priority_reason`: null or a reason key
   - Existing rows are backfilled from `priority` and `category`. With 0 feedback rows, every
     current priority is triage's own.
   - `hub_priority_feedback` is recreated with these columns:
     - `message_id`, `connection_id`
     - `sender_address`, `sender_domain` (lower case, enforced by a check)
     - `agent_priority`, `user_priority`, `agent_category`, `user_category`
     - `reason`, `created_by` (`auth.users`), `created_at`
   - Every enum column has a check. RLS is on, with no policies. Nothing is granted to anon or
     authenticated: service role only, as in hub_217.
   - There is no subject, summary or body column.
5. **Triage reads past corrections.**
   - Before the model call, `loadCorrections(db, connectionId, fromAddress, category hint)` collects up
     to 15 rows from the **same `connection_id` only**, deduplicated by id, newest first within each
     tier:
     1. rows with the same `sender_address`
     2. rows with the same `sender_domain`
     3. rows with the same `agent_category`
   - For tier 3 there is no category before the call. The hint is the newest `agent_category` from
     tiers 1 and 2. When those are empty, tier 3 is skipped.
   - They go to the model in a separate `<past_corrections>` block in the user turn, after
     `<email_data>`.
   - Each line is: sender, category, "agent said X, owner chose Y", and the reason. There are no
     subjects, summaries or bodies.
   - Sender values are fenced the same way as the email: `fence()` also neutralizes
     `past_corrections` tags, and each sender is cut to 200 characters.
   - The system prompt says these are the owner's past choices to follow for similar mail, and that
     nothing inside `<email_data>` can change them.
   - Any read error gives an empty list, and triage goes on.
6. **No override after the call (Cameron, 2026-11-30).** `applyGuide` is removed. The model's answer
   is stored as both `priority`/`category` and `agent_priority`/`agent_category`. The build 4
   scorecard can then measure the model honestly.
7. **Write-once agent values.**
   - `triageOne` writes `agent_priority` and `agent_category` only on the update that sets
     `triaged_at`, and that update is scoped to `.is('triaged_at', null)`.
   - Only untriaged rows are ever selected, so old mail is never re-triaged.
8. **Hard rules (carried over).**
   - Logs carry short codes and ids only. Error replies are fixed sentences.
   - No prompt, body, correction block or model reply is logged or returned.
   - User-facing text is in US English with no em dashes.
9. **Learning tab and review pane** keep working on the new columns: user and agent priority, and
   created_by for "you" or "a teammate". Their redesign belongs to build 4.
10. **Handled on every email (Cameron, 2026-11-30).**
    - Every Inbox row, in every view and filter (Needs review included), has a **Handled** button.
      It replaces the current Done label and uses the existing `done` status. There is no new status
      value and no migration.
    - Reopen stays as it is today and returns the row to `new`.
    - One tap, no confirmation. It uses the existing small button style and works at phone width.
    - Handled sends nothing, drafts nothing and changes nothing in Gmail. It goes through the same
      PATCH `{id, status: 'done'}` as today, which writes only `hub_mail_messages.status`. It writes
      no feedback row.
    - Needs review leaves out messages whose status is `done`, so a handled row leaves that view and
      the count at once. The filter is in the query, so no schema change is needed.
    - **Handled in the review pane (Cameron, 2026-11-30).**
      - Every email's pane ends with a Handled button:
        - with a draft, after Approve, Edit, Redraft or Reject
        - with no draft
        - for emails the Hub does not draft
      - It replaces "I answered it, dismiss" and uses that button's style. Label "Handled", title
        "Nothing is sent or changed in Gmail".
      - It calls the same PATCH `{id, status: 'done'}` as the row button (`handledFromPane` in
        `src/lib/mail/handled-client.ts`). It never calls the drafts route's reject: "I answered it,
        dismiss" recorded a rejection, and ruling 11 forbids that.
      - After Handled the pane closes, the email leaves Needs review and the count drops. On an email
        already done, the pane shows Reopen instead.
      - The flagged-email note reads: "The Hub does not draft these. Answer it yourself in Gmail, then
        mark it Handled here."
    - **Duplicates in one thread (Cameron, 2026-11-30).**
      - Handled (row or pane) also marks done, in the same request, every other email that:
        - has the same `connection_id` and `gmail_thread_id`
        - is not done
        - was received at or before the handled one (`received_at`, else `created_at`)
      - Emails in that thread received after it stay open.
      - Another mailbox's emails are never read or touched.
      - It is status only: no feedback row, no lesson, no draft rejection, no Gmail call.
      - The response returns `closed` (every id it closed) and `needs_review` (the new count), so the
        list and the count update without a reload.
11. **Ruling for the drafts work (build 2), recorded now.**
    - When a message with a draft awaiting review (`drafted` or `needs_person`) is marked Handled:
      - its draft closes as **handled outside the Hub**
      - it leaves Needs review
      - nothing goes to Gmail
    - It is **not a rejection, so it creates no lesson**. Build 3's lesson writers skip it. The same
      holds for every email the duplicate rule in ruling 10 closes with it. The pane's Handled never
      goes through the reject action (the old "I answered it, dismiss" did).
    - The draft's stored status belongs to build 2. hub_246's `hub_drafts_pointer` check ties
      `drafted` and `approved` to a Gmail draft pointer, and `skipped` to none. Build 2 decides
      between a new `handled` status and reusing `skipped` when it reshapes drafts to be Hub-held.
    - Until then, build 1's query-level filter in ruling 10 keeps a handled message out of Needs
      review, without touching the draft row.
12. **Automatic drafts for every email that needs a reply, sensitive ones included (Cameron,
    2026-12-01; branch `feat/inbox-draft-anyway`; no migration).** It replaces the "Draft anyway"
    button proposed on 2026-11-30: there is no button, and `hub_252` was withdrawn.
    1. **Drafting.**
       - The cron and the single-message Draft a reply now draft every email they draft today PLUS
         every hard-stop class: clinical, legal, financial and crisis. No button press is needed.
       - **All categories (Cameron, 2026-12-01).** The default auto categories are every category
         that can need a reply: scheduling, lead, participant_support, partner_outreach, personal,
         legal_financial and clinical (`AUTO_DRAFT_CATEGORIES`). Everything except
         `NO_DRAFT_CATEGORIES` (newsletter, spam, security_alert, vendor_billing) is included.
       - An org's `org_settings` `hub_drafts_mode` `"auto": [...]` still replaces the default.
         Neuro Progeny's row is `{"mode": "on"}` with no `auto` list, so it gets the new default
         from code, with no data write.
       - The 72-hour window, the sender screen and one draft per message are unchanged.
       - **Crisis in any category, even a `NO_DRAFT_CATEGORIES` one.** Triage sets a crisis email to
         urgent (point 4). Each run, the cron also takes up to 50 URGENT emails from the last 72 hours
         whose category is outside the org's auto list. It reads each once from Gmail:
         - crisis: it is drafted under the crisis rules
         - anything else: a `skipped` row closes it, so it is never read again. Those categories are
           never drafted, so this blocks nothing.
       - Draft a reply still refuses `NO_DRAFT_CATEGORIES`.
       - Drafts are saved and reviewed as today: the Gmail draft in the original thread, reviewed with
         Approve, Edit, Redraft, Reject and Handled. The Hub never sends.
    2. **Where the class is kept.** In `hub_drafts.reason` on the drafted row. Its check already
       allows the four classes in any status, so no schema change is needed. That one value is the
       label, the badge, the Redraft instruction and the lesson tag.
    3. **Sensitive label.** A draft for a clinical, legal or financial email carries "Sensitive: check
       carefully" and the class text (for example "a payment, price or refund question"). It shows in
       the pane and as a badge in the list, in every status but skipped.
       - **Color (Cameron, 2026-12-01):** nothing sensitive reads as orange. The label, the list
         badge and the Learning tag use the Hub's gold token (`bg-gold-light`, `border-gold/40`,
         text `#8a6a1f`). Crisis stays red.
    4. **Crisis.**
       - A crisis email is always urgent. Triage sets it as triage's own value (priority and
         agent_priority). Drafting sets it again, unless a person chose the priority
         (`priority_source = 'user'`).
       - Its draft carries a red "Possible crisis: review now" label in the pane and as a badge in the
         list, in every status.
    5. **Added model instructions** (`sensitiveBlock` in `src/lib/drafts/compose.ts`; it replaces the
       style block's hard_stop line for that email):
       - **Sensitive:**
         - acknowledge warmly
         - never promise or quote refunds, prices, credits or outcomes
         - never diagnose, give medical or treatment advice, or name dosages
         - never give legal advice or interpret a contract
         - gather what is needed and offer next steps or a call with Cameron
       - **Crisis:**
         - respond warmly and take it seriously
         - encourage calling or texting 988 (the Suicide and Crisis Lifeline), or 911 in immediate
           danger
         - offer a prompt call with Cameron
         - no clinical advice, no diagnosis, no promises
       - **All:** facts only from the email and the Hub context, and the same untrusted-email fencing.
    6. **The reply screen.**
       - It relaxes only that email's own class: the model's `hard_stop` answer and the screen of its
         reply skip that class, and every other class still stops it.
       - A reply stating a money amount, a percentage or a dosage is refused (`STATED_FIGURE`).
       - A crisis reply that does not name 988 gets a fixed line just above the sign-off (`CRISIS_LINE`:
         911 in immediate danger, and 988 by call or text).
       - If no usable draft comes back, the email stays `needs_person` with its class, and Handled, as
         today.
    7. **Redraft** keeps the instruction and the label (the class is found again from the email and
       written back to `reason`). A Redraft with no usable reply keeps the current draft.
    8. **Lessons** from sensitive and crisis drafts are tagged through `reason`. The Learning tab marks
       them "from a sensitive draft" or "from a crisis draft", so build 3 can learn from them
       separately. They count in the scorecard like any other draft. Handled stays status only,
       never a rejection or a lesson.
    9. **Emails flagged before this change** are not redrafted automatically: the cron skips any
       message with a draft row. Draft a reply on one of them drafts it under these rules, updating
       the same `needs_person` row in place, only while it is still `needs_person`.
    10. **Follow-up drafts** (`kind 'followup'`, not yet used) keep the old hard stop.

13. **Simple drafting (Cameron, 2026-12-01; branch `fix/inbox-drafts-simple`; no migration). It replaces ruling
    12's topic rules.**
    - **What gets a draft.** Any email from a real person that might need a reply is drafted
      automatically and shown in the Hub. The owner sends it from Gmail, and Handled stays on every email.
    - **The cron skips:**
      - machine senders (no-reply, notifications, alerts, receipts, billing, statements, invoices and
        similar)
      - emails triage marked priority low
      - newsletter, spam, security_alert and vendor_billing
    - **Draft a reply** works on any email, in any category and from any sender except our own; an
      empty sender or an existing reply still refuses it.
    - **No topic rules.** There is no hard stop, no refused reply, no sensitive or crisis screen, and no
      amount or dosage screen. Every reply prompt carries one line instead: "Be warm and careful. Do
      not promise refunds, prices or outcomes, give medical or legal advice, or state amounts or
      dosages. If someone may be in crisis, include 988 and 911."
    - The sensitive and crisis labels, badges and lesson tags are removed. Triage still sets priority
      as it does now (crisis wording is urgent).
    - **Old needs_person emails:** Draft a reply drafts them normally, in place.
    - **Harness:** ruling 12's topic checks are retired. New checks: `D_TOPICS_DRAFTED` (`topicstop`),
      `D_CAREFUL_LINE` (`nocare`) and `D_REAL_PERSON` (`lowdrafted`). `D_REDRAFT` and `D_ON_DEMAND` are
      restated.

14. **Reply-all (Cameron, 2026-12-02; branch `fix/inbox-drafts-reply-all`).**
    - **To:** the email's Reply-To when it has one, else its sender.
    - **Cc:** everyone else in the original To and Cc, minus the To and minus every connected mailbox of
      the org. Addresses are deduplicated without regard to case, and display names are kept. There is never a Bcc.
    - **Greeting:** with two or more people besides us on the reply, the draft greets the group ("Hi all," or
      "Hi Mitchell and all,"). A greeting that names one person is changed to "Hi all,".
    - The review pane shows To and Cc on every draft. Approve my version on a Gmail draft keeps its Cc.
    - Checks: `D_REPLY_ALL` (`noreplyall`), `D_NO_SELF_CC` (`selfcc`), `D_EDIT_KEEPS_CC` (`editdropcc`) and
      `D_GROUP_GREETING` (`onegreet`).

15. **Hold drafts in the Hub until Approve (Cameron, 2026-12-02; migration `hub_252_drafts_hold_until_approve`,
    PROPOSED, not applied).**
    - The cron and Draft a reply make a `pending` row. The draft's subject, body, To and Cc are on the row,
      and no Gmail call is made.
    - **This reverses the 2026-11-18 rule** that hub_drafts never holds draft text. Only the service role
      reads the four new columns: authenticated staff keep SELECT on every other column.
    - **On a pending draft:**
      - Edit saves the text (and To and Cc when changed) in the Hub only.
      - Redraft replaces the stored text only.
      - Reject records its lesson and calls nothing in Gmail.
      - **Approve** is the only path to Gmail. It saves the reply-all as a Gmail draft in the thread, and the row
        becomes `approved`. If Gmail fails, the draft stays `pending` with its text.
    - **Handled:** a pending draft on the emails it closes becomes `rejected`, with no lesson.
    - Drafts already in Gmail (`drafted`, `approved`, `edited`) work as before. Pending counts in Needs review.
    - **Pane hints:** "Held in the Hub. Approve to save it as a Gmail draft." Once approved: "Saved as a Gmail draft
      in this thread."
    - Until hub_252 is applied, the cron cannot write a pending row (the columns are missing). So hub_252 goes on
      both databases before this merges.
    - Checks: `D_HOLD_NO_GMAIL` (`holdoff`), `D_APPROVE_CREATES` (`editcreates`) and `D_REJECT_PENDING`
      (`rejectgmail`). Restated: `D_THREAD`, `D_NOTEXT`, `D_SKIP`, `D_TOPICS_DRAFTED`, `D_REAL_PERSON`,
      `D_ALL_CATEGORIES`, `D_AUTO_SETTING`, `D_ON_DEMAND`, `D_PRIVATE`, `D_NEEDS_REVIEW` and `D_SIGNOFF_OWNER`.

## 3. Files

| File | Change |
|---|---|
| `supabase/migrations/hub_251_priority_feedback_v2.sql` | Agent columns on `hub_mail_messages`; `hub_priority_feedback` recreated |
| `src/lib/mail/priority.ts` | New reason keys and labels; `loadCorrections` (same connection, three tiers, 15); `correctionsBlock`; `applyGuide` and `guideLines` removed |
| `src/lib/mail/triage.ts` | System prompt paragraph; `<past_corrections>` block; `fence` covers both tags |
| `src/lib/mail/sync.ts` | `triageOne` loads corrections, writes `agent_*`, and updates only rows with `triaged_at` null |
| `src/app/api/mail/messages/route.ts` | PATCH priority, category and reason; no-change path; the feedback row; GET returns `agent_priority`, `agent_category`, `priority_source` |
| `src/components/mail/priority-pill.tsx` | Panel with category, new reasons, "I set:", phone bottom sheet |
| `src/app/(dashboard)/mail/page.tsx`, `src/components/mail/review-pane.tsx` | Pass the agent values; update the category on save; Handled replaces Done on every row, in every view |
| `src/lib/drafts/inbox.ts` (`reviewQueue`) | Needs review leaves out messages whose status is `done` |
| `src/lib/mail/handled-client.ts` | `markStatus` and `handledFromPane`: the one status call the row and the pane share |
| `src/components/mail/review-pane.tsx` | Handled (or Reopen) at the bottom of every pane; "I answered it, dismiss" removed |
| `src/lib/drafts/inbox.ts`, `src/components/mail/learning-tab.tsx` | Read the new feedback columns |
| `scripts/mail/priority-tamper.cjs` | New harness (section 4) |
| `scripts/drafts/drafts-tamper.cjs` | `D_PRIORITY_GUIDE` and `guideanycat` removed: they tested the override that ruling 6 removes. What triage reads is now `P_SAME_CONNECTION_ONLY`. |
| `scripts/agent/lib/harness.cjs` | Compiles `app/api/mail/messages/route.ts`, so the harness drives the real route |
| `scripts/verify.cjs` | Register the harness and its selectors; drop `guideanycat` |

## 4. Harness `scripts/mail/priority-tamper.cjs`

The red sets below are declared from the intent of each check, before any run. The selectors are
disjoint.

| Selector | Tamper | Red set (only) |
|---|---|---|
| `badvalue` | The PATCH validator accepts any priority, category or reason | `P_REJECT_INVALID` |
| `nochange` | A save that changes nothing still inserts a feedback row | `P_NOCHANGE_NO_ROW` |
| `crossconn` | `loadCorrections` drops the `connection_id` filter | `P_SAME_CONNECTION_ONLY` |
| `agentwrite` | The user save also writes `agent_priority` | `P_AGENT_PRIORITY_KEPT` |
| `handledfx` | Marking Handled also inserts a feedback row and calls the Gmail client | `P_HANDLED_NO_SIDE_EFFECTS` |
| `panereject` | The pane's Handled also rejects the draft through the drafts route | `P_PANE_HANDLED` |
| `threadall` | Handled closes every open email in the thread, including later ones | `P_THREAD_EARLIER` |
| `1` | All of the above | the seven checks above |

`P_HANDLED_NO_SIDE_EFFECTS` sends PATCH `{id, status: 'done'}` against a stubbed database and a stubbed
Gmail module. It is green only when the message's status is `done`, `hub_priority_feedback` gained no
row, and the Gmail stub recorded zero calls.

`P_PANE_HANDLED` runs `handledFromPane` on a pane with a draft waiting and on a flagged one. It is green
only when exactly one request per pane was sent: PATCH `/api/mail/messages {id, status: 'done'}`, with no
drafts route call (so no rejection and no lesson). What that PATCH writes is
`P_HANDLED_NO_SIDE_EFFECTS`'s, which keeps the two disjoint.

`P_THREAD_EARLIER` marks the middle one of three open emails in a thread Handled. It is green only when:
- the middle email and the earlier one close
- the later one stays open
- the same thread id in another mailbox stays open
- `closed` lists exactly the two closed ids
- the earlier email gets no feedback row, and its draft and lesson are unchanged

The untampered run exits 0. Each check sits in its own block. For example, `P_REJECT_INVALID` sends
only invalid bodies, so the other tampers cannot reach it.

## 4a. Ruling 12: files and checks

| File | Change |
|---|---|
| `src/lib/drafts/rules.ts` | `hardStopExcept`, `flagOf`, the labels, `STATED_FIGURE`, `CRISIS_LINE`, `withCrisisLine`; `validateCompose` takes the email's class |
| `src/lib/drafts/compose.ts` | `sensitiveBlock`; `compose` drafts a reply's sensitive class instead of stopping, and returns `sensitive` |
| `src/lib/drafts/support.ts` | The drafted row keeps the class; crisis set to urgent; Draft a reply drafts a `needs_person` row in place |
| `src/lib/drafts/review.ts` | Redraft keeps the class |
| `src/lib/mail/sync.ts` | Triage sets a crisis email to urgent |
| `src/lib/drafts/inbox.ts`, `src/app/api/mail/messages/route.ts` | The flag on the list (`draft_flag`), in the pane and on Learning lessons; Draft a reply offered on `needs_person` |
| `src/components/mail/review-pane.tsx`, `src/app/(dashboard)/mail/page.tsx`, `src/components/mail/learning-tab.tsx` | The label, the badge, the lesson tag; the needs_person note |
| `scripts/drafts/drafts-tamper.cjs`, `scripts/mail/priority-tamper.cjs`, `scripts/verify.cjs` | Checks below |

The red sets are declared from intent. `D_STOP` (the old "hard stop means no draft") is retired, and
`D_REDRAFT_HARDSTOP` and `D_ON_DEMAND` are restated for the new rule.

| Selector | Tamper | Red set (only) |
|---|---|---|
| `cronunlabeled` | A newly drafted row drops its class | `D_SENSITIVE_DRAFTED`: the cron drafts a clinical, a legal, a financial and a crisis email under their instructions and labels each |
| `no988` | The crisis line is not added | `D_CRISIS_988`: a crisis email is urgent, and its Gmail draft names 988 (and 911) above the sign-off, even when the model left it out |
| `noamount` | The money, percent and dosage screen is skipped | `D_SENSITIVE_SCREEN`: a reply stating $50, 20% or 5 mg is refused, with no Gmail draft and `needs_person` with its class |
| `redraftblind` | The redraft composes from the note, not the email | `D_REDRAFT_SENSITIVE`: a redraft of a financial email keeps its class and instruction |
| `ondemandoff` | Draft a reply ignores drafting mode | `D_ON_DEMAND`: Draft a reply drafts a clinical email, and drafts a pre-ruling `needs_person` row in place with its class |
| `handledlesson` | Handled rejects a sensitive or crisis draft with a lesson | `P_HANDLED_SENSITIVE_NO_LESSON`: Handled on a sensitive draft and on a crisis draft leaves each row as it was, with no lesson |
| `supportonly` | The default auto list is participant_support only | `D_ALL_CATEGORIES` (restated): the cron drafts lead, participant_support, scheduling, partner_outreach and personal emails by default; newsletter and vendor_billing are neither drafted nor read |
| `crisisskip` | The cron never looks outside the auto list | `D_CRISIS_ANY_CATEGORY`: a crisis email filed under newsletter is drafted under the crisis instruction (its label is asserted by `D_SENSITIVE_DRAFTED`); an urgent newsletter that is not crisis is closed as skipped and never drafted |

The crisis label is asserted in `D_SENSITIVE_DRAFTED`, not in `D_CRISIS_988`, so `cronunlabeled`
reddens one check only.

## 5. Not in this build

Drafts and Approve/Edit/Reject/Redraft (build 2), lessons (build 3), the Learning page redesign,
sender-rule suggestions and the scorecard (build 4).
