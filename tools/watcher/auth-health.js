'use strict';
// Q4: Daily Read-Only Multi-Platform Web Cookie Health Check (Douyin / Bilibili / YouTube).
// Inspects Chromium SQLite Cookies DB metadata ONLY (host_key, name, expires_utc) —
// NEVER reads cookie values/encrypted_value, NEVER launches a browser, NEVER bypasses
// CAPTCHAs or logins. Updates accounts.auth_state via authenticated PATCH /v1/accounts/:id.
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');

const DAY_MS = 24 * 3600e3;
const CST_OFFSET_MS = 8 * 3600e3;
const WEBKIT_EPOCH_OFFSET_S = 11644473600;

const WEB_COOKIE_PROFILES = Object.freeze([
  {
    accountId: 'account:douyin:web:douyin:default',
    platform: 'douyin',
    deviceId: 'web:douyin:default',
    relCookiePath: path.join('douyin', 'profile', 'Default', 'Cookies'),
    domainLike: '%douyin.com%',
    // Valid if at least one active session auth cookie is present and unexpired.
    anyRequired: ['sessionid', 'sessionid_ss'],
    allRequired: [],
  },
  {
    accountId: 'account:bili:web:bili:default',
    platform: 'bili',
    deviceId: 'web:bili:default',
    relCookiePath: path.join('bili', 'profile', 'Default', 'Cookies'),
    domainLike: '%bilibili.com%',
    anyRequired: ['SESSDATA'],
    allRequired: ['SESSDATA', 'DedeUserID'],
  },
  {
    accountId: 'account:youtube:web:youtube:default',
    platform: 'youtube',
    deviceId: 'web:youtube:default',
    relCookiePath: path.join('youtube', 'profile', 'Default', 'Cookies'),
    domainLike: '%youtube.com%',
    anyRequired: ['SID', 'SAPISID', '__Secure-3PSID', 'LOGIN_INFO'],
    allRequired: [],
  },
]);

function msToWebkitUs(nowMs) {
  return Math.floor((nowMs / 1000 + WEBKIT_EPOCH_OFFSET_S) * 1e6);
}

function inspectCookieDb(cookiePath, { domainLike, anyRequired = [], allRequired = [] }, nowMs = Date.now()) {
  if (!cookiePath || !fs.existsSync(cookiePath)) {
    return { status: 'unknown', reason: 'cookies_db_missing', validNames: [], expiredNames: [] };
  }
  let db;
  try {
    db = new Database(cookiePath, { readonly: true, fileMustExist: true, timeout: 2000 });
    const nowWebkit = msToWebkitUs(nowMs);
    // Strictly metadata columns only — NEVER select value or encrypted_value!
    const rows = db.prepare('SELECT name, expires_utc FROM cookies WHERE host_key LIKE ?').all(domainLike);
    const validNames = new Set();
    const expiredNames = new Set();
    for (const r of rows) {
      const name = String(r.name || '');
      const exp = Number(r.expires_utc || 0);
      if (exp === 0 || exp > nowWebkit) validNames.add(name);
      else expiredNames.add(name);
    }
    const hasAll = allRequired.every((k) => validNames.has(k));
    const hasAny = !anyRequired.length || anyRequired.some((k) => validNames.has(k));
    if (hasAll && hasAny) {
      return {
        status: 'valid',
        reason: 'session_cookies_active',
        validNames: [...validNames].filter((n) => anyRequired.includes(n) || allRequired.includes(n)),
        expiredNames: [...expiredNames].filter((n) => anyRequired.includes(n) || allRequired.includes(n)),
      };
    }
    if (rows.length === 0) {
      return { status: 'unknown', reason: 'no_domain_cookies', validNames: [], expiredNames: [] };
    }
    return {
      status: 'expired',
      reason: 'auth_cookies_missing_or_expired',
      validNames: [...validNames].filter((n) => anyRequired.includes(n) || allRequired.includes(n)),
      expiredNames: [...expiredNames].filter((n) => anyRequired.includes(n) || allRequired.includes(n)),
    };
  } catch (err) {
    return { status: 'unknown', reason: `read_error:${err.code || err.message}`.slice(0, 100), validNames: [], expiredNames: [] };
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

async function runWebAuthHealthCheck({
  runtime,
  service,
  fetchImpl = fetch,
  state = {},
  nowMs = Date.now(),
  profiles = WEB_COOKIE_PROFILES,
  force = false,
  journal = null,
} = {}) {
  const day = new Date(nowMs + CST_OFFSET_MS).toISOString().slice(0, 10);
  if (!force && state.lastDay === day) {
    return { checked: false, reason: 'already_checked_today', day, results: [] };
  }
  const results = [];
  let updatedCount = 0;
  for (const spec of profiles) {
    const cookiePath = path.join(runtime, spec.relCookiePath);
    const probe = inspectCookieDb(cookiePath, spec, nowMs);
    const item = {
      account_id: spec.accountId,
      platform: spec.platform,
      device_id: spec.deviceId,
      auth_state: probe.status,
      reason: probe.reason,
      updated: false,
    };
    if (service?.url && service?.token && (probe.status === 'valid' || probe.status === 'expired')) {
      try {
        const res = await fetchImpl(
          `${service.url.replace(/\/$/, '')}/v1/accounts/${encodeURIComponent(spec.accountId)}`,
          {
            method: 'PATCH',
            headers: {
              Authorization: `Bearer ${service.token}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              auth_state: probe.status,
              last_verified_at: nowMs,
              metadata: {
                auth_probe: 'cookie_metadata_ro',
                auth_probe_reason: probe.reason,
                auth_probe_at: new Date(nowMs).toISOString(),
              },
            }),
            signal: AbortSignal.timeout(10000),
          },
        );
        if (res.ok) {
          item.updated = true;
          updatedCount++;
        } else {
          item.patch_error = 'HTTP_' + res.status;
        }
      } catch (err) {
        item.patch_error = err.code || err.message;
      }
    }
    results.push(item);
  }
  const hasPatchFailure = results.some((r) => Boolean(r.patch_error));
  if (!hasPatchFailure) state.lastDay = day;
  state.checkedAt = nowMs;
  state.results = results;
  if (typeof journal === 'function') {
    const summary = results.map((r) => `${r.platform}=${r.auth_state}`).join(', ');
    journal('web auth health check', `Daily read-only web cookie check (${day}): ${summary} (${updatedCount} updated via /v1/accounts).`);
  }
  return { checked: true, day, updatedCount, results };
}

module.exports = {
  WEB_COOKIE_PROFILES,
  msToWebkitUs,
  inspectCookieDb,
  runWebAuthHealthCheck,
};

