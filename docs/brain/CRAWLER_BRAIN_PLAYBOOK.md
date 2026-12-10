# Crawler Brain Playbook (Qwen 3.8FN Operating Rules)

This playbook is loaded directly by `tools/watcher/*` and `tools/fixer/*`.
Keep rules crisp and operational: code enforces hard limits; Qwen 3.8FN makes bounded decisions inside them.

## Fleet & DB v7 Model
- **Existing XHS 3 accounts (preserve behavior & personas)**:
  - `android:7e9c701e` (Redmi, English XHS App, persona `阿杰`)
  - `android:c7dee0b3` (OPPO, Chinese XHS App, persona `小满`)
  - `web:xhs:default` (XHS Web, persona `林夏`)
- **Multi-platform web & headless fleet**:
  - `web:douyin:default` (Douyin web)
  - `web:bili:default` (Bilibili web), `headless:bili` (Bilibili HTTP API)
  - `web:youtube:default` (YouTube web), `headless:youtube` (YouTube HTTP/yt-dlp)
- **v7 Schema (`queue.db`)**:
  - `devices.role` distinguishes crawler devices; `accounts` tracks per-device platform `auth_state` (`valid` | `unknown` | `expired` | `verification_required` | `restricted` | `banned`) and `last_verified_at`.
  - Never treat an account with `verification_required`, `expired`, `restricted`, or `banned` as auto-recoverable.

## Core Decision Rules
1. **Phone Recovery (`operator.js`)**:
   - `reconnect`: default when previous stop was >2h ago or >=10 good reads happened between stops.
   - `rest` (30–60 min): when previous stop was <2h ago AND <10 good reads happened between stops.
   - `person`: whenever code caps/limits are hit or the error is not in `SELF_FIX`.
   - `CLIPBOARD_PORT_BUSY` is a host-side port conflict (not a platform signal); reconnect is safe once.
   - Never suggest bypassing login, CAPTCHA, slider, verification, or restriction screens.
2. **Overall Checkup (`checkup.js`)**:
   - Watch all 8 devices (Android + Web + Headless), `accounts.auth_state`, and core services (`ultimate-crawler.service`, `local-llm-proxy.service`).
   - Escalate (`tell: true`) when failures repeat (>=4 in 14d or 30d), nothing succeeded after the last failure, an account auth fails, a headless/web device is down, or approved work expired/failed.
   - Only request `code_change` when our adapter/parser failed >=4 times with a clear reproducible step; never ask for retries or shorter waits.
3. **Self-Fix Code Drafting & Tiered Deploy (`tools/fixer/`)**:
   - **Tier 1 (auto-deployable with canary auto-revert)**: <=2 non-test files, <=60 diff lines, strictly inside low-risk locator/projection/read-adapter files, passed 5-point self-review + full test suite + new regression test fails on old code, zero forbidden tokens.
   - **Tier 2 (human/supervisor review required)**: larger diffs or `service/{store,worker,connection_recovery}.js` or `adapters/xhs-phone/{navigation,consumer}.js`.
   - **Tier 3 (strictly forbidden)**: pacing, caps, brakes, warmup, activities, DM/post/follow, device gateway, observers, login/CAPTCHA bypass.
4. **Output Discipline**:
   - Feishu messages are read by partners: always write concise, factual English citing concrete numbers from the provided facts. Never invent causes or counts.
