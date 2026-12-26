import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import { MemorySiteOrderStore } from '../src/storage/order-store.mjs';
import { BotWebhookClient } from '../src/integrations/bot-webhook-client.mjs';
import { SiteOrderService } from '../src/domain/order-service.mjs';
import { createSiteServer } from '../src/http/server.mjs';
import { signPurchase } from '../src/integrations/wayforpay.mjs';

const PUBLIC_DIR = path.resolve(process.cwd(), 'public');
const WFP_SECRET = 'wfp_site_test_secret';

function signCallback(secret, payload) {
  const str = [
    payload.merchantAccount,
    payload.orderReference,
    payload.amount,
    payload.currency,
    payload.authCode,
    payload.cardPan,
    payload.transactionStatus,
    payload.reasonCode,
  ].join(';');
  return crypto.createHmac('md5', secret).update(str).digest('hex');
}

test('site-v2 signPurchase matches official WayForPay vector', () => {
  const sig = signPurchase('dhkq3vUi94{Z!5frxs(02ML', {
    merchantAccount: 'test_merchant',
    merchantDomainName: 'www.market.ua',
    orderReference: 'DH783023',
    orderDate: 1415379863,
    amount: '1547.36',
    currency: 'UAH',
    productName: ['Процесор Intel Core i5-4670 3.4GHz', "Пам'ять Kingston DDR3-1600 4096MB PC3-12800"],
    productCount: [1, 1],
    productPrice: ['1000', '547.36'],
  });
  assert.equal(sig, '4941ea0c7f5b4833c2bd06b1fefcdc0b');
});

test('site-v2 handles real WayForPay Purchase checkout, callback verification, idempotency, and double-pay redirect', async () => {
  const webhooks = [];
  const fakeFetch = async (url, options = {}) => {
    webhooks.push({ url: String(url), body: JSON.parse(String(options.body || '{}')) });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  const config = {
    siteBaseUrl: 'https://docu-v2.mk-group.duckdns.org',
    botApiBaseUrl: 'https://docu.mk-group.duckdns.org',
    botUsername: 'docu_me_bot',
    siteWebhookSecret: 'shared_hmac',
    siteApiKey: 'api_key_123',
    enableTestPayment: false,
    wayforpay: {
      merchantAccount: 'test_merchant_ua',
      secretKey: WFP_SECRET,
      domain: 'do-cu.me',
      enabled: true,
    },
  };
  const store = new MemorySiteOrderStore();
  const botClient = new BotWebhookClient({ botApiBaseUrl: config.botApiBaseUrl, secret: config.siteWebhookSecret }, { fetchImpl: fakeFetch });
  const orderService = new SiteOrderService({ store, botClient, config });
  const { server } = createSiteServer({ publicDir: PUBLIC_DIR, orderService, config });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const ready = await (await fetch(`${baseUrl}/api/health/ready`)).json();
    assert.equal(ready.wayforpayConfigured, true);

    const createRes = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'real@example.com',
        consentAccepted: true,
        targetLang: 'Англійська',
        items: [{ docIndex: 0, notarization: true, bureauStamp: false }],
      }),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.equal(created.paymentMode, 'wayforpay');
    const { order_id: orderId, order_token: token, amount } = created.order;
    assert.equal(amount, 600);

    // Checkout form redirects to real WayForPay
    const payRes = await fetch(`${baseUrl}/pay/${token}`, { redirect: 'manual' });
    assert.equal(payRes.status, 200);
    const payHtml = await payRes.text();
    assert.ok(payHtml.includes('action="https://secure.wayforpay.com/pay"'));
    assert.ok(payHtml.includes('name="merchantAccount" value="test_merchant_ua"'));
    assert.ok(payHtml.includes('name="serviceUrl" value="https://docu-v2.mk-group.duckdns.org/api/v1/webhooks/wayforpay"'));

    // Forged callback rejected
    const badCb = await fetch(`${baseUrl}/api/v1/webhooks/wayforpay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        merchantAccount: 'test_merchant_ua',
        orderReference: `${orderId}__1798032717`,
        amount: 600,
        currency: 'UAH',
        authCode: '000000',
        cardPan: '41****0000',
        transactionStatus: 'Approved',
        reasonCode: '1100',
        merchantSignature: 'invalid',
      }),
    });
    assert.equal(badCb.status, 401);

    // Signed callback with wrong amount or currency must be rejected (400)
    const underpaidCb = {
      merchantAccount: 'test_merchant_ua',
      orderReference: `${orderId}__1798032717`,
      amount: 1,
      currency: 'UAH',
      authCode: '123456',
      cardPan: '41****8217',
      transactionStatus: 'Approved',
      reasonCode: '1100',
    };
    underpaidCb.merchantSignature = signCallback(WFP_SECRET, underpaidCb);
    const badAmtRes = await fetch(`${baseUrl}/api/v1/webhooks/wayforpay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(underpaidCb),
    });
    assert.equal(badAmtRes.status, 400);
    assert.equal(webhooks.length, 1);

    // Valid callback marks paid and fires order-paid webhook once
    const cb = {
      merchantAccount: 'test_merchant_ua',
      orderReference: `${orderId}__1798032717`,
      amount: 600,
      currency: 'UAH',
      authCode: '777888',
      cardPan: '41****8217',
      transactionStatus: 'Approved',
      reasonCode: '1100',
      processingDate: 1798032799,
    };
    cb.merchantSignature = signCallback(WFP_SECRET, cb);

    const ok1 = await fetch(`${baseUrl}/api/v1/webhooks/wayforpay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(cb),
    });
    assert.equal(ok1.status, 200);
    const ack1 = await ok1.json();
    assert.equal(ack1.status, 'accept');
    assert.ok(ack1.signature);
    assert.equal(webhooks.length, 2);
    assert.ok(webhooks[1].url.endsWith('/api/v1/webhooks/order-paid'));
    assert.equal(webhooks[1].body.payment_id, 'wfp_777888');

    // Duplicate callback does not send duplicate webhook
    const ok2 = await fetch(`${baseUrl}/api/v1/webhooks/wayforpay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(cb),
    });
    assert.equal(ok2.status, 200);
    assert.equal(webhooks.length, 2);

    // Repeat GET /pay/:token redirects to bot
    const afterRes = await fetch(`${baseUrl}/pay/${token}`, { redirect: 'manual' });
    assert.equal(afterRes.status, 302);
    assert.equal(afterRes.headers.get('location'), created.links.paidBotUrl);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
