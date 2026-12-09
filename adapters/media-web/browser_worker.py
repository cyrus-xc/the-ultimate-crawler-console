"""Private stdio worker: one logged-in Chromium profile for Bilibili or YouTube.

The browser only signs in and hands its cookies to the HTTP reader in adapter.js.
Requests and answers are one JSON object per line.
"""
import base64, json, os, signal, sys
from pathlib import Path
from urllib.parse import urlparse

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'douyin-web'))
from douyin_web.runtime import BrowserError, hidden_desktop_env, lease  # noqa: E402
from douyin_web.browser import chrome_executable  # noqa: E402

SITES = {
    'bili': {'home': 'https://www.bilibili.com/', 'login': 'https://passport.bilibili.com/login',
             'hosts': ('bilibili.com',), 'cookie_urls': ['https://www.bilibili.com', 'https://api.bilibili.com'],
             'session': ('SESSDATA', 'DedeUserID')},
    'youtube': {'home': 'https://www.youtube.com/',
                'login': 'https://accounts.google.com/ServiceLogin?service=youtube&continue=https%3A%2F%2Fwww.youtube.com%2F',
                'hosts': ('youtube.com', 'google.com'), 'cookie_urls': ['https://www.youtube.com'],
                'session': ('LOGIN_INFO', 'SAPISID')},
}


class Failure(Exception):
    def __init__(self, code, scope='device'):
        super().__init__(code)
        self.code, self.scope = code, scope


class Browser:
    def __init__(self, platform, profile_dir):
        self.site, self.platform, self.profile_dir = SITES[platform], platform, Path(profile_dir)
        self.pw = self.context = self.page = self.profile_lease = None

    def open(self):
        if self.context is not None:
            return self
        profile = self.profile_dir.resolve()
        self.profile_lease = lease(profile.with_name(profile.name + '.worker.lock'), timeout=0)
        try:
            self.profile_lease.__enter__()
        except TimeoutError as exc:
            self.profile_lease = None
            raise Failure('PROFILE_BUSY') from exc
        from playwright.sync_api import sync_playwright
        try:
            desktop = hidden_desktop_env()
        except BrowserError as exc:
            raise Failure(str(exc)) from exc
        self.pw = sync_playwright().start()
        executable, _ = chrome_executable()
        launch = dict(headless=False, env={**os.environ, **desktop}, viewport={'width': 1366, 'height': 860},
                      locale='zh-CN', timezone_id='Asia/Shanghai',
                      args=['--disable-blink-features=AutomationControlled', '--ozone-platform=wayland',
                            f'--class=ultimate-crawler-{self.platform}'])
        if executable is not None:
            launch['executable_path'] = str(executable)
        self.profile_dir.mkdir(parents=True, exist_ok=True)
        self.context = self.pw.chromium.launch_persistent_context(str(self.profile_dir), **launch)
        self.page = self.context.pages[0] if self.context.pages else self.context.new_page()
        return self

    def close(self):
        for step in (lambda: self.context and self.context.close(), lambda: self.pw and self.pw.stop(),
                     lambda: self.profile_lease and self.profile_lease.__exit__(None, None, None)):
            try:
                step()
            except Exception:
                pass
        self.pw = self.context = self.page = self.profile_lease = None

    def on_site(self):
        host = urlparse(self.page.url).hostname or ''
        return any(host == h or host.endswith('.' + h) for h in self.site['hosts'])

    def cookies(self):
        return self.context.cookies(self.site['cookie_urls'])

    def logged_in(self):
        names = {c['name'] for c in self.cookies() if c.get('value')}
        return all(name in names for name in self.site['session'])

    def desktop(self):
        if not self.on_site():
            self.page.goto(self.site['home'] if self.logged_in() else self.site['login'], wait_until='domcontentloaded', timeout=30000)
        elif not self.logged_in() and self.platform == 'youtube' and 'accounts.google.com' not in self.page.url:
            self.page.goto(self.site['login'], wait_until='domcontentloaded', timeout=30000)
        self.page.bring_to_front()
        return {'opened': True, 'authenticated': self.logged_in()}

    def login_qr(self):
        if self.logged_in():
            return {'authenticated': True}
        if self.platform != 'bili':
            raise Failure('LOGIN_QR_UNSUPPORTED', 'platform')
        if 'passport.bilibili.com' not in self.page.url:
            self.page.goto(self.site['login'], wait_until='domcontentloaded', timeout=30000)
        import cv2, numpy as np
        for _ in range(6):
            self.page.wait_for_timeout(1000)
            if self.logged_in():
                return {'authenticated': True}
            shot = self.page.screenshot(type='png', animations='disabled', timeout=5000)
            frame = cv2.imdecode(np.frombuffer(shot, dtype=np.uint8), cv2.IMREAD_COLOR)
            found, points = cv2.QRCodeDetector().detect(frame)
            if found:
                poly = points[0]
                left, top = max(0, int(poly[:, 0].min()) - 12), max(0, int(poly[:, 1].min()) - 12)
                right, bottom = min(frame.shape[1], int(poly[:, 0].max()) + 13), min(frame.shape[0], int(poly[:, 1].max()) + 13)
                png = cv2.imencode('.png', frame[top:bottom, left:right])[1].tobytes()
                return {'authenticated': False, 'png_base64': base64.b64encode(png).decode()}
        raise Failure('LOGIN_QR_UNAVAILABLE', 'platform')


def main():
    signal.signal(signal.SIGTERM, lambda *_: (_ for _ in ()).throw(KeyboardInterrupt()))
    platform = os.environ['MEDIA_WEB_PLATFORM']
    browser = Browser(platform, os.environ['MEDIA_WEB_PROFILE'])
    try:
        for line in sys.stdin:
            request = json.loads(line)
            action = request.get('action')
            if action == 'close':
                break
            try:
                browser.open()
                if action == 'cookies':
                    result = {'authenticated': browser.logged_in(), 'cookies': browser.cookies()}
                elif action == 'desktop':
                    result = browser.desktop()
                elif action == 'login_qr':
                    result = browser.login_qr()
                elif action == 'status':
                    result = {'authenticated': browser.logged_in()}
                else:
                    raise Failure('UNSUPPORTED_ACTION')
                print(json.dumps({'ok': True, 'result': result}), flush=True)
            except Failure as exc:
                print(json.dumps({'ok': False, 'code': exc.code, 'scope': exc.scope}), flush=True)
            except Exception as exc:  # the browser went away: the next request reopens it
                browser.close()
                print(json.dumps({'ok': False, 'code': 'BROWSER_FAILED', 'scope': 'device', 'detail': type(exc).__name__}), flush=True)
    finally:
        browser.close()


if __name__ == '__main__':
    try:
        main()
    except (KeyboardInterrupt, BrokenPipeError):
        pass
