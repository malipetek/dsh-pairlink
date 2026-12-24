// DSH Pairlink on-demand subdomain relays.
//
// Control : wss://relay.malipetek.dev/__relay/connect?slug=dsh-xxxxxxxxxx
// Data    : https://dsh-xxxxxxxxxx-relay.malipetek.dev/* (HTTP + WebSocket)
//
// A Durable Object per relay slug holds the desktop's outbound WebSocket and
// multiplexes browser HTTP requests, request/response bodies and WebSocket
// frames over it. No Cloudflare API token or per-relay DNS record is needed:
// the wildcard route sends every dsh-* host to this Worker.

const K_REQ_BODY = 2;
const K_RES_BODY = 3;
const K_WS_FROM_BROWSER = 4;
const K_WS_FROM_HOST = 5;
const SLUG_RE = /^dsh-[a-z0-9]{8,40}$/;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
}

function plain(text, status = 200) {
  return new Response(text, { status, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } });
}

function safeEqual(a, b) {
  const x = new TextEncoder().encode(String(a ?? ''));
  const y = new TextEncoder().encode(String(b ?? ''));
  let diff = x.length ^ y.length;
  const n = Math.max(x.length, y.length);
  for (let i = 0; i < n; i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

function headerPairs(headers) {
  const pairs = [];
  for (const [k, v] of headers) pairs.push([k, v]);
  return pairs;
}

function makeDataFrame(kind, id, extra, payload) {
  const head = extra === undefined ? 5 : 6;
  const len = payload ? payload.byteLength : 0;
  const out = new Uint8Array(head + len);
  out[0] = kind;
  new DataView(out.buffer).setUint32(1, id >>> 0);
  if (extra !== undefined) out[5] = extra;
  if (len) out.set(new Uint8Array(payload), head);
  return out;
}

function toUint8(message) {
  if (message instanceof ArrayBuffer) return new Uint8Array(message);
  if (ArrayBuffer.isView(message)) return new Uint8Array(message.buffer, message.byteOffset, message.byteLength);
  return null;
}

export class RelayRoom {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.connector = null;
    this.nextId = 1;
    this.pendingHttp = new Map();
    this.pendingWs = new Map();
    this.browserWs = new Map();
  }

  sendControl(obj) {
    const ws = this.connector;
    if (!ws) return false;
    try { ws.send(JSON.stringify(obj)); return true; } catch { return false; }
  }

  sendBinary(kind, id, extra, payload) {
    const ws = this.connector;
    if (!ws) return false;
    try { ws.send(makeDataFrame(kind, id, extra, payload)); return true; } catch { return false; }
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/__relay/connect') return this.acceptConnector(request, url);
    return this.serveBrowser(request, url);
  }

  acceptConnector(request, url) {
    if (String(request.headers.get('upgrade') || '').toLowerCase() !== 'websocket') return plain('Upgrade required', 426);
    const slug = url.searchParams.get('slug') || '';
    if (!SLUG_RE.test(slug)) return plain('Invalid relay slug', 400);
    if (this.connector) {
      // A reconnecting desktop replaces its previous dead/half-open connector.
      try { this.connector.close(4001, 'replaced by a newer connector'); } catch { /* ignore */ }
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.accept();
    server.binaryType = 'arraybuffer';
    this.connector = server;
    server.addEventListener('message', (event) => this.onConnectorMessage(event.data));
    server.addEventListener('close', () => {
      if (this.connector === server) this.connector = null;
      this.dropConnector();
    });
    server.addEventListener('error', () => {
      if (this.connector === server) this.connector = null;
      this.dropConnector();
    });
    return new Response(null, { status: 101, webSocket: client });
  }

  dropConnector() {
    for (const [id, rec] of [...this.pendingHttp]) {
      if (!rec.started) rec.resolveStart({ ok: false, message: 'relay connector disconnected' });
      else { try { rec.controller.error(new Error('relay connector disconnected')); } catch { /* ignore */ } }
      this.pendingHttp.delete(id);
    }
    for (const [id, rec] of [...this.pendingWs]) {
      rec.resolve({ ok: false, message: 'relay connector disconnected' });
      this.pendingWs.delete(id);
    }
    for (const [id, ws] of [...this.browserWs]) {
      try { ws.close(1011, 'relay connector disconnected'); } catch { /* ignore */ }
      this.browserWs.delete(id);
    }
  }

  async onConnectorMessage(message) {
    if (typeof message === 'string') {
      let msg;
      try { msg = JSON.parse(message); } catch { return; }
      this.onControl(msg);
      return;
    }
    let bytes = toUint8(message);
    if (!bytes && message && typeof message.arrayBuffer === 'function') {
      bytes = new Uint8Array(await message.arrayBuffer());
    }
    if (!bytes || bytes.byteLength < 5) return;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const kind = bytes[0];
    const id = view.getUint32(1);
    if (kind === K_RES_BODY) {
      const rec = this.pendingHttp.get(id);
      if (!rec) return;
      const chunk = bytes.slice(5);
      try { rec.controller.enqueue(chunk); } catch { /* stream cancelled */ }
      return;
    }
    if (kind === K_WS_FROM_HOST) {
      if (bytes.byteLength < 6) return;
      const opcode = bytes[5];
      const payload = bytes.subarray(6);
      this.sendToBrowserWs(id, opcode, payload);
    }
  }

  sendToBrowserWs(id, opcode, payload) {
    const ws = this.browserWs.get(id);
    if (!ws) return;
    try {
      if (opcode === 1) ws.send(new TextDecoder().decode(payload));
      else ws.send(payload.slice().buffer);
    } catch { /* closed */ }
  }

  onControl(msg) {
    const id = Number(msg?.id);
    switch (msg?.t) {
      case 'resp': {
        const rec = this.pendingHttp.get(id);
        if (!rec || rec.started) return;
        rec.started = true;
        rec.resolveStart({ ok: true, status: Number(msg.status) || 502, statusText: msg.statusText || '', headers: Array.isArray(msg.headers) ? msg.headers : [] });
        return;
      }
      case 'end': {
        const rec = this.pendingHttp.get(id);
        if (!rec) return;
        this.pendingHttp.delete(id);
        try { rec.controller.close(); } catch { /* ignore */ }
        return;
      }
      case 'err': {
        const http = this.pendingHttp.get(id);
        if (http) {
          this.pendingHttp.delete(id);
          if (!http.started) http.resolveStart({ ok: false, message: msg.message || 'relay request failed' });
          else { try { http.controller.error(new Error(msg.message || 'relay response failed')); } catch { /* ignore */ } }
        }
        const ws = this.pendingWs.get(id);
        if (ws) { this.pendingWs.delete(id); ws.resolve({ ok: false, message: msg.message || 'relay websocket failed' }); }
        const browser = this.browserWs.get(id);
        if (browser && msg.close) { try { browser.close(Number(msg.code) || 1011, String(msg.reason || 'relay error')); } catch { /* ignore */ } this.browserWs.delete(id); }
        return;
      }
      case 'ws-ok': {
        const rec = this.pendingWs.get(id);
        if (!rec) return;
        this.pendingWs.delete(id);
        rec.resolve({ ok: true, protocol: msg.protocol || '' });
        return;
      }
      case 'ws-close': {
        const ws = this.browserWs.get(id);
        if (!ws) return;
        this.browserWs.delete(id);
        try {
          const code = Number.isInteger(msg.code) && msg.code >= 1000 && msg.code < 5000 ? msg.code : 1000;
          ws.close(code, String(msg.reason || '').slice(0, 123));
        } catch { /* ignore */ }
        return;
      }
      default:
        return;
    }
  }

  offline() {
    return plain('This DSH Pairlink relay is offline. Start the relay on its desktop.\n', 503);
  }

  async proxyHttp(request, url) {
    if (!this.connector) return this.offline();
    const id = this.nextId++ >>> 0;
    let controller;
    const body = new ReadableStream({
      start(c) { controller = c; },
      cancel: () => {
        const rec = this.pendingHttp.get(id);
        if (rec) { this.pendingHttp.delete(id); this.sendControl({ t: 'abort', id }); }
      },
    });
    let resolveStart;
    const startPromise = new Promise((resolve) => { resolveStart = resolve; });
    const rec = { controller, started: false, resolveStart };
    this.pendingHttp.set(id, rec);
    const sent = this.sendControl({ t: 'req', id, method: request.method, path: url.pathname + url.search, headers: headerPairs(request.headers) });
    if (!sent) {
      this.pendingHttp.delete(id);
      return this.offline();
    }
    const pump = (async () => {
      try {
        if (request.body) {
          const reader = request.body.getReader();
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!this.sendBinary(K_REQ_BODY, id, undefined, value)) break;
          }
        }
      } catch { /* request cancelled */ }
      finally { this.sendControl({ t: 'req-end', id }); }
    })();
    this.ctx.waitUntil(pump);

    let timer;
    const start = await Promise.race([
      startPromise,
      new Promise((resolve) => { timer = setTimeout(() => resolve({ ok: false, message: 'relay request timed out' }), 45_000); }),
    ]);
    clearTimeout(timer);
    if (!start.ok) {
      this.pendingHttp.delete(id);
      this.sendControl({ t: 'abort', id });
      try { controller.close(); } catch { /* ignore */ }
      return plain(`Relay error: ${start.message}\n`, 502);
    }
    const headers = new Headers();
    for (const pair of start.headers) {
      if (!Array.isArray(pair) || pair.length < 2) continue;
      try { headers.append(String(pair[0]), String(pair[1])); } catch { /* ignore */ }
    }
    const status = start.status >= 200 && start.status <= 599 ? start.status : 502;
    return new Response(body, { status, statusText: start.statusText || undefined, headers });
  }

  async openBrowserWs(request, url) {
    if (!this.connector) return this.offline();
    const id = this.nextId++ >>> 0;
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.accept();
    server.binaryType = 'arraybuffer';
    let resolveOpen;
    const openPromise = new Promise((resolve) => { resolveOpen = resolve; });
    this.pendingWs.set(id, { resolve: resolveOpen });
    const sent = this.sendControl({ t: 'ws-open', id, path: url.pathname + url.search, headers: headerPairs(request.headers) });
    if (!sent) { this.pendingWs.delete(id); return this.offline(); }
    let timer;
    const opened = await Promise.race([
      openPromise,
      new Promise((resolve) => { timer = setTimeout(() => resolve({ ok: false, message: 'relay websocket timed out' }), 25_000); }),
    ]);
    clearTimeout(timer);
    if (!opened.ok) {
      this.pendingWs.delete(id);
      try { server.close(1011, 'relay websocket failed'); } catch { /* ignore */ }
      return plain(`Relay websocket error: ${opened.message}\n`, 502);
    }
    this.browserWs.set(id, server);
    server.addEventListener('message', async (event) => {
      const isText = typeof event.data === 'string';
      let bytes = isText ? new TextEncoder().encode(event.data) : toUint8(event.data);
      if (!bytes && !isText && event.data && typeof event.data.arrayBuffer === 'function') {
        bytes = new Uint8Array(await event.data.arrayBuffer());
      }
      if (bytes) this.sendBinary(K_WS_FROM_BROWSER, id, isText ? 1 : 2, bytes);
    });
    server.addEventListener('close', (event) => {
      this.browserWs.delete(id);
      this.sendControl({ t: 'ws-close', id, code: event.code || 1000, reason: event.reason || '' });
    });
    server.addEventListener('error', () => {
      this.browserWs.delete(id);
      this.sendControl({ t: 'ws-close', id, code: 1011, reason: 'browser websocket error' });
    });
    const responseHeaders = new Headers();
    if (opened.protocol) responseHeaders.set('Sec-WebSocket-Protocol', opened.protocol);
    return new Response(null, { status: 101, webSocket: client, headers: responseHeaders });
  }

  serveBrowser(request, url) {
    const upgrade = String(request.headers.get('upgrade') || '').toLowerCase();
    if (upgrade === 'websocket') return this.openBrowserWs(request, url);
    return this.proxyHttp(request, url);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const controlHost = (env.RELAY_CONTROL_HOST || 'relay.malipetek.dev').toLowerCase();
    const dataDomain = (env.RELAY_DATA_DOMAIN || 'malipetek.dev').toLowerCase();
    const host = url.hostname.toLowerCase();

    if (url.pathname === '/health') {
      return json({ ok: true, service: 'dsh-pairlink-relay', host });
    }

    if (host === controlHost) {
      if (url.pathname !== '/__relay/connect') return plain('DSH Pairlink relay control endpoint.\n', 200);
      if (String(request.headers.get('upgrade') || '').toLowerCase() !== 'websocket') return plain('WebSocket upgrade required.\n', 426);
      const expected = env.RELAY_ACCESS_KEY || '';
      const supplied = request.headers.get('x-relay-key') || '';
      if (!expected || !safeEqual(expected, supplied)) return plain('Relay access denied.\n', 401);
      const slug = url.searchParams.get('slug') || '';
      if (!SLUG_RE.test(slug)) return plain('Invalid relay slug.\n', 400);
      const room = env.RELAYS.get(env.RELAYS.idFromName(slug));
      return room.fetch(request);
    }

    // Data hosts are first-level subdomains (Universal SSL + wildcard DNS cover
    // them without a paid multi-level certificate): <slug>-relay.<dataDomain>.
    const suffix = `-relay.${dataDomain}`;
    if (host.endsWith(suffix)) {
      const slug = host.slice(0, -suffix.length);
      if (SLUG_RE.test(slug)) {
        const room = env.RELAYS.get(env.RELAYS.idFromName(slug));
        return room.fetch(request);
      }
    }
    return plain('Unknown DSH Pairlink relay.\n', 404);
  },
};
