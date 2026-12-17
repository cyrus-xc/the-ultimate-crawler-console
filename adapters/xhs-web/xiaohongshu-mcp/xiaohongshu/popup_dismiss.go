package xiaohongshu

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/go-rod/rod"
	"github.com/go-rod/rod/lib/proto"
	"github.com/sirupsen/logrus"
	"github.com/xpzouying/xiaohongshu-mcp/humanize"
)

// Safe harmless-popup dismissal for Xiaohongshu Web:
// Tier A (0-LLM DOM): closes visible non-auth guide/promo/notice overlays ("我知道了",
// "Got it", "暂不", "以后再说", "Don't show again", close X).
// Tier B (Local Qwen 3.8FN Vision fallback): when a page stalls on an unrecognized
// overlay, inspects a screenshot via local Vision (XHS_WEB_VISION_URL) and clicks ONLY
// verified harmless dismiss buttons or safe icon-X coordinates.
//
// Permanent Red Line #1: NEVER touch login modals, QR prompts, sliders, captcha
// challenges, rate-limit modals, or install/permission/payment buttons.

var (
	webForbiddenButtonRe = regexp.MustCompile(`(?i)立即安装|立即升级|立即更新|下载App|去下载|打开App|开启通知|去开启|允许|同意|立即登录|扫码登录|登录|注册|验证|去验证|支付|付款|购买|install|update|download|turn on|allow|enable|agree|log ?in|sign ?in|verify|pay`)
	webForbiddenScreenRe = regexp.MustCompile(`(?i)请完成验证|拖动滑块|安全验证|安全限制|短信验证|验证码|扫码登录|手机号登录|登录/注册|账号异常|访问频繁|操作频繁|captcha|slider|verify|verification`)
)

const webVisionSystemPrompt = `You inspect a Xiaohongshu Web browser screenshot taken when automation stalled on a possible popup or overlay.
Classify strictly into ONE category and return JSON only:
{"class":"security_captcha"|"harmless_popup"|"normal_page"|"unknown","dismiss_label":"<exact visible button text or null>","dismiss_box":[x_norm,y_norm]|null,"reason":"<short English observation <= 120 chars>"}
Rules:
- security_captcha: slider/captcha puzzle, QR login modal, phone login modal, verification prompt, rate-limit/restriction banner. NEVER suggest clicking anything (dismiss_label MUST be null, dismiss_box MUST be null).
- harmless_popup: feature-guide tooltip ("我知道了" / "Got it"), cookie/privacy notice, app-download promo modal, notification/survey banner with a safe Close/Cancel/Later/Got it/X button.
  - NEVER suggest Login, Verify, Download, Install, Allow, Turn on, Agree, or Pay.
  - If a readable safe text button exists, set dismiss_label to its exact text and dismiss_box to null.
  - ONLY if there is an icon-only X close button with no text, set dismiss_label to null and dismiss_box to normalized [x,y] in [0.04..0.96, 0.04..0.96].
- normal_page: ordinary feed/profile/search/note page with no blocking modal.
- unknown: anything else.`

// loginOrAuthOverlayVisible returns true when a visible login/QR/captcha/verification
// modal is present on the page. Always checked BEFORE any popup click.
func loginOrAuthOverlayVisible(page *rod.Page) bool {
	if restrictionOverlayPresent(page) {
		return true
	}
	res, err := page.Eval(`() => {
		const isVisible = el => {
			const r = el.getBoundingClientRect();
			const s = getComputedStyle(el);
			return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' && s.opacity !== '0';
		};
		const authSels = '.login-container, .login-modal, .qrcode-img, [class*="login-modal"], [class*="login-container"], [class*="captcha"], [class*="verify-modal"]';
		for (const el of document.querySelectorAll(authSels)) {
			if (isVisible(el)) return true;
		}
		return false;
	}`)
	if err != nil {
		return true // fail closed on eval error
	}
	return res.Value.Bool()
}

// harmlessWebOverlayBtnJS finds a single safe dismiss button inside a visible
// non-auth overlay/popover/modal/guide container (never inside normal note cards
// or auth/login/captcha dialogs).
const harmlessWebOverlayBtnJS = `() => {
	const shown = el => {
		if (!el) return false;
		const r = el.getBoundingClientRect();
		const s = getComputedStyle(el);
		return r.width >= 12 && r.height >= 12 && s.visibility !== 'hidden' && s.display !== 'none' && parseFloat(s.opacity || '1') > 0.05;
	};
	const authRe = /登录|扫码|验证码|滑块|安全验证|安全限制|请完成验证|操作频繁|访问频繁|captcha|login|sign in|verify/i;
	const safeTextRe = /^(?:我知道了|知道了|好的|暂不|稍后再说|以后再说|不再提示|跳过|关闭|取消|先不了|Got it|OK|Ok|Not now|No thanks|Don't show again|Later|Skip|Close|Dismiss|Cancel)$/i;
	const containers = document.querySelectorAll('[class*="feature-guide"], [class*="guide-"], [class*="popover"], [class*="modal"], [class*="dialog"], [class*="popup"], [class*="notice"], [class*="banner"], [role="dialog"]');
	for (const box of containers) {
		if (!shown(box)) continue;
		const boxText = (box.innerText || '').trim();
		if (authRe.test(boxText)) continue;
		if (box.querySelector('input[type="text"], input[type="tel"], input[type="password"], .qrcode-img')) continue;
		// Priority 1: explicit safe text button
		let best = null;
		for (const el of box.querySelectorAll('button, [role="button"], a, span, div')) {
			if (!shown(el)) continue;
			const t = (el.innerText || '').trim();
			if (!safeTextRe.test(t)) continue;
			if (!best || best.contains(el)) best = el;
		}
		if (best) return best.closest('button,[role="button"],a') || best;
		// Priority 2: explicit close-icon button ONLY inside guide/promo/banner overlays
		const cls = String(box.className || '');
		if (/guide|popover|promo|banner|notice|tips/i.test(cls)) {
			for (const closeEl of box.querySelectorAll('[aria-label="关闭"], [aria-label="Close"], .close-btn, .close-icon, [class*="close-btn"], [class*="icon-close"]')) {
				if (shown(closeEl)) return closeEl;
			}
		}
	}
	return null;
}`

// DismissHarmlessOverlays performs Tier-A (0-LLM) safe dismissal of visible harmless
// XHS web popups ("我知道了", "Got it", feature guides, promo tips). Max 2 clicks.
func DismissHarmlessOverlays(ctx context.Context, page *rod.Page) int {
	if page == nil {
		return 0
	}
	p := page.Context(ctx).Sleeper(rod.NotFoundSleeper)
	if loginOrAuthOverlayVisible(p) {
		return 0
	}
	closed := 0
	for closed < 2 {
		if loginOrAuthOverlayVisible(p) {
			return closed
		}
		btn, err := p.ElementByJS(rod.Eval(harmlessWebOverlayBtnJS))
		if err != nil || btn == nil {
			return closed
		}
		humanize.Delay(ctx, humanize.Reading)
		if err := humanize.ClickWithTimeout(btn); err != nil {
			logrus.Debugf("[popup] web harmless overlay click skipped: %v", err)
			return closed
		}
		closed++
		logrus.Infof("[popup] dismissed harmless web overlay (tier-a, count=%d)", closed)
		humanize.Delay(ctx, humanize.AfterClick)
	}
	return closed
}

type webVisionResult struct {
	Class        string    `json:"class"`
	DismissLabel string    `json:"dismiss_label"`
	DismissBox   []float64 `json:"dismiss_box"`
	Reason       string    `json:"reason"`
}

func parseWebVisionResult(raw string) (*webVisionResult, bool) {
	cleaned := strings.ReplaceAll(strings.ReplaceAll(raw, "```json", ""), "```", "")
	start := strings.IndexByte(cleaned, '{')
	end := strings.LastIndexByte(cleaned, '}')
	if start < 0 || end <= start {
		return nil, false
	}
	var out webVisionResult
	if err := json.Unmarshal([]byte(cleaned[start:end+1]), &out); err != nil {
		return nil, false
	}
	out.Class = strings.ToLower(strings.TrimSpace(out.Class))
	switch out.Class {
	case "security_captcha", "harmless_popup", "normal_page", "unknown":
	default:
		return nil, false
	}
	out.DismissLabel = strings.TrimSpace(out.DismissLabel)
	out.Reason = strings.TrimSpace(out.Reason)
	if len(out.Reason) > 140 {
		out.Reason = out.Reason[:140]
	}
	if out.Class != "harmless_popup" {
		out.DismissLabel = ""
		out.DismissBox = nil
		return &out, true
	}
	if out.DismissLabel != "" && (len(out.DismissLabel) > 32 || webForbiddenButtonRe.MatchString(out.DismissLabel) || webForbiddenScreenRe.MatchString(out.DismissLabel)) {
		out.DismissLabel = ""
	}
	if out.DismissLabel != "" {
		out.DismissBox = nil
	} else if len(out.DismissBox) == 2 {
		x, y := out.DismissBox[0], out.DismissBox[1]
		if x < 0.04 || x > 0.96 || y < 0.04 || y > 0.96 {
			out.DismissBox = nil
		}
	} else {
		out.DismissBox = nil
	}
	return &out, true
}

func callWebVisionEndpoint(ctx context.Context, endpoint, model string, png []byte, reason string) (*webVisionResult, error) {
	b64 := base64.StdEncoding.EncodeToString(png)
	payload := map[string]any{
		"model":            model,
		"temperature":      0.1,
		"max_tokens":       220,
		"reasoning_effort": "none",
		"messages": []map[string]any{
			{"role": "system", "content": webVisionSystemPrompt},
			{
				"role": "user",
				"content": []map[string]any{
					{"type": "text", "text": fmt.Sprintf("Web automation reason: %s. Classify this screenshot.", reason)},
					{"type": "image_url", "image_url": map[string]string{"url": "data:image/png;base64," + b64}},
				},
			},
		},
	}
	body, err := json.Marshal(payload)
	if err != nil {
		return nil, err
	}
	reqCtx, cancel := context.WithTimeout(ctx, 18*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-LLM-Lane", "interactive")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("vision status %d", resp.StatusCode)
	}
	rawBody, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return nil, err
	}
	var parsed struct {
		Choices []struct {
			Message struct {
				Content string `json:"content"`
			} `json:"message"`
		} `json:"choices"`
	}
	if err := json.Unmarshal(rawBody, &parsed); err != nil || len(parsed.Choices) == 0 {
		return nil, fmt.Errorf("vision parse failed")
	}
	vr, ok := parseWebVisionResult(parsed.Choices[0].Message.Content)
	if !ok {
		return nil, fmt.Errorf("vision invalid classification")
	}
	return vr, nil
}

func appendWebVisionAudit(record map[string]any) {
	logPath := strings.TrimSpace(os.Getenv("XHS_VISION_TRIAGE_LOG"))
	if logPath == "" {
		return
	}
	_ = os.MkdirAll(filepath.Dir(logPath), 0o700)
	line, err := json.Marshal(record)
	if err != nil {
		return
	}
	f, err := os.OpenFile(logPath, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return
	}
	defer f.Close()
	_, _ = f.Write(append(line, '\n'))
}

const findWebOverlayByLabelJS = `(wanted) => {
	const shown = el => {
		const r = el.getBoundingClientRect();
		const s = getComputedStyle(el);
		return r.width >= 10 && r.height >= 10 && s.visibility !== 'hidden' && s.display !== 'none' && parseFloat(s.opacity || '1') > 0.05;
	};
	const authRe = /登录|扫码|验证码|滑块|安全验证|安全限制|请完成验证|captcha|login|verify/i;
	const target = String(wanted || '').trim().toLowerCase();
	if (!target) return null;
	const containers = document.querySelectorAll('[class*="modal"], [class*="dialog"], [class*="popover"], [class*="popup"], [class*="guide"], [class*="overlay"], [class*="notice"], [class*="banner"], [role="dialog"]');
	for (const box of containers) {
		if (!shown(box)) continue;
		if (authRe.test(box.innerText || '')) continue;
		if (box.querySelector('input[type="password"], .qrcode-img')) continue;
		let best = null;
		for (const el of box.querySelectorAll('button, [role="button"], a, span, div')) {
			if (!shown(el)) continue;
			if ((el.innerText || '').trim().toLowerCase() === target && (!best || best.contains(el))) best = el;
		}
		if (best) return best.closest('button,[role="button"],a') || best;
	}
	return null;
}`

// DismissOverlayWithVision performs Tier-B local Qwen 3.8FN Vision inspection on a
// stalled web page. Strictly respects Red Line #1: returns AccessError on security_captcha
// and only clicks verified harmless dismiss controls.
func DismissOverlayWithVision(ctx context.Context, page *rod.Page, reason string) (bool, error) {
	if page == nil || os.Getenv("XHS_WEB_VISION_DISMISS") == "0" {
		return false, nil
	}
	endpoint := strings.TrimSpace(os.Getenv("XHS_WEB_VISION_URL"))
	if endpoint == "" {
		return false, nil
	}
	model := strings.TrimSpace(os.Getenv("XHS_WEB_VISION_MODEL"))
	if model == "" {
		model = "local"
	}
	p := page.Context(ctx).Sleeper(rod.NotFoundSleeper)
	if loginOrAuthOverlayVisible(p) {
		return false, nil
	}
	png, err := p.Timeout(8 * time.Second).Screenshot(false, nil)
	if err != nil || len(png) < 1000 {
		return false, nil
	}
	vr, err := callWebVisionEndpoint(ctx, endpoint, model, png, reason)
	if err != nil || vr == nil {
		return false, nil
	}
	audit := map[string]any{
		"at":            time.Now().UnixMilli(),
		"surface":       "web",
		"code":          reason,
		"class":         vr.Class,
		"dismiss_label": vr.DismissLabel,
		"dismiss_box":   vr.DismissBox,
		"reason":        vr.Reason,
	}
	if vr.Class == "security_captcha" {
		audit["action"] = "blocked"
		audit["dismissed"] = false
		appendWebVisionAudit(audit)
		logrus.Warnf("[popup] web Vision confirmed security_captcha (%s); blocking auto-dismiss", vr.Reason)
		return false, &AccessError{Code: "CRAWLER_VERIFICATION_REQUIRED"}
	}
	if vr.Class != "harmless_popup" {
		audit["action"] = "noop"
		audit["dismissed"] = false
		appendWebVisionAudit(audit)
		return false, nil
	}
	if vr.DismissLabel != "" {
		btn, berr := p.ElementByJS(rod.Eval(findWebOverlayByLabelJS, vr.DismissLabel))
		if berr == nil && btn != nil {
			humanize.Delay(ctx, humanize.Reading)
			if cerr := humanize.ClickWithTimeout(btn); cerr == nil {
				audit["action"] = "click_dom"
				audit["dismissed"] = true
				appendWebVisionAudit(audit)
				logrus.Infof("[popup] web Vision dismissed harmless popup via label %q (%s)", vr.DismissLabel, vr.Reason)
				humanize.Delay(ctx, humanize.AfterClick)
				return true, nil
			}
		}
	}
	if len(vr.DismissBox) == 2 {
		// Validate target point does not hit an auth/input/forbidden control before clicking.
		check, cerr := p.Eval(`(xn, yn) => {
			const x = Math.round(window.innerWidth * xn);
			const y = Math.round(window.innerHeight * yn);
			const el = document.elementFromPoint(x, y);
			if (!el) return { ok: false };
			const tag = (el.tagName || '').toLowerCase();
			if (tag === 'input' || tag === 'textarea') return { ok: false };
			const txt = ((el.innerText || '') + ' ' + (el.getAttribute('aria-label') || '')).trim();
			if (/登录|扫码|验证|安装|下载|更新|允许|同意|支付|login|verify|install|download|allow|pay/i.test(txt)) return { ok: false };
			return { ok: true, x, y };
		}`, vr.DismissBox[0], vr.DismissBox[1])
		if cerr == nil && check.Value.Get("ok").Bool() {
			pt := proto.Point{X: check.Value.Get("x").Num(), Y: check.Value.Get("y").Num()}
			humanize.Delay(ctx, humanize.Reading)
			if clickErr := humanize.ClickAtWithTimeout(p, pt); clickErr == nil {
				audit["action"] = "click_box"
				audit["tapped_point"] = []float64{pt.X, pt.Y}
				audit["dismissed"] = true
				appendWebVisionAudit(audit)
				logrus.Infof("[popup] web Vision dismissed harmless popup via icon box (%.0f,%.0f) (%s)", pt.X, pt.Y, vr.Reason)
				humanize.Delay(ctx, humanize.AfterClick)
				return true, nil
			}
		}
	}
	audit["action"] = "no_safe_target"
	audit["dismissed"] = false
	appendWebVisionAudit(audit)
	return false, nil
}
