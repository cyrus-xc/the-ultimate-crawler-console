package org.json;

import java.util.Collection;

public class JSONArray {
    public JSONArray() {}
    public JSONArray(Collection<?> copyFrom) {}
    public int length() { return 0; }
    public boolean isNull(int index) { return true; }
    public Object opt(int index) { return null; }
    public String optString(int index, String fallback) { return fallback; }
    public JSONObject optJSONObject(int index) { return null; }
    public JSONArray put(Object value) { return this; }
}
