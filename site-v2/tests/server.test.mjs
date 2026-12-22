import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import zlib from 'node:zlib';
import { createSiteServer } from '../src/http/server.mjs';

const PUBLIC_DIR = path.resolve(process.cwd(), 'public');

async function startTestServer() {
  const { server } = createSiteServer({ publicDir: PUBLIC_DIR });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    server,
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('GET /api/health/live and /api/health/ready return 200 JSON with template metadata', async () => {
  const app = await startTestServer();
  try {
    const liveRes = await fetch(`${app.baseUrl}/api/health/live`);
    assert.equal(liveRes.status, 200);
    const live = await liveRes.json();
    assert.equal(live.ok, true);
    assert.equal(live.service, 'docume-v2-site');

    const readyRes = await fetch(`${app.baseUrl}/api/health/ready`);
    assert.equal(readyRes.status, 200);
    const ready = await readyRes.json();
    assert.equal(ready.ok, true);
    assert.equal(ready.service, 'docume-v2-site');
    assert.equal(ready.templateBytes > 0, true);
  } finally {
    await app.close();
  }
});

test('GET / and /index.html serve HTML with security headers, ETag, and 304 support', async () => {
  const app = await startTestServer();
  try {
    const res = await fetch(`${app.baseUrl}/`, { headers: { 'Accept-Encoding': 'identity' } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'text/html; charset=utf-8');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('x-frame-options'), 'SAMEORIGIN');
    const etag = res.headers.get('etag');
    assert.ok(etag);
    const html = await res.text();
    assert.match(html, /<title>DOCU/);

    const idxRes = await fetch(`${app.baseUrl}/index.html`, { headers: { 'Accept-Encoding': 'identity' } });
    assert.equal(idxRes.status, 200);
    assert.equal(idxRes.headers.get('etag'), etag);

    const notModRes = await fetch(`${app.baseUrl}/`, {
      headers: { 'If-None-Match': etag },
    });
    assert.equal(notModRes.status, 304);
  } finally {
    await app.close();
  }
});

test('GET / returns gzip-encoded payload when client accepts gzip', async () => {
  const app = await startTestServer();
  try {
    const http = await import('node:http');
    const { statusCode, headers, body } = await new Promise((resolve, reject) => {
      const req = http.get(
        `${app.baseUrl}/`,
        { headers: { 'Accept-Encoding': 'gzip' } },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () =>
            resolve({ statusCode: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) })
          );
        }
      );
      req.on('error', reject);
    });
    assert.equal(statusCode, 200);
    assert.equal(headers['content-encoding'], 'gzip');
    const inflated = zlib.gunzipSync(body).toString('utf8');
    assert.match(inflated, /<title>DOCU/);
  } finally {
    await app.close();
  }
});

test('GET /unknown-route returns 404', async () => {
  const app = await startTestServer();
  try {
    const res = await fetch(`${app.baseUrl}/unknown-route`);
    assert.equal(res.status, 404);
  } finally {
    await app.close();
  }
});

test('GET / renders full-viewport hero CSS and updated final CTA copy', async () => {
  const app = await startTestServer();
  try {
    const res = await fetch(`${app.baseUrl}/`, { headers: { 'Accept-Encoding': 'identity' } });
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.ok(html.includes('min-height:calc(100svh - 84px)'), 'Expected desktop 100svh hero rule');
    assert.ok(html.includes('min-height:calc(100svh - 70px)'), 'Expected mobile 100svh hero rule');
    assert.ok(html.includes('justify-content:center'), 'Expected vertical flex centering on hero');
    assert.ok(html.includes('Переклад онлайн,<br>готовий до подачі'), 'Expected updated final CTA headline');
    assert.ok(html.includes('>Замовити переклад</button>'), 'Expected updated final CTA button');
    assert.ok(!html.includes('Поки ти живеш'), 'Old cliché CTA headline should be removed');
  } finally {
    await app.close();
  }
});
