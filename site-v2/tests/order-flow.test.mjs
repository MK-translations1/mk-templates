import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { FileSiteOrderStore, MemorySiteOrderStore } from '../src/storage/order-store.mjs';
import { BotWebhookClient } from '../src/integrations/bot-webhook-client.mjs';
import { SiteOrderService } from '../src/domain/order-service.mjs';
import { createSiteServer } from '../src/http/server.mjs';

const PUBLIC_DIR = path.resolve(process.cwd(), 'public');
const WEBHOOK_SECRET = 'test_shared_hmac_secret_12345';
const API_KEY = 'test_site_api_key_67890';

function verifyHmac(secret, headers, rawBody) {
  const ts = headers['x-webhook-timestamp'];
  const sig = headers['x-webhook-signature'];
  const expected = crypto.createHmac('sha256', secret).update(`${ts}.${rawBody}`).digest('hex');
  return sig === expected;
}

async function createTestApp(overrides = {}) {
  const webhooks = [];
  const fakeFetch = async (url, options = {}) => {
    const rawBody = String(options.body || '');
    const headers = Object.fromEntries(
      Object.entries(options.headers || {}).map(([k, v]) => [k.toLowerCase(), v])
    );
    webhooks.push({
      url: String(url),
      method: options.method || 'GET',
      headers,
      rawBody,
      body: rawBody ? JSON.parse(rawBody) : null,
      validHmac: verifyHmac(WEBHOOK_SECRET, headers, rawBody),
    });
    return new Response(JSON.stringify({ ok: true, duplicate: false }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  const config = {
    port: 0,
    publicDir: PUBLIC_DIR,
    siteBaseUrl: 'https://docu-v2.mk-group.duckdns.org',
    botApiBaseUrl: 'https://docu.mk-group.duckdns.org',
    botUsername: 'docu_me_bot',
    siteWebhookSecret: WEBHOOK_SECRET,
    siteApiKey: API_KEY,
    enableTestPayment: true,
    supportEmail: 'support@do-cu.me',
    ...overrides,
  };

  const store = new MemorySiteOrderStore();
  const botClient = new BotWebhookClient(
    { botApiBaseUrl: config.botApiBaseUrl, secret: config.siteWebhookSecret },
    { fetchImpl: fakeFetch }
  );
  const orderService = new SiteOrderService({ store, botClient, config });
  const { server } = createSiteServer({ publicDir: PUBLIC_DIR, orderService, config });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    webhooks,
    store,
    orderService,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('POST /api/orders creates DC- order with crypto token, server-side sum, and sends HMAC order-created webhook', async () => {
  const app = await createTestApp();
  try {
    const res = await fetch(`${app.baseUrl}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'client@example.com',
        consentAccepted: true,
        targetLang: 'Німецька',
        items: [
          { docIndex: 0, notarization: true, bureauStamp: false }, // 400 + 200 = 600
          { docIndex: 1, notarization: false, bureauStamp: true }, // 400 + 100 = 500
        ],
      }),
    });
    assert.equal(res.status, 201);
    const data = await res.json();
    assert.equal(data.ok, true);
    assert.match(data.order.order_id, /^DC-\d{5}$/);
    assert.match(data.order.order_token, /^[A-Za-z0-9_-]{16,32}$/);
    assert.equal(data.order.amount, 1100);
    assert.equal(data.order.status, 'awaiting_payment');
    assert.equal(data.order.zoho_record_id, null);
    assert.equal(data.botSynced, true);
    assert.match(data.links.managerBotUrl, /^https:\/\/t\.me\/docu_me_bot\?start=mgr_/);
    assert.match(data.links.paidBotUrl, /^https:\/\/t\.me\/docu_me_bot\?start=paid_/);

    assert.equal(app.webhooks.length, 1);
    assert.equal(app.webhooks[0].url, 'https://docu.mk-group.duckdns.org/api/v1/webhooks/order-created');
    assert.equal(app.webhooks[0].validHmac, true);
    assert.equal(app.webhooks[0].body.order_id, data.order.order_id);
    assert.equal(app.webhooks[0].body.items.length, 2);
  } finally {
    await app.close();
  }
});

test('POST /api/orders/:token/test-pay confirms payment, sends order-paid webhook, and is idempotent', async () => {
  const app = await createTestApp();
  try {
    const createRes = await fetch(`${app.baseUrl}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'pay@example.com',
        consentAccepted: true,
        targetLang: 'Англійська',
        items: [{ docIndex: 0, notarization: false, bureauStamp: false }],
      }),
    });
    const { order } = await createRes.json();
    const token = order.order_token;

    // Before payment: /pay/<token> serves HTML test payment page
    const payPageRes = await fetch(`${app.baseUrl}/pay/${token}`, { redirect: 'manual' });
    assert.equal(payPageRes.status, 200);
    assert.match(await payPageRes.text(), /WayForPay/);

    // First test payment
    const payRes1 = await fetch(`${app.baseUrl}/api/orders/${token}/test-pay`, { method: 'POST' });
    assert.equal(payRes1.status, 200);
    const paid1 = await payRes1.json();
    assert.equal(paid1.order.status, 'paid');
    assert.equal(paid1.alreadyPaid, false);
    assert.equal(paid1.botSynced, true);
    assert.equal(app.webhooks.length, 2);
    assert.equal(app.webhooks[1].url, 'https://docu.mk-group.duckdns.org/api/v1/webhooks/order-paid');
    assert.equal(app.webhooks[1].validHmac, true);

    // Second test payment is idempotent and does NOT fire duplicate webhook
    const payRes2 = await fetch(`${app.baseUrl}/api/orders/${token}/test-pay`, { method: 'POST' });
    assert.equal(payRes2.status, 200);
    const paid2 = await payRes2.json();
    assert.equal(paid2.alreadyPaid, true);
    assert.equal(app.webhooks.length, 2);

    // After payment: /pay/<token> redirects 302 straight to Telegram bot paid_<token>
    const payRedirectRes = await fetch(`${app.baseUrl}/pay/${token}`, { redirect: 'manual' });
    assert.equal(payRedirectRes.status, 302);
    assert.equal(payRedirectRes.headers.get('location'), `https://t.me/docu_me_bot?start=paid_${token}`);

    // /order/<token> renders paid status and bot upload link
    const orderPageRes = await fetch(`${app.baseUrl}/order/${token}`);
    assert.equal(orderPageRes.status, 200);
    const orderHtml = await orderPageRes.text();
    assert.match(orderHtml, /Оплачено/);
    assert.match(orderHtml, new RegExp(`start=paid_${token}`));
  } finally {
    await app.close();
  }
});

test('GET /api/v1/orders/:token enforces Bearer SITE_API_KEY and returns 404 for missing token', async () => {
  const app = await createTestApp();
  try {
    const createRes = await fetch(`${app.baseUrl}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'api@example.com',
        consentAccepted: true,
        targetLang: 'Польська',
        items: [{ docIndex: 2, notarization: true, bureauStamp: false }],
      }),
    });
    const { order } = await createRes.json();

    const noAuth = await fetch(`${app.baseUrl}/api/v1/orders/${order.order_token}`);
    assert.equal(noAuth.status, 401);

    const badAuth = await fetch(`${app.baseUrl}/api/v1/orders/${order.order_token}`, {
      headers: { Authorization: 'Bearer wrong_key' },
    });
    assert.equal(badAuth.status, 401);

    const okRes = await fetch(`${app.baseUrl}/api/v1/orders/${order.order_token}`, {
      headers: { Authorization: `Bearer ${API_KEY}` },
    });
    assert.equal(okRes.status, 200);
    const found = await okRes.json();
    assert.equal(found.order_id, order.order_id);
    assert.equal(found.amount, 600);

    const missing = await fetch(`${app.baseUrl}/api/v1/orders/nonexistent_token_123`, {
      headers: { Authorization: `Bearer ${API_KEY}` },
    });
    assert.equal(missing.status, 404);
  } finally {
    await app.close();
  }
});

test('POST /api/orders/:token/test-pay returns 403 when enableTestPayment is false', async () => {
  const app = await createTestApp({ enableTestPayment: false });
  try {
    const createRes = await fetch(`${app.baseUrl}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'prod@example.com',
        consentAccepted: true,
        targetLang: 'Англійська',
        items: [{ docIndex: 0, notarization: false, bureauStamp: false }],
      }),
    });
    const { order } = await createRes.json();
    const res = await fetch(`${app.baseUrl}/api/orders/${order.order_token}/test-pay`, { method: 'POST' });
    assert.equal(res.status, 403);
  } finally {
    await app.close();
  }
});

test('FileSiteOrderStore recovers write queue after a transient write failure', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'site-v2-m1-'));
  try {
    const blocker = path.join(tmpDir, 'blocker');
    await fs.writeFile(blocker, 'x', 'utf8');
    const store = new FileSiteOrderStore(path.join(blocker, 'orders.json'));
    await assert.rejects(() => store.save({ orderId: 'DC-1', orderToken: 'tok_1' }));
    store.filePath = path.join(tmpDir, 'orders.json');
    await store.save({ orderId: 'DC-2', orderToken: 'tok_2' });
    const parsed = JSON.parse(await fs.readFile(store.filePath, 'utf8'));
    assert.equal(parsed.orders.length, 2);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
