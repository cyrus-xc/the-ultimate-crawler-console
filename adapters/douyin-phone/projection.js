'use strict';

const DEFAULT_MEDIA_HOSTS = ['douyinpic.com', 'byteimg.com', 'toutiaoimg.com'];
const SECRET_KEY =
  /token|cookie|authorization|session|shield|password|credential|secret|signature|^sign$|^sid$|^x-mini-|^x-tt-token|^x-gorgon|^x-argus|^x-ladon|^x-khronos|^mstoken$|^ttwid$|^odin_tt$|^ticket$/i;
const SECRET_PARAM =
  /([?&]|^)([a-z0-9_.-]*(?:token|cookie|authorization|session|shield|password|credential|secret|signature|ticket)[a-z0-9_.-]*|sign|sid|ttwid|odin_tt)=([^&#\s]*)/gi;

const isUserBio = (key, parentKey, value) =>
  key === 'signature' && (parentKey === 'user' || parentKey === 'author') && typeof value === 'string';

const isNonNegInt = (v) => typeof v === 'number' && Number.isInteger(v) && v >= 0;
const isSecUid = (v) => typeof v === 'string' && v.startsWith('MS4w') && /^[A-Za-z0-9_-]{8,160}$/.test(v);

function cleanString(value) {
  let text = String(value);
  for (let i = 0; i < 4; i++) {
    let decoded;
    try {
      decoded = decodeURIComponent(text);
    } catch {
      break;
    }
    if (decoded === text) break;
    text = decoded;
  }
  if (/^\s*[\[{]/.test(text)) {
    try {
      return JSON.stringify(redact(JSON.parse(text), '', ''));
    } catch {}
  }
  return text.replace(SECRET_PARAM, '$1$2=REDACTED');
}

function redact(value, key = '', parentKey = '') {
  if (key && SECRET_KEY.test(key) && !isUserBio(key, parentKey, value)) return '[REDACTED]';
  if (Array.isArray(value)) return value.map((v) => redact(v, '', key));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = redact(v, k, key);
    if (parentKey === 'query' && typeof value.name === 'string' && Object.hasOwn(value, 'value')) {
      out.value = value.value === null ? null : redact(value.value, value.name, 'query');
    }
    return out;
  }
  if (typeof value === 'string') return cleanString(value);
  return value;
}

function isAllowedMediaUrl(rawUrl, allowedHosts = DEFAULT_MEDIA_HOSTS) {
  if (typeof rawUrl !== 'string' || !rawUrl || rawUrl.length > 4096) return false;
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;
  if (parsed.port && parsed.port !== '80' && parsed.port !== '443') return false;
  const host = (parsed.hostname || '').toLowerCase();
  if (!host) return false;
  return allowedHosts.some((d) => host === d || host.endsWith('.' + d));
}

function isAwemeMediaSubpath(sub) {
  if (sub.length !== 4) return false;
  if (sub[0] === 'video' && (sub[1] === 'origin_cover' || sub[1] === 'cover') && sub[2] === 'url_list' && isNonNegInt(sub[3])) {
    return true;
  }
  if (sub[0] === 'images' && isNonNegInt(sub[1]) && sub[2] === 'url_list' && isNonNegInt(sub[3])) {
    return true;
  }
  if (
    sub[0] === 'author' &&
    (sub[1] === 'avatar_larger' || sub[1] === 'avatar_medium' || sub[1] === 'avatar_thumb') &&
    sub[2] === 'url_list' &&
    isNonNegInt(sub[3])
  ) {
    return true;
  }
  return false;
}

function isAllowedMediaPath(mediaPath) {
  if (!Array.isArray(mediaPath) || mediaPath.length < 4) return false;
  const root = mediaPath[0];
  if (root === 'aweme_detail') return isAwemeMediaSubpath(mediaPath.slice(1));
  if (root === 'aweme_details' || root === 'aweme_list') {
    return mediaPath.length === 6 && isNonNegInt(mediaPath[1]) && isAwemeMediaSubpath(mediaPath.slice(2));
  }
  if (root === 'user') {
    return (
      mediaPath.length === 4 &&
      (mediaPath[1] === 'avatar_larger' || mediaPath[1] === 'avatar_medium' || mediaPath[1] === 'avatar_thumb') &&
      mediaPath[2] === 'url_list' &&
      isNonNegInt(mediaPath[3])
    );
  }
  return false;
}

function restorePrivateMedia(responseBody, privateMedia, allowedHosts = DEFAULT_MEDIA_HOSTS) {
  const projected = structuredClone(redact(responseBody));
  if (!projected || typeof projected !== 'object' || !Array.isArray(privateMedia)) return projected;
  for (const media of privateMedia) {
    if (!media || typeof media !== 'object') continue;
    if (!isAllowedMediaUrl(media.url, allowedHosts) || !isAllowedMediaPath(media.path)) continue;
    const root = media.path[0];
    if (media.entity_id) {
      if (root === 'aweme_detail') {
        if (String(projected.aweme_detail?.aweme_id || '') !== String(media.entity_id)) continue;
      } else if (root === 'aweme_details' || root === 'aweme_list') {
        const item = Array.isArray(projected[root]) ? projected[root][media.path[1]] : null;
        if (String(item?.aweme_id || '') !== String(media.entity_id)) continue;
      } else if (root === 'user') {
        const u = projected.user;
        if (!u || (String(u.sec_uid || '') !== String(media.entity_id) && String(u.uid || '') !== String(media.entity_id))) continue;
      }
    }
    let parent = projected;
    for (const seg of media.path.slice(0, -1)) {
      if (parent === null || parent === undefined || typeof parent !== 'object') {
        parent = null;
        break;
      }
      parent = parent[seg];
    }
    const leafKey = media.path[media.path.length - 1];
    if (!parent || typeof parent !== 'object' || !Object.hasOwn(parent, leafKey)) continue;
    const redactedAtPath = parent[leafKey];
    if (typeof redactedAtPath !== 'string') continue;
    if (cleanString(media.url) !== redactedAtPath) continue;
    parent[leafKey] = media.url;
  }
  return projected;
}

function buildEvidence(captureResult, observedAt) {
  return {
    operation: captureResult.operation,
    observed_at: observedAt,
    trigger: captureResult.trigger || 'ui',
    request: redact(captureResult.request || {}),
  };
}

function isoFromMs(ms) {
  const n = typeof ms === 'number' && Number.isFinite(ms) ? ms : Date.now();
  return new Date(n).toISOString();
}

function epochSecondsFromMs(ms) {
  const n = typeof ms === 'number' && Number.isFinite(ms) ? ms : Date.now();
  return n / 1000;
}

function userRequestParams(userId) {
  const id = String(userId || '').trim();
  return isSecUid(id) || !/^\d+$/.test(id) ? { sec_user_id: id } : { user_id: id };
}

function projectDetailItem(captureResult, target, { allowedHosts = DEFAULT_MEDIA_HOSTS } = {}) {
  const awemeId = String(target?.post_id || '').trim();
  const projected = restorePrivateMedia(captureResult.response, captureResult.private_media, allowedHosts);
  let awemeDetail = null;
  if (projected?.aweme_detail && typeof projected.aweme_detail === 'object') {
    if (String(projected.aweme_detail.aweme_id || '') === awemeId) awemeDetail = projected.aweme_detail;
  } else if (Array.isArray(projected?.aweme_details)) {
    awemeDetail = projected.aweme_details.find((a) => a && typeof a === 'object' && String(a.aweme_id || '') === awemeId) || null;
  }
  if (!awemeDetail) {
    throw Object.assign(Error('NATIVE_DETAIL_IDENTITY_MISMATCH'), { code: 'NATIVE_DETAIL_IDENTITY_MISMATCH', scope: 'item' });
  }
  const observedAt = isoFromMs(captureResult.captured_at_ms);
  const capturedAt = epochSecondsFromMs(captureResult.captured_at_ms);
  const reqParams = { aweme_id: awemeId };
  const body = {
    status_code: projected.status_code ?? 0,
    aweme_detail: awemeDetail,
    ...(projected.extra && typeof projected.extra === 'object' ? { extra: projected.extra } : {}),
  };
  return {
    key: 'page:1',
    value: {
      phase: 'page',
      transport: 'android_passive',
      observed_at: observedAt,
      data: {
        request_params: reqParams,
        records: [
          {
            endpoint: 'aweme_v1_aweme_detail',
            body,
            captured_at: capturedAt,
            status: 200,
            request_params: reqParams,
          },
        ],
        cursor: null,
        has_more: false,
        native_evidence: [buildEvidence(captureResult, observedAt)],
      },
    },
  };
}

function projectProfileItem(captureResult, target, { allowedHosts = DEFAULT_MEDIA_HOSTS } = {}) {
  const userId = String(target?.user_id || '').trim();
  const projected = restorePrivateMedia(captureResult.response, captureResult.private_media, allowedHosts);
  const user = projected?.user;
  if (!user || typeof user !== 'object') {
    throw Object.assign(Error('NATIVE_USER_SHAPE_MISMATCH'), { code: 'NATIVE_USER_SHAPE_MISMATCH', scope: 'item' });
  }
  if (
    userId &&
    (user.sec_uid || user.uid) &&
    String(user.sec_uid || '') !== userId &&
    String(user.uid || '') !== userId
  ) {
    throw Object.assign(Error('NATIVE_USER_IDENTITY_MISMATCH'), { code: 'NATIVE_USER_IDENTITY_MISMATCH', scope: 'item' });
  }
  const observedAt = isoFromMs(captureResult.captured_at_ms);
  const capturedAt = epochSecondsFromMs(captureResult.captured_at_ms);
  const reqParams = userRequestParams(userId);
  const body = {
    status_code: projected.status_code ?? 0,
    user,
    ...(projected.extra && typeof projected.extra === 'object' ? { extra: projected.extra } : {}),
  };
  return {
    key: 'page:1',
    value: {
      phase: 'page',
      transport: 'android_passive',
      observed_at: observedAt,
      data: {
        request_params: reqParams,
        records: [
          {
            endpoint: 'aweme_v1_user_profile_other',
            body,
            captured_at: capturedAt,
            status: 200,
            request_params: reqParams,
          },
        ],
        cursor: null,
        has_more: false,
        native_evidence: [buildEvidence(captureResult, observedAt)],
      },
    },
  };
}

function projectProfilePostsItem({ profileCapture = null, postsCaptures = [], target, pageNo = 1, allowedHosts = DEFAULT_MEDIA_HOSTS }) {
  const userId = String(target?.user_id || '').trim();
  const baseReqParams = userRequestParams(userId);
  const records = [];
  const evidence = [];
  const awemeIds = [];
  let observedAt = null;
  let lastCursor = null;
  let lastHasMore = false;

  if (profileCapture) {
    const profProjected = restorePrivateMedia(profileCapture.response, profileCapture.private_media, allowedHosts);
    if (profProjected?.user && typeof profProjected.user === 'object') {
      const profObserved = isoFromMs(profileCapture.captured_at_ms);
      observedAt = observedAt || profObserved;
      records.push({
        endpoint: 'aweme_v1_user_profile_other',
        body: {
          status_code: profProjected.status_code ?? 0,
          user: profProjected.user,
          ...(profProjected.extra && typeof profProjected.extra === 'object' ? { extra: profProjected.extra } : {}),
        },
        captured_at: epochSecondsFromMs(profileCapture.captured_at_ms),
        status: 200,
        request_params: baseReqParams,
      });
      evidence.push(buildEvidence(profileCapture, profObserved));
    }
  }

  for (const postCap of postsCaptures) {
    const projected = restorePrivateMedia(postCap.response, postCap.private_media, allowedHosts);
    if (!Array.isArray(projected?.aweme_list)) {
      throw Object.assign(Error('NATIVE_POSTS_SHAPE_MISMATCH'), { code: 'NATIVE_POSTS_SHAPE_MISMATCH', scope: 'item' });
    }
    const capObserved = isoFromMs(postCap.captured_at_ms);
    observedAt = capObserved;
    for (const aw of projected.aweme_list) {
      if (aw && typeof aw === 'object' && aw.aweme_id) awemeIds.push(String(aw.aweme_id));
    }
    const q = Object.fromEntries((postCap.request?.query || []).map((entry) => [entry.name, entry.value]));
    const postReqParams = {
      ...baseReqParams,
      ...(q.max_cursor !== undefined && q.max_cursor !== null ? { max_cursor: String(q.max_cursor) } : {}),
    };
    const body = {
      status_code: projected.status_code ?? 0,
      aweme_list: projected.aweme_list,
      has_more: projected.has_more ?? 0,
      max_cursor: projected.max_cursor ?? 0,
      min_cursor: projected.min_cursor ?? 0,
      ...(projected.uid !== undefined ? { uid: projected.uid } : {}),
      ...(projected.sec_uid !== undefined ? { sec_uid: projected.sec_uid } : {}),
      ...(projected.extra && typeof projected.extra === 'object' ? { extra: projected.extra } : {}),
    };
    records.push({
      endpoint: 'aweme_v1_aweme_post',
      body,
      captured_at: epochSecondsFromMs(postCap.captured_at_ms),
      status: 200,
      request_params: postReqParams,
    });
    evidence.push(buildEvidence(postCap, capObserved));
    lastCursor = projected.max_cursor ?? null;
    lastHasMore = projected.has_more === true || projected.has_more === 1;
  }

  observedAt = observedAt || new Date().toISOString();
  return {
    key: 'page:' + String(pageNo),
    value: {
      phase: 'page',
      transport: 'android_passive',
      observed_at: observedAt,
      data: {
        request_params: baseReqParams,
        records,
        cursor: lastCursor,
        has_more: lastHasMore,
        native_evidence: evidence,
      },
    },
    awemeIds,
    hasMore: lastHasMore,
    cursor: lastCursor,
  };
}

module.exports = {
  DEFAULT_MEDIA_HOSTS,
  cleanString,
  redact,
  isAllowedMediaUrl,
  isAllowedMediaPath,
  restorePrivateMedia,
  projectDetailItem,
  projectProfileItem,
  projectProfilePostsItem,
};
