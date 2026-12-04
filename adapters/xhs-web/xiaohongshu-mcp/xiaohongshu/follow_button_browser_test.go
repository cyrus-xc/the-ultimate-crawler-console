//go:build integration

package xiaohongshu

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"

	"github.com/go-rod/rod"
	"github.com/go-rod/rod/lib/launcher"
)

// A profile whose follow button sits in the header, the page left scrolled
// below it (what the uneven scroll back did on 12-04).
const profilePage = `<!doctype html><meta charset=utf-8><body style="margin:0;height:4000px">
<div class="user" style="position:absolute;top:180px;left:300px"><div class="info"><button class="reds-button-new follow-button">关注</button></div></div>`

func TestFollowButtonOutOfViewIsScrolledTo(t *testing.T) {
	bin := os.Getenv("XHS_SHARE_TEST_CHROME")
	if bin == "" {
		t.Skip("set XHS_SHARE_TEST_CHROME")
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Write([]byte(profilePage))
	}))
	defer server.Close()
	l := launcher.New().Bin(bin).Headless(true).UserDataDir(t.TempDir()).Set("disable-background-networking").Set("no-first-run")
	endpoint, err := l.Launch()
	if err != nil {
		t.Fatal(err)
	}
	b := rod.New().ControlURL(endpoint).MustConnect()
	defer func() { b.MustClose(); l.Cleanup() }()
	page := b.MustPage(server.URL).MustWaitLoad()
	page.MustSetViewport(1280, 800, 1, false)
	ctx := context.Background()

	// In view: found as it is.
	if _, err := followButton(ctx, page); err != nil {
		t.Fatal(err)
	}
	// Above the viewport: scrolled to, then found.
	page.MustEval(`() => window.scrollTo(0, 400)`)
	btn, err := followButton(ctx, page)
	if err != nil {
		t.Fatal(err)
	}
	top := btn.MustEval(`function(){return this.getBoundingClientRect().top}`).Num()
	if top < 0 || top > 800 {
		t.Fatalf("button top %.0f after scrolling", top)
	}
	// No button at all: the code the service knows.
	page.MustEval(`() => document.querySelector('.user').remove()`)
	if _, err := followButton(ctx, page); err == nil || err.Error() != "FOLLOW_BUTTON_NOT_FOUND" {
		t.Fatalf("got %v", err)
	}
}
