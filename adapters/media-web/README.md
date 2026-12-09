# Bilibili / YouTube web devices

`web:bili:default` and `web:youtube:default` are logged-in web devices, like the Xiaohongshu and Douyin ones.

- `browser_worker.py` keeps one private Chromium profile per platform on the hidden desktop. It only signs in
  (window takeover, or the Bilibili login QR) and hands over its cookies.
- The reading is done by `adapters/bili` (HTTP API with WBI signing) and `adapters/youtube` (yt-dlp with a
  private cookie file and the `node` JS runtime), with those cookies.
- Operations: `link.resolve`, `search.posts`, `profile.get`, `profile.posts`, `post.detail` (with subtitle
  tracks), `post.metrics`, `post.comments`.
  - Bilibili metrics: plays, likes, coins, favorites, comments, shares and danmaku.
  - YouTube metrics: plays, likes and comments.
- A logged-out profile fails with `LOGIN_REQUIRED` (platform scope) before any read.

Settings in `.env`:

| Setting | Meaning |
| --- | --- |
| `CRAWLER_BILI_WEB_ENABLED=true`, `CRAWLER_YOUTUBE_WEB_ENABLED=true` | Turn on the web devices. The matching `headless:*` device then offers nothing. |
| `BILI_BROWSER_PROFILE`, `YOUTUBE_BROWSER_PROFILE` | Profile folders. The default is `runtime/<platform>/profile`. |
| `YTDLP_BIN` | The yt-dlp in the crawler venv: `uv pip install --python .venv/bin/python "yt-dlp[default]"`. |
