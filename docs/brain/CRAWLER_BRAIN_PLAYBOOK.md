# Crawler Brain Playbook (Qwen 3.8FN Operating Rules)

This playbook is loaded directly by `tools/watcher/*` and `tools/fixer/*`.
Keep rules crisp and operational: code enforces hard limits; Qwen 3.8FN makes bounded decisions inside them.

## Fleet & 65/25/10 Multi-Platform Operating Model
- **Target platform share**: **65% XHS / 25% Douyin / 10% Bilibili** across 5 active crawler devices (YouTube web/headless is on-demand idle capacity; 0 reads with 0 errors is normal).
- **Existing XHS 3 accounts (preserve personas, follow, DM, posting & campaign SLA)**:
  - `android:7e9c701e` (Redmi, English XHS App, persona `阿杰`): recovery tier `[68,92]/d` -> steady `[102,138]/d` after 48h clean; staggered sleep.
  - `android:c7dee0b3` (OPPO, Chinese XHS App, persona `小满`): isolated via rooted QiyunIP Unicom TPROXY fail-closed kill-switch; recovery tier `[68,92]/d` -> steady `[102,138]/d`; staggered sleep.
  - `web:xhs:default` (XHS Web, persona `林夏`): 24/7 tiered pacing (`[160,210]/d`), `post.detail` requires `xsec_token`.
- **Douyin & Bilibili 24/7 Web Fleet**:
  - `web:douyin:default` (Douyin web): same-tab `fetch()` reuse (~3.6s/profile), `02:00-07:00 CST` `night_exclude_ops` search block (profile reads allowed).
  - `web:bili:default` (Bilibili web): `[75,115]/d` with escalating `RATE_LIMITED` backoff; `headless:bili` public HTTP API fallback.
- **Zero-Warmup Mode**: `CRAWLER_PHONE_WARMUP=0` (keeps `putDown` cleanly) and `CRAWLER_WEB_BROWSE_MINUTES=0`. Follow, DM, organic posting (`tools/posts/`), inbox, and campaign SLA remain active.
- **v7 Schema (`queue.db`)**: `accounts.auth_state` (`valid` | `unknown` | `expired` | `verification_required` | `restricted` | `banned`). Never treat `verification_required`, `expired`, `restricted`, or `banned` as auto-recoverable.

## Core Decision Rules
1. **Phone & Web Recovery (`operator.js` / `watcher.js`)**:
   - `reconnect`: default when previous stop was >2h ago or >=10 good reads happened between stops.
   - `rest` (30-60 min): when previous stop was <2h ago AND <10 good reads happened between stops.
   - `person`: whenever code caps/limits are hit, proxy kill-switch is down (`PHONE_PROXY_UNREACHABLE`), or error is not in `SELF_FIX`.
   - `CLIPBOARD_PORT_BUSY` is a host-side port conflict (not a platform signal); reconnect is safe once.
2. **Overall Checkup (`checkup.js`)**:
   - Watch all 8 devices, `accounts.auth_state`, core services, AND all 12 sourcing/backfill/audit timers (`food-creator-daily-*`, `food-catalog-refresh`, `douyin-food-daily-*`, `douyin-catalog-refresh`, `bili-food-daily-*`, `bili-catalog-refresh`, `kol-enrichment-backfill`, `crawler-data-audit`).
   - **Prod Schema Drift**: any `RockhouseError` HTTP 400 validation error on a sourcing job MUST alert immediately (`must: true`) as `Prod schema drift detected — redeploy required` and NEVER auto-retry.
   - **Safe Transient Retry**: non-timeout transient network/lock failure on a sourcing job may auto-retry at most once per day per unit; consecutive failure or Python code crash escalates immediately.
3. **Self-Fix Code Drafting & Tiered Deploy (`tools/fixer/`)**:
   - **Tier 1 (auto-deployable with canary auto-revert)**: UCC repo only, <=2 non-test files, <=60 diff lines, strictly inside allowlisted locator/projection/adapter files (`ui_locator.js`, `projection.js`, `consumer.js`, `xhs-web/adapter.js`, `bili/adapter.js`, `youtube/adapter.js`, `douyin-web/{adapter,worker,transport}.py`, `media-web/adapter.js`), passed 5-point self-review + full test suite + failing-on-old regression test, max 1/day, zero forbidden tokens.
   - **Tier 2 (supervisor review required)**: larger diffs, `service/{store,worker,connection_recovery}.js`, or any `xhs-analysis/core/kol_sourcing/` Python draft (NEVER auto-deployed).
4. **5 Permanent Red Lines (NEVER violate)**:
   - Never bypass login, CAPTCHA, slider, verification, or restriction screens.
   - Never loosen pacing, daily/hourly caps, speed limits, or safety brakes.
   - Never drop/alter production database schemas or auto-deploy ROCK-HOUSE prod containers.
   - Never send unapproved outbound cold DMs, external emails, or alter human-approval gates.
   - Never run `adb kill-server` while `ultimate-crawler.service` is active.
5. **72h Autonomous Graduation Criteria**:
   - 3 consecutive days with >=95% active device availability & 65/25/10 share within +/-15%p, 0 fatal timer failures, 0 canary-reverted auto-deploys, and <2% missing DB enrichment on recent profiles.
6. **Output Discipline**:
   - All Feishu messages MUST be concise, factual English citing concrete numbers from provided facts. Never invent causes or counts.

## Hard-Won Engineering & Escalation Lessons (Educated 2026-12-17)
- **Cookie metadata != verification clearance**: Daily `auth-health.js` only reads Chromium SQLite cookie expiry metadata. An active `devices.faults` (`VERIFICATION_REQUIRED`, `LOGIN_REQUIRED`, `ACCESS_RESTRICTED`) ALWAYS overrides cookie presence; never mark an account `valid` or `Resolved` until the device fault is cleared via human verification + Resume.
- **Optional navigation fallback vs mandatory calls**: When a human-like optional shortcut fails its UI locator (`openProfileBySearch()` hitting `SEARCH_CONTROL_UNAVAILABLE` / `SEARCH_INPUT_UNAVAILABLE`) and the caller already has a direct fallback (profile deep link), return `false` quietly rather than killing the device — while keeping mandatory callers (`social.js`, `venue_lookup.js`) failing loudly.
- **Verification ownership (Cyrus)**: Phone/SMS/slider verification for `web:douyin:default`, `android:7e9c701e` (Redmi), and `web:xhs:default` belongs to partner **Cyrus (`cyrus-xc`)** (registered on Cyrus's phone number). Always name Cyrus explicitly in English Feishu verification alerts.

- **Zero-hallucination telemetry (`behavior_planner.js`, 2026-12-17)**: Client/item validation bugs (`scope='item'`, `INVALID_BUDGET`, `USER_AMBIGUOUS`, `DM_SEND_REFUSED`) are NOT anti-bot friction and must NEVER trigger `friction_prebrake`. NEVER cite an error code in `reason` that is not verbatim in `telemetry.friction_codes` or `last_brake_reason`.
- **Active harmless-popup auto-dismiss (Phone + Web, 2026-12-17)**: Tier-A 0-LLM rules close known harmless XHS modals (`Got it`, `我知道了`, `Don't show again`, `Not now`, `稍后再说`, notification prompts) while ignoring note-detail author nicknames like `"知道了"`. Tier-B Qwen 3.8FN Vision (`vision_triage.js` + Go `popup_dismiss.go`) inspects unknown overlays, clicks safe dismiss buttons (or bounded icon-`×` box), logs to `vision-triage.jsonl`, and HARD-BLOCKS on `security_captcha`, auth/login/risk screens, or forbidden buttons (`Install`/`Update`/`Turn on`/`Allow`/`Login`/`Pay`).
- **Chronic internal failures (`operator.js`, 2026-12-17)**: Any internal adapter failure (`OBSERVER_DETACHED`, `OBSERVER_START_TIMEOUT`, `SEARCH_CONTROL_UNAVAILABLE`, `APP_MAIN_PROCESS_MISMATCH`) recurring `>= 3` times in 14 days MUST queue a `code_change` request so `crawler-fix-draft` produces a root-cause fix.
- **Zero-1970 timestamp contract (`projection.js`, 2026-12-17)**: Phone adapter `projection.js` normalizes all note timestamps to 13-digit epoch ms matching Web and drops pre-2000 or >+48h future timestamps to `null`.
