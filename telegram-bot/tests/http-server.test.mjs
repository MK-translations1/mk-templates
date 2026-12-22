import test from 'node:test';
import assert from 'node:assert/strict';
import { signWebhookPayload } from '../src/integrations/webhook-auth.mjs';
import { MemoryOrderStore } from '../src/storage/memory-store.mjs';
import { OrderService } from '../src/domain/order-service.mjs';
import { TopicBridge } from '../src/bot/topic-bridge.mjs';
import { SiteWebhookHandler } from '../src/http/site-webhook-handler.mjs';
import { createHttpServer } from '../src/http/server.mjs';
import { ORDER_STATUS } from '../src/domain/order-states.mjs';

test('HTTP server serves health check, enforces webhook auth, and handles stale paid orders', async () => {
  const store = new MemoryOrderStore();
  const createdTopics = [];
  const zohoUpserts = [];

  const telegram = {
    async sendMessage() { return { message_id: 1 }; },
    async createForumTopic(chatId, name) {
      const t = { message_thread_id: 500 + createdTopics.length, name, chatId };
      createdTopics.push(t);
      return t;
    },
    async editForumTopic() { return true; },
  };
  const zoho = {
    async upsertOrder(order) {
      zohoUpserts.push({ orderId: order.orderId, status: order.status });
      return { recordId: `z_${order.orderId}`, action: 'created', dryRun: true };
    },
  };

  const config = {
    port: 0,
    siteWebhookSecret: 'test_wh_secret',
    siteWebhookAllowBearer: false,
    siteWebhookMaxSkewSeconds: 300,
    telegramWebhookSecret: 'tg_sec',
    managerGroupId: -100111222,
    siteBaseUrl: 'https://do-cu.me',
  };

  const orderService = new OrderService({ store, config });
  const topicBridge = new TopicBridge({ telegram, orderService, config });
  const siteWebhookHandler = new SiteWebhookHandler({ orderService, topicBridge, telegram, zoho, config });
  const server = createHttpServer({ config, store, siteWebhookHandler, botRouter: null });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Health live
    const health = await fetch(`${baseUrl}/api/health/live`);
    assert.equal(health.status, 200);

    // 2. Reject unsigned webhook
    const createdBody = JSON.stringify({
      event: 'order.created',
      event_id: 'evt_http_1',
      order_id: 'DC-2001',
      order_token: 'tok_http_test_123456',
      status: 'awaiting_payment',
      customer: { email: 'http@example.com', consent_accepted: true },
      amount: 800,
      currency: 'UAH',
      items: [{ title: 'Переклад свідоцтва', notarization: false, bureau_stamp: false }],
    });
    const unauth = await fetch(`${baseUrl}/api/v1/webhooks/order-created`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: createdBody,
    });
    assert.equal(unauth.status, 401);

    // 3. Accept signed order-created + deduplicate replay
    const ts = Math.floor(Date.now() / 1000);
    const sig = signWebhookPayload(config.siteWebhookSecret, ts, createdBody);
    const ok1 = await fetch(`${baseUrl}/api/v1/webhooks/order-created`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-webhook-timestamp': String(ts),
        'x-webhook-signature': sig,
      },
      body: createdBody,
    });
    assert.equal(ok1.status, 200);
    assert.equal((await ok1.json()).duplicate, false);

    const ok2 = await fetch(`${baseUrl}/api/v1/webhooks/order-created`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-webhook-timestamp': String(ts),
        'x-webhook-signature': sig,
      },
      body: createdBody,
    });
    assert.equal(ok2.status, 200);
    assert.equal((await ok2.json()).duplicate, true);

    // 4. Paid webhook even before client opens bot -> creates manager topic and syncs Zoho!
    const paidBody = JSON.stringify({
      event: 'order.paid',
      event_id: 'evt_http_2',
      order_id: 'DC-2001',
      order_token: 'tok_http_test_123456',
      status: 'paid',
      amount: 800,
      currency: 'UAH',
      payment_id: 'wfp_2001',
    });
    const paidSig = signWebhookPayload(config.siteWebhookSecret, ts, paidBody);
    const paidRes = await fetch(`${baseUrl}/api/v1/webhooks/order-paid`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-webhook-timestamp': String(ts),
        'x-webhook-signature': paidSig,
      },
      body: paidBody,
    });
    assert.equal(paidRes.status, 200);
    const saved = await orderService.getOrderById('DC-2001');
    assert.equal(saved.status, ORDER_STATUS.PAID);
    assert.equal(createdTopics.length, 1);
    assert.equal(zohoUpserts.some((z) => z.orderId === 'DC-2001' && z.status === 'PAID'), true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
