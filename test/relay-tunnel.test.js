// On-demand subdomain relay: label generation, settings and connector protocol.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocketServer, WebSocket } from 'ws';

import { startRelayTunnel, generateRelaySlug, relayHostname, RELAY_SLUG_RE } from '../lib/relay.mjs';

const silent = { info() {}, warn() {} };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function frame(kind, id, extra, payload) {
  const head = extra === undefined ? 5 : 6;
  const out = Buffer.alloc(head + (payload?.length ?? 0));
  out[0] = kind;
  out.writeUInt32BE(id, 1);
  if (extra !== undefined) out[5] = extra;
  if (payload?.length) Buffer.from(payload).copy(out, head);
  return out;
}

test('relay slug and hostname generation', () => {
  const seen = new Set();
  for (let i = 0; i < 20; i++) {
    const slug = generateRelaySlug();
    assert.match(slug, RELAY_SLUG_RE);
    assert.equal(slug.length, 14);
    seen.add(slug);
    const host = relayHostname(slug);
    assert.equal(host, `${slug}-relay.malipetek.dev`);
  }
  assert.ok(seen.size > 1, 'random slugs differ');
  assert.throws(() => relayHostname('bad_host'), /Invalid relay slug/);
});

test('relay settings persist slug and access key under DSH_HOME', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dshp-relay-settings-'));
  const prev = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    const s = await import('../lib/settings.mjs');
    const slug = generateRelaySlug();
    assert.equal(s.relaySlug(), '');
    assert.equal(s.relayAccessKey(), '');
    assert.equal(s.setRelaySlug(slug), slug);
    assert.equal(s.relaySlug(), slug);
    assert.equal(s.setRelayAccessKey('secret-relay-key'), 'secret-relay-key');
    assert.equal(s.relayAccessKey(), 'secret-relay-key');
    assert.throws(() => s.setRelaySlug('not-prefixed'), /invalid relay slug/);
    s.setRelaySlug('');
    s.setRelayAccessKey('');
    assert.equal(s.relaySlug(), '');
    assert.equal(s.relayAccessKey(), '');
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prev;
    rmSync(home, { recursive: true, force: true });
  }
});

test('relay connector serves HTTP and WebSocket frames over one outbound socket', async (t) => {
  const seenUpstream = [];
  const upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString();
      seenUpstream.push({ url: req.url, headers: req.headers, body });
      res.writeHead(200, { 'content-type': 'text/plain', 'set-cookie': ['sid=1; Path=/; HttpOnly'] });
      res.end(`${req.method} ${req.url} body=${body} host=${req.headers.host} cookie=${req.headers.cookie ?? ''}`);
    });
  });
  const upstreamWss = new WebSocketServer({
    noServer: true, perMessageDeflate: false, handleProtocols: (protocols) => protocols.has('chat') ? 'chat' : false,
  });
  upstream.on('upgrade', (req, socket, head) => {
    seenUpstream.push({ upgrade: true, url: req.url, headers: req.headers });
    upstreamWss.handleUpgrade(req, socket, head, (ws) => {
      ws.on('message', (data, isBinary) => ws.send(data, { binary: isBinary }));
      ws.send('upstream-hello');
    });
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const localPort = upstream.address().port;

  // Minimal Worker-side relay hub.
  const hubServer = http.createServer((req, res) => { res.writeHead(426); res.end('upgrade'); });
  const hubWss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  let hubConn = null;
  const controls = [];
  const responses = new Map();
  let waitControl = null;
  let waitResponse = null;
  const notifyControl = (msg) => {
    if (waitControl && waitControl.pred(msg)) { const w = waitControl; waitControl = null; w.resolve(msg); }
  };
  hubServer.on('upgrade', (req, socket, head) => {
    if (req.headers['x-relay-key'] !== 'test-key' || !String(req.url).startsWith('/__relay/connect?slug=dsh-')) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n'); socket.destroy(); return;
    }
    hubWss.handleUpgrade(req, socket, head, (ws) => {
      hubConn = ws;
      ws.on('message', (data, isBinary) => {
        if (!isBinary) {
          const msg = JSON.parse(data.toString());
          controls.push(msg);
          notifyControl(msg);
          if (msg.t === 'resp') {
            const rec = responses.get(msg.id);
            if (rec) { rec.status = msg.status; rec.headers = msg.headers; }
          } else if (msg.t === 'end') {
            const rec = responses.get(msg.id);
            if (rec) { rec.done = true; if (waitResponse) { const w = waitResponse; waitResponse = null; w.resolve(rec); } }
          }
        } else {
          if (data[0] === 3) {
            const id = data.readUInt32BE(1);
            const rec = responses.get(id);
            if (rec) rec.chunks.push(Buffer.from(data.subarray(5)));
          }
        }
      });
    });
  });
  await new Promise((r) => hubServer.listen(0, '127.0.0.1', r));
  const hubPort = hubServer.address().port;
  const controlUrl = `ws://127.0.0.1:${hubPort}/__relay/connect`;

  let activeRelay = null;
  t.after(async () => {
    activeRelay?.kill();
    await sleep(30);
    for (const client of hubWss.clients) { try { client.terminate(); } catch { /* ignore */ } }
    for (const client of upstreamWss.clients) { try { client.terminate(); } catch { /* ignore */ } }
    hubWss.close();
    hubServer.closeAllConnections?.();
    await new Promise((r) => { hubServer.close(r); setTimeout(r, 500).unref?.(); });
    upstreamWss.close();
    upstream.closeAllConnections?.();
    await new Promise((r) => { upstream.close(r); setTimeout(r, 500).unref?.(); });
  });

  await assert.rejects(
    startRelayTunnel({ slug: generateRelaySlug(), key: 'wrong', port: localPort, controlUrl, log: silent }),
    /401/,
  );

  const slug = generateRelaySlug();
  const relay = await startRelayTunnel({ slug, key: 'test-key', port: localPort, controlUrl, log: silent });
  activeRelay = relay;
  assert.equal(relay.url, null);
  assert.ok(hubConn);

  const waitForControl = (pred, ms = 3000) => new Promise((resolve, reject) => {
    const existing = controls.find(pred);
    if (existing) { resolve(existing); return; }
    const timer = setTimeout(() => reject(new Error('control timeout')), ms);
    waitControl = { pred, resolve: (m) => { clearTimeout(timer); resolve(m); } };
  });

  // --- HTTP request, body upload, response body + headers ---
  const id = 10;
  const responsePromise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('response timeout')), 3000);
    responses.set(id, {
      chunks: [], done: false,
      finish: () => { clearTimeout(timer); resolve(responses.get(id)); },
    });
    const check = () => { const rec = responses.get(id); if (rec.done) { clearTimeout(timer); resolve(rec); } };
    const interval = setInterval(() => { if (responses.get(id)?.done) { clearInterval(interval); check(); } }, 5);
  });
  hubConn.send(JSON.stringify({ t: 'req', id, method: 'POST', path: '/echo?x=1', headers: [['host', 'dsh-x.malipetek.dev'], ['cookie', 'a=b'], ['connection', 'keep-alive'], ['x-test', '1']] }));
  hubConn.send(frame(2, id, undefined, Buffer.from('hello-')));
  hubConn.send(frame(2, id, undefined, Buffer.from('body')));
  hubConn.send(JSON.stringify({ t: 'req-end', id }));
  const resp = await responsePromise;
  assert.equal(resp.status, 200);
  assert.ok(resp.headers.some(([k, v]) => k.toLowerCase() === 'set-cookie' && v.includes('sid=1')));
  const body = Buffer.concat(resp.chunks).toString();
  assert.match(body, /^POST \/echo\?x=1 body=hello-body host=dsh-x\.malipetek\.dev cookie=a=b$/);
  const seen = seenUpstream.find((r) => r.url === '/echo?x=1');
  assert.equal(seen.headers.host, 'dsh-x.malipetek.dev');
  assert.equal(seen.headers.cookie, 'a=b');
  assert.equal(seen.headers['x-test'], '1');
  assert.notEqual(seen.headers.connection, 'keep-alive', 'incoming hop-by-hop connection header is not forwarded');

  // --- WebSocket upgrade, subprotocol, text + binary frames ---
  const wsId = 20;
  const wsData = [];
  let wsDataResolve = null;
  const ctrlWaiters = new Map();
  const waitConnectorControl = (pred, ms = 3000) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('wait control timeout')), ms);
    const existingIdx = controls.findIndex(pred);
    if (existingIdx >= 0) { clearTimeout(timer); resolve(controls[existingIdx]); return; }
    waitControl = { pred, resolve: (m) => { clearTimeout(timer); resolve(m); } };
  });
  watcher: for (const _ of [0]) { /* no-op label for clarity */ }
  const prevNotify = notifyControl;
  // Poll controls for ws-ok and ws-close events.
  hubConn.send(JSON.stringify({ t: 'ws-open', id: wsId, path: '/ws?x=1', headers: [['host', 'dsh-x.malipetek.dev'], ['origin', 'https://dsh-x.malipetek.dev'], ['cookie', 'sid=456'], ['sec-websocket-protocol', 'chat'], ['connection', 'Upgrade'], ['upgrade', 'websocket']] }));
  const ok = await waitConnectorControl((m) => m.t === 'ws-ok' && m.id === wsId);
  assert.equal(ok.protocol, 'chat');
  const up = seenUpstream.find((r) => r.upgrade);
  assert.equal(up.url, '/ws?x=1');
  assert.equal(up.headers.host, 'dsh-x.malipetek.dev');
  assert.equal(up.headers.cookie, 'sid=456');

  hubConn.on('message', (data, isBinary) => {
    if (isBinary && data[0] === 5 && data.readUInt32BE(1) === wsId) {
      wsData.push({ opcode: data[5], payload: Buffer.from(data.subarray(6)) });
      if (wsDataResolve && wsData.length >= 3) { const r = wsDataResolve; wsDataResolve = null; r(wsData); }
    }
  });
  hubConn.send(frame(4, wsId, 1, Buffer.from('client-text')));
  hubConn.send(frame(4, wsId, 2, Buffer.from([9, 8, 7])));
  hubConn.send(JSON.stringify({ t: 'ws-close', id: wsId, code: 1000, reason: 'bye' }));
  await sleep(150);
  const textMessages = wsData.filter((m) => m.opcode === 1).map((m) => m.payload.toString());
  assert.ok(textMessages.includes('client-text'), `browser text echoed, got ${JSON.stringify(textMessages)}`);
  assert.ok(wsData.some((m) => m.opcode === 2 && m.payload.equals(Buffer.from([9, 8, 7]))), 'binary frame echoed');
  const closed = await waitConnectorControl((m) => m.t === 'ws-close' && m.id === wsId);
  assert.equal(closed.code, 1000);
});
