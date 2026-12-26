import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { MemoryOrderStore } from '../src/storage/memory-store.mjs';
import { OrderService } from '../src/domain/order-service.mjs';
import { ORDER_STATUS } from '../src/domain/order-states.mjs';
import { TopicBridge } from '../src/bot/topic-bridge.mjs';
import { BotRouter } from '../src/bot/bot-router.mjs';
import { managerConsultKeyboard, inProgressKeyboard } from '../src/bot/keyboards.mjs';
import { extractClientPhone } from '../src/integrations/atlas-bridge.mjs';
import { buildContactPayload } from '../src/integrations/zoho-mapper.mjs';
import { renderUploadPage } from '../src/webapp/upload-page.mjs';
import { SiteWebhookHandler } from '../src/http/site-webhook-handler.mjs';
import { createHttpServer } from '../src/http/server.mjs';

function makeFakeTelegram() {
  const sentMessages = [];
  const editedMessages = [];
  const copiedMessages = [];
  let nextId = 10;
  let nextTopic = 500;
  return {
    sentMessages,
    editedMessages,
    copiedMessages,
    isConfigured: () => true,
    async sendMessage(chatId, text, opts = {}) {
      const m = { message_id: ++nextId, chat: { id: chatId }, text, ...opts };
      sentMessages.push(m);
      return m;
    },
    async editMessageText(chatId, messageId, text, opts = {}) {
      const m = { message_id: messageId, chat: { id: chatId }, text, ...opts };
      editedMessages.push(m);
      return m;
    },
    async editMessageReplyMarkup() { return true; },
    async copyMessage(chatId, fromChatId, messageId, opts = {}) {
      const m = { message_id: ++nextId, chatId, fromChatId, messageId, ...opts };
      copiedMessages.push(m);
      return { message_id: m.message_id };
    },
    async createForumTopic(chatId, name) { return { message_thread_id: ++nextTopic, chatId, name }; },
    async editForumTopic() { return true; },
    async closeForumTopic() { return true; },
    async reopenForumTopic() { return true; },
    async answerCallbackQuery() { return true; },
    async downloadFile() { return { buffer: Buffer.from('pdf'), filePath: 'a.pdf', fileSize: 3 }; },
  };
}

function signWfp(secretKey, payload) {
  const parts = [
    payload.merchantAccount ?? '',
    payload.orderReference ?? '',
    payload.amount ?? '',
    payload.currency ?? '',
    payload.authCode ?? '',
    payload.cardPan ?? '',
    payload.transactionStatus ?? '',
    payload.reasonCode ?? '',
  ];
  return crypto.createHmac('md5', secretKey).update(parts.join(';'), 'utf8').digest('hex');
}

test('P1-14: abandoned /new draft clears on deep-links, double-click wiz:confirm creates 1 order, TG-* omits broken orderUrl button', async () => {
  const store = new MemoryOrderStore();
  const telegram = makeFakeTelegram();
  const config = { managerGroupId: -1001, siteBaseUrl: 'https://do-cu.me', webappBaseUrl: 'https://bot.example' };
  const orderService = new OrderService({ store, config });
  const topicBridge = new TopicBridge({ telegram, orderService, config });
  const router = new BotRouter({ telegram, orderService, topicBridge, zoho: null, config });
  const user = { id: 801, first_name: 'Ніна' };

  // Start /new and reach awaiting_email
  await router.handleUpdate({ callback_query: { id: 'c1', from: user, data: 'wiz:start', message: { message_id: 1, chat: { id: 801 } } } });
  await router.handleUpdate({ callback_query: { id: 'c2', from: user, data: 'wiz:lang:en', message: { message_id: 1, chat: { id: 801 } } } });
  await router.handleUpdate({ callback_query: { id: 'c3', from: user, data: 'wiz:doc:passport', message: { message_id: 1, chat: { id: 801 } } } });
  await router.handleUpdate({ callback_query: { id: 'c4', from: user, data: 'wiz:step_email', message: { message_id: 1, chat: { id: 801 } } } });
  assert.equal(router.clientHandlers.orderWizard.isAwaitingInput(801), true);

  // Deep-link /start direct clears abandoned draft
  await router.handleUpdate({ message: { message_id: 2, from: user, chat: { id: 801, type: 'private' }, text: '/start direct' } });
  assert.equal(router.clientHandlers.orderWizard.isAwaitingInput(801), false);

  // Double-click wiz:confirm creates only 1 TG-* order
  const user2 = { id: 802, first_name: 'Максим' };
  await router.handleUpdate({ callback_query: { id: 'd1', from: user2, data: 'wiz:start', message: { message_id: 2, chat: { id: 802 } } } });
  await router.handleUpdate({ callback_query: { id: 'd2', from: user2, data: 'wiz:lang:en', message: { message_id: 2, chat: { id: 802 } } } });
  await router.handleUpdate({ callback_query: { id: 'd3', from: user2, data: 'wiz:doc:passport', message: { message_id: 2, chat: { id: 802 } } } });
  await router.handleUpdate({ callback_query: { id: 'd4', from: user2, data: 'wiz:step_email', message: { message_id: 2, chat: { id: 802 } } } });
  await router.handleUpdate({ message: { message_id: 3, from: user2, chat: { id: 802, type: 'private' }, text: 'max@example.test' } });

  await Promise.all([
    router.handleUpdate({ callback_query: { id: 'cf1', from: user2, data: 'wiz:confirm', message: { message_id: 2, chat: { id: 802 } } } }),
    router.handleUpdate({ callback_query: { id: 'cf2', from: user2, data: 'wiz:confirm', message: { message_id: 2, chat: { id: 802 } } } }),
  ]);

  const user2Orders = await orderService.listUserOrders(802);
  assert.equal(user2Orders.length, 1);
  assert.equal(user2Orders[0].orderUrl, null);

  // Keyboards omit URL button when orderUrl is null
  const consultBtns = managerConsultKeyboard(user2Orders[0], 1).inline_keyboard.flat();
  const inProgBtns = inProgressKeyboard(user2Orders[0], 1).inline_keyboard.flat();
  assert.equal(consultBtns.some((b) => String(b.url || '').includes('/order/')), false);
  assert.equal(inProgBtns.some((b) => String(b.url || '').includes('/order/')), false);
});

test('P1-15: /help /orders /status handled locally, voice/video/sticker blocked in AWAITING_PAYMENT, album updates checklist counter to 2', async () => {
  const store = new MemoryOrderStore();
  const telegram = makeFakeTelegram();
  const config = { managerGroupId: -1001, siteBaseUrl: 'https://do-cu.me' };
  const orderService = new OrderService({ store, config });
  const topicBridge = new TopicBridge({ telegram, orderService, config });
  const router = new BotRouter({ telegram, orderService, topicBridge, zoho: null, config });

  const user = { id: 803, first_name: 'Віра' };
  await orderService.handleOrderCreated({
    event_id: 'e15',
    order_id: 'DC-1500',
    order_token: 'tok_1500_abcde',
    status: 'awaiting_payment',
    amount: 400,
    currency: 'UAH',
    customer: { email: 'vira@example.test' },
  });
  await orderService.bindTelegramUser('DC-1500', user);

  // Slash commands handled locally (never copied to manager topic)
  for (const cmd of ['/help', '/orders', '/status', '/unknowncmd']) {
    await router.handleUpdate({ message: { message_id: 1, from: user, chat: { id: 803, type: 'private' }, text: cmd } });
  }
  assert.equal(telegram.copiedMessages.length, 0);

  // Voice / video / sticker blocked with unpaid prompt in AWAITING_PAYMENT
  for (const media of [
    { voice: { file_id: 'v1', file_size: 100 } },
    { video: { file_id: 'vid1', file_size: 200 } },
    { sticker: { file_id: 'st1', file_size: 50 } },
  ]) {
    await router.handleUpdate({ message: { message_id: 2, from: user, chat: { id: 803, type: 'private' }, ...media } });
  }
  assert.equal(telegram.copiedMessages.length, 0);
  assert.match(telegram.sentMessages.at(-1).text, /не підтверджено/i);

  // Paid album updates checklist counter to 2 without spamming new messages
  await orderService.handleOrderPaid({ event_id: 'e15p', order_id: 'DC-1500', status: 'paid' });
  await router.handleUpdate({ message: { message_id: 3, from: user, chat: { id: 803, type: 'private' }, text: '/start paid_tok_1500_abcde' } });
  const msgsBefore = telegram.sentMessages.filter((m) => m.chat.id === 803).length;
  const editsBefore = telegram.editedMessages.filter((m) => m.chat.id === 803).length;

  await router.handleUpdate({
    message: { message_id: 10, from: user, chat: { id: 803, type: 'private' }, media_group_id: 'mg_15', photo: [{ file_id: 'p1', file_unique_id: 'u1', file_size: 100 }] },
  });
  await router.handleUpdate({
    message: { message_id: 11, from: user, chat: { id: 803, type: 'private' }, media_group_id: 'mg_15', photo: [{ file_id: 'p2', file_unique_id: 'u2', file_size: 100 }] },
  });

  const msgsAfter = telegram.sentMessages.filter((m) => m.chat.id === 803).length;
  const newEdits = telegram.editedMessages.filter((m) => m.chat.id === 803).slice(editsBefore);
  assert.equal(msgsAfter, msgsBefore);
  assert.ok(newEdits.length >= 1);
  assert.match(newEdits.at(-1).text, /Усього завантажено:\s*<b>2<\/b>/);
});

test('P1-16: customer.phone preserved, chat delivery rejects question text, Mini App escapes HTML / prefills / handles empty items', async () => {
  const store = new MemoryOrderStore();
  const telegram = makeFakeTelegram();
  const config = { managerGroupId: -1001, siteBaseUrl: 'https://do-cu.me' };
  const orderService = new OrderService({ store, config });
  const topicBridge = new TopicBridge({ telegram, orderService, config });
  const router = new BotRouter({ telegram, orderService, topicBridge, zoho: null, config });

  const { order } = await orderService.handleOrderCreated({
    event_id: 'e16',
    order_id: 'DC-1600',
    order_token: 'tok_1600_abcde',
    status: 'paid',
    amount: 600,
    currency: 'UAH',
    customer: { email: 'ph@example.test', phone: '+380501234567' },
    items: [{ title: 'Паспорт', notarization: true, price: 600 }],
  });
  assert.equal(order.customer.phone, '+380501234567');
  assert.equal(extractClientPhone(order), '+380501234567');
  assert.equal(buildContactPayload(order).Phone, '+380501234567');

  const user = { id: 804, first_name: 'Юра' };
  await orderService.bindTelegramUser('DC-1600', user);
  await orderService.setPendingInput('DC-1600', 'delivery');

  await router.handleUpdate({ message: { message_id: 2, from: user, chat: { id: 804, type: 'private' }, text: 'А коли?' } });
  const stillPending = await orderService.getOrderById('DC-1600');
  assert.equal(stillPending.delivery, null);
  assert.equal(stillPending.pendingInput, 'delivery');

  // Mini App HTML checks
  const html = renderUploadPage();
  assert.ok(html.includes('didPrefill'), 'Mini App should prefill translatorComment/delivery once');
  assert.ok(html.includes('Документ на переклад'), 'Mini App should render fallback slot when items empty');
  assert.equal(html.includes("'<div class=\"alert ' + type + '\">' + msg"), false, 'Alert must not inject raw HTML msg');
  assert.equal(html.includes("+ item.title +"), false, 'item.title must be escaped or rendered safely');
});

test('P1-17: FSM guards on cancel/update, /start paid_ on cancelled, GET /pay/:token 410, WayForPay Refunded/Declined/duplicate Approved', async () => {
  const store = new MemoryOrderStore();
  const telegram = makeFakeTelegram();
  const config = {
    port: 0,
    siteWebhookSecret: 'wh_sec',
    telegramBotUsername: 'docu_me_bot',
    managerGroupId: -1001,
    wayforpay: { enabled: true, merchantAccount: 'm_p17', secretKey: 'wfp_sec_p17', domain: 'do-cu.me' },
  };
  const orderService = new OrderService({ store, config });
  const topicBridge = new TopicBridge({ telegram, orderService, config });
  const siteWebhookHandler = new SiteWebhookHandler({ orderService, topicBridge, telegram, zoho: null, config });
  const server = createHttpServer({ config, store, siteWebhookHandler, botRouter: null });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // COMPLETED cannot be downgraded to CANCELLED, but can become REFUNDED
    await orderService.handleOrderCreated({
      event_id: 'e17a',
      order_id: 'DC-1701',
      order_token: 'tok_1701_abcde',
      status: 'paid',
      amount: 400,
      currency: 'UAH',
    });
    await orderService.transitionStatus('DC-1701', ORDER_STATUS.COMPLETED);
    const ignoredCancel = await orderService.handleOrderCancelled({ event_id: 'e17c', order_id: 'DC-1701', status: 'cancelled' });
    assert.equal(ignoredCancel.ignored, true);
    assert.equal((await orderService.getOrderById('DC-1701')).status, ORDER_STATUS.COMPLETED);

    // handleOrderUpdated ignored on paid/completed order
    const ignoredUpd = await orderService.handleOrderUpdated({ event_id: 'e17u', order_id: 'DC-1701', amount: 1 });
    assert.equal(ignoredUpd.ignored, true);
    assert.equal((await orderService.getOrderById('DC-1701')).amount, 400);

    // Cancelled order returns 410 on /pay/:token and cancelled on resolveOrderForPaidEntry
    await orderService.handleOrderCreated({
      event_id: 'e17b',
      order_id: 'DC-1702',
      order_token: 'tok_1702_abcde',
      status: 'awaiting_payment',
      amount: 500,
      currency: 'UAH',
    });
    await orderService.handleOrderCancelled({ event_id: 'e17bc', order_id: 'DC-1702', status: 'cancelled' });
    const pay410 = await fetch(`${baseUrl}/pay/tok_1702_abcde`);
    assert.equal(pay410.status, 410);
    const resPaidEntry = await orderService.resolveOrderForPaidEntry('tok_1702_abcde');
    assert.equal(resPaidEntry.status, 'cancelled');
    assert.equal(resPaidEntry.allowed, false);

    // WayForPay Declined keeps AWAITING_PAYMENT
    await orderService.handleOrderCreated({
      event_id: 'e17w',
      order_id: 'DC-1703',
      order_token: 'tok_1703_abcde',
      status: 'awaiting_payment',
      amount: 500,
      currency: 'UAH',
    });
    const declined = {
      merchantAccount: 'm_p17',
      orderReference: 'DC-1703__100',
      amount: '500.00',
      currency: 'UAH',
      authCode: '',
      cardPan: '44****1111',
      transactionStatus: 'Declined',
      reasonCode: 1105,
    };
    declined.merchantSignature = signWfp('wfp_sec_p17', declined);
    const dRes = await fetch(`${baseUrl}/api/v1/webhooks/wayforpay`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(declined),
    });
    assert.equal(dRes.status, 200);
    assert.equal((await orderService.getOrderById('DC-1703')).status, ORDER_STATUS.AWAITING_PAYMENT);

    // Approved #1 -> PAID; Approved #2 with different authCode -> manager topic alert
    const ok1 = { ...declined, orderReference: 'DC-1703__101', authCode: '111', transactionStatus: 'Approved', reasonCode: 1100 };
    ok1.merchantSignature = signWfp('wfp_sec_p17', ok1);
    await fetch(`${baseUrl}/api/v1/webhooks/wayforpay`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(ok1) });
    assert.equal((await orderService.getOrderById('DC-1703')).status, ORDER_STATUS.PAID);

    const msgsBefore = telegram.sentMessages.length;
    const ok2 = { ...declined, orderReference: 'DC-1703__102', authCode: '222', transactionStatus: 'Approved', reasonCode: 1100 };
    ok2.merchantSignature = signWfp('wfp_sec_p17', ok2);
    await fetch(`${baseUrl}/api/v1/webhooks/wayforpay`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(ok2) });
    assert.ok(telegram.sentMessages.slice(msgsBefore).some((m) => /повторн.*оплат/i.test(m.text || '')));

    // Refunded -> REFUNDED
    const ref = { ...declined, orderReference: 'DC-1703__103', authCode: '111', transactionStatus: 'Refunded', reasonCode: 1100 };
    ref.merchantSignature = signWfp('wfp_sec_p17', ref);
    await fetch(`${baseUrl}/api/v1/webhooks/wayforpay`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(ref) });
    assert.equal((await orderService.getOrderById('DC-1703')).status, ORDER_STATUS.REFUNDED);
  } finally {
    await new Promise((r) => server.close(r));
  }
});
