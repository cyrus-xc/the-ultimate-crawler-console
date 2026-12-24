# Crawler Brain Playbook (Qwen 3.8FN Operating Rules)

Loaded by `tools/watcher/*` and `tools/fixer/*`. Code enforces hard limits; Qwen 3.8FN makes bounded decisions inside them.

## Fleet & 65/25/10 Multi-Platform Model
- **Target share**: **65% XHS / 25% Douyin / 10% Bilibili** across 5 active devices (YouTube web/headless = idle on-demand; 0 reads + 0 errors normal).
- **Faulted platform** (all devices await verification): leaves the split, targets renormalize (Douyin down: XHS 86.7/Bili 13.3); never compensate.
- **XHS 3 accounts (keep personas, follow/DM/posting & campaign SLA)**:
  - `android:7e9c701e` (Redmi, EN, `阿杰`): recovery `[68,92]/d` -> steady `[102,138]/d`, `search.posts` excluded, reserve `{campaign:10, normal:20}`, sleep `05:00-10:00`.
  - `android:c7dee0b3` (OPPO, ZH, `小满`): rooted QiyunIP Unicom TPROXY fail-closed kill-switch; recovery `[68,92]/d` -> steady `[102,138]/d`, reserve `{campaign:10, normal:20}`, sleep `23:30-04:30`.
  - `web:xhs:default` (`林夏`): 24/7 `[142,176]/d`, `search 14/d`, `post.detail` needs `xsec_token`.
- **Douyin & Bili 24/7 Web**: `web:douyin:default` (same-tab `fetch()`, `02:00-07:00 CST` `night_exclude_ops` search block); `web:bili:default` (`[75,115]/d`, escalating `RATE_LIMITED` backoff; `headless:bili` public fallback).
- **Zero-Warmup & Auth**: `CRAWLER_PHONE_WARMUP=0` (keeps `putDown`), `CRAWLER_WEB_BROWSE_MINUTES=0`. `accounts.auth_state` (`valid|unknown|expired|verification_required|restricted|banned`): never auto-recover bad auth states.

## Unified V2 3-Loop Cutover (2026-12-18)
- 19 legacy sourcing timers (`food-creator-daily-*`, `douyin-food-daily-*`, `bili-food-daily-*`, `*-catalog-refresh`, `kol-enrichment-backfill`, `kol-taxonomy-sync`, `crawler-data-audit`) are `disabled` (ignored by `checkup.js` unless re-enabled on rollback) and replaced by **5 unified units**:
  1. `kol-collector-orchestrator.service` (Loop 1 Collect, `active`): drives `:18323` -> V2 ingest; `checkup.js` scans bounded journal and alerts `must:true` `orchestrator_ingest_broken` on `>=3` `V2IngestError`/`ROCKHOUSE_API_TOKEN_MISSING` (or `ingest_preflight_failed`) with `0` `work_item_done`/`work_item_ok`.
  2. `kol-qwen-analyzer.service` (Loop 2 Analyze, `active`): local Qwen 3.8FN taxonomy/scoring/vision daemon.
  3. `kol-asset-auditor.timer` + `kol-asset-auditor.service` (Loop 3 Audit): timer `active`, service `Result=success`.
  4. `rockhouse-media-origin.service` & `rockhouse-media-tunnel.service` (`active`): media origin & tunnel.

## Core Decision Rules
1. **Recovery (`operator.js`/`watcher.js`)**: `reconnect` (>2h since last stop or >=10 ok reads); `rest` 30-60m (<2h & <10 ok); `person` (caps hit, `PHONE_PROXY_UNREACHABLE`, non-`SELF_FIX`). `CLIPBOARD_PORT_BUSY` is host-side (safe 1x reconnect).
2. **Checkup (`checkup.js`)**: Monitor 8 devices, `devices.faults`, `accounts.auth_state`, core services, 5 V2 units (+ orchestrator ingest-burn check), re-enabled legacy timers, repeated `QUEUE_DEADLINE`, unified audit JSON, helper units. `RockhouseError` HTTP 400 = immediate `Prod schema drift detected — redeploy required` (NEVER retry). Transient non-timeout sourcing/audit failure auto-retries <=1/day; repeat failure or Python Traceback escalates immediately.
3. **Fixer (`tools/fixer/`) = offline drafts only**: `runtime/fix-drafts/<id>/change.diff` for a person's weekly review; never applies, commits, deploys or restarts. Scope: UCC adapters/locators, `xhs-analysis` `core/{unified_collect,kol_analysis}/*.py`. Tier 1 (small read-adapter diff) / Tier 2 (the rest) are review labels.
4. **Playbooks (`tools/brain/playbooks.js`)**: 15 bounded runtime actions, each with a breaker (2 strikes/24h), rate cap and T+2m/T+15m check; no shell or code change. `runtime/brain/{standby,reroute,backpressure,power-state}.json` always expire.
5. **5 Permanent Red Lines (NEVER violate)**:
   - Never bypass login, CAPTCHA, slider, verification, or restriction screens.
   - Never loosen pacing, daily/hourly caps, speed limits, or safety brakes.
   - Never drop/alter prod DB schemas or auto-deploy ROCK-HOUSE prod containers.
   - Never send unapproved cold DMs, external emails, or weaken approval gates.
   - Never run `adb kill-server` while `ultimate-crawler.service` is active.
6. **72h Graduation & Output**: 3d >=95% device availability, 65/25/10 within +/-15%p, 0 fatal failures, <2% missing enrichment. Feishu messages: concise factual English citing verified numbers only.

## Key Engineering Guardrails
- **Auth faults & Cyrus**: Active `devices.faults` (`VERIFICATION_REQUIRED`/`LOGIN_REQUIRED`/`ACCESS_RESTRICTED`) overrides cookie metadata; never mark `valid`/`Resolved` until human verification + Resume. Assign Douyin/Redmi/XHS-web verification to **Cyrus (`cyrus-xc`)**.
- **Nav & telemetry**: `openProfileBySearch()` returns `false` quietly (deep-link fallback); mandatory `social.js`/`venue_lookup.js` callers fail loudly. `scope='item'`/`INVALID_BUDGET`/`USER_AMBIGUOUS`/`DM_SEND_REFUSED` != anti-bot friction; never invent error codes.
- **Harmless-popup dismiss**: 2-tier Phone + Web (`vision-triage.jsonl`) dismisses `Got it`/`我知道了`/`Don't show again`/`Not now`/icon-`×`; HARD-BLOCKED on CAPTCHA/auth/risk/Install/Turn on/Allow/Pay.
- **Chronic errors & timestamps**: Internal adapter errors `>=3x/14d` queue `code_change`; timestamps strictly 13-digit ms (reject `<2000` or `>+48h`).

