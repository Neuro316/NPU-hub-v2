#!/usr/bin/env node
// scripts/verify.cjs  (npm run verify; also what .github/workflows/verify.yml runs)
//
// Runs the type check, the guards and every pure harness, untampered and with each
// tamper selector. A run passes only when:
//   untampered      exits 0
//   each selector   exits 0 AND printed its "red {...}, declared {...}" line (a crash
//                   also exits non-zero or prints nothing; the line is what proves the
//                   harness reached its own report)
//   guard tampers   exit 3 (the guard's self-test caught that it was disabled)
// Needs no secrets and no network. About 30 seconds, most of it the type check.
const { spawnSync } = require('child_process')
const path = require('path')
const ROOT = path.resolve(__dirname, '..')

const run = (cmd, args, env = {}) => {
  const r = spawnSync(cmd, args, { cwd: ROOT, env: { ...process.env, ...env }, encoding: 'utf8', shell: false })
  return { code: r.status, signal: r.signal, error: r.error ? String(r.error.message || r.error) : null, out: `${r.stdout || ''}${r.stderr || ''}` }
}
/** Why a child failed, always non-empty: exit code, signal (a kill, e.g. out of memory, sets status to null), and spawn error. */
const why = (r) => `exit code ${r.code === null ? 'none' : r.code}, signal ${r.signal || 'none'}${r.error ? `, spawn error ${r.error}` : ''}`
const HARNESSES = [
  { file: 'scripts/resources/send-links-tamper.cjs', selectors: ['othercontact', 'nofirst', 'retiredok', 'previewmint', 'keeplinks', 'filesbreak', 'nosig', 'promo', '1'] },
  { file: 'scripts/comms/trail-write-check.cjs', selectors: ['bodyuser', 'ignoreoff', '1'] },
  { file: 'scripts/comms/actor-tamper.cjs', selectors: ['outnull', 'answered', 'cellany', 'notebody', 'movebody', 'unknownsys', 'forge', '1'] },
  { file: 'scripts/marketing/pure-tamper.cjs', selectors: ['flagson', 'placeholder', 'svixopen', 'redirect', 'nostop', 'onefail', 'unsubreq', 'noescape', 'stopmerged', 'connected', 'optout', 'nocap', 'footwhy', 'footaddr', 'nopreview', 'nolink', 'relink', 'mergelink', '1'] },
  { file: 'scripts/marketing/entry-wiring-tamper.cjs', selectors: ['nocall', 'mergeorder', 'importoptin', 'nosummary', 'hardcoded', 'consent', 'cached', '1'] },
  { file: 'scripts/marketing/smart-list-tamper.cjs', selectors: ['emptyall', 'missingyes', 'unknownyes', 'anyall', 'nonepass', 'activity', 'consent', 'nocheck', 'tagsany', 'phoneany', 'emailany', 'stageanywhere', 'boardany', '1'] },
  { file: 'scripts/import/import-tamper.cjs', selectors: ['emailcase', 'phonefirst', 'overwrite', 'dupposition', 'nowcreated', '1'] },
  { file: 'scripts/marketing/activity-log-tamper.cjs', selectors: ['rawcols', 'refraw', 'actorraw', 'readold', 'orderold', 'keepbody', '1'] },
  { file: 'scripts/marketing/lead-device-tamper.cjs', selectors: ['testwrites', 'notest', 'noreplay', 'truthy', 'optout', 'noresult', 'secretopen', 'anypreview', 'sameorigin', 'connect', 'nonce', 'hotall', 'factsall', 'logname', 'overwrite', 'nofill', 'nocas', 'nosuppress', 'checkopen', 'nonote', 'noother', 'noidentity', 'retrytest', 'noclaim', 'purgesoon', '1'] },
  { file: 'scripts/marketing/pipeline-positions-tamper.cjs', selectors: ['loosename', 'guess', 'keeparch', 'orgopen', 'actorbody', 'removeall', 'nowarn', 'payfail', 'mirrorloop', 'mirrorall', 'nosignedup', 'viewopts', 'idcols', 'configonly', 'columnall', '1'] },
  { file: 'scripts/marketing/lead-origin-tamper.cjs', selectors: ['anyhost', 'hubhost', 'anypath', 'looseorg', 'keepcook', 'noapi', '1'] },
  { file: 'scripts/marketing/form-placement-tamper.cjs', selectors: ['noplace', 'existing', 'anyoutcome', 'fallback', '1'] },
  { file: 'scripts/marketing/lead-capture-tamper.cjs', selectors: ['anyorigin', 'nohoneypot', 'anysource', 'looseemail', 'loosephone', 'blankwins', 'rawlike', '1'] },
  { file: 'scripts/marketing/speed-to-lead-tamper.cjs', selectors: ['quietoff', 'urgentall', 'noescape', 'truthy', 'resend', 'logname', 'widen', 'noexit', 'placelive', '1'] },
  { file: 'scripts/marketing/flags-off-parity.cjs', selectors: ['outside', 'untouched', '1'] },
  { file: 'scripts/agent/claims-tamper.cjs', selectors: ['emdash', 'certified', 'noboundary', 'stopline', 'program', 'version', '1'] },
  { file: 'scripts/agent/validator-parity.cjs', selectors: ['message', 'delay', 'lower', 'slug', '1'] },
  { file: 'scripts/agent/golden-goals.cjs', selectors: ['noresolve', 'connectedany', 'nosms', 'nosender', 'noconsent', 'noclaims', '1'] },
  { file: 'scripts/agent/adversarial-tamper.cjs', selectors: ['sendtool', 'unknowntool', 'livefield', 'nowrap', 'reqdata', 'formsrc', '1'] },
  { file: 'scripts/agent/contract-tamper.cjs', selectors: ['channel', 'taskkind', 'block', '1'] },
  { file: 'scripts/agent/caps-tamper.cjs', selectors: ['nostep', 'nocap', 'session', 'rate', 'cheap', 'rawmicros', '1'] },
  { file: 'scripts/agent/leak-tamper.cjs', selectors: ['star', 'passthrough', 'noscrub', 'colleak', '1'] },
  { file: 'scripts/agent/flag-off-parity.cjs', selectors: ['noflag', 'nosuper', 'touch', '1'] },
  { file: 'scripts/agent/guide-tamper.cjs', selectors: ['nocite', 'anytarget', 'anyroute', 'noflag', 'nogap', 'leakctx', 'dash', 'writetask', 'policyopen', 'stubprod', 'anytag', 'clickme', '1'] },
  { file: 'scripts/agent/scope-tamper.cjs', selectors: ['approveorg', 'steporg', 'taskorg', 'pagesorg', 'pubdraft', 'pubflag', 'pubform', 'noreview', 'nocaller', '1'] },
  { file: 'scripts/agent/task-notify-tamper.cjs', selectors: ['importsms', 'deep', 'directtask', '1'] },
  { file: 'scripts/agent/review-gates-tamper.cjs', selectors: ['noguard', 'failopen', 'positional', 'nohash', 'editkeeps', '1'] },
  { file: 'scripts/agent/org-keys-tamper.cjs', selectors: ['lookuporg', 'status400', 'enrollseq', 'enrollwho', '1'] },
  { file: 'scripts/agent/shell-panel-tamper.cjs', selectors: ['unmount', 'secondpanel', 'resetkeeps', 'typedq', 'noclear', 'nosidebar', 'keepprev', 'capsflag', 'hidealways', 'launcherpos', 'builderguide', '1'] },
  { file: 'scripts/agent/help-ci.cjs', selectors: ['orphan', 'ghost', 'badref', 'dash', 'banned', 'stale', '1'] },
  { file: 'scripts/click-to-call/c2c-tamper.cjs', selectors: ['wrongorg', 'nophone', 'suppressed', 'dnclist', 'nostaffphone', 'ratelimit', 'flagoff', 'allowlistonly', 'notallowlisted', 'quiethoursblock', 'dialfirst', 'sigcore', 'sigbridge', 'sigstatus', 'staleswitch', 'entryevent', 'inboundroute', 'directionin', 'recording', 'forgedline', 'inactiveline', 'novoice', 'defaultshift', 'storagecrash', 'singleselect', 'rawline', 'eligibleorg', 'unverified', '1'] },
  { file: 'scripts/click-to-call/parity.cjs', selectors: ['outside', 'untouched', 'webhook', '1'] },
  { file: 'scripts/org-settings/credentials-tamper.cjs', selectors: ['dropfield', 'noredact', 'rawread', 'bodyurl', '1'] },
  { file: 'scripts/settings/browser-writes-tamper.cjs', selectors: ['plantorg', 'plantteam', 'clientimport', 'weak', '1'] },
  { file: 'scripts/notify/notify-tamper.cjs', selectors: ['early', 'normaltext', 'holdurgent', 'twice', 'noowner', 'subject', 'sendpreview', 'allmail', 'closedbadge', 'briefimport', 'taskbyuser', '1'] },
  { file: 'scripts/notify/q34-tamper.cjs', selectors: ['appcount', 'stuckanyorg', 'cronback', 'noemail', '1'] },
  { file: 'scripts/resources/resource-tamper.cjs', selectors: ['retiredgo', 'wrongcontact', 'sends', 'openread', 'storeip', 'rawtime', '1'] },
  { file: 'scripts/mail/mail-search-tamper.cjs', selectors: ['otherowner', 'storesbody', 'bodyinlist', 'nosecretcheck', 'logsterms', 'hidesbroken', 'norate', '1'] },
  { file: 'scripts/mail/priority-tamper.cjs', selectors: ['badvalue', 'nochange', 'crossconn', 'agentwrite', 'handledfx', 'panereject', 'threadall', '1'] },
  { file: 'scripts/mail/mail-token-tamper.cjs', selectors: ['vaultblip', 'transientbroken', 'grantignored', 'skiperror', 'wrongreason', 'emptytoken', 'recheck_once_per_day', '1'] },
  { file: 'scripts/marketing/test-drive-tamper.cjs', selectors: ['exitfortest', 'delayfortest', 'realskip', 'skipgate', 'norecord', 'hideended', '1'] },
  { file: 'scripts/marketing/send-mode-tamper.cjs', selectors: ['nohold', 'autodefault', 'noadvance', 'nogate', 'noexit', 'nolesson', 'noclose', 'consentfree', 'keepended', 'relist', '1'] },
  { file: 'scripts/marketing/gate-cap-tamper.cjs', selectors: ['capall', 'livetoo', 'anyone', 'otherchange', 'badrollback', '1'] },
  { file: 'scripts/marketing/gate-exempt-tamper.cjs', selectors: ['noexempt', 'exemptall', 'otherorg', 'defaulttrue', 'broadcastexempt', 'otherchange', 'badrollback', '1'] },
  { file: 'scripts/crm/contact-fixes-tamper.cjs', selectors: ['olderwins', 'rawquery', 'oldcounts', 'countprivate', 'noswitch', 'ignoreid', '1'] },
  { file: 'scripts/texts/text-status-tamper.cjs', selectors: ['backwards', 'failedback', 'deliveredback', 'race', '1'] },
  { file: 'scripts/drafts/drafts-tamper.cjs', selectors: ['wrongthread', 'sends', 'storetext', 'nothanks', 'keepquote', 'showprivate', 'ignoremode', 'needsall', 'editsends', 'redraftblind', 'rejectat', 'panesees', 'retiredback', 'listedignored', 'listedanyone', 'listededits', 'inlinerule', 'supportonly', 'ondemandoff', 'fourtimes', 'cameronalways', 'linkhidden', 'autoignored', 'topicstop', 'nocare', 'lowdrafted', 'noreplyall', 'selfcc', 'editdropcc', 'onegreet', 'holdoff', 'editcreates', 'rejectgmail', '1'] },
  { file: 'scripts/marketing/checkout-link-tamper.cjs', selectors: ['nofunnel', 'keepquery', 'anyslug', 'nowindow', 'noholdfall', '1'] },
  { file: 'scripts/touchpoints/touchpoints-tamper.cjs', selectors: ['bookskip', 'mailskip', 'cardback', 'courseskip', 'discskip', 'discmissed', 'twice', 'noclearmove', 'letin', 'readsubject', 'dailyagain', 'staff_second_email', 'staff_mailbox_address', 'duplicate_pair', 'clear_on_staff', 'other_org_admin', 'reopen_after_clear', 'txtpostempty', 'allnew', 'callnoclear', 'oldclock', 'beforeeight', 'textletin', 'timelineeveryrun', 'pauseignored', 'itemsagain', 'nocover', 'modessilent', 'emailday', 'mailnoreply', 'mailanytime', 'mailbroadcast', 'offignored', 'nowindow', 'anyemail', 'nolink', 'allcounted', 'perkind', '1'] },
  { file: 'scripts/touchpoints/held-email-tamper.cjs', selectors: ['nomove', 'nocover', 'dropnothread', 'closedok', 'handledok', 'nodraftflag', 'taskwrite', 'offsurfaced', '1'] },
  { file: 'scripts/resolve/resolve-tamper.cjs', selectors: ['notimeline', 'textposts', 'touchraise', 'stlscan', 'noreopen', 'manualnoop', 'noreturning', 'rawassignee', 'perlogin', 'noreturnrow', 'cardhides', 'norestore', 'resolvedblocks', 'onecard', 'reopenone', 'nocarry', 'textnoreopen', 'callnoreopen', 'emailreopens', 'touchnoemail', '1'] },
  { file: 'scripts/health/hub-health-tamper.cjs', selectors: ['ciok', 'deploywarn', 'prsgreen', 'oneway', 'guardsok', 'xregslow', 'crmok', 'smsmiss', 'emailmiss', 'slackmiss', 'mailwarn', 'platslow', 'realert', 'changequiet', 'noclear', 'platcompare', '1'] },
  { file: 'scripts/comms/recent-email-tamper.cjs', selectors: ['eight', 'oldest', 'permessage', 'showall', 'summary', 'noalt', '1'] },
  { file: 'scripts/comms/comms-tamper.cjs', selectors: ['privateopen', 'body', 'browserread', 'lifecycleall', 'nomerged', 'noalt', '1'] },
  { file: 'scripts/metrics/home-kpis-tamper.cjs', selectors: ['kpiaccess', 'kpinodata', 'kpinotarget', 'kpiorder', '1'] },
  { file: 'scripts/metrics/touch-tamper.cjs', selectors: ['sharedonly', 'readbody', 'countdry', 'nodelivered', 'tilebefore', 'stlimport', 'tilelength', 'tileimport', 'alertimport', '1'] },
  { file: 'scripts/lifecycle/lifecycle-tamper.cjs', selectors: ['liveany', 'leadnostage', 'tagover', 'phasemix', 'backward', 'coachbuys', 'closeall', 'early', 'idle4', 'dryapply', 'scanimport', '1'] },
  { file: 'scripts/campaigns/broadcast-tamper.cjs', selectors: ['bc_gate', 'bc_dry', 'bc_dupe', 'bc_batch', 'bc_pause', 'bc_paused', 'bc_deny', 'bc_exclude', 'bc_counts', 'bc_cron', 'bc_ks_after', 'bc_ks_match', 'bc_ks_dupe', 'bc_ks_scope', 'bc_ke_tag', '1'] },
  { file: 'scripts/bookings/lapsed-tamper.cjs', selectors: ['wrong-source', 'confirmed-counted', 'other-ignored', 'moves-back', 'rerun-writes', 'test-placed', 'staff-placed', 'hold-placed', 'on-by-default', 'all-to-sales', 'dry-writes', '1'] },
  { file: 'scripts/pipelines/first-stage-tamper.cjs', selectors: ['first-is-zero', 'name-ignored', 'board-zero', 'import-zero', 'route-zero', 'sms-zero', 'raw-stage-zero', '1'] },
  { file: 'scripts/ads/ingest-tamper.cjs', selectors: ['dedupe', 'first-touch', 'consent-never-downgraded', 'hook-from-ad-name', 'attended-threshold', 'stayed-to-end', 'klaviyo-row-mapping', 'hook-from-utm', 'import-never-enrolls', 'giveaway-eligible', 'test-profile-skipped', 'consent-shown-text', 'env-guard', 'zoom-direct-plan', 'one-lead-per-registrant', 'participant-match', 'report-end-not-now', 'attended-upgrade-only-forward', 'events-auth', 'booking-contact-resolve', 'booking-event-map', 'stage-move-skipped-on-route', 'call-task-eligibility', 'call-queue-order', 'call-outcome-effects', 'discovery-type-filter', 'held-not-noshow', 'comp-excluded', 'family-match', 'idempotent-rerun', 'forward-only', 'window-30-days', 'qualified-lead', 'consent-page-version', 'meta-verify', 'meta-signature', 'meta-page-filter', 'meta-idempotent', 'meta-form-campaign', 'meta-consent-shown', 'meta-field-map', 'workbook-source', 'workbook-consent', 'booked-first-registered-later-counted', 'booking-alone-counted', 'registrant-counted-twice', 'first-touch-overwritten-by-signup', 'repeat-delivery-duplicates', 'backfill-sends', 'staff-test-counted', 'consent-from-browser', 'second-registration-changes-credit', 'other-signups-shown-to-participant', 'lookback-ignored', 'fill-in-overwrites', 'webhook-staff-imported', 'profile-id-none-collides', 'suggestion-auto-matched', 'confirm-writes-other-rows', 'confirm-twice-writes-twice', 'ambiguous-name-preselected', 'pronoun-or-device-not-stripped', 'chat-email-without-registrant-writes', 'chat-text-stored-or-logged', 'staff-or-contractor-eligible', 'winner-drawn', 'undo-removes-other-rows', 'qualified-not-in-sales', 'unqualified-in-sales', 'sales-moved-back', 'rerun-places-twice', 'call-task-created', 'staff-in-sales', 'confirm-skips-sales', 'undo-removes-other-sales-card', 'route-guard-bypassed-for-sales', 'notetaker-counted-as-person', 'first-touch-overwritten', 'latest-touch-not-updated', 'latest-not-older', 'other-type-ignored', 'wnw-in-np-pipeline', 'np-in-wnw-pipeline', 'backwards-move', 'duplicate-contact', 'participant-reads-attribution', 'click-id-never-shown', 'manual-status-overwritten', 'held-without-client', 'missed-before-buffer', 'zoom-error-marks-missed', 'rerun-writes-twice', 'staff-booking-counted', 'email-only-match', 'completed-before-verdict', 'missed-starts-no-show', 'missed-post-drops-lines', 'missed-posts-again', 'missed-posts-before-8', 'missed-posts-over-mark', 'missed-post-lost', 'cyy-held-before-verdict', 'show-rate-ignores-zoom', 'no-meeting-id-marked', 'check-writes', 'check-no-auth', 'check-shows-email', 'check-own-rule', '1'] },
  { file: 'scripts/ads/analytics-tamper.cjs', selectors: ['rowparse', 'w1first', 'baseline', 'include', 'divzero', 'leadaction', 'upsertkey', 'nygate', 'complaint', 'settings', 'tokenleak', 'window', 'once', 'rowsource', 'qualified', 'closerate', 'webspend', 'hooksum', 'marks', 'freq', 'csv', 'speed', 'speedwho', 'margin', 'capioff', 'capihash', 'capiclean', 'capimark', 'attstate', 'prestate', 'revdup', 'winner', 'stayed', 'walkin', 'qualagree', 'bdry', 'bdeliv', 'bbounce', 'bcomplaint', 'bopen', 'bunsub', 'bbooked', 'bsignup', 'bcsv', 'livetoday', 'stale', 'ctrmark', 'exclude', 'excdefault', 'nolead', 'noleadwhere', 'bhookmap', 'bhookbound', 'hooktest', 'h7row', 'workbook', 'hcalls', 'hcost', 'hl2c', 'genrol', 'google', 'gspend', 'wnw', 'hleadsreg', 'gguard', 'gmicros', 'gtotal', 'gbrand', 'gjoin', 'gsecret', 'goidc', 'gsts', 'gbrandutm', '1'] },
  { file: 'scripts/mail/email-group-tamper.cjs', selectors: ['peritem', 'samebox', 'norfc', 'handleone', 'nrnone', 'allclosed', 'percopy', 'ccfirst', 'nomove', 'peeks', 'retriage', '1'] },
  { file: 'scripts/mail/review-tamper.cjs', selectors: ['keepopen', 'draftonly', 'anyreply', 'noreopen', 'nograce', 'nrngmail', 'nrnany', 'notimeline', 'storebody', 'sharedbody', 'nolearn', 'nofallback', '1'] },
  { file: 'scripts/touchpoints/followup-tamper.cjs', selectors: ['inboundfirst', 'replylast', 'nolink', 'noinbound', 'nonesms', 'countengine', 'autosent', 'noclaim', 'skipkeeps', 'noconsent', 'nodnc', 'showprivate', 'nolesson', 'norevert', 'listfollowup', 'clientreach', 'replyconsent', 'anyreply', 'keepopen', 'draftcovered', 'convkeeps', 'convanyreply', 'notneededkeeps', '1'] },
  { file: 'scripts/mail/email-render-tamper.cjs', selectors: ['letscript', 'letremote', 'framescripts', 'keepquotes', 'sametab', 'plainsplit', 'unfolded', 'rawhtml', '1'] },
  { file: 'scripts/campaigns/broadcast-429-tamper.cjs', selectors: ['h_final', 'h_anyfail', 'h_extid', 'h_nocap', 'h_nopace', 'h_requeue', 'h_tagmatch', 'h_holdrow', 'h_holdscope', '1'] },
  { file: 'scripts/marketing/sms-guard-tamper.cjs', selectors: ['keepinactive', 'nowait', 'sendlate', 'anyrule', 'blankjoin', 'anyhost', 'sendheldoff', 'drivewaits', '1'] },
  { file: 'scripts/ads/returning-texts-tamper.cjs', selectors: ['enroll-skipped', 'second-grant', 'revoked-ignored', 'suppressed-ignored', 'dnc-ignored', 'phone-ignored', '1'] },
  { file: 'scripts/ads/campaign-records-tamper.cjs', selectors: ['fb-throws', 'nomatch-first', 'guess-ambiguous', 'kill-ignored', 'form-ignored', 'settings-const', 'pipeline-const', 'import-const', 'sms-const', 'spend-nostart', 'entry-nostart', 'freeze-nosnap', 'frozen-ignored', 'freeze-failure', 'current-wrong', 'order-wrong', 'adstart-optional', 'collide-ignored', 'settings-copy', 'fixed-offset', 'default-drift', 'unwrap-webhook', 'unwrap-meta', 'unwrap-events', 'unwrap-cron-reg', 'unwrap-cron-ev', 'unwrap-staff', 'key-perperson', 'tag-const', 'csv-drops', 'workshop-ignored', 'fallback-dec15', 'unassigned-card', 'unassigned-texts', 'scope-off', 'import-all', '1'] },
  { file: 'scripts/marketing/cyy-throughput-tamper.cjs', selectors: ['onebatch', 'onestep', 'capless', 'retake', 'ignoredelay', 'drivechains', 'nobudget', 'samewave', 'noenroll', 'enrolloff', 'enrolltests', 'enrollthrows', '1'] },
  { file: 'scripts/marketing/compose-consent-tamper.cjs', selectors: ['revokedok', 'nodnc', 'notest', 'strict', 'failopen', 'wrongbasis', 'override', 'ignoreoptout', 'nokind', 'nosentat', 'noerror', 'nofallback', 'doublerow', '1'] },
  { file: 'scripts/marketing/country-consent-tamper.cjs', selectors: ['grantnonus', 'composeopen', 'stalegrant', 'usfirst', 'canarea', 'province', 'countrytext', 'phonecc', 'zipletters', 'tzblind', 'tld', 'nocalifornia', 'unknownopt', '1'] },
  { file: 'scripts/mail/sent-view-tamper.cjs', selectors: ['storealtered', 'storefailed', 'nowho', 'sigfirst', 'nosigempty', 'sigignored', 'sigaddr', 'sigscope', 'blanksig', 'viewraw', 'viewall', '1'] },
  { file: 'scripts/mail/conversations-sent-tamper.cjs', selectors: ['wrongcontact', 'unmark', 'otherroute', '1'] },
  { file: 'scripts/mail/sent-both-tamper.cjs', selectors: ['dropres', 'nosort', 'anycontact', 'nocountres', 'needbody', 'countfailed', 'firstid', '1'] },
]
let fail = 0
const report = (ok, label) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}`); if (!ok) fail++ }

// a 4 GB heap for the type check wherever verify runs (CI and local): tsc has died silently in CI (Running List q28)
const tsc = run(process.execPath, ['--max-old-space-size=4096', path.join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc'), '--noEmit'])
// a non-zero exit OR a kill (status null, e.g. out of memory) fails, and always says which, so a silent death is visible
report(tsc.code === 0, `tsc --noEmit${tsc.code !== 0 ? ` (${why(tsc)})\n${tsc.out.slice(0, 2000) || '(no output)'}` : ''}`)

// the agent's bundled copies of the voice guide and the help articles must match their sources
const gen = run(process.execPath, ['scripts/agent/gen-content.cjs', '--check'])
report(gen.code === 0, `generated agent content is current${gen.code ? `\n${gen.out.slice(0, 500)}` : ''}`)
// Hub Health's build-time repo facts (migration names, guard results) must match the repo
const facts = run(process.execPath, ['scripts/health/gen-repo-facts.cjs', '--check'])
report(facts.code === 0, `Hub Health repo facts are current${facts.code ? `\n${facts.out.slice(0, 500)}` : ''}`)

// the Growth Dashboard's pure rules (targets both ways, product lines, coaching load, work back)
const mc = run(process.execPath, ['scripts/metrics/metrics-check.cjs'])
report(mc.code === 0, `metrics-check${mc.code ? `\n${mc.out.split('\n').filter((l) => /FAIL|Error/.test(l)).join('\n').slice(0, 1500)}` : ''}`)

const g = run(process.execPath, ['scripts/guards/run-guards.cjs'])
report(g.code === 0, `guards${g.code ? `\n${g.out.split('\n').filter((l) => /FAIL|NEW|RED/.test(l)).join('\n')}` : ''}`)
for (const t of ['G1', 'G2', 'G3', 'G4', 'G5', 'G6', 'G7', 'G8']) {
  const r = run(process.execPath, ['scripts/guards/run-guards.cjs'], { TAMPER: t })
  report(r.code === 3, `guards TAMPER=${t} must exit 3 (got ${r.code})`)
}
for (const h of HARNESSES) {
  const u = run(process.execPath, [h.file])
  report(u.code === 0, `${h.file} untampered${u.code ? ` exit ${u.code}\n${u.out.slice(-1500)}` : ''}`)
  for (const s of h.selectors) {
    const r = run(process.execPath, [h.file], { TAMPER: s })
    const line = (r.out.match(/red \{[^}]*\}, declared \{[^}]*\}/) || [])[0]
    report(r.code === 0 && !!line, `${h.file} TAMPER=${s} ${line ?? `NO RED-SET LINE, exit ${r.code}`}`)
  }
}
console.log(fail ? `\nverify FAILED: ${fail}` : '\nverify PASSED')
process.exit(fail ? 1 : 0)
