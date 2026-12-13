'use strict';
// Zero-dependency local HTTP CONNECT / HTTP auth forwarder for Chromium.
// Chrome's --proxy-server flag rejects embedded user:pass credentials; when an
// XHS web slot uses an authenticated http(s)://user:pass@host:port residential
// proxy, this bridge binds 127.0.0.1:0 and injects Proxy-Authorization upstream.
// Unauthenticated http:// or socks5:// proxies bypass the bridge completely.
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const tls = require('node:tls');

const ALLOWED_PROTOCOLS = new Set(['http:', 'https:', 'socks5:', 'socks5h:', 'socks4:']);
const MAX_CONNECT_HEADER_BYTES = 16 * 1024;

function err(code, msg) {
  return Object.assign(new Error(msg ? `${code}: ${msg}` : code), { code });
}

function sanitizeProxyUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    if (!u.username && !u.password) return s;
    const auth = u.password ? '***:***@' : '***@';
    return `${u.protocol}//${auth}${u.host}${u.pathname === '/' ? '' : u.pathname}`;
  } catch {
    return '<invalid-proxy-url>';
  }
}

function parseProxySpec(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  let u;
  try {
    u = new URL(s);
  } catch {
    throw err('INVALID_PROXY_URL', 'Invalid proxy URL');
  }
  if (!ALLOWED_PROTOCOLS.has(u.protocol) || !u.hostname) {
    throw err('INVALID_PROXY_URL', 'Unsupported proxy scheme or missing host');
  }
  const defaultPort = u.protocol === 'https:' ? 443 : u.protocol === 'http:' ? 80 : 1080;
  const port = u.port ? Number(u.port) : defaultPort;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw err('INVALID_PROXY_URL', 'Invalid proxy port');
  }
  const hasAuth = u.username !== '' || u.password !== '';
  if (hasAuth && u.protocol.startsWith('socks')) {
    throw err('SOCKS_PROXY_AUTH_UNSUPPORTED', 'Chromium does not support authenticated SOCKS proxies; use HTTP/HTTPS proxy or local forwarder');
  }
  const username = u.username ? decodeURIComponent(u.username) : '';
  const password = u.password ? decodeURIComponent(u.password) : '';
  const needsBridge = hasAuth && (u.protocol === 'http:' || u.protocol === 'https:');
  const authHeader = needsBridge ? 'Basic ' + Buffer.from(`${username}:${password}`).toString('base64') : null;
  return {
    raw: s,
    protocol: u.protocol,
    host: u.hostname,
    port,
    username,
    hasAuth,
    needsBridge,
    authHeader,
    safe: sanitizeProxyUrl(s),
  };
}

function needsAuthBridge(raw) {
  const spec = parseProxySpec(raw);
  return !!spec?.needsBridge;
}

// Canonical key for duplicate-proxy checks: keeps username so distinct sticky
// residential sessions on the same vendor gateway count as distinct exits, while
// identical URLs (or identical unauthenticated host:port) collide.
function normalizeProxyKey(raw) {
  const spec = parseProxySpec(raw);
  if (!spec) return '';
  const userPart = spec.username ? `${spec.username}@` : '';
  return `${spec.protocol}//${userPart}${spec.host.toLowerCase()}:${spec.port}`;
}

class ProxyAuthBridge {
  constructor({ upstreamUrl, connectTimeoutMs = 15000 } = {}) {
    const spec = parseProxySpec(upstreamUrl);
    if (!spec || !spec.needsBridge) throw err('INVALID_PROXY_URL', 'ProxyAuthBridge requires an authenticated http(s) proxy URL');
    this.spec = spec;
    this.connectTimeoutMs = connectTimeoutMs;
    this.server = null;
    this.localUrl = null;
    this.starting = null;
    this.sockets = new Set();
  }

  track(socket) {
    this.sockets.add(socket);
    const cleanup = () => this.sockets.delete(socket);
    socket.once('close', cleanup);
    socket.once('error', () => {
      cleanup();
      if (!socket.destroyed) socket.destroy();
    });
    return socket;
  }

  async start() {
    if (this.localUrl) return this.localUrl;
    if (this.starting) return this.starting;
    this.starting = new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => this.handleHttp(req, res));
      server.on('connect', (req, clientSocket, head) => this.handleConnect(req, clientSocket, head));
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', reject);
        const addr = server.address();
        this.server = server;
        this.localUrl = `http://127.0.0.1:${addr.port}`;
        resolve(this.localUrl);
      });
    });
    try {
      return await this.starting;
    } finally {
      this.starting = null;
    }
  }

  handleConnect(req, clientSocket, head) {
    this.track(clientSocket);
    const target = String(req.url || '');
    if (!target || /[\r\n\s]/.test(target)) {
      clientSocket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      return;
    }
    const upstream = this.spec.protocol === 'https:'
      ? tls.connect({ host: this.spec.host, port: this.spec.port, servername: this.spec.host })
      : net.connect({ host: this.spec.host, port: this.spec.port });
    this.track(upstream);

    let established = false;
    let headerBuf = Buffer.alloc(0);
    const fail = (statusLine = 'HTTP/1.1 502 Bad Gateway\r\n\r\n') => {
      clearTimeout(timer);
      if (!clientSocket.destroyed) {
        try { clientSocket.end(statusLine); } catch { clientSocket.destroy(); }
      }
      if (!upstream.destroyed) upstream.destroy();
    };
    const timer = setTimeout(() => fail('HTTP/1.1 504 Gateway Timeout\r\n\r\n'), this.connectTimeoutMs);
    timer.unref?.();

    const onConnect = () => {
      const connectReq =
        `CONNECT ${target} HTTP/1.1\r\n` +
        `Host: ${target}\r\n` +
        `Proxy-Authorization: ${this.spec.authHeader}\r\n` +
        `Proxy-Connection: keep-alive\r\n\r\n`;
      upstream.write(connectReq);
    };
    upstream.once(this.spec.protocol === 'https:' ? 'secureConnect' : 'connect', onConnect);

    const onData = chunk => {
      if (established) return;
      headerBuf = Buffer.concat([headerBuf, chunk]);
      const sep = headerBuf.indexOf('\r\n\r\n');
      if (sep === -1) {
        if (headerBuf.length > MAX_CONNECT_HEADER_BYTES) fail('HTTP/1.1 502 Bad Gateway\r\n\r\n');
        return;
      }
      clearTimeout(timer);
      upstream.removeListener('data', onData);
      const headerText = headerBuf.subarray(0, sep).toString('latin1');
      const rest = headerBuf.subarray(sep + 4);
      const statusLine = headerText.split('\r\n')[0] || '';
      const m = statusLine.match(/^HTTP\/\d\.\d\s+(\d{3})/);
      const code = m ? Number(m[1]) : 502;
      if (code !== 200) {
        fail(`${statusLine || 'HTTP/1.1 502 Bad Gateway'}\r\n\r\n`);
        return;
      }
      established = true;
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (rest.length) clientSocket.write(rest);
      if (head && head.length) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    };
    upstream.on('data', onData);
    upstream.once('error', () => { if (!established) fail(); else if (!clientSocket.destroyed) clientSocket.destroy(); });
    upstream.once('close', () => { clearTimeout(timer); if (!clientSocket.destroyed) clientSocket.destroy(); });
    clientSocket.once('error', () => { clearTimeout(timer); if (!upstream.destroyed) upstream.destroy(); });
    clientSocket.once('close', () => { clearTimeout(timer); if (!upstream.destroyed) upstream.destroy(); });
  }

  handleHttp(req, res) {
    const headers = { ...req.headers };
    delete headers['proxy-authorization'];
    headers['proxy-authorization'] = this.spec.authHeader;
    const mod = this.spec.protocol === 'https:' ? https : http;
    const upReq = mod.request({
      host: this.spec.host,
      port: this.spec.port,
      method: req.method,
      path: req.url,
      headers,
      timeout: this.connectTimeoutMs,
    }, upRes => {
      res.writeHead(upRes.statusCode || 502, upRes.headers);
      upRes.pipe(res);
    });
    upReq.on('timeout', () => upReq.destroy(new Error('UPSTREAM_TIMEOUT')));
    upReq.on('error', () => {
      if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain' });
      if (!res.writableEnded) res.end('Bad Gateway');
    });
    req.on('aborted', () => upReq.destroy());
    req.pipe(upReq);
  }

  async close() {
    for (const s of [...this.sockets]) {
      try { s.destroy(); } catch {}
    }
    this.sockets.clear();
    const srv = this.server;
    this.server = null;
    this.localUrl = null;
    if (!srv) return;
    await new Promise(resolve => srv.close(() => resolve()));
  }
}

module.exports = { parseProxySpec, needsAuthBridge, sanitizeProxyUrl, normalizeProxyKey, ProxyAuthBridge };
