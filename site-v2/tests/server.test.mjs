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
    assert.ok(html.includes('#catalog .intro h1{font-size:clamp(48px,5.6vw,84px);line-height:1.08;font-weight:700;letter-spacing:-.02em}'), 'Expected H1 hierarchy & Cyrillic-safe tracking');
    assert.ok(html.includes('#catalog .intro h1 em{display:inline-block;margin-top:.08em;font-size:.74em;line-height:1.12;letter-spacing:-.01em}'), 'Expected H1 em subordinate to H1');
    assert.ok(html.includes('.new-section h2,#final-cta h2{font-size:clamp(34px,3.8vw,56px);line-height:1.12;font-weight:650;letter-spacing:-.02em}'), 'Expected H2 hierarchy & Cyrillic-safe tracking');
    assert.ok(html.includes('#how .journey-card h3{font-size:clamp(20px,1.8vw,26px);line-height:1.25;letter-spacing:-.015em}'), 'Expected H3 hierarchy & Cyrillic-safe tracking');
    assert.ok(html.includes('Переклад онлайн,<br>готовий до подачі'), 'Expected updated final CTA headline');
    assert.ok(html.includes('>Замовити переклад</button>'), 'Expected updated final CTA button');
    assert.ok(!html.includes('Поки ти живеш'), 'Old cliché CTA headline should be removed');
    assert.ok(html.includes('const rates=[400,400,400,400,400],fees=[200,100]'), 'Expected updated JS pricing rates');
    assert.ok(html.includes('<strong>+200 ₴</strong>'), 'Expected updated NZ fee label');
    assert.ok(html.includes('<strong>+100 ₴</strong>'), 'Expected updated PB fee label');
    assert.ok(!html.includes('<strong>+350 ₴</strong>'), 'Old NZ fee label should be removed');
    assert.ok(!html.includes('<strong>+70 ₴</strong>'), 'Old PB fee label should be removed');
  } finally {
    await app.close();
  }
});

test('GET /favicon.svg, /assets/logo-docu-me.svg and pages serve the blue SVG DOCU.ME logo', async () => {
  const app = await startTestServer();
  try {
    const favRes = await fetch(`${app.baseUrl}/favicon.svg`);
    assert.equal(favRes.status, 200);
    assert.equal(favRes.headers.get('content-type'), 'image/svg+xml; charset=utf-8');
    const favSvg = await favRes.text();
    assert.ok(favSvg.includes('#2445D6'));
    assert.ok(favSvg.includes('#111E5C'));
    assert.ok(favSvg.includes('M19 11.8Q'));

    const logoRes = await fetch(`${app.baseUrl}/assets/logo-docu-me.svg`);
    assert.equal(logoRes.status, 200);
    assert.equal(logoRes.headers.get('content-type'), 'image/svg+xml; charset=utf-8');
    const logoSvg = await logoRes.text();
    assert.ok(logoSvg.includes('#2445D6'));
    assert.ok(logoSvg.includes('#111E5C'));
    assert.ok(logoSvg.includes('DOCU'));
    assert.ok(logoSvg.includes('ME'));

    const indexHtml = await (await fetch(`${app.baseUrl}/`, { headers: { 'Accept-Encoding': 'identity' } })).text();
    assert.ok(indexHtml.includes('<link rel="icon" type="image/svg+xml" href="/favicon.svg">'));
    assert.ok(indexHtml.includes('#111E5C'));
    assert.ok(indexHtml.includes('M19 11.8Q'));
    assert.ok(indexHtml.includes('<span class="logo-word">DOCU<span class="logo-dot">.</span>ME</span>'));
    assert.ok(!indexHtml.includes('M2 2h15a17 17 0 0 1 0 34H2z'));

    const offerHtml = await (await fetch(`${app.baseUrl}/offer`)).text();
    assert.ok(offerHtml.includes('<link rel="icon" type="image/svg+xml" href="/favicon.svg">'));
    assert.ok(offerHtml.includes('M19 11.8Q'));
    assert.ok(offerHtml.includes('<span class="logo-word">DOCU<span class="logo-dot">.</span>ME</span>'));
  } finally {
    await app.close();
  }
});
