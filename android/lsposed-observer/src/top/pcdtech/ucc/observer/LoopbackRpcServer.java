package top.pcdtech.ucc.observer;

import android.app.ActivityThread;
import android.app.Application;
import android.os.Process;
import java.io.*;
import java.net.*;
import java.util.*;
import java.util.regex.Pattern;
import org.json.*;

final class LoopbackRpcServer {
    static final int PORT = 27044, MAX_EVENTS = 100, MAX_SEEN = 20;
    static final long PEEK_LIMIT = 1024L * 1024L;
    private static final Pattern PATH_RE = Pattern.compile("^/api/sns/v\\d+/[a-z0-9_/-]+$");
    private static final List<String> DEFAULT_PATHS = Arrays.asList(
            "/api/sns/v10/note", "/api/sns/v1/note/imagefeed",
            "/api/sns/v4/note/videofeed", "/api/sns/v5/note/comment/list",
            "/api/sns/v3/note/comment/sub_comments");

    private final Object stateLock = new Object(), ioLock = new Object();
    private final Set<String> paths = new LinkedHashSet<String>(DEFAULT_PATHS);
    private final Set<String> seen = new HashSet<String>();
    private final Map<String, String> observedShares = new HashMap<String, String>();
    private final Map<String, JSONArray> observedMedia = new HashMap<String, JSONArray>();
    private String shareNoteId; private Set<String> sharePaths; private boolean privateMediaEnabled; private int eventCount;
    private volatile boolean cronetReady; private Socket activeSocket; private BufferedWriter activeWriter;

    void setCronetReady(boolean ready) { cronetReady = ready; }
    boolean hasPath(String path) { synchronized (stateLock) { return path != null && paths.contains(path); } }

    String tryClaimObservation(String stamp) {
        synchronized (stateLock) {
            if (seen.contains(stamp) || seen.size() >= MAX_SEEN) return null;
            seen.add(stamp);
            return String.valueOf(seen.size());
        }
    }

    void retainObserved(JSONObject body, String reqPath, String obsId) {
        synchronized (stateLock) {
            Redactor.retainObservedShare(body, reqPath, obsId, shareNoteId, sharePaths, observedShares);
            Redactor.retainObservedMedia(body, obsId, privateMediaEnabled, observedMedia);
        }
    }

    void emit(JSONObject event) {
        synchronized (stateLock) { if (eventCount++ >= MAX_EVENTS) return; }
        sendRaw(event);
    }

    private void sendRaw(JSONObject msg) {
        synchronized (ioLock) {
            if (activeWriter == null) return;
            try { activeWriter.write(msg.toString()); activeWriter.write('\n'); activeWriter.flush(); } catch (Throwable ignored) {}
        }
    }

    private void closeActiveLocked() {
        try { if (activeWriter != null) activeWriter.close(); } catch (Throwable ignored) {}
        try { if (activeSocket != null) activeSocket.close(); } catch (Throwable ignored) {}
        activeWriter = null; activeSocket = null;
    }
    private static String currentPackage() {
        try { Application app = ActivityThread.currentApplication(); return app != null ? app.getPackageName() : null; }
        catch (Throwable ignored) { return null; }
    }

    void start() {
        Thread t = new Thread(new Runnable() { @Override public void run() { serveLoop(); } }, "ucc-observer-rpc");
        t.setDaemon(true); t.start();
    }
    private void serveLoop() {
        ServerSocket server = null;
        try {
            server = new ServerSocket(); server.setReuseAddress(true);
            server.bind(new InetSocketAddress(InetAddress.getByName("127.0.0.1"), PORT));
            while (!server.isClosed()) handleClient(server.accept());
        } catch (Throwable ignored) {
        } finally { try { if (server != null) server.close(); } catch (Throwable ignored) {} }
    }

    private void handleClient(Socket client) {
        try {
            synchronized (ioLock) {
                closeActiveLocked();
                activeSocket = client;
                activeWriter = new BufferedWriter(new OutputStreamWriter(client.getOutputStream(), "UTF-8"));
            }
            JSONArray p; synchronized (stateLock) { p = new JSONArray(paths); }
            String pkg = currentPackage();
            sendRaw(new JSONObject().put("event", "observer_ready").put("at", System.currentTimeMillis())
                    .put("package", pkg != null ? pkg : JSONObject.NULL).put("pid", Process.myPid())
                    .put("paths", p).put("limits", new JSONObject().put("events", MAX_EVENTS).put("peek_bytes", PEEK_LIMIT)));
            if (cronetReady) sendRaw(new JSONObject().put("event", "cronet_observer_ready").put("at", System.currentTimeMillis()));
            BufferedReader reader = new BufferedReader(new InputStreamReader(client.getInputStream(), "UTF-8"));
            for (String line; (line = reader.readLine()) != null; ) { line = line.trim(); if (!line.isEmpty()) dispatchRpc(line); }
        } catch (Throwable ignored) {
        } finally { synchronized (ioLock) { if (activeSocket == client) closeActiveLocked(); } }
    }

    private void dispatchRpc(String line) {
        int id = 0;
        try {
            JSONObject req = new JSONObject(line);
            id = req.optInt("id", 0);
            JSONArray args = req.optJSONArray("args");
            Object res = invokeRpc(req.optString("rpc", ""), args != null ? args : new JSONArray());
            sendRaw(new JSONObject().put("reply", id).put("ok", true).put("result", res != null ? res : JSONObject.NULL));
        } catch (Throwable e) {
            try { sendRaw(new JSONObject().put("reply", id).put("ok", false).put("error", e.getMessage() != null ? e.getMessage() : e.getClass().getSimpleName())); }
            catch (JSONException ignored) {}
        }
    }

    private Object invokeRpc(String method, JSONArray args) throws Exception {
        if ("observerclock".equals(method)) return Long.valueOf(System.currentTimeMillis());
        if ("ping".equals(method)) {
            JSONArray p; synchronized (stateLock) { p = new JSONArray(paths); }
            String pkg = currentPackage();
            return new JSONObject().put("package", pkg != null ? pkg : JSONObject.NULL)
                    .put("pid", Process.myPid()).put("cronet", cronetReady).put("paths", p).put("at", System.currentTimeMillis());
        }
        synchronized (stateLock) {
            if ("reset".equals(method)) {
                paths.clear(); paths.addAll(DEFAULT_PATHS); seen.clear(); eventCount = 0;
                shareNoteId = null; sharePaths = null; observedShares.clear(); privateMediaEnabled = false; observedMedia.clear();
                return new JSONObject().put("at", System.currentTimeMillis()).put("cronet", cronetReady).put("paths", new JSONArray(paths));
            }
            if ("allowmedia".equals(method)) { privateMediaEnabled = true; observedMedia.clear(); return Boolean.TRUE; }
            if ("takemedia".equals(method)) {
                JSONArray rec = observedMedia.remove(args.length() > 0 && !args.isNull(0) ? String.valueOf(args.opt(0)) : "");
                return rec != null ? rec : new JSONArray();
            }
            if ("allowshare".equals(method)) {
                String noteId = args.length() > 0 && !args.isNull(0) ? args.optString(0, "") : "";
                Object rawPath = args.length() > 1 ? args.opt(1) : null;
                Set<String> sel = new HashSet<String>();
                if (rawPath instanceof JSONArray) { JSONArray a = (JSONArray) rawPath; for (int i = 0; i < a.length(); i++) sel.add(a.optString(i, "")); }
                else if (rawPath instanceof String) sel.add((String) rawPath);
                if (!Redactor.NOTE_ID_RE.matcher(noteId).matches() || sel.isEmpty()) throw new IllegalArgumentException("INVALID_SHARE_TARGET");
                for (String p : sel) if (!paths.contains(p)) throw new IllegalArgumentException("INVALID_SHARE_TARGET");
                shareNoteId = noteId; sharePaths = sel; observedShares.clear(); return Boolean.TRUE;
            }
            if ("takeshare".equals(method)) {
                String link = observedShares.get(args.length() > 0 && !args.isNull(0) ? String.valueOf(args.opt(0)) : "");
                observedShares.clear(); shareNoteId = null; sharePaths = null; return link;
            }
            if ("allowpath".equals(method)) {
                String p = args.length() > 0 && !args.isNull(0) ? args.optString(0, "") : "";
                if (!PATH_RE.matcher(p).matches()) throw new IllegalArgumentException("INVALID_OBSERVATION_PATH");
                paths.add(p); return new JSONArray(paths);
            }
        }
        throw new IllegalArgumentException("UNKNOWN_RPC_METHOD");
    }
}
