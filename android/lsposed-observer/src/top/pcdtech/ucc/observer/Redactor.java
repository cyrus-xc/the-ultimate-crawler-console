package top.pcdtech.ucc.observer;

import android.net.Uri;
import java.lang.reflect.Method;
import java.security.MessageDigest;
import java.security.cert.Certificate;
import java.util.*;
import java.util.regex.Pattern;
import org.json.*;

final class Redactor {
    static final Pattern SECRET_KEY = Pattern.compile(
            "token|cookie|authorization|session|shield|password|credential|secret|signature|^sign$|^sid$|^x-mini-",
            Pattern.CASE_INSENSITIVE);
    static final Pattern QUERY_SECRET = Pattern.compile(
            "([?&]|^)([a-z0-9_.-]*(?:token|cookie|authorization|session|shield|password|credential|secret|signature)[a-z0-9_.-]*|sign|sid)=([^&#\\s]*)",
            Pattern.CASE_INSENSITIVE);
    static final Pattern NOTE_ID_RE = Pattern.compile("^[a-f0-9]{24}$");
    private static final Pattern XHSCDN_RE = Pattern.compile("^https?://(?:[a-z0-9-]+\\.)*xhscdn\\.com/", Pattern.CASE_INSENSITIVE);
    private static final String[] MEDIA_FIELDS = {"cover", "images_list", "image_list", "images", "imageList"};
    private static final Set<String> URL_KEYS = new HashSet<String>(Arrays.asList(
            "url", "urlDefault", "url_default", "url_size_large", "urlSizeLarge", "urlPre", "url_pre"));

    private Redactor() {}

    static boolean isStrictJson(String s, boolean objectOnly) {
        if (s == null) return false;
        JsonCheck c = new JsonCheck(s); c.ws();
        if (c.i >= s.length()) return false;
        char first = s.charAt(c.i);
        if (objectOnly ? first != '{' : (first != '{' && first != '[')) return false;
        if (!c.val(0)) return false;
        c.ws(); return c.i == s.length();
    }

    static String unescapeSlashes(String s) {
        StringBuilder sb = new StringBuilder(s.length());
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if (c == '\\' && i + 1 < s.length()) {
                char n = s.charAt(++i);
                if (n == '/') sb.append('/'); else sb.append('\\').append(n);
            } else sb.append(c);
        }
        return sb.toString();
    }

    private static final class JsonCheck {
        final String s; int i;
        JsonCheck(String s) { this.s = s; }
        void ws() { while (i < s.length() && " \t\r\n".indexOf(s.charAt(i)) >= 0) i++; }
        boolean val(int d) {
            if (d > 64) return false;
            ws(); if (i >= s.length()) return false;
            char c = s.charAt(i);
            if (c == '{') return obj(d + 1);
            if (c == '[') return arr(d + 1);
            if (c == '"') return str();
            if (c == '-' || (c >= '0' && c <= '9')) return num();
            if (s.startsWith("true", i)) { i += 4; return true; }
            if (s.startsWith("false", i)) { i += 5; return true; }
            if (s.startsWith("null", i)) { i += 4; return true; }
            return false;
        }
        boolean obj(int d) {
            i++; ws(); if (i < s.length() && s.charAt(i) == '}') { i++; return true; }
            while (true) {
                ws(); if (!str()) return false;
                ws(); if (i >= s.length() || s.charAt(i++) != ':') return false;
                if (!val(d)) return false;
                ws(); if (i >= s.length()) return false;
                char c = s.charAt(i++); if (c == '}') return true; if (c != ',') return false;
            }
        }
        boolean arr(int d) {
            i++; ws(); if (i < s.length() && s.charAt(i) == ']') { i++; return true; }
            while (true) {
                if (!val(d)) return false;
                ws(); if (i >= s.length()) return false;
                char c = s.charAt(i++); if (c == ']') return true; if (c != ',') return false;
            }
        }
        boolean str() {
            if (i >= s.length() || s.charAt(i++) != '"') return false;
            while (i < s.length()) {
                char c = s.charAt(i++);
                if (c == '"') return true;
                if (c < 0x20) return false;
                if (c == '\\') {
                    if (i >= s.length()) return false;
                    char e = s.charAt(i++);
                    if ("\"\\/bfnrt".indexOf(e) >= 0) continue;
                    if (e != 'u' || i + 4 > s.length()) return false;
                    for (int k = 0; k < 4; k++, i++) {
                        char h = s.charAt(i);
                        if (!((h >= '0' && h <= '9') || (h >= 'a' && h <= 'f') || (h >= 'A' && h <= 'F'))) return false;
                    }
                }
            }
            return false;
        }
        boolean num() {
            if (s.charAt(i) == '-') i++;
            if (i >= s.length()) return false;
            if (s.charAt(i) == '0') i++;
            else if (s.charAt(i) >= '1' && s.charAt(i) <= '9') { while (i < s.length() && s.charAt(i) >= '0' && s.charAt(i) <= '9') i++; }
            else return false;
            if (i < s.length() && s.charAt(i) == '.') {
                i++; int st = i; while (i < s.length() && s.charAt(i) >= '0' && s.charAt(i) <= '9') i++;
                if (i == st) return false;
            }
            if (i < s.length() && (s.charAt(i) == 'e' || s.charAt(i) == 'E')) {
                i++; if (i < s.length() && (s.charAt(i) == '+' || s.charAt(i) == '-')) i++;
                int st = i; while (i < s.length() && s.charAt(i) >= '0' && s.charAt(i) <= '9') i++;
                if (i == st) return false;
            }
            return true;
        }
    }

    static Object clean(Object value, String key) {
        if (key != null && SECRET_KEY.matcher(key).find()) return "[REDACTED]";
        if (value instanceof JSONArray) {
            JSONArray s = (JSONArray) value, d = new JSONArray();
            for (int i = 0; i < s.length(); i++) d.put(clean(s.opt(i), ""));
            return d;
        }
        if (value instanceof JSONObject) {
            JSONObject s = (JSONObject) value, d = new JSONObject();
            for (Iterator<String> it = s.keys(); it.hasNext(); ) {
                String k = it.next();
                try { d.put(k, clean(s.opt(k), k)); } catch (JSONException ignored) {}
            }
            return d;
        }
        if (value instanceof String) {
            String s = (String) value;
            for (int i = 0; i < 4; i++) {
                String dec = Uri.decode(s);
                if (dec == null || dec.equals(s)) break;
                s = dec;
            }
            if (isStrictJson(s, false)) {
                try {
                    Object parsed = new JSONTokener(s).nextValue();
                    if (parsed instanceof JSONObject || parsed instanceof JSONArray) return unescapeSlashes(clean(parsed, "").toString());
                } catch (Throwable ignored) {}
            }
            return QUERY_SECRET.matcher(s).replaceAll("$1$2=REDACTED");
        }
        return value;
    }

    static void retainObservedShare(JSONObject body, String reqPath, String obsId,
                                    String noteId, Set<String> paths, Map<String, String> shares) {
        if (noteId == null || paths == null || !paths.contains(reqPath)) return;
        JSONArray data = body.optJSONArray("data");
        if (data == null) return;
        List<JSONObject> notes = new ArrayList<JSONObject>();
        boolean isVideo = "/api/sns/v4/note/videofeed".equals(reqPath);
        for (int i = 0; i < data.length(); i++) {
            JSONObject item = data.optJSONObject(i);
            if (item != null) { if (isVideo) notes.add(item); else addObjects(item.optJSONArray("note_list"), notes); }
        }
        JSONObject match = null; int count = 0;
        for (JSONObject n : notes) if (noteId.equals(n.optString("id", ""))) { match = n; count++; }
        if (count == 1 && match != null && shares.size() < 20) {
            JSONObject si = match.optJSONObject("share_info");
            Object link = si != null ? si.opt("link") : null;
            if (link instanceof String) shares.put(obsId, (String) link);
        }
    }

    static void retainObservedMedia(JSONObject body, String obsId, boolean enabled, Map<String, JSONArray> media) {
        if (!enabled || media.size() >= 100) return;
        List<JSONObject> notes = new ArrayList<JSONObject>();
        Object dataObj = body.opt("data");
        if (dataObj instanceof JSONArray) {
            JSONArray arr = (JSONArray) dataObj;
            for (int i = 0; i < arr.length(); i++) {
                JSONObject item = arr.optJSONObject(i);
                if (item == null) continue;
                JSONArray nl = item.optJSONArray("note_list");
                if (nl != null) addObjects(nl, notes); else notes.add(item);
            }
        } else if (dataObj instanceof JSONObject) addObjects(((JSONObject) dataObj).optJSONArray("notes"), notes);
        JSONArray records = new JSONArray();
        for (JSONObject note : notes) {
            String nid = note.optString("id", "");
            if (!NOTE_ID_RE.matcher(nid).matches()) continue;
            for (String f : MEDIA_FIELDS) walkMedia(note.opt(f), Collections.<Object>singletonList(f), nid, records);
        }
        media.put(obsId, records);
    }

    private static void addObjects(JSONArray arr, List<JSONObject> out) {
        if (arr == null) return;
        for (int i = 0; i < arr.length(); i++) { JSONObject o = arr.optJSONObject(i); if (o != null) out.add(o); }
    }

    private static void walkMedia(Object value, List<Object> path, String noteId, JSONArray out) {
        if (value instanceof JSONArray) {
            JSONArray arr = (JSONArray) value;
            for (int i = 0; i < arr.length(); i++) {
                List<Object> next = new ArrayList<Object>(path); next.add(Integer.valueOf(i));
                walkMedia(arr.opt(i), next, noteId, out);
            }
            return;
        }
        if (!(value instanceof JSONObject)) return;
        JSONObject obj = (JSONObject) value;
        for (Iterator<String> it = obj.keys(); it.hasNext(); ) {
            String key = it.next(); Object v = obj.opt(key);
            if (URL_KEYS.contains(key) && v instanceof String && XHSCDN_RE.matcher((String) v).find()) {
                try {
                    JSONArray p = new JSONArray(); for (Object seg : path) p.put(seg); p.put(key);
                    out.put(new JSONObject().put("note_id", noteId).put("path", p).put("url", v));
                } catch (JSONException ignored) {}
            } else if ("info_list".equals(key) || "infoList".equals(key)) {
                List<Object> next = new ArrayList<Object>(path); next.add(key);
                walkMedia(v, next, noteId, out);
            }
        }
    }

    static JSONObject transportInfo(Object res) {
        JSONObject info = new JSONObject();
        try {
            info.put("network_response_present", JSONObject.NULL).put("cache_response_present", JSONObject.NULL)
                .put("sent_at_ms", JSONObject.NULL).put("received_at_ms", JSONObject.NULL)
                .put("protocol", JSONObject.NULL).put("tls", JSONObject.NULL);
            info.put("network_response_present", invoke(res, "networkResponse") != null)
                .put("cache_response_present", invoke(res, "cacheResponse") != null)
                .put("sent_at_ms", ((Number) invoke(res, "sentRequestAtMillis")).longValue())
                .put("received_at_ms", ((Number) invoke(res, "receivedResponseAtMillis")).longValue())
                .put("protocol", String.valueOf(invoke(res, "protocol")));
            Object hs = invoke(res, "handshake");
            if (hs != null) {
                JSONArray certsJson = new JSONArray();
                MessageDigest md = MessageDigest.getInstance("SHA-256");
                List<?> certs = (List<?>) invoke(hs, "peerCertificates");
                for (int i = 0, n = certs != null ? Math.min(certs.size(), 8) : 0; i < n; i++) {
                    StringBuilder sb = new StringBuilder(64);
                    for (byte b : md.digest(((Certificate) certs.get(i)).getEncoded())) sb.append(String.format(Locale.US, "%02x", Integer.valueOf(b & 0xff)));
                    certsJson.put(sb.toString());
                }
                info.put("tls", new JSONObject().put("version", String.valueOf(invoke(hs, "tlsVersion")))
                        .put("cipher_suite", String.valueOf(invoke(hs, "cipherSuite"))).put("peer_certificate_sha256", certsJson));
            }
        } catch (Throwable ignored) { try { info.put("metadata_incomplete", true); } catch (JSONException e) {} }
        return info;
    }

    static Object invoke(Object t, String m, Class<?>[] types, Object... a) throws Exception {
        Method method = t.getClass().getMethod(m, types);
        method.setAccessible(true);
        return method.invoke(t, a);
    }
    static Object invoke(Object t, String m) throws Exception { return invoke(t, m, new Class<?>[0]); }
}
