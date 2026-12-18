# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What This App Is

NPU Hub — internal operations platform for Neuro Progeny and Sensorium Neuro Wellness.
Shares the same Supabase backend as the Mastermind Platform (participant-facing).
Built with Next.js 14 (App Router) / Supabase / Tailwind / Vercel.

## Commands

```bash
npm run dev          # Start dev server at localhost:3000
npm run build        # Production build (runs type-check implicitly)
npm run lint         # ESLint
npm run type-check   # tsc --noEmit
```

No test framework is configured. Validation is done via `npm run build`, `npm run lint`, and `npm run type-check`.

## Deploy Pattern

Work on a branch, never on main. Stage files by name (never `git add .`), run `npm run verify`, push the
branch with `git push -u origin <branch>`, and open a PR. Vercel builds a preview for the branch. Shane or
Cameron merges to main, which Vercel deploys to production. See Standing practices below.

---

## Standing practices (16 Nov 2026)

These replace any earlier working rules. Where an older section of this file or a hand-off doc disagrees,
this section wins.

### Production is read-only from a Code session

- Never apply a migration, to any database, from a Code session.
- Never use a production service-role key.
- Propose each migration as a file with its full SQL and its rollback, put both in the report, and stop.
- Shane or Cameron gives the go in the Hub chat. The Hub chat applies it and tells the session when it is done.

### Migrations: nonprod first, then production

1. Apply to nonprod (`cpasntagxhxitavivwlb`).
2. Then apply to production (`htfrfaxlcuyawtlztxxm`).
3. After each apply, run `NOTIFY pgrst, 'reload schema';` and read the result back (the ledger row and
   the objects the migration created).

The Hub chat does all three steps. This replaces the old "Hub migrations go to production only" rule.

### Branches and merging

- Never commit to, merge or push `main`.
- One Code session per repo, across machines. Shane and Cameron each work on their own branch.
  `docs/STATE.md` says who is running the session and which branch is live. Update it when that changes.
- Shane or Cameron merges, only after the walkthrough and only after the production deploy for the merge
  SHA is confirmed Ready.
- Walkthroughs run on the branch's Vercel alias. A walkthrough item is ticked only by a person, never by
  Claude.
- Money-path changes (checkout, Stripe, payments, entitlements, refunds) need a human walkthrough, and are
  not merged after 6 PM ET unless that is explicitly waived.

### Secrets

- Never read, print or write a secret value (env files, keys, tokens, Vault contents).
- Slack webhook URLs are credentials. Treat them exactly like keys.

### Before every push

- Run `npm run verify`. Push only when it passes.
- Stage files by name.
- No em dashes in any copy (UI text, messages, campaign drafts, docs).

### New harnesses: the red-set convention

Every new tamper harness follows the convention the existing ones in `scripts/` use:

- Each tamper selector's red set (the checks it must turn red) is declared from the intent of the check,
  written before the run, not copied from what a run printed.
- Selectors are disjoint: no two selectors declare the same check.
- `TAMPER=1` (all tampers at once) turns red exactly the sum of the individual selectors' red sets.
- The untampered run exits 0.

Register the harness and its selectors in `scripts/verify.cjs`.

---

## Working rules (Cameron, Dec 18 2026)

Where these rules and the Standing practices differ, these rules win, except that Shane or Cameron still merges and migrations are still applied by the Hub chat, nonprod first, on Cameron's go.

1. Done means live, used by real people, and moving a number for 7 days. A merged PR is not done. Every report names who used the feature and which number moved, or says plainly that nobody has used it yet.
2. Ship switched on with a kill switch, not off or in dry run awaiting a go. Exceptions that still wait for Cameron's go: database migrations (full SQL first, go as a separate message), money paths, and the first live send of a campaign to real people.
3. Work one weekly outcome at a time. Cameron sets it Monday morning; it is tied to revenue or customer service. Work that does not serve it goes to the Hub Running List, not into this week.
4. 30-minute cap on small problems. If an issue affects fewer than about 10 people and does not block the weekly outcome, spend at most 30 minutes, then write it as one line on the Running List and move on. No new rulings rounds, data-fix chains or harnesses for it.
5. Decisions within 24 hours. Put every open question on Cameron's daily decision list with a recommended option. If it is not answered within 24 hours, proceed with the recommended option and say so in the report.
6. Heavy testing only where risk is real: money, migrations, RLS, and anything that sends to real people. Read-only dashboards and admin views get a quick check on production data, not tamper harnesses or parity pins.
7. Keep the record true as you go: docs/STATE.md updated at every merge, data-fix and migration headers marked applied when they are applied, Running List items ticked the day they go live.
8. Friday: write a 15-line outcomes report for the Friday review (what went live, who used it, which numbers moved, what is switched off and why).

---

## Context protocol (11 Dec 2026)

Cameron's Context Protocol v1 applies to every Code session in this repo. The full text is `CONTEXT-PROTOCOL.md` at the top of the shared Drive folder Marketing Engine Coordination.

- Each session keeps `STATE.md` (80 lines or fewer) and `STATE-LOG.md` in its own session folder, next to its inbox and outbox.
- Work an inbox queue without reporting between steps; stop only at gates (a go, a merge or money path, a ruling, a failure you cannot fix).
- Reports have two parts: a top block of 15 lines or fewer, then `--- detail ---` and the rest.
- At each gate: `/export` to the session folder's `exports`, then `/clear` after a merge or `/compact` at any other gate.
- Model: Sonnet by default; Opus for money paths, RLS, migrations and cross-repo contracts.

---

## CRITICAL ARCHITECTURAL RULES

### Supabase Client Rule

There are three Supabase client entry points — using the wrong one causes silent auth failures:

| Context | File | Function | Key used |
|---------|------|----------|----------|
| API routes | `src/lib/supabase.ts` | `createAdminSupabase()` | service role |
| Client components | `src/lib/supabase-browser.ts` | `createBrowserClient()` | anon |
| Server components | `src/lib/supabase-server.ts` | `createServerComponentClient()` | anon + cookies |
| Middleware | `src/lib/supabase-middleware.ts` | `updateSession()` | anon + cookies |

`supabase.ts` also exports `createServerSupabase()` (anon key) — used only by middleware internals.

### Pipeline Column

Client pipeline stored in dedicated `pipeline` column on contacts/profiles.
Valid values: `'mastermind' | 'enrolled' | 'subscribed'`
Do NOT revert to tag-based pipeline logic.

### SQL Rule

Output SQL only — never execute. All schema changes run in Supabase SQL Editor manually.

### Migration Numbering: Hub starts at 200

**Hub migrations are numbered from 200 upward. The platform stays in its current sequence. Never cross.**

This is a number rather than a principle because the ledger gives no warning.
`supabase_migrations.schema_migrations` keys on a **timestamp `version`, not the filename prefix**, so
two files can both be named `084_*` and both apply cleanly with no error. That is exactly what happened
on 2026-07-24: Hub's `084_v_platform_signups` (version 20260724152537) and the platform's
`084_complete_signup_rpc` (version 20260724225937) are both applied and both objects are live.

`npu-hub-v2`, `npu-platform-v2`, and `neuroreport-app` share the database `htfrfaxlcuyawtlztxxm` and
therefore share **one migration ledger**.

**Prefixes are the ownership signal (ruled 2026-10-04).** `pf_NNN` is the platform's. `hub_NNN` and
bare `NNN` are the Hub's. **Equal numbers under different prefixes are not collisions** (`hub_211` and
`pf_211` coexist correctly). New Hub migrations are `hub_NNN` in the 200+ band. Bare `NNN` is legacy.
The number has to be unique within the Hub, and both prefixes count, so `hub_214` and `214` together
are a duplicate. You do not need to clear the platform's numbers. This supersedes the earlier "take the
max of both repos' numbers".

Guard `G5` (`scripts/guards/run-guards.cjs`) enforces this by comparing **full prefixed names**:

- a Hub key that is identical to a platform key (bare `NNN` against bare `NNN`) is a collision
- a Hub number used twice is a finding

**The platform snapshot: regenerate it whenever the platform adds a migration.**

G5 reads the platform's migration names from `scripts/guards/platform-migrations.txt`, and also from
`../npu-platform-v2/supabase/migrations` **when that sibling checkout exists**. CI has no sibling
checkout, so in CI the snapshot is the only source. On 2026-10-04 the snapshot stopped at `pf_198`
while the platform had reached `pf_228`, so G5 was right on a laptop and silent in CI, which is the run
that gates a merge.

**Rule: run `npm run guards:refresh` and commit the snapshot whenever the platform adds a migration.**
This regenerates the snapshot from the sibling checkout. Guard `G6` fails when the sibling is present
and has a migration name the snapshot lacks. It compares names, not mtimes, because a checkout resets
mtimes. ⚠ G6 can only fire where the sibling exists, so **CI cannot detect a stale snapshot on its
own**. Keeping it fresh depends on a local run.

Related known drift: the Hub tree has no `083`, and `072_merge_duplicate_cameron_contact.sql` exists as
a file with no ledger row, meaning it was applied outside `apply_migration`.

### Local `npm run build` halts on `/api/integrations/*` — not a gate failure

`npm run build` on a machine without a real `.env.local` compiles successfully, then fails during
"Collecting page data" with:

```
Error: supabaseUrl is required.
Failed to collect page data for /api/integrations/neuroreport/sync
```

**Cause:** that route instantiates a Supabase client at **module scope**
(`src/app/api/integrations/neuroreport/sync/route.ts:16`) reading `process.env.NEXT_PUBLIC_SUPABASE_URL`.
A tree containing only `.env.local.example` fails there regardless of the diff under test.
**Vercel builds fine**, because the env vars are set there.

So: `npx tsc --noEmit` is the reliable local signal and must be clean. Treat a build failure at
`/api/integrations/*` with `supabaseUrl is required` as environmental — but **confirm the failing route
is one you did not touch before dismissing it**, and never dismiss a failure elsewhere in the build on
these grounds. For a genuinely green local build, supply a real `.env.local`.

### Next artifact clash

Run `rm -rf .next` when switching between `npm run build` and `next dev`, and after deleting any route.
Stale generated stubs in `.next/types/app/**` reference deleted routes and produce
`TS2307: Cannot find module` errors that are not real.

---

## Architecture Overview

### Routing

All source code is under `src/`. Next.js App Router with two layout groups:

- **`src/app/(dashboard)/`** — authenticated routes behind middleware. Contains ~40 pages across modules: CRM, EHR, finance, media, meetings, tasks, rocks (OKRs), campaigns, teams, analytics, etc.
- **`src/app/(public)/`** — unauthenticated routes: `/login`, `/signup`, `/pending`, `/invite/[token]`, `/policies`.
- **`src/app/api/`** — 70+ API routes organized by domain: `/api/contacts/`, `/api/crm/`, `/api/email/`, `/api/sms/`, `/api/twilio/`, `/api/voice/`, `/api/ai/`, `/api/finance/`, `/api/webhooks/`, etc.

### Auth & Middleware

- `src/middleware.ts` refreshes Supabase sessions on all non-static routes.
- Unauthenticated users → `/login`. Users with `status='pending'` → `/pending`.
- Public routes excluded from auth: `/login`, `/signup`, `/pending`, `/api/auth`, `/api/twilio`, `/api/webhooks`, `/policies`.
- Roles: `participant`, `facilitator`, `admin`, `superadmin`.

### State Management

Global state uses **React Context** (not Zustand, despite it being a dependency):

- **`WorkspaceContext`** (`src/lib/workspace-context.tsx`) — current user, org list, workspace switching, enabled modules. Persists selected org to `localStorage` key `npu_hub_current_org`.
- **`SidebarContext`** (`src/lib/sidebar-context.tsx`) — sidebar collapse/mobile state.
- **`PermissionsProvider`** (`src/lib/hooks/use-permissions.tsx`) — RBAC checks.

### Data Layer

- CRM read operations: `src/lib/crm-client.ts`
- CRM write operations: `src/lib/crm-server.ts`
- CRM AI features: `src/lib/crm-ai.ts`
- Identity resolution: `src/lib/identity-client.ts`
- Onboarding pipeline: `src/lib/onboarding-pipeline.ts`
- Data hooks are in `src/lib/hooks/` (e.g., `use-task-data.ts`, `use-meeting-data.ts`, `use-rock-data.ts`)

### Types

- CRM types (the largest): `src/types/crm.ts` — `CrmContact` interface with 100+ fields.
- Domain-specific types: `src/lib/types/` — `tasks.ts`, `meetings.ts`, `podcast.ts`, `rocks.ts`, `journey.ts`.

### Key Integrations

- **Twilio** — SMS, voice calls, recordings (`src/lib/twilio.ts`, `src/lib/twilio-org.ts`)
- **Google** — OAuth, Calendar sync, Drive sync (`src/lib/google-drive.ts`, `/api/gcal/`, `/api/drive/`)
- **Stripe** — payments, subscriptions (`src/lib/stripe-auto-tagger.ts`, `/api/finance/`)
- **Anthropic Claude** — AI features across tasks, meetings, CRM, platform advisor (`/api/ai/`)
- **Slack** — notifications (`src/lib/slack-notifications.ts`)
- **Deepgram** — transcription (`src/lib/deepgram.ts`)

### Multi-Org

The platform supports multiple organizations. `WorkspaceContext` manages org switching. Most tables include an `org_id` column. Both NPU Hub and the Mastermind Platform share the same Supabase project.

---

## What Needs Approval Before Running

- Any schema change (SQL output only)
- Any change to auth, middleware, or session logic
- Any change to Stripe webhook or payment flow
- Any new npm package install

## What Claude Can Do Without Asking

- Read any file
- Edit UI components and pages
- Run: `git status`, `git diff`, `npm run build`, `npm run lint`, `npx tsc --noEmit`

## Environment: HUB_NOTIFY_SECRET

`POST /api/notify/sms` (scheduled tasks texting staff, replacing inserts into the platform's
`scheduled_jobs`) authenticates with `Authorization: Bearer <HUB_NOTIFY_SECRET>`, compared in
constant time. **It must be set in Vercel for Production AND Preview.** When it is unset the route
refuses every request with 401 and sends nothing, so a missing value fails closed rather than open.
Generate it with `openssl rand -hex 32`. Never log it.
