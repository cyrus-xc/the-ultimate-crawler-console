//go:build integration

package xiaohongshu

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"github.com/go-rod/rod"
	"github.com/go-rod/rod/lib/launcher"
	"github.com/xpzouying/xiaohongshu-mcp/humanize"
)

func editorTestPage(t *testing.T, html string) *rod.Page {
	t.Helper()
	bin := os.Getenv("XHS_SHARE_TEST_CHROME")
	if bin == "" {
		t.Skip("set XHS_SHARE_TEST_CHROME")
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Write([]byte(html))
	}))
	t.Cleanup(server.Close)
	l := launcher.New().Bin(bin).Headless(true).UserDataDir(t.TempDir()).Set("disable-background-networking").Set("no-first-run")
	endpoint, err := l.Launch()
	if err != nil {
		t.Fatal(err)
	}
	b := rod.New().ControlURL(endpoint).MustConnect()
	t.Cleanup(func() { b.MustClose(); l.Cleanup() })
	page := b.MustPage(server.URL).MustWaitLoad()
	page.MustSetViewport(1280, 800, 1, false)
	return page
}

// The 原创声明 switch of dry run #87 (12-04): inside the viewport at y=752,
// under the editor's fixed bottom bar.
func TestSwitchUnderTheBottomBarIsBroughtUpBeforeTheClick(t *testing.T) {
	page := editorTestPage(t, `<!doctype html><meta charset=utf-8><body style="margin:0;height:2400px">
<div class="custom-switch-card" style="position:absolute;top:740px;left:500px;width:200px"><span class="has-tips">原创声明</span>
 <div class="d-switch" style="display:inline-block;width:40px;height:24px;background:#ccc" onclick="window.switched=1"></div></div>
<xhs-publish-btn style="position:fixed;display:block;left:0;right:0;bottom:0;height:90px;background:#fff;z-index:9"></xhs-publish-btn>`)
	sw := page.MustElement("div.d-switch")
	if at := page.MustEval(`() => { const r=document.querySelector('.d-switch').getBoundingClientRect(); return document.elementFromPoint(r.left+r.width/2,r.top+r.height/2).tagName }`).Str(); at != "XHS-PUBLISH-BTN" {
		t.Fatalf("setup: the bar should cover the switch, found %s", at)
	}
	scrollToMiddle(page, sw)
	top := sw.MustEval(`function(){return this.getBoundingClientRect().top}`).Num()
	if top < 200 || top > 600 {
		t.Fatalf("switch top %.0f after scrolling", top)
	}
	if err := humanize.ClickWithTimeout(sw); err != nil {
		t.Fatal(err)
	}
	if !page.MustEval(`() => !!window.switched`).Bool() {
		t.Fatal("the switch did not take the click")
	}
}

// The first suggestion for 打工人 was 打工人AI自救指南 (dry run #87, 12-04).
func TestTagPicksOnlyTheTopicNamedExactly(t *testing.T) {
	page := editorTestPage(t, `<!doctype html><meta charset=utf-8><body style="margin:0">
<div id=ed contenteditable style="width:600px;height:200px;border:1px solid #ccc"></div>
<div id="creator-editor-topic-container" style="position:absolute;top:220px;left:0;width:400px">
 <div class="item" onclick="window.picked=this.dataset.n" data-n="打工人AI自救指南"><span class="name">#打工人AI自救指南</span><span>3亿浏览</span></div>
 <div class="item" onclick="window.picked=this.dataset.n" data-n="打工人"><div>#打工人</div><div>12亿浏览</div></div>
</div>`)
	ctx := context.Background()
	ed := page.MustElement("#ed")
	if err := inputTag(ctx, ed, "打工人"); err != nil {
		t.Fatal(err)
	}
	if got := page.MustEval(`() => window.picked || ''`).Str(); got != "打工人" {
		t.Fatalf("picked %q", got)
	}
	// No topic of that name: nothing picked, the tag stays as typed text.
	page.MustEval(`() => { window.picked = '' }`)
	if err := inputTag(ctx, ed, "日料"); err != nil {
		t.Fatal(err)
	}
	if got := page.MustEval(`() => window.picked || ''`).Str(); got != "" {
		t.Fatalf("picked %q for a tag with no topic of its name", got)
	}
	if text := ed.MustText(); !strings.Contains(text, "#日料") {
		t.Fatalf("editor holds %q", text)
	}
}
