package xiaohongshu

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

func TestParseWebVisionResultGuards(t *testing.T) {
	// 1. security_captcha must strip any dismiss_label / dismiss_box
	vr, ok := parseWebVisionResult(`{"class":"security_captcha","dismiss_label":"关闭","dismiss_box":[0.9,0.1],"reason":"slider puzzle"}`)
	if !ok || vr.Class != "security_captcha" || vr.DismissLabel != "" || vr.DismissBox != nil {
		t.Fatalf("security_captcha not sanitized: %+v ok=%v", vr, ok)
	}
	// 2. harmless_popup with safe label keeps label and strips box
	vr, ok = parseWebVisionResult(`{"class":"harmless_popup","dismiss_label":"我知道了","dismiss_box":[0.5,0.5],"reason":"guide tip"}`)
	if !ok || vr.Class != "harmless_popup" || vr.DismissLabel != "我知道了" || vr.DismissBox != nil {
		t.Fatalf("safe harmless_popup failed: %+v ok=%v", vr, ok)
	}
	// 3. harmless_popup suggesting forbidden button ("立即登录" / "Download App") is stripped
	vr, ok = parseWebVisionResult(`{"class":"harmless_popup","dismiss_label":"立即登录","dismiss_box":null,"reason":"login prompt"}`)
	if !ok || vr.DismissLabel != "" {
		t.Fatalf("forbidden button label not blocked: %+v", vr)
	}
	// 4. harmless_popup icon-only X keeps valid box, rejects out-of-bounds box
	vr, ok = parseWebVisionResult(`{"class":"harmless_popup","dismiss_label":null,"dismiss_box":[0.88,0.14],"reason":"promo X"}`)
	if !ok || len(vr.DismissBox) != 2 || vr.DismissBox[0] != 0.88 {
		t.Fatalf("valid icon box rejected: %+v", vr)
	}
	vr, ok = parseWebVisionResult(`{"class":"harmless_popup","dismiss_label":null,"dismiss_box":[0.99,0.99],"reason":"edge"}`)
	if !ok || vr.DismissBox != nil {
		t.Fatalf("out-of-bounds box not rejected: %+v", vr)
	}
}

func TestCallWebVisionEndpoint(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-LLM-Lane") != "interactive" {
			t.Errorf("expected interactive lane header")
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"choices": []map[string]any{
				{"message": map[string]any{"content": `{"class":"harmless_popup","dismiss_label":"Got it","dismiss_box":null,"reason":"feature tip"}`}},
			},
		})
	}))
	defer srv.Close()
	vr, err := callWebVisionEndpoint(context.Background(), srv.URL, "local", []byte("fake-png-bytes"), "WAIT_EVIDENCE_STALLED")
	if err != nil || vr == nil || vr.Class != "harmless_popup" || vr.DismissLabel != "Got it" {
		t.Fatalf("unexpected vision endpoint result: %+v err=%v", vr, err)
	}
	tmpLog := filepath.Join(t.TempDir(), "vision-triage.jsonl")
	t.Setenv("XHS_VISION_TRIAGE_LOG", tmpLog)
	appendWebVisionAudit(map[string]any{"surface": "web", "class": vr.Class, "dismissed": true})
	raw, err := os.ReadFile(tmpLog)
	if err != nil || len(raw) < 10 {
		t.Fatalf("audit log not written: err=%v len=%d", err, len(raw))
	}
}
