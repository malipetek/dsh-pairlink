// Remote DSH viewer: URL validation, cookie isolation and HTTP/WebSocket proxying.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createRemoteViewer, normalizeRemoteUrl, parseRemoteUrl, remapSetCookie, upstreamCookieHeader } from '../lib/remote.mjs';

test('remote URL normalization accepts http(s), optional scheme, strips query/hash', () => {
  assert.equal(normalizeRemoteUrl('https://pocket.example.com/'), 'https://pocket.example.com');
  assert.equal(normalizeRemoteUrl(' pocket.example.com/base/?token=secret#x '), 'https://pocket.example.com/base');
  assert.equal(normalizeRemoteUrl('http://192.168.1.50:3081'), 'http://192.168.1.50:3081');
  assert.equal(parseRemoteUrl('http://192.168.1.50:3081').origin, 'http://192.168.1.50:3081');
  assert.throws(() => normalizeRemoteUrl('ftp://example.com'), /http/);
  assert.throws(() => normalizeRemoteUrl('https://user:pass@example.com'), /username or password/);
  assert.throws(() => normalizeRemoteUrl('   '), /empty/);
});

test('remote cookie mapping prefixes local names and filters outgoing cookies', () => {
  const mapped = remapSetCookie('dsh_pocket_token=abc; Path=/; HttpOnly; SameSite=None; Secure; Domain=remote.test; Partitioned');
  assert.equal(mapped, 'dshp_remote__dsh_pocket_token=abc; Path=/; HttpOnly; SameSite=Lax');
  assert.equal(upstreamCookieHeader('dsh-auth-local=SECRET; dshp_remote__dsh_pocket_token=abc; other=1; dshp_remote__dsh-auth-x=y'),
    'dsh_pocket_token=abc; dsh-auth-x=y');
  assert.equal(upstreamCookieHeader('dsh-auth-local=SECRET'), '');
  assert.equal(upstreamCookieHeader(undefined), '');
});

test('remote settings persist URL and port under DSH_HOME', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dshp-remote-settings-'));
  const prev = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    const s = await import('../lib/settings.mjs');
    assert.equal(s.remoteUrl(), '');
    assert.equal(s.remotePort(), 3082);
    assert.equal(s.setRemoteUrl('pocket.example.com/?token=leak'), 'https://pocket.example.com');
    assert.equal(s.setRemotePort(3090), 3090);
    const raw = JSON.parse(readFileSync(s.settingsPath(), 'utf8'));
    assert.equal(raw.remoteUrl, 'https://pocket.example.com');
    assert.equal(raw.remotePort, 3090);
    assert.equal(JSON.stringify(raw).includes('leak'), false, 'query token must not be persisted');
    assert.equal(s.setRemoteUrl(''), '');
    assert.equal(s.remoteUrl(), '');
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prev;
    rmSync(home, { recursive: true, force: true });
  }
});

function request(url, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

async function startUpstream() {
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
      if (req.url === '/login') {
        res.writeHead(200, {
          'content-type': 'text/html',
          'set-cookie': ['dsh_pocket_token=abc123; Path=/; HttpOnly; SameSite=Lax; Secure; Domain=remote.test'],
        });
        res.end('<h1>remote login</h1>');
        return;
      }
      if (req.url === '/redirect') {
        res.writeHead(302, { location: `http://${req.headers.host}/hello` });
        res.end();
        return;
      }
      if (req.url === '/hello') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end(`cookie=${req.headers.cookie ?? ''}|host=${req.headers.host}|origin=${req.headers.origin ?? ''}`);
        return;
      }
      if (req.url === '/post') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end(`echo:${Buffer.concat(chunks).toString('utf8')}`);
        return;
      }
      res.writeHead(404); res.end('missing');
    });
  });
  server.on('upgrade', (req, socket) => {
    seen.push({ upgrade: true, url: req.url, headers: req.headers });
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: dummy\r\n\r\n');
    socket.pipe(socket);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, seen, url: `http://127.0.0.1:${server.address().port}` };
}

test('remote viewer proxies HTTP and WebSocket with rewritten origin and isolated cookies', async (t) => {
  const upstream = await startUpstream();
  const viewer = createRemoteViewer({ getUrl: () => upstream.url, getPort: () => 0, log: { info() {}, warn() {} } });
  t.after(async () => {
    await viewer.stop();
    upstream.server.closeAllConnections?.();
    await new Promise((resolve) => upstream.server.close(resolve));
  });

  const status = await viewer.start();
  assert.equal(status.running, true);
  assert.equal(status.error, null);
  assert.match(status.localUrl, /^http:\/\/127\.0\.0\.1:\d+\/$/);
  const local = status.localUrl.replace(/\/$/, '');
  const localOrigin = new URL(local).origin;

  const login = await request(`${local}/login`);
  assert.equal(login.status, 200);
  const setCookie = Array.isArray(login.headers['set-cookie']) ? login.headers['set-cookie'][0] : login.headers['set-cookie'];
  assert.equal(setCookie, 'dshp_remote__dsh_pocket_token=abc123; Path=/; HttpOnly; SameSite=Lax');

  const hello = await request(`${local}/hello`, {
    headers: {
      cookie: 'dsh-auth-local=TOP_SECRET; dshp_remote__dsh_pocket_token=abc123; other=1',
      origin: localOrigin,
      referer: `${localOrigin}/some/page?x=1`,
    },
  });
  assert.equal(hello.status, 200);
  assert.match(hello.body, /^cookie=dsh_pocket_token=abc123\|/);
  assert.match(hello.body, new RegExp(`\\|host=127\\.0\\.0\\.1:${new URL(upstream.url).port}\\|`));
  assert.match(hello.body, new RegExp(`\\|origin=${upstream.url.replace(/[.:/]/g, '\\$&')}$`));
  const seenHello = upstream.seen.find((r) => r.url === '/hello');
  assert.equal(seenHello.headers.cookie, 'dsh_pocket_token=abc123', 'local DSH cookies must never leak upstream');
  assert.equal(seenHello.headers.referer, `${upstream.url}/some/page?x=1`);

  const redirected = await request(`${local}/redirect`);
  assert.equal(redirected.status, 302);
  assert.equal(redirected.headers.location, `${localOrigin}/hello`);

  const posted = await request(`${local}/post`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'hello-body' });
  assert.equal(posted.body, 'echo:hello-body');

  const port = new URL(local).port;
  const wsReply = await new Promise((resolve, reject) => {
    const socket = net.connect(Number(port), '127.0.0.1', () => {
      socket.write(`GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nOrigin: ${localOrigin}\r\nCookie: dsh-auth-local=TOP_SECRET; dshp_remote__dsh_pocket_token=abc123\r\n\r\n`);
    });
    let data = '';
    const timer = setTimeout(() => { socket.destroy(); reject(new Error(`ws timeout: ${JSON.stringify(data)}`)); }, 4000);
    socket.on('data', (chunk) => {
      data += chunk.toString('latin1');
      if (data.includes('\r\n\r\n') && !data.includes('ping-raw')) {
        socket.write('ping-raw');
      }
      if (data.includes('ping-raw')) { clearTimeout(timer); socket.destroy(); resolve(data); }
    });
    socket.on('error', (err) => { clearTimeout(timer); reject(err); });
  });
  assert.match(wsReply, /^HTTP\/1\.1 101 Switching Protocols/);
  assert.match(wsReply, /ping-raw/);
  const seenUpgrade = upstream.seen.find((r) => r.upgrade);
  assert.equal(seenUpgrade.url, '/ws');
  assert.equal(seenUpgrade.headers.cookie, 'dsh_pocket_token=abc123');
  assert.equal(seenUpgrade.headers.origin, upstream.url);
  assert.equal(seenUpgrade.headers.host, `127.0.0.1:${new URL(upstream.url).port}`);

  await viewer.stop();
  assert.equal(viewer.status().running, false);
});

test('remote viewer reports an invalid configured URL without crashing', async () => {
  const viewer = createRemoteViewer({ getUrl: () => 'ftp://nope', getPort: () => 0, log: { info() {}, warn() {} } });
  const status = await viewer.start();
  assert.equal(status.running, false);
  assert.match(status.error, /http/);
  await viewer.stop();
});
