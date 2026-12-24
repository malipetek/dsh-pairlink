// DSH Pairlink on-demand subdomain relay connector.
//
// Opens one outbound WebSocket from this desktop to the malipetek.dev relay
// Worker and serves the local DSH Pocket proxy through it. The public URL is
// https://<slug>-relay.malipetek.dev, allocated on the fly without any DNS or
// Cloudflare API setup on this computer.
//
// Multiplexed over the single socket:
//   text frames   JSON control messages
//   binary frames first byte kind, next 4 bytes stream id, optional opcode,
//                 then raw bytes (request/response bodies, WebSocket payloads).

import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { WebSocket } from 'ws';

export const RELAY_DOMAIN = 'malipetek.dev';
export const RELAY_CONTROL_URL = 'wss://relay.malipetek.dev/__relay/connect';
export const RELAY_SLUG_RE = /^dsh-[a-z0-9]{8,40}$/;
const K_REQ_BODY = 2;
const K_RES_BODY = 3;
const K_WS_FROM_BROWSER = 4;
const K_WS_FROM_HOST = 5;

/** Random, unguessable relay label under the data domain (e.g. dsh-k3f9x2a7qp). */
export function generateRelaySlug() {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
  const bytes = randomBytes(10);
  let out = '';
  for (const b of bytes) out += alphabet[b & 31];
  return `dsh-${out}`;
}

export function relayHostname(slug, domain = RELAY_DOMAIN) {
  if (!RELAY_SLUG_RE.test(slug)) throw new Error('Invalid relay slug | 子域名标签无效');
  // First-level wildcard DNS + Universal SSL are free; deeper *.relay.<domain>
  // wildcards need paid Advanced Certificate Manager. Keep one label:
  //   dsh-xxxxxxxxxx-relay.malipetek.dev
  return `${slug}-relay.${domain}`;
}

function rawHeaderPairs(raw) {
  const pairs = [];
  for (let i = 0; i + 1 < (raw?.length ?? 0); i += 2) pairs.push([raw[i], raw[i + 1]]);
  return pairs;
}

const HTTP_SKIP = new Set(['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'te', 'trailer', 'proxy-authorization', 'proxy-authenticate']);
const WS_SKIP = new Set(['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'te', 'trailer', 'proxy-authorization', 'proxy-authenticate', 'sec-websocket-key', 'sec-websocket-version', 'sec-websocket-extensions', 'sec-websocket-protocol', 'sec-websocket-accept', 'content-length']);

function headersObject(pairs, skip) {
  const out = {};
  for (const pair of pairs ?? []) {
    if (!Array.isArray(pair) || pair.length < 2) continue;
    const name = String(pair[0]).toLowerCase();
    if (skip.has(name)) continue;
    const value = String(pair[1]);
    out[name] = out[name] === undefined ? value : `${out[name]}${name === 'cookie' ? '; ' : ', '}${value}`;
  }
  return out;
}

function validCloseCode(code) {
  return Number.isInteger(code) && ((code >= 1000 && code <= 1003) || (code >= 1007 && code <= 1011) || (code >= 3000 && code <= 4999));
}

/**
 * Start a relay connector and resolve once the Worker accepts the WebSocket.
 * After that it reconnects automatically until kill() is called.
 * @param {object} opts
 * @param {string} opts.slug        dsh-… label
 * @param {string} opts.key         relay access key configured on the Worker
 * @param {number} opts.port        local DSH Pocket proxy port
 * @param {string} [opts.controlUrl]
 * @param {string} [opts.domain]
 * @param {AbortSignal} [opts.signal]
 * @param {(phase:string)=>void} [opts.onPhase]
 * @param {object} [opts.log]
 * @returns {Promise<{url:null,kill:()=>void,onExit:(cb:(code:number)=>void)=>()=>void}>}
 */
export async function startRelayTunnel({
  slug, key, port, controlUrl = RELAY_CONTROL_URL, domain = RELAY_DOMAIN,
  controlHost = null,
  signal, onPhase = () => {}, log = console,
  reconnectDelaysMs = [1000, 2000, 5000, 10000, 20000, 30000],
  heartbeatMs = 25_000,
} = {}) {
  if (!RELAY_SLUG_RE.test(String(slug ?? ''))) throw new Error('Invalid relay slug | 子域名标签无效');
  if (!key) throw new Error('Relay access key is missing | 缺少中继访问密钥');
  if (!Number.isInteger(Number(port)) || Number(port) < 1 || Number(port) > 65535) throw new Error('Invalid relay local port | 中继本地端口无效');
  relayHostname(slug, domain);

  return new Promise((resolve, reject) => {
    let socket = null;
    let stopped = false;
    let ready = false;
    let attempt = 0;
    let retryTimer = null;
    let heartbeatTimer = null;
    let alive = true;
    let initialSettled = false;
    let lastError = null;
    let lastStatus = 0;
    const httpRequests = new Map();
    const upstreamSockets = new Map();
    const exitListeners = new Set();

    const url = `${controlUrl}?slug=${encodeURIComponent(slug)}`;

    const sendControl = (obj) => {
      if (socket && socket.readyState === WebSocket.OPEN) {
        try { socket.send(JSON.stringify(obj)); } catch { /* ignore */ }
      }
    };
    const sendBinary = (kind, id, extra, payload) => {
      if (!socket || socket.readyState !== WebSocket.OPEN) return;
      const head = extra === undefined ? 5 : 6;
      const len = payload ? payload.length : 0;
      const frame = Buffer.allocUnsafe(head + len);
      frame[0] = kind;
      frame.writeUInt32BE(id >>> 0, 1);
      if (extra !== undefined) frame[5] = extra;
      if (len) Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength).copy(frame, head);
      try { socket.send(frame); } catch { /* ignore */ }
    };

    const cleanupInFlight = () => {
      for (const rec of httpRequests.values()) {
        try { rec.res?.destroy(); } catch { /* ignore */ }
        try { rec.req?.destroy(); } catch { /* ignore */ }
      }
      httpRequests.clear();
      for (const rec of upstreamSockets.values()) {
        try { rec.socket?.terminate(); } catch { /* ignore */ }
      }
      upstreamSockets.clear();
    };

    const clearHeartbeat = () => { if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; } };
    const startHeartbeat = () => {
      clearHeartbeat();
      alive = true;
      heartbeatTimer = setInterval(() => {
        if (!socket || socket.readyState !== WebSocket.OPEN) return;
        if (!alive) { try { socket.terminate(); } catch { /* ignore */ } return; }
        alive = false;
        try { socket.ping(); } catch { /* ignore */ }
      }, heartbeatMs);
      heartbeatTimer.unref?.();
    };

    const finish = (err) => {
      const s = socket;
      socket = null;
      clearHeartbeat();
      if (s) {
        try { s.removeAllListeners(); s.on('error', () => {}); s.terminate(); } catch { /* ignore */ }
      }
      cleanupInFlight();
      if (!initialSettled) {
        initialSettled = true;
        stopped = true;
        reject(err);
      } else if (err) {
        log?.warn?.('dsh-pairlink relay: %s', err?.message ?? err);
      }
    };

    const kill = () => {
      stopped = true;
      clearTimeout(retryTimer); retryTimer = null;
      const s = socket;
      socket = null;
      clearHeartbeat();
      cleanupInFlight();
      if (s) {
        try { s.removeAllListeners(); s.on('error', () => {}); s.terminate(); } catch { /* ignore */ }
      }
    };

    const scheduleReconnect = () => {
      if (stopped) return;
      const delay = reconnectDelaysMs[Math.min(attempt, reconnectDelaysMs.length - 1)];
      attempt += 1;
      onPhase('registering');
      log?.info?.('dsh-pairlink relay: reconnecting in %dms | 中继重连中', delay);
      retryTimer = setTimeout(() => { retryTimer = null; if (!stopped && !socket) connect(); }, delay);
      retryTimer.unref?.();
    };

    const failAfterReady = (err) => {
      stopped = true;
      clearTimeout(retryTimer); retryTimer = null;
      const code = lastStatus || 1006;
      finish(err);
      for (const cb of exitListeners) { try { cb(code); } catch { /* ignore */ } }
    };

    const handleControl = (msg) => {
      const id = Number(msg?.id);
      if (msg?.t === 'req') {
        let headers;
        try {
          headers = headersObject(msg.headers, HTTP_SKIP);
        } catch { sendControl({ t: 'err', id, message: 'bad request headers' }); return; }
        let rec;
        const req = http.request({
          hostname: '127.0.0.1', port: Number(port), method: msg.method || 'GET', path: msg.path || '/', headers, agent: false,
        }, (res) => {
          rec.res = res;
          sendControl({ t: 'resp', id, status: res.statusCode ?? 502, statusText: res.statusMessage ?? '', headers: rawHeaderPairs(res.rawHeaders) });
          res.on('data', (chunk) => { sendBinary(K_RES_BODY, id, undefined, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); });
          res.on('end', () => {
            if (httpRequests.get(id) === rec) httpRequests.delete(id);
            sendControl({ t: 'end', id });
          });
          res.on('error', (err) => {
            if (httpRequests.get(id) === rec) httpRequests.delete(id);
            sendControl({ t: 'err', id, message: err?.message ?? String(err) });
          });
        });
        rec = { req, res: null };
        httpRequests.set(id, rec);
        req.on('error', (err) => {
          if (httpRequests.get(id) === rec) httpRequests.delete(id);
          sendControl({ t: 'err', id, message: err?.message ?? String(err) });
        });
        return;
      }
      if (msg?.t === 'req-end') {
        const rec = httpRequests.get(id);
        if (rec) { try { rec.req.end(); } catch { /* ignore */ } }
        return;
      }
      if (msg?.t === 'abort') {
        const rec = httpRequests.get(id);
        if (rec) {
          httpRequests.delete(id);
          try { rec.res?.destroy(); } catch { /* ignore */ }
          try { rec.req.destroy(); } catch { /* ignore */ }
        }
        const up = upstreamSockets.get(id);
        if (up) { upstreamSockets.delete(id); try { up.socket.terminate(); } catch { /* ignore */ } }
        return;
      }
      if (msg?.t === 'ws-open') {
        const headers = headersObject(msg.headers, WS_SKIP);
        const original = Array.isArray(msg.headers) ? msg.headers : [];
        const protocolHeader = original.find((p) => Array.isArray(p) && String(p[0]).toLowerCase() === 'sec-websocket-protocol');
        const protocols = protocolHeader ? String(protocolHeader[1]).split(',').map((s) => s.trim()).filter(Boolean) : undefined;
        const options = {
          headers, perMessageDeflate: false, handshakeTimeout: 15_000, followRedirects: false, maxPayload: 0,
        };
        if (protocols && protocols.length > 0) options.protocols = protocols;
        let upstream;
        try { upstream = new WebSocket(`ws://127.0.0.1:${Number(port)}${msg.path || '/'}`, options); }
        catch (err) { sendControl({ t: 'err', id, message: err?.message ?? String(err) }); return; }
        const rec = { socket: upstream, opened: false, failed: false };
        upstreamSockets.set(id, rec);
        upstream.on('open', () => {
          rec.opened = true;
          sendControl({ t: 'ws-ok', id, protocol: upstream.protocol || '' });
        });
        upstream.on('message', (data, isBinary) => {
          const buf = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
          sendBinary(K_WS_FROM_HOST, id, isBinary ? 2 : 1, buf);
        });
        upstream.on('unexpected-response', (_req, res) => {
          rec.failed = true;
          res.resume();
          if (upstreamSockets.get(id) === rec) upstreamSockets.delete(id);
          sendControl({ t: 'err', id, message: `upstream WebSocket refused with HTTP ${res.statusCode}`, close: true });
        });
        upstream.on('error', (err) => {
          if (!rec.opened && !rec.failed) {
            rec.failed = true;
            if (upstreamSockets.get(id) === rec) upstreamSockets.delete(id);
            sendControl({ t: 'err', id, message: err?.message ?? String(err) });
          }
        });
        upstream.on('close', (code, reason) => {
          if (upstreamSockets.get(id) === rec) upstreamSockets.delete(id);
          if (rec.opened) sendControl({ t: 'ws-close', id, code, reason: reason?.toString?.() ?? '' });
          else if (!rec.failed) sendControl({ t: 'err', id, message: `upstream WebSocket closed (${code})` });
        });
        return;
      }
      if (msg?.t === 'ws-close') {
        const rec = upstreamSockets.get(id);
        if (!rec) return;
        try {
          if (rec.socket.readyState === WebSocket.OPEN || rec.socket.readyState === WebSocket.CONNECTING) {
            rec.socket.close(validCloseCode(msg.code) ? msg.code : 1000, String(msg.reason || '').slice(0, 123));
          } else rec.socket.terminate();
        } catch { /* ignore */ }
        return;
      }
    };

    const handleBinary = (buf) => {
      if (!buf || buf.length < 5) return;
      const kind = buf[0];
      const id = buf.readUInt32BE(1);
      if (kind === K_REQ_BODY) {
        const rec = httpRequests.get(id);
        if (!rec || rec.req.destroyed) return;
        try { rec.req.write(buf.subarray(5)); } catch { /* ignore */ }
        return;
      }
      if (kind === K_WS_FROM_BROWSER && buf.length >= 6) {
        const rec = upstreamSockets.get(id);
        if (!rec || rec.socket.readyState !== WebSocket.OPEN) return;
        const opcode = buf[5];
        try { rec.socket.send(buf.subarray(6), { binary: opcode === 2 }); } catch { /* ignore */ }
      }
    };

    const onAbort = () => {
      const err = new Error('Relay connection cancelled | 中继已取消');
      if (!initialSettled) { finish(err); }
      else kill();
    };

    function connect() {
      if (stopped) return;
      lastError = null;
      lastStatus = 0;
      onPhase('connecting');
      let ws;
      try {
        const headers = { 'x-relay-key': String(key) };
        if (controlHost) headers.host = String(controlHost);
        ws = new WebSocket(url, {
          headers, perMessageDeflate: false, handshakeTimeout: 20_000, maxPayload: 0,
        });
      } catch (err) {
        lastError = err;
        if (!ready) { finish(err); } else scheduleReconnect();
        return;
      }
      socket = ws;
      ws.on('unexpected-response', (req, res) => {
        lastStatus = Number(res.statusCode) || 0;
        res.resume();
        if (lastStatus === 401 || lastStatus === 403) lastError = new Error(`Relay access key rejected (HTTP ${lastStatus}) | 中继访问密钥被拒绝`);
        else if (lastStatus === 400) lastError = new Error('Invalid relay slug (HTTP 400) | 子域名标签无效');
        else lastError = new Error(`Relay control refused the connection (HTTP ${lastStatus})`);
        if (!initialSettled) { stopped = true; finish(lastError); return; }
        if (lastStatus === 401 || lastStatus === 403 || lastStatus === 400) {
          failAfterReady(lastError);
          return;
        }
        if (socket === ws) socket = null;
        try { ws.removeAllListeners(); ws.on('error', () => {}); ws.terminate(); } catch { /* ignore */ }
        clearHeartbeat();
        cleanupInFlight();
        scheduleReconnect();
      });
      ws.on('open', () => {
        if (stopped || socket !== ws) { try { ws.terminate(); } catch { /* ignore */ } return; }
        attempt = 0;
        const initial = !ready;
        ready = true;
        startHeartbeat();
        onPhase('ready');
        if (initial) {
          initialSettled = true;
          resolve({
            url: null,
            kill,
            onExit: (cb) => { if (typeof cb === 'function') exitListeners.add(cb); return () => exitListeners.delete(cb); },
          });
        } else {
          log?.info?.('dsh-pairlink relay: reconnected | 中继已重新连接');
        }
      });
      ws.on('pong', () => { alive = true; });
      ws.on('message', (data, isBinary) => {
        if (socket !== ws) return;
        if (isBinary) {
          const buf = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
          handleBinary(buf);
        } else {
          try { handleControl(JSON.parse(String(data))); } catch { /* ignore malformed control */ }
        }
      });
      ws.on('error', (err) => { lastError = err; });
      ws.on('close', (code) => {
        if (socket === ws) socket = null;
        clearHeartbeat();
        cleanupInFlight();
        if (stopped) return;
        const err = lastError ?? new Error(`Relay connection closed (${code})`);
        if (!ready) {
          if (!initialSettled) { initialSettled = true; stopped = true; reject(err); }
          return;
        }
        if (lastStatus === 401 || lastStatus === 403 || lastStatus === 400) { failAfterReady(err); return; }
        scheduleReconnect();
      });
    }

    if (signal) {
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    connect();
  });
}
