// Passive Bilibili (tv.danmaku.bili) observer for Frida 16.x Java bridge.
// Strictly read-only observation of App-initiated responses:
//   Hook 1: Protobuf GeneratedMessageLite.parsePartialFrom for ViewReply & SubtitleViewReply
//   Hook 2: OkHttp3 Response$Builder.build for app.bilibili.com/x/v2/space{,/archive/cursor}
// NEVER invokes App internal RPCs and NEVER enumerates processes.

const PROTO_CLASSES = new Set([
  'com.bapis.bilibili.app.viewunite.v1.ViewReply',
  'com.bapis.bilibili.subtitle.SubtitleViewReply',
  'com.bapis.bilibili.community.service.dm.v1.VideoSubtitle',
]);

const HTTP_HOST = 'app.bilibili.com';
const HTTP_PATHS = new Set([
  '/x/v2/space',
  '/x/v2/space/archive/cursor',
]);

const PEEK_LIMIT = 2 * 1024 * 1024;
const PROTO_BYTE_LIMIT = 4 * 1024 * 1024;
const MAX_EVENTS = 120;
const MAX_PROTO_EVENTS = 40;
const MAX_HTTP_EVENTS = 30;

// Sensitive keys to redact in OkHttp query params & JSON payloads.
// CRITICAL: data.card.sign (parentKey === 'card', key === 'sign') is the UP's bio and MUST be exempted!
const SECRET_KEY = /token|cookie|authorization|session|shield|password|credential|secret|signature|access_key|auth_key|sessdata|bili_jct|^sign$|^sid$|^csrf$/i;
const QUERY_SECRET_RE = /([?&]|^)([a-z0-9_.-]*(?:token|cookie|authorization|session|shield|password|credential|secret|signature|access_key|auth_key|sessdata|bili_jct)[a-z0-9_.-]*|sign|sid|csrf)=([^&#\s]*)/gi;

const seenHttp = new Set();
let eventCount = 0;
let protoCount = 0;
let httpCount = 0;
let protoHooked = false;
let okhttpHooked = false;
let toBytesMethodName = null;

function emit(payload) {
  if (eventCount++ < MAX_EVENTS) {
    try { send(payload); } catch (_) {}
  }
}

rpc.exports = {
  reset() {
    seenHttp.clear();
    eventCount = 0;
    protoCount = 0;
    httpCount = 0;
    return {
      at: Date.now(),
      proto_hooked: protoHooked,
      okhttp_hooked: okhttpHooked,
      to_bytes_method: toBytesMethodName,
      paths: Array.from(HTTP_PATHS),
    };
  },
  observerclock() {
    return Date.now();
  },
};

Java.perform(() => {
  const Uri = Java.use('android.net.Uri');
  const Base64 = Java.use('android.util.Base64');

  function cleanString(str) {
    let value = str;
    for (let i = 0; i < 3; i++) {
      let decoded;
      try { decoded = String(Uri.decode(value)); } catch (_) { break; }
      if (decoded === value) break;
      value = decoded;
    }
    if (/^\s*[\[{]/.test(value)) {
      try { return JSON.stringify(clean(JSON.parse(value))); } catch (_) {}
    }
    return value.replace(QUERY_SECRET_RE, '$1$2=REDACTED');
  }

  function clean(value, key = '', parentKey = '') {
    // Exempt UP's profile bio at data.card.sign from generic /^sign$/ redaction.
    const isCardBio = key === 'sign' && parentKey === 'card';
    if (!isCardBio && key && SECRET_KEY.test(key)) return '[REDACTED]';
    if (Array.isArray(value)) return value.map((item) => clean(item, '', key));
    if (value && typeof value === 'object') {
      const out = {};
      for (const [k, v] of Object.entries(value)) {
        out[k] = clean(v, k, key);
      }
      return out;
    }
    if (typeof value === 'string') {
      if (isCardBio) return value;
      return cleanString(value);
    }
    return value;
  }

  // Discover zero-arg byte[] serializer on AbstractMessageLite (handles R8 renaming if any).
  let AML = null;
  try {
    AML = Java.use('com.google.protobuf.AbstractMessageLite');
    const methods = AML.class.getDeclaredMethods();
    for (let i = 0; i < methods.length; i++) {
      const m = methods[i];
      if (m.getParameterTypes().length === 0 && String(m.getReturnType().getName()) === '[B') {
        toBytesMethodName = String(m.getName());
        break;
      }
    }
    if (!toBytesMethodName) toBytesMethodName = 'toByteArray';
  } catch (e) {
    emit({ event: 'hook_error', where: 'AbstractMessageLite', reason: String(e) });
  }

  function serializeProto(msgObj) {
    if (!msgObj || !AML) return null;
    try {
      const casted = Java.cast(msgObj, AML);
      const bytes = (toBytesMethodName && casted[toBytesMethodName])
        ? casted[toBytesMethodName]()
        : (casted.toByteArray ? casted.toByteArray() : null);
      if (!bytes || bytes.length <= 0 || bytes.length > PROTO_BYTE_LIMIT) return null;
      return {
        byte_len: Number(bytes.length),
        b64: String(Base64.encodeToString(bytes, 2)), // Base64.NO_WRAP
      };
    } catch (_) {
      return null;
    }
  }

  // Hook 1: Protobuf GeneratedMessageLite.parsePartialFrom (Moss gRPC responses).
  try {
    const GML = Java.use('com.google.protobuf.GeneratedMessageLite');
    if (GML.parsePartialFrom) {
      for (const ov of GML.parsePartialFrom.overloads) {
        const sig = ov.argumentTypes.map((t) => t.className);
        if (sig.length >= 2 && (sig[1] === 'com.google.protobuf.CodedInputStream' || sig[1] === '[B')) {
          ov.implementation = function () {
            const ret = ov.apply(this, arguments);
            try {
              if (ret && protoCount < MAX_PROTO_EVENTS) {
                const cls = String(ret.getClass().getName());
                if (PROTO_CLASSES.has(cls)) {
                  const serialized = serializeProto(ret);
                  if (serialized) {
                    protoCount++;
                    emit({
                      event: 'proto_captured',
                      at: Date.now(),
                      cls,
                      byte_len: serialized.byte_len,
                      b64: serialized.b64,
                    });
                  }
                }
              }
            } catch (e) {
              emit({ event: 'observer_error', where: 'parsePartialFrom', reason: String(e) });
            }
            return ret;
          };
          protoHooked = true;
        }
      }
    }
  } catch (e) {
    emit({ event: 'hook_error', where: 'GeneratedMessageLite', reason: String(e) });
  }

  // Hook 2: OkHttp3 Response$Builder.build() for app.bilibili.com/x/v2/space{,/archive/cursor}.
  function requestInfo(req) {
    const url = req.url();
    const host = String(url.host());
    const path = String(url.encodedPath());
    if (host !== HTTP_HOST || !HTTP_PATHS.has(path)) return null;
    const query = [];
    for (let i = 0; i < url.querySize(); i++) {
      const name = String(url.queryParameterName(i));
      const val = url.queryParameterValue(i);
      query.push({ name, value: val === null ? null : clean(String(val), name, '__query__') });
    }
    return {
      method: String(req.method()),
      host,
      path,
      query,
      header_names: Array.from(req.headers().names().toArray()).map(String),
    };
  }

  try {
    const Builder = Java.use('okhttp3.Response$Builder');
    const build = Builder.build.overload();
    build.implementation = function () {
      const res = build.call(this);
      try {
        const request = requestInfo(res.request());
        if (request && httpCount < MAX_HTTP_EVENTS) {
          const status = Number(res.code());
          const ce = res.header('Content-Encoding');
          const decoded = ce === null || String(ce) === '';
          if (status >= 200 && res.body() !== null && decoded) {
            const stamp = String(res.receivedResponseAtMillis()) + ':' + status + ':' + JSON.stringify(request);
            if (!seenHttp.has(stamp) && seenHttp.size < MAX_HTTP_EVENTS) {
              const copy = res.peekBody(PEEK_LIMIT);
              const text = String(copy.string());
              if (text.length > 0) {
                try {
                  const body = JSON.parse(text);
                  seenHttp.add(stamp);
                  httpCount++;
                  emit({
                    event: 'response_json',
                    at: Date.now(),
                    request,
                    status,
                    received_at_ms: String(res.receivedResponseAtMillis()),
                    body: clean(body),
                    body_bytes: Number(copy.contentLength()),
                    at_peek_limit: Number(copy.contentLength()) >= PEEK_LIMIT,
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
              }
            }
          }
        }
      } catch (e) {
        emit({ event: 'observer_error', where: 'okhttp3', reason: String(e) });
      }
      return res;
    };
    okhttpHooked = true;
  } catch (e) {
    emit({ event: 'hook_error', where: 'okhttp3', reason: String(e) });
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
    proto_hooked: protoHooked,
    okhttp_hooked: okhttpHooked,
    to_bytes_method: toBytesMethodName,
    paths: Array.from(HTTP_PATHS),
    limits: {
      events: MAX_EVENTS,
      peek_bytes: PEEK_LIMIT,
      proto_bytes: PROTO_BYTE_LIMIT,
    },
  });
});
