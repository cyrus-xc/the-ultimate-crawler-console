package android.net;

import java.util.List;
import java.util.Set;

public abstract class Uri {
    public static Uri parse(String uriString) { return null; }
    public static String decode(String s) { return s; }
    public abstract String getHost();
    public abstract String getEncodedPath();
    public abstract Set<String> getQueryParameterNames();
    public abstract List<String> getQueryParameters(String key);
}
