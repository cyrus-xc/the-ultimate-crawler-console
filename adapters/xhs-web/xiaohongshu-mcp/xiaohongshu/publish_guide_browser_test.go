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

// The editor of 12-04: a guide card "图片可以编辑啦" over the title (#76, #86).
// A second card waits behind the first; a "我知道了" outside any guide card
// belongs to something else and is left alone.
const guidePage = `<!doctype html><meta charset=utf-8><body style="margin:0;height:900px">
<div class="d-input"><input style="position:absolute;left:305px;top:276px;width:500px;height:24px"></div>
<div id=g1 class="d-popover" style="position:absolute;left:277px;top:224px;width:326px;height:316px;background:#fff;z-index:9">
 <div class="feature-guide__image" style="height:150px"><img style="width:100px;height:100px"></div>
 <div>图片可以编辑啦，快来试试吧</div>
 <button class="d-button" onclick="this.closest('.d-popover').remove();window.clicks=(window.clicks||0)+1"><span>我知道了</span></button>
</div>
<div id=g2 class="d-popover" style="position:absolute;left:600px;top:500px;width:300px;height:200px;background:#fff;z-index:8">
 <div class="feature-guide__title">新功能</div>
 <div class="d-button" role=button onclick="this.closest('.d-popover').remove();window.clicks=(window.clicks||0)+1">我知道了</div>
</div>
<div id=other style="position:absolute;left:20px;top:700px"><button onclick="window.otherClicked=1">我知道了</button></div>`

func TestFeatureGuideIsClosedByItsOwnButton(t *testing.T) {
	bin := os.Getenv("XHS_SHARE_TEST_CHROME")
	if bin == "" {
		t.Skip("set XHS_SHARE_TEST_CHROME")
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Write([]byte(guidePage))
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

	if n := dismissFeatureGuide(context.Background(), page); n != 2 {
		t.Fatalf("closed %d guide cards, want 2", n)
	}
	if page.MustHas("[class*=feature-guide]") {
		t.Fatal("a guide card is still there")
	}
	if got := page.MustEval(`() => JSON.stringify({clicks: window.clicks || 0, other: !!window.otherClicked})`).Str(); got != `{"clicks":2,"other":false}` {
		t.Fatalf("clicked the wrong 我知道了: %s", got)
	}
	// Nothing over the title any more: the click lands on it.
	if err := waitAndClickTitleInput(page.MustElement("div.d-input input")); err != nil {
		t.Fatal(err)
	}
	if page.MustEval(`() => document.activeElement.tagName`).Str() != "INPUT" {
		t.Fatal("the title did not take the click")
	}
	if n := dismissFeatureGuide(context.Background(), page); n != 0 {
		t.Fatalf("no card left, yet %d clicked", n)
	}
}
