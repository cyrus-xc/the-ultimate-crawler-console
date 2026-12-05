package crawler

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/go-rod/rod"
	"github.com/go-rod/rod/lib/proto"
	"github.com/sirupsen/logrus"
	"github.com/xpzouying/xiaohongshu-mcp/xiaohongshu"
)

// Activity runs one non-reading action in its own tab of the collector
// browser. The service starts it only when no read is active.

type BrowseRequest struct {
	Seconds int `json:"seconds"`
	Opens   int `json:"opens"`
}

type FollowRequest struct {
	UserID string `json:"user_id"`
	Token  string `json:"xsec_token,omitempty"`
}

type PublishRequest struct {
	Title      string   `json:"title"`
	Content    string   `json:"content"`
	Tags       []string `json:"tags,omitempty"`
	Images     []string `json:"images"`
	Visibility string   `json:"visibility,omitempty"`
	// DryRun fills and checks the editor and stops before the publish button.
	DryRun bool `json:"dry_run,omitempty"`
}

var visibilities = map[string]bool{"": true, "公开可见": true, "仅自己可见": true, "仅互关好友可见": true}

// Validate keeps a publish to approved local images and site limits.
func (r PublishRequest) Validate(root string) error {
	if r.Title == "" || utf8.RuneCountInString(r.Title) > 20 || r.Content == "" || utf8.RuneCountInString(r.Content) > 1000 ||
		len(r.Images) == 0 || len(r.Images) > 9 || len(r.Tags) > 10 || !visibilities[r.Visibility] {
		return errors.New("INVALID_PUBLISH")
	}
	if root == "" {
		return errors.New("PUBLISH_ROOT_UNSET")
	}
	base, err := filepath.EvalSymlinks(root)
	if err != nil {
		return errors.New("PUBLISH_ROOT_UNSET")
	}
	for _, p := range r.Images {
		real, err := filepath.EvalSymlinks(p)
		if err != nil || !strings.HasPrefix(real, base+string(os.PathSeparator)) {
			return errors.New("PUBLISH_IMAGE_OUTSIDE_ROOT")
		}
		ext := strings.ToLower(filepath.Ext(real))
		if ext != ".jpg" && ext != ".jpeg" && ext != ".png" && ext != ".webp" {
			return errors.New("INVALID_PUBLISH")
		}
	}
	return nil
}

// activityTab returns the activity's own tab, in front. Opening a tab gets the
// same 25 s window as a read's (it had the whole 16 min of a browse), and a
// reused tab is brought to the front: behind the tab of the read just before,
// it answered no input and the browse hung until the service killed the
// session (5 times, 12-04..12-06, always 1-3 reads after the last browse).
func (e *Engine) activityTab(ctx context.Context, key string) (*rod.Page, func()) {
	e.ensureBrowser()
	e.mu.Lock()
	_, reused := e.tabs[key]
	e.busy[key] = true
	openCtx, openCancel := context.WithTimeout(ctx, BrowserResponseTimeout)
	var page *rod.Page
	func() {
		defer func() {
			if v := recover(); v != nil {
				delete(e.busy, key)
				e.mu.Unlock()
				openCancel()
				panic(v)
			}
		}()
		page = e.page(openCtx, key)
	}()
	openCancel()
	e.mu.Unlock()
	if err := xiaohongshu.BringToFront(ctx, page); err != nil {
		logrus.Warnf("[activity] tab %s not brought to front: %v", key, err)
	}
	logrus.Infof("[activity] start key=%s reused=%v", key, reused)
	return page, func() {
		e.mu.Lock()
		e.busy[key] = false
		e.used[key] = time.Now()
		e.mu.Unlock()
	}
}

func (e *Engine) Browse(ctx context.Context, r BrowseRequest) (map[string]any, error) {
	page, done := e.activityTab(ctx, "explore")
	defer done()
	return xiaohongshu.BrowseExplore(ctx, page, r.Seconds, r.Opens)
}

func (e *Engine) Follow(ctx context.Context, r FollowRequest) (string, error) {
	page, done := e.activityTab(ctx, "user:"+r.UserID)
	defer done()
	state, err := xiaohongshu.FollowUser(ctx, page, r.UserID, r.Token)
	// No button, or no change after the click: keep what the profile showed
	// (the 12-04 FOLLOW_BUTTON_NOT_FOUND left nothing to go on).
	if code := xiaohongshu.ActivityError(err); code == "FOLLOW_BUTTON_NOT_FOUND" || code == "FOLLOW_NOT_CONFIRMED" {
		activityShot(page, "follow-fail")
	}
	return state, err
}

func (e *Engine) Publish(ctx context.Context, r PublishRequest) error {
	page, done := e.activityTab(ctx, "creator")
	defer done()
	action, err := xiaohongshu.NewPublishImageAction(page.Context(ctx))
	if err != nil {
		return err
	}
	err = action.Publish(ctx, xiaohongshu.PublishImageContent{Title: r.Title, Content: r.Content, Tags: r.Tags, ImagePaths: r.Images, Visibility: r.Visibility, IsOriginal: true, DryRun: r.DryRun})
	// A failed or rehearsed publish leaves a filled editor: keep a picture of it,
	// then leave the page so nothing half-made stays open.
	if err != nil {
		publishShot(page, "fail")
		leavePage(page)
	} else if r.DryRun {
		publishShot(page, "dry")
		leavePage(page)
	}
	return err
}

// publishShot saves the publish page next to XHS_CRAWLER_DEBUG_LOG (when set):
// the #76 failure (12-04) left only "context deadline exceeded" to go on.
func publishShot(page *rod.Page, kind string) { activityShot(page, "publish-"+kind) }

// activityShot saves the page as <name>-<time>.png next to XHS_CRAWLER_DEBUG_LOG.
func activityShot(page *rod.Page, name string) {
	logPath := strings.TrimSpace(os.Getenv("XHS_CRAWLER_DEBUG_LOG"))
	if logPath == "" {
		return
	}
	png, err := page.Context(context.Background()).Timeout(10*time.Second).Screenshot(false, nil)
	if err != nil {
		logrus.Warnf("[activity] screenshot failed: %v", err)
		return
	}
	file := filepath.Join(filepath.Dir(logPath), fmt.Sprintf("%s-%s.png", name, time.Now().Format("20060102-150405")))
	if err := os.WriteFile(file, png, 0o600); err != nil {
		logrus.Warnf("[activity] screenshot not saved: %v", err)
		return
	}
	logrus.Infof("[activity] screenshot %s", file)
}

// leavePage discards a filled editor; the site may ask "leave this page?".
func leavePage(page *rod.Page) {
	p := page.Context(context.Background()).Timeout(15 * time.Second)
	wait, handle := p.HandleDialog()
	go func() {
		defer func() { _ = recover() }()
		if e := wait(); e != nil && e.Type != "" {
			_ = handle(&proto.PageHandleJavaScriptDialog{Accept: true})
		}
	}()
	if err := p.Navigate("about:blank"); err != nil {
		logrus.Warnf("[publish] leaving the editor: %v", err)
	}
}
