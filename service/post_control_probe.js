'use strict';
// Bounded, single-flight, read-only post-control passive probe & lease-free probe-recover.
// Permanent Red-Line #1: NEVER taps, navigates, or dismisses CAPTCHA/login/restriction screens.
// The one key it sends is Home, on a phone a person just recovered and whose screen
// this same probe read as clear (returnHome).
// Permanent Red-Line #2: NEVER clears device_pacing.brake_until or loosens pacing/caps.
const { nodesFromXml } = require('../android/android_adb');
const { hasAuthOrRiskNode, isAccountRestrictedLabel } = require('./auth_risk');
const { problem, PLATFORMS } = require('./contract');

const PROBE_OWNER = 'local:post-control-probe';
const DEFAULT_ANDROID_TIMEOUT_MS = 5000;
const DEFAULT_WEB_TIMEOUT_MS = 8000;

// Verifiable web auth/wall faults that may safely auto-clear ONLY after a read-only
// authenticated probe confirms the live browser session is logged in and unblocked.
const WEB_AUTO_CLEAR_FAULTS = new Set([
  'LOGIN_REQUIRED',
  'CRAWLER_RELOGIN_REQUIRED',
  'CRAWLER_VERIFICATION_REQUIRED',
  'VERIFICATION_REQUIRED',
]);

// Pure UI-detected Android faults that may auto-clear after a read-only uiautomator
// dump confirms XHS is in foreground with >=3 meaningful labels and zero auth/risk nodes.
// HTTP 401 LOGIN_REQUIRED and server-side risk faults (XHS_ACCOUNT_RESTRICTED,
// LOGIN_OR_VERIFICATION_REQUIRED, XHS_ACCESS_RESTRICTED) NEVER passively auto-clear here:
// they require explicit operator confirmation or canary API verification.
const ANDROID_AUTO_CLEAR_FAULTS = new Set([
  'VERIFICATION_REQUIRED',
]);

const redactLabel = (v) => {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (!s) return null;
  return s
    .replace(/(Bearer\s+|(?:xsec_token|token|password|secret|cookie|authorization)\s*[=:]\s*)[^\s&;,"']+/gi, '$1<redacted>')
    .slice(0, 80);
};

function extractUiLabels(nodes) {
  if (!Array.isArray(nodes)) return [];
  const out = [];
  for (const n of nodes) {
    const lbl = redactLabel(String(n?.text || n?.['content-desc'] || ''));
    if (lbl) out.push(lbl);
    if (out.length >= 20) break;
  }
  return out;
}

const MIN_MEANINGFUL_UI_LABELS = 3;

function meaningfulUiLabels(uiLabels) {
  if (!Array.isArray(uiLabels)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of uiLabels) {
    const s = String(raw || '').trim();
    if (!s || /^[\s\p{P}\p{S}]+$/u.test(s)) continue;
    if (seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

function evaluateAndroidNodes(nodes) {
  const list = Array.isArray(nodes) ? nodes : [];
  const packages = [...new Set(list.map((n) => n?.package).filter(Boolean))];
  const appPackages = packages.filter((p) => p !== 'com.android.systemui');
  const xhsForeground = appPackages.includes('com.xingin.xhs');
  const blocked = hasAuthOrRiskNode(list);
  const uiLabels = extractUiLabels(list);
  const meaningful = meaningfulUiLabels(uiLabels);
  const degenerateDump = list.length > 0 && !blocked && meaningful.length < MIN_MEANINGFUL_UI_LABELS;
  // Require real feed/profile/home structure (>=3 meaningful labels + xhsForeground === true).
  // Degenerate 1-2 label dumps (e.g. ["关注"]) MUST be rejected as screenClear: false.
  const screenClear = list.length === 0
    ? null
    : (!blocked && xhsForeground && !degenerateDump);
  return {
    xhsForeground,
    blocked,
    screenClear,
    degenerateDump,
    uiLabels,
    packages: packages.slice(0, 5),
  };
}

function waitAbortable(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason || new Error('ABORTED'));
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason || new Error('ABORTED'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function defaultAndroidProbe({ gateway, lease, device, signal, timeoutMs }) {
  if (!gateway || !device?.serial) {
    return { ok: false, screenClear: null, authOk: null, xhsForeground: false, blocked: false, note: 'GATEWAY_UNAVAILABLE', uiLabels: [] };
  }
  const execProbe = typeof gateway.executeReadOnlyProbe === 'function'
    ? (cmd, opts) => gateway.executeReadOnlyProbe(lease, cmd, opts)
    : (cmd, opts) => gateway.execute(lease, cmd, opts);
  const sig = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
  let xml = '';
  for (let attempt = 0; attempt < 2; attempt++) {
    const dumpRes = await execProbe(
      { serial: device.serial, args: ['shell', "'uiautomator'", "'dump'", "'/sdcard/handygadgets-ui.xml'"] },
      { signal: sig, timeoutMs },
    );
    const dumpOut = String(dumpRes?.stdout || '') + '\n' + String(dumpRes?.stderr || '');
    if (!/ERROR|could not get idle|null root node/i.test(dumpOut) && /dumped to:/i.test(dumpOut)) {
      const catRes = await execProbe(
        { serial: device.serial, args: ['shell', "'cat'", "'/sdcard/handygadgets-ui.xml'"] },
        { signal: sig, timeoutMs },
      );
      xml = String(catRes?.stdout || '');
      break;
    }
    if (attempt === 0) await waitAbortable(600, sig);
  }
  if (!xml) {
    return { ok: false, screenClear: null, authOk: null, xhsForeground: false, blocked: false, note: 'UI_DUMP_UNAVAILABLE', uiLabels: [] };
  }
  const nodes = nodesFromXml(xml);
  if (!nodes.length) {
    return { ok: false, screenClear: null, authOk: null, xhsForeground: false, blocked: false, note: 'EMPTY_UI_TREE', uiLabels: [] };
  }
  const ev = evaluateAndroidNodes(nodes);
  return {
    ok: true,
    screenClear: ev.screenClear,
    authOk: null,
    xhsForeground: ev.xhsForeground,
    blocked: ev.blocked,
    degenerateDump: ev.degenerateDump,
    note: ev.blocked
      ? 'auth_or_risk_visible'
      : (!ev.xhsForeground
        ? 'non_xhs_foreground'
        : (ev.degenerateDump ? 'degenerate_ui_dump' : 'xhs_screen_clear')),
    uiLabels: ev.uiLabels,
  };
}

async function defaultWebProbe({ adapters, device, guard, signal, timeoutMs }) {
  const adapter = adapters?.get(device.id);
  if (!adapter || typeof adapter.resume !== 'function') {
    return { ok: false, supported: false, screenClear: null, authOk: null, note: 'PROBE_UNSUPPORTED', uiLabels: [] };
  }
  const sig = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
  try {
    await adapter.resume({ guard, signal: sig });
    return { ok: true, supported: true, screenClear: true, authOk: true, blocked: false, note: 'authenticated', uiLabels: [] };
  } catch (err) {
    if (signal?.aborted) throw err;
    const code = /^[A-Z][A-Z0-9_]{1,80}$/.test(err?.code || '') ? err.code : 'VERIFICATION_STILL_ACTIVE';
    const isAuthBlock = /LOGIN|VERIFICATION|CAPTCHA|RESTRICT|BLOCK|AUTH/i.test(code);
    return {
      ok: true,
      supported: true,
      screenClear: isAuthBlock ? false : null,
      authOk: false,
      blocked: true,
      note: code,
      uiLabels: [],
    };
  }
}

class PostControlProbe {
  constructor({
    store,
    gateway = null,
    scheduler = null,
    pacer = null,
    androidProbe = null,
    webProbe = null,
    androidBack = null,
    androidTimeoutMs = DEFAULT_ANDROID_TIMEOUT_MS,
    webTimeoutMs = DEFAULT_WEB_TIMEOUT_MS,
    backDelayMs = 1200,
  }) {
    this.store = store;
    this.gateway = gateway;
    this.scheduler = scheduler;
    this.pacer = pacer;
    this.androidProbe = androidProbe;
    this.webProbe = webProbe;
    this.androidBack = androidBack;
    this.androidTimeoutMs = androidTimeoutMs;
    this.webTimeoutMs = webTimeoutMs;
    this.backDelayMs = backDelayMs;
    this.inFlight = new Map();
    this.closed = false;
  }

  pacingFor(deviceId) {
    if (this.pacer) return this.pacer.view(deviceId);
    return this.store.devicePacingSummary(deviceId);
  }

  recordProbeEvent(deviceId, fields) {
    const payload = {
      device_id: deviceId,
      trigger: fields.trigger,
      had_user_input: Boolean(fields.had_user_input),
      screen_clear: fields.screen_clear === undefined ? null : fields.screen_clear,
      auth_ok: fields.auth_ok === undefined ? null : fields.auth_ok,
      action_taken: fields.action_taken,
      note: fields.note ? String(fields.note).slice(0, 160) : null,
      ui_labels: Array.isArray(fields.ui_labels) ? fields.ui_labels.slice(0, 20) : [],
    };
    this.store.event(null, 'device.post_control_probe', payload);
    const row = this.store.db.prepare(
      "SELECT seq,created FROM events WHERE type='device.post_control_probe' AND json_extract(payload,'$.device_id')=? ORDER BY seq DESC LIMIT 1",
    ).get(deviceId);
    return {
      seq: row?.seq ?? null,
      at: row?.created ?? this.store.now(),
      trigger: payload.trigger,
      had_user_input: payload.had_user_input,
      screen_clear: payload.screen_clear,
      auth_ok: payload.auth_ok,
      action_taken: payload.action_taken,
      note: payload.note,
      ui_labels: payload.ui_labels,
    };
  }

  async runReadOnlyProbe(device, lease, signal) {
    const guard = () => {
      if (this.closed || signal?.aborted) throw signal?.reason || problem('PROBE_ABORTED', 409);
      this.store.assertLease(lease, { externalOnly: true });
    };
    if (device.kind === 'android') {
      if (this.androidProbe) {
        const res = await this.androidProbe({ device, lease, gateway: this.gateway, signal, guard });
        if (Array.isArray(res?.nodes)) {
          const ev = evaluateAndroidNodes(res.nodes);
          return {
            ok: res.ok !== false,
            screenClear: ev.screenClear,
            authOk: null,
            xhsForeground: ev.xhsForeground,
            blocked: ev.blocked,
            degenerateDump: ev.degenerateDump,
            note: res.note ?? (ev.blocked
              ? 'auth_or_risk_visible'
              : (!res.nodes.length
                ? 'empty_ui_tree'
                : (!ev.xhsForeground
                  ? 'non_xhs_foreground'
                  : (ev.degenerateDump ? 'degenerate_ui_dump' : 'xhs_screen_clear')))),
            uiLabels: ev.uiLabels,
          };
        }
        const degenerateDump = Boolean(res?.degenerate_dump ?? res?.degenerateDump);
        return {
          ok: res?.ok !== false,
          screenClear: res?.screen_clear ?? res?.screenClear ?? null,
          authOk: null,
          xhsForeground: Boolean(res?.xhs_foreground ?? res?.xhsForeground),
          blocked: res?.blocked === true || (!degenerateDump && (res?.screen_clear === false || res?.screenClear === false)),
          degenerateDump,
          note: res?.note ?? null,
          uiLabels: Array.isArray(res?.ui_labels || res?.uiLabels) ? (res.ui_labels || res.uiLabels).map(redactLabel).filter(Boolean).slice(0, 20) : [],
        };
      }
      return await defaultAndroidProbe({ gateway: this.gateway, lease, device, signal, timeoutMs: this.androidTimeoutMs });
    }
    if (device.kind === 'web') {
      if (this.webProbe) {
        const res = await this.webProbe({ device, lease, adapters: this.scheduler?.worker?.adapters, signal, guard });
        const authOk = res?.auth_ok ?? res?.authOk ?? null;
        const screenClear = res?.screen_clear ?? res?.screenClear ?? authOk;
        return {
          ok: res?.ok !== false,
          supported: res?.supported !== false,
          screenClear,
          authOk,
          blocked: authOk === false || screenClear === false,
          note: res?.note ?? (authOk === true ? 'authenticated' : null),
          uiLabels: Array.isArray(res?.ui_labels || res?.uiLabels) ? (res.ui_labels || res.uiLabels).map(redactLabel).filter(Boolean).slice(0, 20) : [],
        };
      }
      return await defaultWebProbe({
        adapters: this.scheduler?.worker?.adapters,
        device,
        guard,
        signal,
        timeoutMs: this.webTimeoutMs,
      });
    }
    return { ok: false, supported: false, screenClear: null, authOk: null, blocked: false, note: 'PROBE_UNSUPPORTED', uiLabels: [] };
  }

  // A recovered phone still shows the page it was stopped on (OPPO 12-23: a muted
  // creator's profile). Best effort: an error leaves the recovery as it is and is
  // reported; a command that hangs quarantines the phone, as anywhere in the gateway.
  async pressBack(device, lease, signal) {
    if (device.kind !== 'android') return null;
    if (typeof this.androidBack === 'function') {
      try {
        await this.androidBack({ device, lease, gateway: this.gateway, signal });
        return { ok: true };
      } catch (err) {
        return { ok: false, code: /^[A-Z][A-Z0-9_]{1,80}$/.test(err?.code || '') ? err.code : 'BACK_FAILED' };
      }
    }
    if (typeof this.gateway?.execute !== 'function') return null;
    try {
      await this.gateway.execute(lease, { serial: device.serial, args: ['shell', 'input', 'keyevent', '4'] }, { signal });
      return { ok: true };
    } catch (err) {
      return { ok: false, code: /^[A-Z][A-Z0-9_]{1,80}$/.test(err?.code || '') ? err.code : 'BACK_FAILED' };
    }
  }

  async returnHome(device, lease) {
    if (device.kind !== 'android' || typeof this.gateway?.execute !== 'function') return null;
    try {
      await this.gateway.execute(lease, { serial: device.serial, args: ['shell', 'input', 'keyevent', '3'] });
      return { ok: true };
    } catch (err) {
      return { ok: false, code: /^[A-Z][A-Z0-9_]{1,80}$/.test(err?.code || '') ? err.code : 'HOME_FAILED' };
    }
  }

  // Non-blocking async post-control probe scheduled after releaseExternalLease().
  schedulePostControl(deviceId, { trigger = 'lease_release', hadUserInput = false, releasedGeneration = null } = {}) {
    if (this.closed || !hadUserInput) return null;
    if (this.inFlight.has(deviceId)) return this.inFlight.get(deviceId).promise;
    const controller = new AbortController();
    const promise = (async () => {
      // Yield one tick so the release HTTP response completes immediately and any immediate
      // re-acquire by a human wins before the background probe starts.
      await new Promise((r) => setImmediate(r));
      if (this.closed || controller.signal.aborted) return null;
      const dev = this.store.devices().find((d) => d.id === deviceId);
      if (!dev || !['android', 'web'].includes(dev.kind)) return null;
      if (dev.owner || dev.quarantined || this.store.hasActiveCommand(deviceId)) return null;
      if (releasedGeneration !== null && dev.generation !== releasedGeneration) return null;
      const faultEntries = Object.entries(dev.faults || {});
      if (!faultEntries.length) return null;

      let lease;
      try {
        lease = this.store.externalLease(deviceId, PROBE_OWNER, { control: dev.kind === 'web', probe: true });
      } catch {
        return null; // Another lease acquired first — abort cleanly without interfering.
      }
      try {
        const res = await this.runReadOnlyProbe(dev, lease, controller.signal);
        if (this.closed || controller.signal.aborted) return null;
        this.store.assertLease(lease, { owner: PROBE_OWNER, externalOnly: true });
        const latestDev = this.store.devices().find((d) => d.id === deviceId);
        const latestFaults = Object.entries(latestDev?.faults || {});
        if (!latestDev || !latestFaults.length) return null;

        let actionTaken = 'probe_failed';
        if (!res.ok) {
          actionTaken = 'probe_failed';
        } else if (dev.kind === 'web') {
          if (res.authOk === true && res.screenClear === true) {
            const canAutoClear = latestFaults.every(([, code]) => WEB_AUTO_CLEAR_FAULTS.has(code));
            if (canAutoClear) {
              this.store.clearPlatformFault(deviceId, {
                clearAll: true,
                setReady: true,
                reason: 'post_control_verified',
                confirmation: 'post_control_probe',
                by: 'post_control_probe',
              });
              actionTaken = 'auto_cleared';
            } else {
              actionTaken = 'screen_clear_needs_confirm';
            }
          } else if (res.blocked || res.authOk === false) {
            actionTaken = 'still_blocked';
          } else {
            actionTaken = 'probe_failed';
          }
        } else if (dev.kind === 'android') {
          if (res.blocked) {
            actionTaken = 'still_blocked';
          } else if (!res.xhsForeground) {
            actionTaken = 'screen_clear_needs_confirm';
          } else if (res.degenerateDump) {
            actionTaken = 'probe_failed';
          } else if (res.screenClear === true) {
            const canAutoClear = res.xhsForeground && latestFaults.every(([, code]) => ANDROID_AUTO_CLEAR_FAULTS.has(code));
            if (canAutoClear) {
              this.store.clearPlatformFault(deviceId, {
                clearAll: true,
                reason: 'post_control_verified',
                confirmation: 'post_control_probe',
                by: 'post_control_probe',
              });
              actionTaken = 'auto_cleared';
            } else {
              actionTaken = 'screen_clear_needs_confirm';
            }
          } else {
            actionTaken = 'probe_failed';
          }
        }
        return this.recordProbeEvent(deviceId, {
          trigger,
          had_user_input: true,
          screen_clear: res.screenClear,
          auth_ok: res.authOk,
          action_taken: actionTaken,
          note: res.note,
          ui_labels: res.uiLabels,
        });
      } catch {
        if (!this.closed && !controller.signal.aborted) {
          try {
            return this.recordProbeEvent(deviceId, {
              trigger,
              had_user_input: true,
              screen_clear: null,
              auth_ok: null,
              action_taken: 'probe_failed',
              note: 'probe_error',
              ui_labels: [],
            });
          } catch {}
        }
        return null;
      } finally {
        try { await this.gateway?.drain(lease); } catch {}
        try { this.store.releaseExternal(lease, { reason: 'PROBE_DONE' }); } catch {}
        try { this.gateway?.forgetReleased?.(lease); } catch {}
      }
    })();
    const entry = { controller, promise };
    this.inFlight.set(deviceId, entry);
    promise.finally(() => {
      if (this.inFlight.get(deviceId) === entry) this.inFlight.delete(deviceId);
    }).catch(() => {});
    return promise;
  }

  // Synchronous lease-free (or caller-leased) probe-backed recovery for POST /v1/devices/:id/probe-recover.
  async manualProbeRecover(deviceId, { platform = null, confirmed = false, lease = null, scope = 'pipeline' } = {}) {
    if (platform !== null && !PLATFORMS.includes(platform)) throw problem('INVALID_PLATFORM', 400);
    const existing = this.store.devices().find((d) => d.id === deviceId);
    if (!existing) throw problem('DEVICE_NOT_FOUND', 404);

    // If a background post-control probe is running on this device, cancel & wait briefly before probing.
    if (existing.owner === PROBE_OWNER) {
      await this.cancel(deviceId);
    }

    const device = this.store.devices().find((d) => d.id === deviceId);
    let activeLease = null;
    let ownsLease = false;
    if (lease) {
      if (typeof lease !== 'object' || Array.isArray(lease) || lease.device_id !== deviceId) throw problem('INVALID_DEVICE_LEASE', 400);
      const held = this.store.assertLease(lease, { externalOnly: true });
      if (!held.owner.startsWith('external:' + scope + ':')) throw problem('LEASE_NOT_OWNED', 403);
      activeLease = lease;
      try { this.store.recordExternalActivity(lease, { userInput: false }); } catch {}
    } else {
      if (device.owner || this.store.hasActiveCommand(deviceId)) {
        return {
          status: 409,
          body: { error: { code: 'DEVICE_BUSY', scope: 'service' }, probe: null, pacing: this.pacingFor(deviceId) },
        };
      }
      activeLease = this.store.externalLease(deviceId, PROBE_OWNER, { control: device.kind === 'web', probe: true });
      ownsLease = true;
    }

    const controller = new AbortController();
    const entry = { controller, promise: null };
    const exec = (async () => {
      try {
        let res;
        try {
          res = await this.runReadOnlyProbe(device, activeLease, controller.signal);
        } catch (err) {
          const code = /^[A-Z][A-Z0-9_]{1,80}$/.test(err?.code || '') ? err.code : 'PROBE_FAILED';
          res = { ok: false, supported: true, screenClear: null, authOk: null, blocked: false, note: code, uiLabels: [] };
        }

        if (controller.signal.aborted) {
          return {
            status: 409,
            body: { error: { code: 'PROBE_CANCELLED', scope: 'service' }, probe: null, pacing: this.pacingFor(deviceId) },
          };
        }

        if (!confirmed) {
          const actionTaken = !res.ok
            ? 'probe_failed'
            : (res.blocked || res.screenClear === false || res.authOk === false)
              ? 'still_blocked'
              : 'probe_only';
          const probe = this.recordProbeEvent(deviceId, {
            trigger: 'manual_probe',
            had_user_input: false,
            screen_clear: res.screenClear,
            auth_ok: res.authOk,
            action_taken: actionTaken,
            note: res.note,
            ui_labels: res.uiLabels,
          });
          return {
            status: 200,
            body: { ok: true, recovered: false, probe, pacing: this.pacingFor(deviceId) },
          };
        }

        // confirmed === true: enforce strict fail-closed read-only verification gates!
        if (device.kind === 'web' && res.supported !== false) {
          if (res.authOk === false || res.blocked) {
            const probe = this.recordProbeEvent(deviceId, {
              trigger: 'manual_probe',
              had_user_input: false,
              screen_clear: res.screenClear ?? false,
              auth_ok: false,
              action_taken: 'still_blocked',
              note: res.note || 'VERIFICATION_STILL_ACTIVE',
              ui_labels: res.uiLabels,
            });
            return {
              status: 409,
              body: {
                error: { code: 'VERIFICATION_STILL_ACTIVE', scope: 'device' },
                probe,
                pacing: this.pacingFor(deviceId),
              },
            };
          }
          if (!res.ok || res.authOk !== true) {
            const probe = this.recordProbeEvent(deviceId, {
              trigger: 'manual_probe',
              had_user_input: false,
              screen_clear: res.screenClear ?? null,
              auth_ok: res.authOk ?? null,
              action_taken: 'probe_failed',
              note: res.note || 'PROBE_FAILED',
              ui_labels: res.uiLabels,
            });
            return {
              status: 409,
              body: {
                error: { code: 'PROBE_FAILED', scope: 'device' },
                probe,
                pacing: this.pacingFor(deviceId),
              },
            };
          }
        }

        if (device.kind === 'android') {
          // ONLY when confirmed === true AND first UI dump is a degenerate <3-label spinner
          // with ZERO auth/risk/restricted nodes: press KEYCODE_BACK 1x, wait 1.2s, re-dump UI.
          if (
            res.ok
            && res.xhsForeground === true
            && res.degenerateDump === true
            && !res.blocked
            && Array.isArray(res.uiLabels)
            && meaningfulUiLabels(res.uiLabels).length < MIN_MEANINGFUL_UI_LABELS
            && !res.uiLabels.some(isAccountRestrictedLabel)
          ) {
            const backed = await this.pressBack(device, activeLease, controller.signal);
            if (backed?.ok) {
              try {
                await waitAbortable(this.backDelayMs, controller.signal);
              } catch { /* handled by controller.signal.aborted check below */ }
              if (controller.signal.aborted) {
                return {
                  status: 409,
                  body: { error: { code: 'PROBE_CANCELLED', scope: 'service' }, probe: null, pacing: this.pacingFor(deviceId) },
                };
              }
              try {
                res = await this.runReadOnlyProbe(device, activeLease, controller.signal);
              } catch (err) {
                const code = /^[A-Z][A-Z0-9_]{1,80}$/.test(err?.code || '') ? err.code : 'PROBE_FAILED';
                res = { ok: false, supported: true, screenClear: null, authOk: null, blocked: false, note: code, uiLabels: [] };
              }
              if (controller.signal.aborted) {
                return {
                  status: 409,
                  body: { error: { code: 'PROBE_CANCELLED', scope: 'service' }, probe: null, pacing: this.pacingFor(deviceId) },
                };
              }
            }
          }
          if (res.blocked) {
            const probe = this.recordProbeEvent(deviceId, {
              trigger: 'manual_probe',
              had_user_input: false,
              screen_clear: false,
              auth_ok: null,
              action_taken: 'still_blocked',
              note: res.note || 'SCREEN_STILL_BLOCKED',
              ui_labels: res.uiLabels,
            });
            return {
              status: 409,
              body: {
                error: { code: 'SCREEN_STILL_BLOCKED', scope: 'device' },
                probe,
                pacing: this.pacingFor(deviceId),
              },
            };
          }
          // The home screen or a clock says nothing about the XHS login: an XHS fault
          // goes only when XHS itself is on screen, clear of login and risk wording.
          const clearingXhs = platform === 'xiaohongshu' || (platform === null && Boolean(device.faults?.xiaohongshu));
          if (res.ok && clearingXhs && res.xhsForeground !== true) {
            const probe = this.recordProbeEvent(deviceId, {
              trigger: 'manual_probe',
              had_user_input: false,
              screen_clear: res.screenClear,
              auth_ok: null,
              action_taken: 'xhs_not_foreground',
              note: res.note || 'non_xhs_foreground',
              ui_labels: res.uiLabels,
            });
            return {
              status: 409,
              body: {
                error: { code: 'XHS_NOT_FOREGROUND', scope: 'device' },
                probe,
                pacing: this.pacingFor(deviceId),
              },
            };
          }
          const screenOk = clearingXhs ? res.screenClear === true : (!res.blocked && !res.degenerateDump && res.screenClear !== null);
          if (!res.ok || !screenOk) {
            const probe = this.recordProbeEvent(deviceId, {
              trigger: 'manual_probe',
              had_user_input: false,
              screen_clear: res.screenClear === false ? false : null,
              auth_ok: null,
              action_taken: 'probe_failed',
              note: res.note || 'PROBE_FAILED',
              ui_labels: res.uiLabels,
            });
            return {
              status: 409,
              body: {
                error: { code: 'PROBE_FAILED', scope: 'device' },
                probe,
                pacing: this.pacingFor(deviceId),
              },
            };
          }
        }

        // Probe positively verified clear: clear faults, unquarantine, set health='ready',
        // sync accounts.auth_state='valid', emit device.recovered FIRST, then record
        // device.post_control_probe AFTER it. NEVER touch brake_until!
        this.store.clearPlatformFault(deviceId, {
          platform,
          clearAll: platform === null,
          clearQuarantine: true,
          setReady: true,
          reason: 'console_probe_recover',
          confirmation: 'operator',
          by: 'console_probe_recover',
        });
        this.gateway?.recoveryFaults?.delete(deviceId);
        const home = await this.returnHome(device, activeLease);
        const probe = this.recordProbeEvent(deviceId, {
          trigger: 'manual_probe',
          had_user_input: false,
          screen_clear: res.screenClear,
          auth_ok: res.authOk,
          action_taken: 'manual_recovered',
          note: res.note,
          ui_labels: res.uiLabels,
        });
        return {
          status: 200,
          body: { ok: true, recovered: true, probe, ...(home ? { home } : {}), pacing: this.pacingFor(deviceId) },
        };
      } finally {
        if (ownsLease) {
          try { await this.gateway?.drain(activeLease); } catch {}
          try { this.store.releaseExternal(activeLease, { reason: 'PROBE_DONE' }); } catch {}
          try { this.gateway?.forgetReleased?.(activeLease); } catch {}
          if (this.inFlight.get(deviceId) === entry) this.inFlight.delete(deviceId);
        }
      }
    })();
    entry.promise = exec;
    if (ownsLease) this.inFlight.set(deviceId, entry);
    return await exec;
  }

  async cancel(deviceId) {
    const entry = this.inFlight.get(deviceId);
    if (!entry) return;
    entry.controller.abort(problem('PROBE_CANCELLED', 409));
    if (entry.promise) await entry.promise.catch(() => {});
  }

  async close() {
    this.closed = true;
    const tasks = [];
    for (const entry of this.inFlight.values()) {
      entry.controller.abort(problem('SERVICE_CLOSING', 409));
      if (entry.promise) tasks.push(entry.promise.catch(() => {}));
    }
    await Promise.allSettled(tasks);
  }
}

module.exports = {
  PostControlProbe,
  PROBE_OWNER,
  WEB_AUTO_CLEAR_FAULTS,
  ANDROID_AUTO_CLEAR_FAULTS,
  evaluateAndroidNodes,
  extractUiLabels,
};
