package top.pcdtech.ucc.observer;

import android.net.Uri;
import de.robv.android.xposed.*;
import de.robv.android.xposed.callbacks.XC_LoadPackage;
import java.lang.reflect.Field;
import java.util.*;
import java.util.concurrent.atomic.AtomicBoolean;
import org.json.*;

public final class XhsPassiveObserver implements IXposedHookLoadPackage {
    private static final String TARGET_PACKAGE = "com.xingin.xhs";
    private static final AtomicBoolean INSTALLED = new AtomicBoolean(false);

    @Override
    public void handleLoadPackage(XC_LoadPackage.LoadPackageParam lpparam) {
        if (lpparam == null || !TARGET_PACKAGE.equals(lpparam.packageName) || !TARGET_PACKAGE.equals(lpparam.processName)) return;
        if (!INSTALLED.compareAndSet(false, true)) return;
        final LoopbackRpcServer server = new LoopbackRpcServer();
        hookCronet(lpparam.classLoader, server);
        hookOkHttp(lpparam.classLoader, server);
        server.start();
    }

    private static void hookCronet(ClassLoader cl, final LoopbackRpcServer server) {
        try {
            Class<?> cls = XposedHelpers.findClass("org.chromium.net.impl.CronetUrlRequest", cl);
            List<Field> fields = new ArrayList<Field>();
            for (Field f : cls.getDeclaredFields()) if ("java.util.List".equals(f.getType().getName())) fields.add(f);
            if (fields.size() != 1) return;
            final Field urlField = fields.get(0); urlField.setAccessible(true);
            XposedHelpers.findAndHookMethod(cls, "onResponseStarted",
                    int.class, String.class, String[].class, boolean.class, String.class, String.class, long.class,
                    new XC_MethodHook() {
                        @Override protected void beforeHookedMethod(MethodHookParam p) {
                            try {
                                List<?> chain = (List<?>) urlField.get(p.thisObject);
                                if (chain == null || chain.isEmpty()) return;
                                Uri uri = Uri.parse(String.valueOf(chain.get(chain.size() - 1)));
                                String ep = uri.getEncodedPath();
                                if (!server.hasPath(ep)) return;
                                JSONArray query = new JSONArray();
                                Set<String> names = uri.getQueryParameterNames();
                                if (names != null) for (String name : names) {
                                    List<String> vals = uri.getQueryParameters(name);
                                    if (vals != null) for (String v : vals) query.put(new JSONObject().put("name", name).put("value", Redactor.clean(v, name)));
                                }
                                JSONObject req = new JSONObject().put("host", uri.getHost()).put("path", ep).put("query", query);
                                server.emit(new JSONObject().put("event", "cronet_response_started").put("at", System.currentTimeMillis())
                                        .put("request", req).put("status", ((Integer) p.args[0]).intValue())
                                        .put("was_cached", ((Boolean) p.args[3]).booleanValue()).put("protocol", String.valueOf(p.args[4]))
                                        .put("received_byte_count", ((Long) p.args[6]).longValue())
                                        .put("basis", "REA verified CronetUrlRequest.onResponseStarted native callback; URL chain and cache flag"));
                            } catch (Throwable ignored) {
                                try { server.emit(new JSONObject().put("event", "cronet_observer_error").put("reason", "callback metadata unavailable")); }
                                catch (JSONException e) {}
                            }
                        }
                    });
            server.setCronetReady(true);
        } catch (Throwable t) { XposedBridge.log(t); }
    }

    private static void hookOkHttp(ClassLoader cl, final LoopbackRpcServer server) {
        try {
            Class<?> cls = XposedHelpers.findClass("okhttp3.Response$Builder", cl);
            XposedHelpers.findAndHookMethod(cls, "build", new XC_MethodHook() {
                @Override protected void afterHookedMethod(MethodHookParam p) {
                    Object res = p.getResult();
                    if (res == null) return;
                    try {
                        JSONObject request = requestInfo(Redactor.invoke(res, "request"), server);
                        if (request == null) return;
                        if (Redactor.invoke(res, "body") == null || Redactor.invoke(res, "header", new Class<?>[]{String.class}, "Content-Encoding") != null) return;
                        long receivedAt = ((Number) Redactor.invoke(res, "receivedResponseAtMillis")).longValue();
                        String obsId = server.tryClaimObservation(receivedAt + ":" + request.toString());
                        if (obsId == null) return;
                        int code = ((Number) Redactor.invoke(res, "code")).intValue();
                        Object copy = Redactor.invoke(res, "peekBody", new Class<?>[]{long.class}, Long.valueOf(LoopbackRpcServer.PEEK_LIMIT));
                        String text = String.valueOf(Redactor.invoke(copy, "string"));
                        long bodyBytes = ((Number) Redactor.invoke(copy, "contentLength")).longValue();
                        try {
                            if (!Redactor.isStrictJson(text, true)) throw new JSONException("not strict JSON object");
                            Object parsed = new JSONTokener(text).nextValue();
                            if (!(parsed instanceof JSONObject)) throw new JSONException("not JSON object");
                            JSONObject jsonBody = (JSONObject) parsed;
                            server.retainObserved(jsonBody, request.getString("path"), obsId);
                            server.emit(new JSONObject().put("event", "response_json").put("at", System.currentTimeMillis())
                                    .put("request", request).put("status", code).put("observation_id", obsId)
                                    .put("received_at_ms", String.valueOf(receivedAt)).put("body", Redactor.clean(jsonBody, ""))
                                    .put("transport", Redactor.transportInfo(res)).put("body_bytes", bodyBytes)
                                    .put("at_peek_limit", bodyBytes >= LoopbackRpcServer.PEEK_LIMIT));
                        } catch (JSONException ignored) {
                            server.emit(new JSONObject().put("event", "body_unavailable").put("request", request).put("status", code)
                                    .put("reason", "not complete JSON").put("utf16_units", text.length()));
                        }
                    } catch (Throwable e) {
                        try { server.emit(new JSONObject().put("event", "observer_error").put("reason", String.valueOf(e))); } catch (JSONException ignored) {}
                    }
                }
            });
        } catch (Throwable t) { XposedBridge.log(t); }
    }

    private static JSONObject requestInfo(Object req, LoopbackRpcServer server) throws Exception {
        if (req == null) return null;
        Object url = Redactor.invoke(req, "url");
        String ep = String.valueOf(Redactor.invoke(url, "encodedPath"));
        if (!server.hasPath(ep)) return null;
        JSONArray query = new JSONArray();
        int qSize = ((Number) Redactor.invoke(url, "querySize")).intValue();
        for (int i = 0; i < qSize; i++) {
            String name = String.valueOf(Redactor.invoke(url, "queryParameterName", new Class<?>[]{int.class}, Integer.valueOf(i)));
            Object val = Redactor.invoke(url, "queryParameterValue", new Class<?>[]{int.class}, Integer.valueOf(i));
            query.put(new JSONObject().put("name", name).put("value", val == null ? JSONObject.NULL : Redactor.clean(String.valueOf(val), name)));
        }
        JSONArray hdrs = new JSONArray();
        Set<?> names = (Set<?>) Redactor.invoke(Redactor.invoke(req, "headers"), "names");
        if (names != null) for (Object n : names) hdrs.put(String.valueOf(n));
        return new JSONObject().put("method", String.valueOf(Redactor.invoke(req, "method")))
                .put("host", String.valueOf(Redactor.invoke(url, "host"))).put("path", ep)
                .put("query", query).put("header_names", hdrs);
    }
}
