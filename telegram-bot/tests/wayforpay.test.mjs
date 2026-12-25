import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  buildCallbackAck,
  extractOrderIdFromReference,
  renderWayForPayCheckoutPage,
  signPurchase,
  verifyCallbackSignature,
} from '../src/integrations/wayforpay.mjs';
import { MemoryOrderStore } from '../src/storage/memory-store.mjs';
import { OrderService } from '../src/domain/order-service.mjs';
import { ORDER_STATUS } from '../src/domain/order-states.mjs';
import { TopicBridge } from '../src/bot/topic-bridge.mjs';
import { SiteWebhookHandler } from '../src/http/site-webhook-handler.mjs';
import { createHttpServer } from '../src/http/server.mjs';
import { BotRouter } from '../src/bot/bot-router.mjs';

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

test('signPurchase matches official WayForPay documentation vector', () => {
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

test('verifyCallbackSignature, buildCallbackAck, and extractOrderIdFromReference work accurately', () => {
  const secret = 'wfp_test_secret_123';
  const payload = {
    merchantAccount: 'test_merchant_ua',
    orderReference: 'TG-7541__1798032717',
    amount: '600.00',
    currency: 'UAH',
    authCode: '541963',
    cardPan: '41****8217',
    transactionStatus: 'Approved',
    reasonCode: '1100',
  };
  payload.merchantSignature = signCallback(secret, payload);
  assert.equal(verifyCallbackSignature(secret, payload), true);
  assert.equal(verifyCallbackSignature(secret, { ...payload, amount: '1.00' }), false);
  assert.equal(verifyCallbackSignature(secret, { ...payload, merchantSignature: 'deadbeef' }), false);

  const ack = buildCallbackAck(secret, payload.orderReference, 1798032800);
  assert.equal(ack.orderReference, payload.orderReference);
  assert.equal(ack.status, 'accept');
  assert.equal(ack.time, 1798032800);
  const expectedAckSig = crypto
    .createHmac('md5', secret)
    .update(`${payload.orderReference};accept;1798032800`)
    .digest('hex');
  assert.equal(ack.signature, expectedAckSig);

  assert.equal(extractOrderIdFromReference('TG-7541__1798032717'), 'TG-7541');
  assert.equal(extractOrderIdFromReference('TG-7541'), 'TG-7541');
});

test('Bot HTTP /pay/:token and POST /api/v1/webhooks/wayforpay handle full real Purchase flow', async () => {
  const secret = 'wfp_unit_secret_xyz';
  const store = new MemoryOrderStore();
  const sentMessages = [];
  const zohoCalls = [];

  const telegram = {
    isConfigured: () => true,
    async sendMessage(chatId, text, opts = {}) {
      const msg = { message_id: sentMessages.length + 1, chatId, text, ...opts };
      sentMessages.push(msg);
      return msg;
    },
    async createForumTopic(chatId, name) {
      return { message_thread_id: 777, chatId, name };
    },
    async editForumTopic() {
      return true;
    },
  };

  const zoho = {
    async upsertOrder(order) {
      zohoCalls.push({ orderId: order.orderId, status: order.status, paymentId: order.paymentId });
      return { recordId: `z_${order.orderId}`, action: 'updated' };
    },
  };

  const config = {
    telegramBotToken: 'tg_tok',
    telegramBotUsername: 'docu_me_bot',
    managerGroupId: -1000000000001,
    siteBaseUrl: 'https://do-cu.me',
    webappBaseUrl: 'https://docu.mk-group.duckdns.org',
    siteWebhookSecret: 'hmac_site_secret',
    wayforpay: {
      merchantAccount: 'test_merchant_ua',
      secretKey: secret,
      domain: 'do-cu.me',
      enabled: true,
    },
  };

  const orderService = new OrderService({ store, config });
  const topicBridge = new TopicBridge({ telegram, orderService, config });
  const siteWebhookHandler = new SiteWebhookHandler({ orderService, topicBridge, telegram, zoho, config });

  await orderService.handleOrderCreated({
    event: 'order.created',
    event_id: 'evt_wfp_1',
    order_id: 'TG-9001',
    order_token: 'tok_wfp_9001_abcdef',
    status: 'awaiting_payment',
    customer: { email: 'buyer@example.com', consent_accepted: true },
    amount: 600,
    currency: 'UAH',
    items: [
      {
        title: 'Паспорт (книжечка)',
        document_type: 'passport',
        target_lang: 'Англійська',
        notarization: true,
        bureau_stamp: false,
        qty: 1,
        price: 600,
      },
    ],
  });
  await orderService.bindTelegramUser('TG-9001', { id: 5551, username: 'buyer', first_name: 'Олексій' });

  const server = createHttpServer({ config, store, siteWebhookHandler, botRouter: null });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Ready check exposes wayforpayConfigured: true
    const ready = await (await fetch(`${baseUrl}/api/health/ready`)).json();
    assert.equal(ready.wayforpayConfigured, true);

    // 2. GET /pay/:token serves auto-submit WayForPay Purchase form
    const payRes = await fetch(`${baseUrl}/pay/tok_wfp_9001_abcdef`, { redirect: 'manual' });
    assert.equal(payRes.status, 200);
    const payHtml = await payRes.text();
    assert.ok(payHtml.includes('action="https://secure.wayforpay.com/pay"'));
    assert.ok(payHtml.includes('name="merchantAccount" value="test_merchant_ua"'));
    assert.ok(payHtml.includes('name="merchantDomainName" value="do-cu.me"'));
    assert.ok(payHtml.includes('name="serviceUrl" value="https://docu.mk-group.duckdns.org/api/v1/webhooks/wayforpay"'));
    assert.ok(payHtml.includes('name="returnUrl" value="https://t.me/docu_me_bot?start=paid_tok_wfp_9001_abcdef"'));

    // 3. Forged callback returns 401
    const forgedRes = await fetch(`${baseUrl}/api/v1/webhooks/wayforpay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        merchantAccount: 'test_merchant_ua',
        orderReference: 'TG-9001__1798032717',
        amount: 600,
        currency: 'UAH',
        authCode: '111111',
        cardPan: '41****1111',
        transactionStatus: 'Approved',
        reasonCode: '1100',
        merchantSignature: 'bad_signature',
      }),
    });
    assert.equal(forgedRes.status, 401);

    // 4. Valid Approved callback marks order AWAITING_DOCS, syncs Zoho, sends Mini App button, returns signed accept
    const cbPayload = {
      merchantAccount: 'test_merchant_ua',
      orderReference: 'TG-9001__1798032717',
      amount: 600,
      currency: 'UAH',
      authCode: '654321',
      cardPan: '41****8217',
      transactionStatus: 'Approved',
      reasonCode: '1100',
      processingDate: 1798032799,
    };
    cbPayload.merchantSignature = signCallback(secret, cbPayload);

    const okRes = await fetch(`${baseUrl}/api/v1/webhooks/wayforpay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(cbPayload),
    });
    assert.equal(okRes.status, 200);
    const ack = await okRes.json();
    assert.equal(ack.status, 'accept');
    assert.equal(ack.orderReference, 'TG-9001__1798032717');
    assert.ok(ack.signature);

    const updated = await orderService.getOrderById('TG-9001');
    assert.equal(updated.status, ORDER_STATUS.AWAITING_DOCS);
    assert.equal(updated.paymentId, 'wfp_654321');
    assert.equal(zohoCalls.some((c) => c.orderId === 'TG-9001' && c.paymentId === 'wfp_654321'), true);

    const clientMsg = sentMessages.find((m) => m.chatId === 5551);
    assert.ok(clientMsg, 'Client must receive docs checklist after payment');
    const hasWebAppBtn = clientMsg.replyMarkup.inline_keyboard.flat().some((b) => Boolean(b.web_app?.url));
    assert.equal(hasWebAppBtn, true, 'Checklist after WayForPay payment must include Mini App button');

    // 5. Repeat GET /pay/:token redirects to bot (prevents double payment)
    const afterPayRes = await fetch(`${baseUrl}/pay/tok_wfp_9001_abcdef`, { redirect: 'manual' });
    assert.equal(afterPayRes.status, 302);
    assert.equal(
      afterPayRes.headers.get('location'),
      'https://t.me/docu_me_bot?start=paid_tok_wfp_9001_abcdef'
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('OrderWizard uses bot /pay/:token when WayForPay is enabled', async () => {
  const store = new MemoryOrderStore();
  const sentMessages = [];
  const telegram = {
    async sendMessage(chatId, text, opts = {}) {
      const msg = { message_id: sentMessages.length + 1, chat: { id: chatId }, text, ...opts };
      sentMessages.push(msg);
      return msg;
    },
    async editMessageText(chatId, messageId, text, opts = {}) {
      return { message_id: messageId, chat: { id: chatId }, text, ...opts };
    },
    async createForumTopic(chatId, name) {
      return { message_thread_id: 901, chatId, name };
    },
    async editForumTopic() {
      return true;
    },
    async answerCallbackQuery() {
      return true;
    },
  };
  const config = {
    managerGroupId: -1000000000001,
    siteBaseUrl: 'https://do-cu.me',
    webappBaseUrl: 'https://docu.mk-group.duckdns.org',
    enableTestPaymentButton: false,
    wayforpay: {
      merchantAccount: 'test_merchant_ua',
      secretKey: 'unit_secret',
      domain: 'do-cu.me',
      enabled: true,
    },
  };
  const orderService = new OrderService({ store, config });
  const topicBridge = new TopicBridge({ telegram, orderService, config });
  const router = new BotRouter({ telegram, orderService, topicBridge, zoho: null, config });
  const user = { id: 4444, username: 'wfp_user', first_name: 'Марія' };

  await router.handleUpdate({
    update_id: 1,
    message: { message_id: 1, from: user, chat: { id: 4444, type: 'private' }, text: '/new' },
  });
  const msg = sentMessages.at(-1);
  for (const data of ['wiz:lang:en', 'wiz:doc:passport', 'wiz:step_email']) {
    await router.handleUpdate({
      update_id: 2,
      callback_query: { id: data, from: user, message: { message_id: msg.message_id, chat: { id: 4444, type: 'private' } }, data },
    });
  }
  await router.handleUpdate({
    update_id: 3,
    message: { message_id: 2, from: user, chat: { id: 4444, type: 'private' }, text: 'maria@example.com' },
  });
  await router.handleUpdate({
    update_id: 4,
    callback_query: { id: 'ok', from: user, message: { message_id: sentMessages.at(-1).message_id, chat: { id: 4444, type: 'private' } }, data: 'wiz:confirm' },
  });

  const orders = await orderService.listUserOrders(4444);
  assert.equal(orders.length, 1);
  assert.match(orders[0].paymentUrl, /^https:\/\/docu\.mk-group\.duckdns\.org\/pay\//);
  assert.match(orders[0].orderUrl, /^https:\/\/do-cu\.me\/order\//);
});
