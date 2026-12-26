package org.json;

import java.util.Iterator;

public class JSONObject {
    public static final Object NULL = new Object();
    public JSONObject() {}
    public JSONObject(String json) throws JSONException {}
    public Iterator<String> keys() { return null; }
    public Object opt(String name) { return null; }
    public int optInt(String name, int fallback) { return fallback; }
    public String optString(String name, String fallback) { return fallback; }
    public String getString(String name) throws JSONException { return ""; }
    public JSONObject optJSONObject(String name) { return null; }
    public JSONArray optJSONArray(String name) { return null; }
    public JSONObject put(String name, Object value) throws JSONException { return this; }
    public JSONObject put(String name, boolean value) throws JSONException { return this; }
    public JSONObject put(String name, int value) throws JSONException { return this; }
    public JSONObject put(String name, long value) throws JSONException { return this; }
}
