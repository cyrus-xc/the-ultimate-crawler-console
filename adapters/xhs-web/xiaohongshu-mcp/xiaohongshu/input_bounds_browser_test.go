//go:build integration

package xiaohongshu

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"
	"time"

	"github.com/go-rod/rod"
	"github.com/go-rod/rod/lib/launcher"
)

// The browse stalls of 12-04..12-06: a wheel event to a tab that does not
// answer input waited with no limit. Wheel returns within its bound, and a
// tab behind another can be brought to the front and scrolled.
func TestWheelIsBoundedAndABackgroundTabComesToFront(t *testing.T) {
	bin := os.Getenv("XHS_SHARE_TEST_CHROME")
	if bin == "" {
		t.Skip("set XHS_SHARE_TEST_CHROME")
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Write([]byte(`<!doctype html><meta charset=utf-8><body style="margin:0;height:6000px">feed`))
	}))
	defer server.Close()
	l := launcher.New().Bin(bin).Headless(true).UserDataDir(t.TempDir()).Set("disable-background-networking").Set("no-first-run")
	endpoint, err := l.Launch()
	if err != nil {
		t.Fatal(err)
	}
	b := rod.New().ControlURL(endpoint).MustConnect()
	defer func() { b.MustClose(); l.Cleanup() }()
	ctx := context.Background()

	explore := b.MustPage(server.URL).MustWaitLoad()
	explore.MustSetViewport(1280, 800, 1, false)
	read := b.MustPage(server.URL).MustWaitLoad() // a read opens its own tab in front
	_ = read
	if err := BringToFront(ctx, explore); err != nil {
		t.Fatal(err)
	}
	if err := Wheel(ctx, explore, 600, 2); err != nil {
		t.Fatal(err)
	}
	time.Sleep(300 * time.Millisecond)
	if y := explore.MustEval(`() => scrollY`).Num(); y <= 0 {
		t.Fatalf("the front tab did not scroll: scrollY=%v", y)
	}

	// A renderer that never answers: Wheel gives up within its bound.
	frozen := b.MustPage(server.URL).MustWaitLoad()
	_, _ = frozen.Timeout(time.Second).Eval(`() => { setTimeout(() => { for(;;){} }, 50); }`)
	time.Sleep(200 * time.Millisecond)
	start := time.Now()
	err = Wheel(ctx, frozen, 300, 1)
	if took := time.Since(start); took > wheelTimeout+3*time.Second {
		t.Fatalf("Wheel took %v on a frozen tab", took)
	}
	if err == nil {
		t.Log("the frozen tab still answered the wheel event (headless); the bound was not needed here")
	}
}
