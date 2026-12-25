// Uses the Java bridge bundled with Frida 16.x (see runtime dependency lock).
// Passive, App-driven observation only. Never invokes App internal RPCs.
// Hooks unobfuscated com.bytedance.retrofit2.SsResponse.success once per App
// process lifetime; each capture calls reset() to restore per-action bounds.

function normalizePath(p) {
  const s = String(p || '').trim();
  if (!s) return '';
  return s.replace(/\/+$/, '') || '/';
}

const defaultPaths = [
  '/aweme/v1/aweme/detail',
  '/aweme/v1/multi/aweme/detail',
  '/aweme/v1/user/profile/other',
  '/aweme/v1/aweme/post',
];
const paths = new Set(defaultPaths);
let ssHooked = false;
let count = 0;
let obsSeq = 0;
const MAX_EVENTS = 200;
const MAX_OBSERVATIONS = 60;
const MAX_BODY_CHARS = 4 * 1024 * 1024;
const MAX_MEDIA_RECORDS = 2000;

let privateMediaEnabled = false;
const observedMedia = new Map();

const MEDIA_URL_RE = /^https?:\/\/([a-z0-9.-]+)(?::(80|443))?\//i;
const MEDIA_HOST_SUFFIXES = ['douyinpic.com', 'byteimg.com', 'toutiaoimg.com'];

function isAllowedMediaUrl(url) {
  if (typeof url !== 'string' || url.length > 4096) return false;
  const authMatch = /^https?:\/\/([^/?#]+)/i.exec(url);
  if (!authMatch || authMatch[1].includes('@')) return false;
  const match = MEDIA_URL_RE.exec(url);
  if (!match) return false;
  const host = match[1].toLowerCase();
  return MEDIA_HOST_SUFFIXES.some(d => host === d || host.endsWith('.' + d));
}

function collectUrlList(records, entityType, entityId, pathPrefix, container) {
  if (!container || typeof container !== 'object' || !Array.isArray(container.url_list)) return;
  const list = container.url_list;
  const limit = Math.min(list.length, 12);
  for (let i = 0; i < limit; i++) {
    if (records.length >= MAX_MEDIA_RECORDS) return;
    const u = list[i];
    if (typeof u === 'string' && isAllowedMediaUrl(u)) {
      records.push({
        entity_type: entityType,
        entity_id: entityId,
        path: [...pathPrefix, 'url_list', i],
        url: u,
      });
    }
  }
}

function collectAwemeMedia(records, aweme, basePath) {
  if (!aweme || typeof aweme !== 'object') return;
  const awemeId = String(aweme.aweme_id || '');
  if (aweme.video && typeof aweme.video === 'object') {
    collectUrlList(records, 'aweme', awemeId, [...basePath, 'video', 'origin_cover'], aweme.video.origin_cover);
    collectUrlList(records, 'aweme', awemeId, [...basePath, 'video', 'cover'], aweme.video.cover);
  }
  if (Array.isArray(aweme.images)) {
    const imgLimit = Math.min(aweme.images.length, 40);
    for (let idx = 0; idx < imgLimit; idx++) {
      if (records.length >= MAX_MEDIA_RECORDS) break;
      collectUrlList(records, 'aweme', awemeId, [...basePath, 'images', idx], aweme.images[idx]);
    }
  }
  if (aweme.author && typeof aweme.author === 'object') {
    for (const key of ['avatar_larger', 'avatar_medium', 'avatar_thumb']) {
      collectUrlList(records, 'aweme', awemeId, [...basePath, 'author', key], aweme.author[key]);
    }
  }
}

function collectUserMedia(records, user, basePath) {
  if (!user || typeof user !== 'object') return;
  const userId = String(user.sec_uid || user.uid || '');
  for (const key of ['avatar_larger', 'avatar_medium', 'avatar_thumb']) {
    collectUrlList(records, 'user', userId, [...basePath, key], user[key]);
  }
}

function retainObservedMedia(body, observationId) {
  if (!privateMediaEnabled || observedMedia.size >= MAX_OBSERVATIONS) return;
  if (!body || typeof body !== 'object') return;
  const records = [];
  if (body.aweme_detail && typeof body.aweme_detail === 'object') {
    collectAwemeMedia(records, body.aweme_detail, ['aweme_detail']);
  }
  if (Array.isArray(body.aweme_details)) {
    const limit = Math.min(body.aweme_details.length, 40);
    for (let i = 0; i < limit; i++) {
      collectAwemeMedia(records, body.aweme_details[i], ['aweme_details', i]);
    }
  }
  if (Array.isArray(body.aweme_list)) {
    const limit = Math.min(body.aweme_list.length, 60);
    for (let i = 0; i < limit; i++) {
      collectAwemeMedia(records, body.aweme_list[i], ['aweme_list', i]);
    }
  }
  if (body.user && typeof body.user === 'object') {
    collectUserMedia(records, body.user, ['user']);
  }
  observedMedia.set(String(observationId), records);
}

rpc.exports = {
  reset() {
    paths.clear();
    defaultPaths.forEach(p => paths.add(p));
    count = 0;
    obsSeq = 0;
    privateMediaEnabled = false;
    observedMedia.clear();
    return { at: Date.now(), hooked: ssHooked, paths: Array.from(paths) };
  },
  allowpath(path) {
    if (typeof path !== 'string' || !/^\/aweme\/v\d+\/[a-z0-9_/-]+$/i.test(path)) {
      throw new Error('INVALID_OBSERVATION_PATH');
    }
    paths.add(normalizePath(path));
    return Array.from(paths);
  },
  allowmedia() {
    privateMediaEnabled = true;
    observedMedia.clear();
  },
  takemedia(observationId) {
    const key = String(observationId);
    const records = observedMedia.get(key) || [];
    observedMedia.delete(key);
    return records;
  },
  observerclock() {
    return Date.now();
  },
};

const SECRET_KEY = /token|cookie|authorization|session|shield|password|credential|secret|signature|^sign$|^sid$|^x-mini-|^x-tt-token|^x-gorgon|^x-argus|^x-ladon|^x-khronos|^mstoken$|^ttwid$|^odin_tt$|^ticket$/i;
const SECRET_PARAM = /([?&]|^)([a-z0-9_.-]*(?:token|cookie|authorization|session|shield|password|credential|secret|signature|ticket)[a-z0-9_.-]*|sign|sid|ttwid|odin_tt)=([^&#\s]*)/gi;

function isUserBio(key, parentKey, value) {
  return key === 'signature' && (parentKey === 'user' || parentKey === 'author') && typeof value === 'string';
}

function emit(value) {
  if (count++ < MAX_EVENTS) send(value);
}

Java.perform(() => {
  const Uri = Java.use('android.net.Uri');

  function cleanString(value) {
    let text = value;
    for (let i = 0; i < 4; i++) {
      const decoded = String(Uri.decode(text));
      if (decoded === text) break;
      text = decoded;
    }
    if (/^\s*[\[{]/.test(text)) {
      try {
        return JSON.stringify(clean(JSON.parse(text), '', ''));
      } catch (_) {}
    }
    return text.replace(SECRET_PARAM, '$1$2=REDACTED');
  }

  function clean(value, key = '', parentKey = '') {
    if (key && SECRET_KEY.test(key) && !isUserBio(key, parentKey, value)) {
      return '[REDACTED]';
    }
    if (Array.isArray(value)) {
      return value.map(x => clean(x, '', key));
    }
    if (value && typeof value === 'object') {
      const out = {};
      for (const [k, v] of Object.entries(value)) {
        out[k] = clean(v, k, key);
      }
      return out;
    }
    if (typeof value === 'string') {
      return cleanString(value);
    }
    return value;
  }

  function requestInfo(raw) {
    if (!raw || typeof raw.getUrl !== 'function') return null;
    const rawUrl = String(raw.getUrl() || '');
    if (!rawUrl) return null;
    const uri = Uri.parse(rawUrl);
    const rawPath = String(uri.getEncodedPath() || '');
    const normPath = normalizePath(rawPath);
    if (!paths.has(normPath)) return null;
    const host = String(uri.getHost() || '');
    const query = [];
    try {
      if (!uri.isOpaque()) {
        const names = Array.from(uri.getQueryParameterNames().toArray()).map(String);
        for (const name of names) {
          const values = uri.getQueryParameters(name);
          for (let i = 0; i < values.size(); i++) {
            const v = values.get(i);
            query.push({ name, value: v === null ? null : clean(String(v), name, '') });
          }
        }
      }
    } catch (_) {}
    const headerNames = [];
    try {
      const headers = raw.getHeaders ? raw.getHeaders() : null;
      if (headers !== null) {
        const len = Math.min(Number(headers.size()), 128);
        for (let i = 0; i < len; i++) {
          const h = headers.get(i);
          if (h && h.getName) headerNames.push(String(h.getName()));
        }
      }
    } catch (_) {}
    return {
      method: 'GET',
      host,
      path: rawPath,
      normalized_path: normPath,
      query,
      header_names: headerNames,
    };
  }

  try {
    const SsResponse = Java.use('com.bytedance.retrofit2.SsResponse');
    let TypedByteArray = null;
    let JString = null;
    try {
      TypedByteArray = Java.use('com.bytedance.retrofit2.mime.TypedByteArray');
      JString = Java.use('java.lang.String');
    } catch (_) {}

    for (const ov of SsResponse.success.overloads) {
      ov.implementation = function () {
        const ret = ov.apply(this, arguments);
        try {
          if (arguments.length < 2) return ret;
          const bodyObj = arguments[0];
          const raw = arguments[1];
          const request = requestInfo(raw);
          if (!request) return ret;
          if (obsSeq >= MAX_OBSERVATIONS) return ret;
          const status = raw && raw.getStatus ? Number(raw.getStatus()) : null;
          const bodyClass = bodyObj ? String(bodyObj.getClass().getName()) : null;
          let text = null;
          if (bodyObj && bodyClass === 'java.lang.String') {
            text = String(bodyObj);
          } else if (bodyObj && TypedByteArray && JString && bodyClass === 'com.bytedance.retrofit2.mime.TypedByteArray') {
            const bytes = Java.cast(bodyObj, TypedByteArray).getBytes();
            if (bytes && bytes.length > 0 && bytes.length <= MAX_BODY_CHARS) {
              text = String(JString.$new(bytes, 'UTF-8'));
            }
          }
          if (text === null) {
            emit({
              event: 'body_unavailable',
              at: Date.now(),
              request,
              status,
              reason: 'unsupported_body_class',
              body_class: bodyClass,
            });
            return ret;
          }
          if (text.length >= MAX_BODY_CHARS) {
            emit({
              event: 'body_unavailable',
              at: Date.now(),
              request,
              status,
              reason: 'body_limit',
              utf16_units: text.length,
              at_peek_limit: true,
            });
            return ret;
          }
          try {
            const parsed = JSON.parse(text);
            const observationId = String(++obsSeq);
            // Collect raw allowlisted media URLs before redacting the emitted payload.
            retainObservedMedia(parsed, observationId);
            emit({
              event: 'response_json',
              at: Date.now(),
              request,
              status,
              observation_id: observationId,
              body: clean(parsed, '', ''),
              body_bytes: text.length,
              at_peek_limit: false,
              body_class: bodyClass,
            });
          } catch (_) {
            emit({
              event: 'body_unavailable',
              at: Date.now(),
              request,
              status,
              reason: 'not complete JSON',
              utf16_units: text.length,
            });
          }
        } catch (e) {
          emit({ event: 'observer_error', reason: String(e) });
        }
        return ret;
      };
    }
    ssHooked = true;
  } catch (e) {
    emit({ event: 'observer_error', reason: 'ss_response_hook_failed:' + String(e) });
  }

  let appPackage = null;
  try {
    const app = Java.use('android.app.ActivityThread').currentApplication();
    appPackage = app ? String(app.getPackageName()) : null;
  } catch (_) {}
  send({
    event: 'observer_ready',
    at: Date.now(),
    package: appPackage,
    hooked: ssHooked,
    paths: Array.from(paths),
    limits: { events: MAX_EVENTS, max_observations: MAX_OBSERVATIONS, max_body_chars: MAX_BODY_CHARS },
    basis: 'douyin-phone/observe-aweme-http.js; passive Retrofit2 SsResponse.success observation',
    limitations: [
      'attach window only',
      'header values excluded',
      'response payload redacted before emission; allowlisted cover/avatar URLs gated via private takemedia RPC',
    ],
  });
});
