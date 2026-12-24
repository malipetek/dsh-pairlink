// Remote DSH viewer: a loopback reverse proxy that makes ANOTHER desktop's
// dsh-pocket page embeddable in this DSH's sidebar webview.
//
// Why a proxy instead of a plain <iframe src="https://remote…">:
//   1. dsh-pocket's login cookie is SameSite=Lax. Embedded cross-site, browsers
//      withhold it, so the login page posts but every following request is 401.
//      The proxy serves the remote UI from http://127.0.0.1:<port>, which is
//      same-site with the DSH parent page.
//   2. Cookies are shared across ports on 127.0.0.1. To keep the remote
//      session from seeing (or overwriting) this Mac's own DSH cookies, every
//      upstream cookie is renamed with LOCAL_COOKIE_PREFIX on the way in and
//      renamed back, filtered, on the way out. Local DSH cookies never leave.
//   3. WebSocket upgrades (the DSH live connection) are tunnelled verbatim so
//      the remote UI streams exactly as it does in its own browser tab.
//
// The proxy listens on loopback only. It is not an open proxy: the upstream
// origin is fixed by settings (remoteUrl), and request paths are appended to it.

import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';

export const REMOTE_DEFAULT_PORT = 3082;
const LOCAL_COOKIE_PREFIX = 'dshp_remote__';
const MAX_PORT = 65535;

/** Parse and normalize the configured remote DSH Pocket URL.
 *  Accepts http(s) with an optional path; missing scheme assumes https.
 *  Rejects credentials, empty hostnames and non-http(s) schemes. Strips query/hash. */
export function parseRemoteUrl(input) {
  let raw = String(input ?? '').trim();
  if (!raw) throw new Error('Remote URL is empty');
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) raw = `https://${raw}`;
  let u;
  try { u = new URL(raw); } catch { throw new Error('Remote URL is not a valid URL'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('Remote URL must start with http:// or https://');
  if (u.username || u.password) throw new Error('Remote URL must not contain a username or password');
  if (!u.hostname) throw new Error('Remote URL has no hostname');
  const basePath = u.pathname.replace(/\/+$/, '');
  return {
    url: `${u.origin}${basePath}`,
    origin: u.origin,
    host: u.host,
    hostname: u.hostname,
    port: Number(u.port) || (u.protocol === 'https:' ? 443 : 80),
    isTls: u.protocol === 'https:',
    basePath,
  };
}

export function normalizeRemoteUrl(input) {
  return parseRemoteUrl(input).url;
}

/** Rename an upstream Set-Cookie for the loopback origin.
 *  Removes Domain (host-only local cookie), Secure (plain http loopback in tests
 *  and Safari), Partitioned; rewrites SameSite=None to Lax (None requires Secure). */
export function remapSetCookie(sc) {
  const eq = sc.indexOf('=');
  if (eq <= 0) return sc;
  const name = sc.slice(0, eq).trim();
  const valuePart = sc.slice(eq).split(';')[0];
  const out = [`${LOCAL_COOKIE_PREFIX}${name}${valuePart}`];
  for (const part of sc.slice(eq).split(';').slice(1)) {
    const attr = part.trim();
    if (!attr) continue;
    const lower = attr.toLowerCase();
    if (lower.startsWith('domain=')) continue;
    if (lower === 'secure' || lower === 'partitioned') continue;
    if (lower.startsWith('samesite=none')) { out.push('SameSite=Lax'); continue; }
    out.push(attr);
  }
  return out.join('; ');
}

/** Keep only cookies this proxy stored for the remote side (prefixed) and
 *  restore their upstream names. Other loopback cookies are never forwarded. */
export function upstreamCookieHeader(header) {
  if (!header) return '';
  const pairs = [];
  for (const part of String(header).split(';')) {
    const pair = part.trim();
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    const name = pair.slice(0, eq);
    if (!name.startsWith(LOCAL_COOKIE_PREFIX)) continue;
    pairs.push(`${name.slice(LOCAL_COOKIE_PREFIX.length)}=${pair.slice(eq + 1)}`);
  }
  return pairs.join('; ');
}

function joinPath(basePath, reqUrl) {
  const path = reqUrl.startsWith('/') ? reqUrl : `/${reqUrl}`;
  return `${basePath}${path}`;
}

function rewriteOriginHeader(value, localOrigin, remoteOrigin) {
  try {
    const u = new URL(value);
    if (!u.origin || u.origin !== localOrigin) return null;
    return `${remoteOrigin}${u.pathname}${u.search}${u.hash}`;
  } catch { return null; }
}

function rewriteLocation(location, localOrigin, remoteOrigin) {
  try {
    const u = new URL(location, remoteOrigin);
    if (u.origin !== remoteOrigin) return location;
    return `${localOrigin}${u.pathname}${u.search}${u.hash}`;
  } catch { return location; }
}

function openRawTunnel(remote) {
  return new Promise((resolve, reject) => {
    const opts = { host: remote.hostname, port: remote.port };
    let socket;
    const onError = (err) => { try { socket?.destroy(); } catch { /* ignore */ } reject(err); };
    if (remote.isTls) {
      socket = tls.connect({
        ...opts,
        servername: net.isIP(remote.hostname) ? undefined : remote.hostname,
        ALPNProtocols: ['http/1.1'],
      }, () => { socket.off('error', onError); resolve(socket); });
    } else {
      socket = net.connect(opts, () => { socket.off('error', onError); resolve(socket); });
    }
    socket.once('error', onError);
  });
}

/** One fixed-upstream reverse proxy server (HTTP + WebSocket upgrades). */
function createRemoteProxyServer(remote, { getLocalOrigin, log }) {
  const transport = remote.isTls ? https : http;
  const tunnels = new Set();

  const server = http.createServer((req, res) => {
    const localOrigin = getLocalOrigin();
    let target;
    try { target = new URL(joinPath(remote.basePath, req.url ?? '/'), remote.origin); } catch {
      res.writeHead(400); res.end('bad request'); return;
    }
    const headers = { ...req.headers };
    delete headers.host;
    headers.host = remote.host;
    delete headers['accept-encoding'];
    headers['accept-encoding'] = req.headers['accept-encoding'] ?? 'identity';
    if (headers.origin) {
      const next = rewriteOriginHeader(headers.origin, localOrigin, remote.origin);
      if (next) headers.origin = remote.origin; else delete headers.origin;
    }
    if (headers.referer) {
      const next = rewriteOriginHeader(headers.referer, localOrigin, remote.origin);
      if (next) headers.referer = next; else delete headers.referer;
    }
    const cookie = upstreamCookieHeader(req.headers.cookie);
    if (cookie) headers.cookie = cookie; else delete headers.cookie;

    const upstreamReq = transport.request({
      hostname: remote.hostname,
      port: remote.port,
      method: req.method,
      path: target.pathname + target.search,
      headers,
    }, (upstreamRes) => {
      const out = { ...upstreamRes.headers };
      if (out.location) out.location = rewriteLocation(out.location, localOrigin, remote.origin);
      if (out['set-cookie']) out['set-cookie'] = upstreamRes.headers['set-cookie'].map(remapSetCookie);
      if (out['access-control-allow-origin'] === remote.origin) out['access-control-allow-origin'] = localOrigin;
      // The remote page is meant to be framed by this loopback proxy. Strip
      // headers that would make a browser refuse to frame it.
      delete out['x-frame-options'];
      if (typeof out['content-security-policy'] === 'string' && /frame-ancestors/i.test(out['content-security-policy'])) {
        out['content-security-policy'] = out['content-security-policy'].replace(/frame-ancestors[^;]*(;|$)/gi, '');
      }
      res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.statusMessage, out);
      upstreamRes.pipe(res);
      upstreamRes.on('error', () => { try { res.destroy(); } catch { /* ignore */ } });
    });

    upstreamReq.on('error', (err) => {
      if (res.headersSent) { try { res.destroy(); } catch { /* ignore */ } return; }
      res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      res.end(`Remote DSH unavailable: ${err?.message ?? err}`);
    });
    req.on('aborted', () => upstreamReq.destroy());
    req.pipe(upstreamReq);
  });

  server.on('upgrade', async (req, clientSocket, head) => {
    tunnels.add(clientSocket);
    clientSocket.once('close', () => tunnels.delete(clientSocket));
    clientSocket.on('error', () => { /* close handler cleans up */ });
    let upstream;
    try {
      const localOrigin = getLocalOrigin();
      upstream = await openRawTunnel(remote);
      if (clientSocket.destroyed) { upstream.destroy(); return; }
      tunnels.add(upstream);
      upstream.once('close', () => { tunnels.delete(upstream); clientSocket.destroy(); });
      upstream.on('error', () => { try { clientSocket.destroy(); } catch { /* ignore */ } });
      clientSocket.once('close', () => { try { upstream.destroy(); } catch { /* ignore */ } });

      const lines = [];
      const raw = req.rawHeaders ?? [];
      for (let i = 0; i + 1 < raw.length; i += 2) {
        const name = raw[i];
        const lower = name.toLowerCase();
        if (lower === 'host' || lower === 'cookie' || lower === 'origin' || lower === 'referer') continue;
        lines.push(`${name}: ${raw[i + 1]}`);
      }
      lines.push(`Host: ${remote.host}`);
      const cookie = upstreamCookieHeader(req.headers.cookie);
      if (cookie) lines.push(`Cookie: ${cookie}`);
      if (req.headers.origin) lines.push(`Origin: ${remote.origin}`);
      if (req.headers.referer) {
        const next = rewriteOriginHeader(req.headers.referer, localOrigin, remote.origin);
        if (next) lines.push(`Referer: ${next}`);
      }
      const requestHead = `${req.method} ${joinPath(remote.basePath, req.url ?? '/')} HTTP/1.1\r\n${lines.join('\r\n')}\r\n\r\n`;
      upstream.setNoDelay?.(true);
      clientSocket.setNoDelay?.(true);
      upstream.write(requestHead);
      if (head?.length) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    } catch (err) {
      log?.warn?.('dsh-pocket: remote viewer websocket failed: %s', err?.message ?? err);
      try { upstream?.destroy(); } catch { /* ignore */ }
      try { clientSocket.destroy(); } catch { /* ignore */ }
    }
  });

  return { server, tunnels };
}

/**
 * Owns the optional loopback viewer proxy. It starts only when a remote URL is
 * configured. `refresh()` applies a new URL/port (restarting the listener).
 */
export function createRemoteViewer({ getUrl, getPort, log = console } = {}) {
  let active = null;
  let boundPort = null;
  let lastError = null;

  const configuredPort = () => {
    const p = Number(getPort?.());
    return Number.isInteger(p) && p >= 0 && p <= MAX_PORT ? p : REMOTE_DEFAULT_PORT;
  };
  const rawUrl = () => String(getUrl?.() ?? '').trim();
  const status = () => ({
    url: rawUrl(),
    port: boundPort ?? configuredPort(),
    localUrl: boundPort !== null ? `http://127.0.0.1:${boundPort}/` : null,
    running: boundPort !== null,
    error: lastError,
  });

  async function stop() {
    const prev = active;
    active = null;
    boundPort = null;
    if (!prev) return;
    for (const socket of prev.tunnels) { try { socket.destroy(); } catch { /* ignore */ } }
    prev.tunnels.clear();
    prev.server.closeAllConnections?.();
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 400);
      timer.unref?.();
      prev.server.close(() => { clearTimeout(timer); resolve(); });
    });
  }

  async function start() {
    await stop();
    lastError = null;
    const raw = rawUrl();
    if (!raw) return status();
    let remote;
    try {
      remote = parseRemoteUrl(raw);
    } catch (err) {
      lastError = err?.message ?? String(err);
      return status();
    }
    const port = configuredPort();
    const ctx = { localOrigin: '' };
    const { server, tunnels } = createRemoteProxyServer(remote, {
      getLocalOrigin: () => ctx.localOrigin,
      log,
    });
    active = { server, tunnels };
    await new Promise((resolve) => {
      const onError = (err) => {
        server.off('listening', onListening);
        if (active?.server === server) active = null;
        lastError = err?.code === 'EADDRINUSE'
          ? `Port ${port} is already in use; choose another viewer port`
          : (err?.message ?? String(err));
        log?.warn?.('dsh-pocket: remote viewer failed to listen on 127.0.0.1:%d: %s', port, err?.message ?? err);
        resolve();
      };
      const onListening = () => {
        server.off('error', onError);
        const addr = server.address();
        boundPort = typeof addr === 'object' && addr ? addr.port : port;
        ctx.localOrigin = `http://127.0.0.1:${boundPort}`;
        server.on('error', (err) => { log?.warn?.('dsh-pocket: remote viewer server error: %s', err?.message ?? err); });
        log?.info?.('dsh-pocket: remote viewer proxy ready on %s → %s', ctx.localOrigin, remote.origin);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, '127.0.0.1');
    });
    return status();
  }

  return { start, stop, refresh: start, status };
}
