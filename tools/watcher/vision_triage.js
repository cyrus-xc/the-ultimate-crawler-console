'use strict';
// Qwen 3.8FN Vision phone error triage:
// Distinguishes real security captcha/login walls (MUST stop & alert human) from harmless promo/update popups
// and false-alarm PUBLISH_UNCONFIRMED screens using a single local Vision call (¥0).
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');

const TRIAGE_CODES = new Set([
  'APP_WARNING_CANCEL_UNAVAILABLE',
  'APP_WARNING_DISMISS_FAILED',
  'UI_BLOCKED_BY_OVERLAY',
  'PUBLISH_UNCONFIRMED',
]);

const CLASSES = new Set(['security_captcha', 'harmless_popup', 'publish_confirmed', 'app_crash_or_blank', 'unknown']);

const VISION_SYSTEM = `You inspect a Xiaohongshu Android app screenshot taken right after an automation error.
Classify the visible screen strictly into ONE category and return JSON only:
{"class": "security_captcha" | "harmless_popup" | "publish_confirmed" | "app_crash_or_blank" | "unknown", "dismiss_label": "<exact button text to close harmless popup or null>", "reason": "<short English observation <= 120 chars>"}
Definitions:
- security_captcha: slider puzzle, SMS verification, login prompt, account restricted / security check banner. NEVER suggest dismissing it (dismiss_label must be null).
- harmless_popup: update dialog, teen mode notice, promo/coupon/location/notification prompt that has a Cancel / 暂不 / 以后再说 / 关闭 / X button.
- publish_confirmed: "发布成功" / "Posted" banner or the newly published note is clearly visible on the profile/feed.
- app_crash_or_blank: white/black screen, Android launcher home, or system crash dialog.
- unknown: anything else.`;

function parseVisionTriage(answer) {
  if (typeof answer !== 'string' || !answer.trim()) return null;
  const raw = answer.replace(/```(?:json)?/gi, '');
  const m = raw.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    const v = JSON.parse(m[0]);
    const cls = String(v.class || '').trim().toLowerCase();
    if (!CLASSES.has(cls)) return null;
    const dismiss = cls === 'harmless_popup' && typeof v.dismiss_label === 'string' && v.dismiss_label.trim()
      ? v.dismiss_label.trim().slice(0, 32)
      : null;
    return {
      class: cls,
      dismiss_label: dismiss,
      reason: String(v.reason || '').trim().slice(0, 140),
    };
  } catch {
    return null;
  }
}

function captureScreenPng(serial, { timeoutMs = 8000 } = {}) {
  return new Promise(resolve => {
    if (!serial) return resolve(null);
    execFile('adb', ['-s', serial, 'exec-out', 'screencap', '-p'], { encoding: 'buffer', maxBuffer: 8 * 1024 * 1024, timeout: timeoutMs }, (err, stdout) => {
      if (err || !stdout || stdout.length < 1000) return resolve(null);
      resolve(stdout);
    });
  });
}

async function askLocalVision(source, pngBuffer, code, { fetchImpl = fetch, timeoutMs = 60000 } = {}) {
  if (!source?.base_url || !pngBuffer) return null;
  const b64 = pngBuffer.toString('base64');
  const res = await fetchImpl(source.base_url.replace(/\/$/, '') + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: source.model,
      temperature: 0.1,
      max_tokens: 220,
      reasoning_effort: source.reasoning_effort || 'none',
      messages: [
        { role: 'system', content: VISION_SYSTEM },
        {
          role: 'user',
          content: [
            { type: 'text', text: `Error code observed: ${code}. Classify this screenshot.` },
            { type: 'image_url', image_url: { url: `data:image/png;base64,${b64}` } },
          ],
        },
      ],
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) return null;
  const body = await res.json();
  return String(body.choices?.[0]?.message?.content || '').trim() || null;
}

async function triagePhoneError({ serial, code, source, pngBuffer = null, capture = captureScreenPng, askVision = askLocalVision, logFile = null, now = Date.now() } = {}) {
  if (!TRIAGE_CODES.has(code)) return null;
  const buf = pngBuffer || await capture(serial);
  if (!buf) return null;
  const raw = await askVision(source, buf, code).catch(() => null);
  const parsed = parseVisionTriage(raw);
  if (parsed && logFile) {
    fs.mkdirSync(path.dirname(logFile), { recursive: true, mode: 0o700 });
    fs.appendFileSync(logFile, JSON.stringify({ at: now, serial, code, ...parsed }) + '\n', { mode: 0o600 });
  }
  return parsed;
}

module.exports = { TRIAGE_CODES, VISION_SYSTEM, parseVisionTriage, captureScreenPng, askLocalVision, triagePhoneError };
