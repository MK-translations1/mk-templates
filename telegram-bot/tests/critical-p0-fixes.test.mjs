import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { MemoryOrderStore } from '../src/storage/memory-store.mjs';
import { MemoryUploadStore } from '../src/storage/upload-store.mjs';
import { OrderService } from '../src/domain/order-service.mjs';
import { ORDER_STATUS } from '../src/domain/order-states.mjs';
import { SubmissionService } from '../src/domain/submission-service.mjs';
import { TopicBridge } from '../src/bot/topic-bridge.mjs';
import { BotRouter } from '../src/bot/bot-router.mjs';
import { ManagerHandlers } from '../src/bot/manager-handlers.mjs';
import { SiteWebhookHandler } from '../src/http/site-webhook-handler.mjs';
import { AtlasApiHandler } from '../src/http/atlas-api-handler.mjs';
import { WebAppHandler } from '../src/webapp/webapp-handler.mjs';
import { signTelegramInitData } from '../src/webapp/init-data-auth.mjs';
import { createHttpServer } from '../src/http/server.mjs';
import { StaleOrderMonitor } from '../src/jobs/stale-order-monitor.mjs';
import { Readable } from 'node:stream';

function signWfpCallback(secret, payload) {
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

function makeReq(method, url, headers = {}, bodyObj = null) {
  const payload = bodyObj === null ? '' : JSON.stringify(bodyObj);
  const stream = Readable.from(payload ? [Buffer.from(payload)] : []);
  stream.method = method;
  stream.url = url;
  stream.headers = headers;
  return stream;
}

function createFakeTelegram(overrides = {}) {
  const sentMessages = [];
  const copiedMessages = [];
  const editedMessages = [];
  const sentDocumentBuffers = [];
  const createdTopics = [];
  const editedTopics = [];
  const closedTopics = [];
  const callbackAnswers = [];
  let nextTopicId = 7000;
  let nextMsgId = 100;

  return {
    sentMessages,
    copiedMessages,
    editedMessages,
    sentDocumentBuffers,
    createdTopics,
    editedTopics,
    closedTopics,
    callbackAnswers,
    async sendMessage(chatId, text, opts = {}) {
      const m = { message_id: ++nextMsgId, chat: { id: chatId }, text, ...opts };
      sentMessages.push(m);
      return m;
    },
    async editMessageText(chatId, messageId, text, opts = {}) {
      editedMessages.push({ message_id: messageId, chat: { id: chatId }, text, ...opts });
      return { message_id: messageId };
    },
    async editMessageReplyMarkup(chatId, messageId, replyMarkup) {
      editedMessages.push({ message_id: messageId, chat: { id: chatId }, replyMarkup });
      return true;
    },
    async copyMessage(chatId, fromChatId, messageId, opts = {}) {
      copiedMessages.push({ chatId, fromChatId, messageId, ...opts });
      return { message_id: ++nextMsgId };
    },
    async sendDocumentBuffer(chatId, buffer, filename, mimeType, opts = {}) {
      sentDocumentBuffers.push({ chatId, size: buffer.byteLength, filename, mimeType, ...opts });
      return { message_id: ++nextMsgId, document: { file_id: `fid_${filename}`, file_unique_id: `uid_${filename}` } };
    },
    async createForumTopic(chatId, name) {
      const topic = { message_thread_id: ++nextTopicId, name, chatId };
      createdTopics.push(topic);
      return topic;
    },
    async editForumTopic(chatId, threadId, name) {
      editedTopics.push({ chatId, threadId, name });
      return true;
    },
    async closeForumTopic(chatId, threadId) {
      closedTopics.push({ chatId, threadId });
      return true;
    },
    async answerCallbackQuery(id, text = '') {
      callbackAnswers.push({ id, text });
      return true;
    },
    async downloadFile(fileId) {
      return { buffer: Buffer.from(`bytes:${fileId}`), filePath: `docs/${fileId}.pdf`, fileSize: 12 };
    },
    ...overrides,
  };
}

function sampleOrder(overrides = {}) {
  return {
    event: 'order.created',
    event_id: `evt_c_${Math.random().toString(36).slice(2, 8)}`,
    order_id: 'DC-9001',
    order_token: 'tok_p0_9001_abcdef',
    status: 'awaiting_payment',
    customer: { email: 'client@example.com', consent_accepted: true },
    amount: 400,
    currency: 'UAH',
    items: [{ title: 'Паспорт (книжечка)', document_type: 'passport', target_lang: 'Англійська', notarization: false, bureau_stamp: false, qty: 1, price: 400 }],
    ...overrides,
  };
}

// P0-1: event_id deferred until side effects succeed + Zoho/Telegram errors isolated
test('P0-1: SiteWebhookHandler isolates Zoho/Telegram errors and defers markEventProcessed until topic/effects finish', async () => {
  const store = new MemoryOrderStore();
  const telegram = createFakeTelegram({
    async sendMessage(chatId, text, opts = {}) {
      if (chatId === 555) {
        throw new Error('403 Forbidden: bot was blocked by the user');
      }
      const m = { message_id: Math.floor(Math.random() * 10000), chat: { id: chatId }, text, ...opts };
      telegram.sentMessages.push(m);
      return m;
    },
  });
  const config = { managerGroupId: -100111222, siteBaseUrl: 'https://do-cu.me' };
  const orderService = new OrderService({ store, config });

  // Zoho always throws
  const brokenZoho = {
    async upsertOrder() {
      throw new Error('Zoho temporary outage');
    },
  };

  // TopicBridge fails on first attempt, succeeds on retry
  let topicAttempts = 0;
  const flakyTopicBridge = {
    async ensureOrderTopic(order) {
      topicAttempts += 1;
      if (topicAttempts === 1) throw new Error('Telegram timeout');
      const topicId = 7123;
      await orderService.setTopicId(order.orderId, topicId);
      return topicId;
    },
    async updateTopicStatus(order, note) {
      if (!order.topicId) return;
      telegram.sentMessages.push({ chat: { id: -100111222 }, messageThreadId: order.topicId, text: note || 'update' });
    },
    async closeTopic() {},
  };

  const handler = new SiteWebhookHandler({
    orderService,
    topicBridge: flakyTopicBridge,
    telegram,
    zoho: brokenZoho,
    config,
  });

  await orderService.handleOrderCreated(sampleOrder({ order_id: 'DC-P01', order_token: 'tok_p01_abcdef12' }));
  await orderService.bindTelegramUser('DC-P01', { id: 555, firstName: 'Тест' });

  const paidPayload = {
    event: 'order.paid',
    event_id: 'evt_paid_p01',
    order_id: 'DC-P01',
    order_token: 'tok_p01_abcdef12',
    status: 'paid',
    payment_id: 'wfp_p01',
    amount: 400,
    currency: 'UAH',
  };

  // First call fails during topic creation -> event_id MUST NOT be marked processed
  await assert.rejects(() => handler.handleEvent('order-paid', paidPayload), /Telegram timeout/);
  assert.equal(await store.hasProcessedEvent('evt_paid_p01'), false);

  // Retry succeeds even though Zoho throws AND client blocked the bot (403)
  const retryRes = await handler.handleEvent('order-paid', paidPayload);
  assert.equal(retryRes.ok, true);
  assert.equal(retryRes.duplicate, false);
  assert.equal(await store.hasProcessedEvent('evt_paid_p01'), true);
  assert.equal(telegram.sentMessages.some((m) => m.messageThreadId === 7123), true);
});

// P0-2: StaleOrderMonitor delivers alert into newly created topic AND checks AWAITING_DOCS with 0 docs
test('P0-2: StaleOrderMonitor alerts newly created topic and includes AWAITING_DOCS orders with 0 files', async () => {
  const store = new MemoryOrderStore();
  const telegram = createFakeTelegram();
  const config = { managerGroupId: -100111222, stalePaidMinutes: 30 };
  const orderService = new OrderService({ store, config });
  const topicBridge = new TopicBridge({ telegram, orderService, config });

  const oldPaidAt = new Date(Date.now() - 45 * 60 * 1000).toISOString();

  // Order 1: PAID, no topic yet
  await orderService.handleOrderCreated(
    sampleOrder({ order_id: 'DC-STALE1', order_token: 'tok_stale1_abcdef', status: 'paid', paid_at: oldPaidAt })
  );
  // Order 2: AWAITING_DOCS, 0 docs, no topic yet
  await orderService.handleOrderCreated(
    sampleOrder({ order_id: 'DC-STALE2', order_token: 'tok_stale2_abcdef', status: 'paid', paid_at: oldPaidAt })
  );
  await orderService.transitionStatus('DC-STALE2', ORDER_STATUS.AWAITING_DOCS);
  // Order 3: AWAITING_DOCS, already has 1 doc -> must NOT trigger stale alert
  await orderService.handleOrderCreated(
    sampleOrder({ order_id: 'DC-STALE3', order_token: 'tok_stale3_abcdef', status: 'paid', paid_at: oldPaidAt })
  );
  await orderService.transitionStatus('DC-STALE3', ORDER_STATUS.AWAITING_DOCS);
  await orderService.addDocument('DC-STALE3', { fileId: 'f1', fileUniqueId: 'u1', fileName: 'p.jpg' });

  const monitor = new StaleOrderMonitor({ store, orderService, topicBridge, telegram, config });
  const count = await monitor.checkOnce();
  assert.equal(count, 2);

  const staleAlerts = telegram.sentMessages.filter((m) => /оплачено понад 30 хв тому/i.test(m.text));
  assert.equal(staleAlerts.length, 2);
  assert.ok(staleAlerts[0].messageThreadId > 0);
  assert.ok(staleAlerts[1].messageThreadId > 0);
});

// P0-3: /deliver validates status BEFORE sending files and checks telegramUser.id
test('P0-3: /deliver blocks invalid statuses and missing telegramUser before sending any files', async () => {
  const store = new MemoryOrderStore();
  const telegram = createFakeTelegram();
  const config = { managerGroupId: -100111222, atlasBridgeSecret: 'sec_123', siteBaseUrl: 'https://do-cu.me' };
  const orderService = new OrderService({ store, config });
  const topicBridge = new TopicBridge({ telegram, orderService, config });
  const managerHandlers = new ManagerHandlers({ telegram, orderService, topicBridge, zoho: null, config });
  const atlasApi = new AtlasApiHandler({ orderService, managerHandlers, telegram, uploadStore: null, atlasBridge: null, store, config });

  // Unpaid order with bound Telegram user -> MUST reject 409, NO files sent
  await orderService.handleOrderCreated(sampleOrder({ order_id: 'DC-UNP', order_token: 'tok_unp_abcdef12', status: 'awaiting_payment' }));
  await orderService.bindTelegramUser('DC-UNP', { id: 701, firstName: 'A' });

  const b64 = Buffer.from('secret-translation').toString('base64');
  const resUnpaid = await atlasApi.handle(
    makeReq('POST', '/api/v1/atlas/orders/DC-UNP/deliver', { authorization: 'Bearer sec_123' }, { fileName: 'r.pdf', dataBase64: b64 }),
    new URL('http://localhost/api/v1/atlas/orders/DC-UNP/deliver'),
    async () => JSON.stringify({ fileName: 'r.pdf', dataBase64: b64 })
  );
  assert.equal(resUnpaid.statusCode, 409);
  assert.equal(resUnpaid.json.error, 'invalid_order_status');
  assert.equal(telegram.sentDocumentBuffers.length, 0);

  // IN_PROGRESS order WITHOUT telegramUser -> MUST reject 409 client_not_in_bot, NOT COMPLETED
  await orderService.handleOrderCreated(sampleOrder({ order_id: 'DC-NOTG', order_token: 'tok_notg_abcdef1', status: 'paid' }));
  await orderService.transitionStatus('DC-NOTG', ORDER_STATUS.IN_PROGRESS);
  const resNoTg = await atlasApi.handle(
    makeReq('POST', '/api/v1/atlas/orders/DC-NOTG/deliver', { authorization: 'Bearer sec_123' }, { fileName: 'r.pdf', dataBase64: b64 }),
    new URL('http://localhost/api/v1/atlas/orders/DC-NOTG/deliver'),
    async () => JSON.stringify({ fileName: 'r.pdf', dataBase64: b64 })
  );
  assert.equal(resNoTg.statusCode, 409);
  assert.equal(resNoTg.json.error, 'client_not_in_bot');
  assert.equal((await orderService.getOrderById('DC-NOTG')).status, ORDER_STATUS.IN_PROGRESS);

  // Group message delivery with awaiting_result_file when telegramUser missing -> resets pendingInput, keeps status
  await orderService.setTopicId('DC-NOTG', 8888);
  await orderService.setPendingInput('DC-NOTG', 'awaiting_result_file');
  await managerHandlers.handleGroupMessage({
    message_id: 55,
    chat: { id: -100111222 },
    message_thread_id: 8888,
    from: { id: 99, is_bot: false },
    document: { file_id: 'res_f', file_unique_id: 'res_u', file_name: 'done.pdf' },
  });
  const afterGroup = await orderService.getOrderById('DC-NOTG');
  assert.equal(afterGroup.status, ORDER_STATUS.IN_PROGRESS);
  assert.equal(afterGroup.pendingInput, null);
  assert.equal(telegram.copiedMessages.length, 0);
});

// P0-4: WayForPay callback validates amount, currency, and merchantAccount
test('P0-4: WayForPay callback rejects mismatched amount, currency, or merchantAccount with 400', async () => {
  const store = new MemoryOrderStore();
  const telegram = createFakeTelegram();
  const wfpSecret = 'wfp_test_secret_p04';
  const config = {
    port: 0,
    managerGroupId: -100111222,
    webappBaseUrl: 'https://bot.example.com',
    wayforpay: { enabled: true, merchantAccount: 'expected_merchant', secretKey: wfpSecret, domain: 'do-cu.me' },
  };
  const orderService = new OrderService({ store, config });
  const topicBridge = new TopicBridge({ telegram, orderService, config });
  const siteWebhookHandler = new SiteWebhookHandler({ orderService, topicBridge, telegram, zoho: null, config });
  const server = createHttpServer({ config, store, siteWebhookHandler, botRouter: null });

  await orderService.handleOrderCreated(sampleOrder({ order_id: 'TG-4001', order_token: 'tok_wfp_p04_abcd', amount: 400, currency: 'UAH' }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    for (const bad of [
      { merchantAccount: 'other_merchant', amount: 400, currency: 'UAH' },
      { merchantAccount: 'expected_merchant', amount: 1, currency: 'UAH' },
      { merchantAccount: 'expected_merchant', amount: 400, currency: 'USD' },
    ]) {
      const cb = {
        merchantAccount: bad.merchantAccount,
        orderReference: 'TG-4001__1798032717',
        amount: bad.amount,
        currency: bad.currency,
        authCode: '111222',
        cardPan: '41****1111',
        transactionStatus: 'Approved',
        reasonCode: '1100',
      };
      cb.merchantSignature = signWfpCallback(wfpSecret, cb);
      const res = await fetch(`${baseUrl}/api/v1/webhooks/wayforpay`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(cb),
      });
      assert.equal(res.status, 400);
    }
    assert.equal((await orderService.getOrderById('TG-4001')).status, ORDER_STATUS.AWAITING_PAYMENT);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

// P0-5: Block /webapp/submit, stale checklist callbacks, and paid-checklist rewrite after DOCS_RECEIVED/COMPLETED
test('P0-5: Completed/submitted orders reject /webapp/submit, ignore stale checklist buttons, and relay follow-up photos without mutating documents', async () => {
  const botToken = '123:TEST_P05';
  const user = { id: 601, username: 'p05_user', first_name: 'Анна' };
  const initData = signTelegramInitData({ user, auth_date: Math.floor(Date.now() / 1000) }, botToken);
  const store = new MemoryOrderStore();
  const uploadStore = new MemoryUploadStore();
  const telegram = createFakeTelegram();
  const config = { managerGroupId: -100111222, telegramBotToken: botToken, siteBaseUrl: 'https://do-cu.me' };
  const orderService = new OrderService({ store, config });
  const topicBridge = new TopicBridge({ telegram, orderService, config });
  const submissionService = new SubmissionService({ orderService, telegram, topicBridge, zoho: null, uploadStore, config });
  const webappHandler = new WebAppHandler({ orderService, uploadStore, submissionService, config });
  const router = new BotRouter({ telegram, orderService, topicBridge, zoho: null, submissionService, config });

  await orderService.handleOrderCreated(sampleOrder({ order_id: 'DC-P05', order_token: 'tok_p05_abcdef12', status: 'paid' }));
  await orderService.bindTelegramUser('DC-P05', user);
  await orderService.addDocument('DC-P05', { fileId: 'f1', fileUniqueId: 'u1', fileName: 'pass.jpg' });
  await orderService.transitionStatus('DC-P05', ORDER_STATUS.DOCS_RECEIVED);
  await orderService.transitionStatus('DC-P05', ORDER_STATUS.IN_PROGRESS);
  await orderService.transitionStatus('DC-P05', ORDER_STATUS.COMPLETED);

  // /webapp/submit MUST throw statusCode=409 on COMPLETED
  await assert.rejects(
    () =>
      webappHandler.handle(
        makeReq('POST', '/api/v1/webapp/submit', { 'x-telegram-init-data': initData, 'content-type': 'application/json' }, { token: 'tok_p05_abcdef12' }),
        new URL('http://localhost/api/v1/webapp/submit')
      ),
    (err) => err.statusCode === 409
  );

  // Stale undo_doc / docs_done callbacks must NOT mutate COMPLETED order
  const sentBefore = telegram.sentMessages.length;
  await router.handleUpdate({
    update_id: 201,
    callback_query: { id: 'cb1', from: user, message: { message_id: 1, chat: { id: 601, type: 'private' } }, data: 'undo_doc:DC-P05' },
  });
  await router.handleUpdate({
    update_id: 202,
    callback_query: { id: 'cb2', from: user, message: { message_id: 1, chat: { id: 601, type: 'private' } }, data: 'docs_done:DC-P05' },
  });
  assert.equal((await orderService.getOrderById('DC-P05')).documents.length, 1);

  // Follow-up photo on COMPLETED relays to topic without adding to documents or showing checklist
  await router.handleUpdate({
    update_id: 203,
    message: {
      message_id: 50,
      from: user,
      chat: { id: 601, type: 'private' },
      photo: [{ file_id: 'ph_after', file_unique_id: 'u_ph_after', file_size: 5000 }],
    },
  });
  assert.equal(telegram.copiedMessages.length, 1);
  assert.equal((await orderService.getOrderById('DC-P05')).documents.length, 1);
  const afterMsgs = telegram.sentMessages.slice(sentBefore).map((m) => m.text).join('\n');
  assert.doesNotMatch(afterMsgs, /Усі документи надіслано/i);
});

// P0-6: Repeat /start direct after CANCELLED or COMPLETED creates fresh MANAGER_CONSULT order
test('P0-6: Repeat /start direct after CANCELLED or COMPLETED creates new MANAGER_CONSULT order and allows photo relay', async () => {
  const store = new MemoryOrderStore();
  const telegram = createFakeTelegram();
  const config = { managerGroupId: -100111222, siteBaseUrl: 'https://do-cu.me' };
  const orderService = new OrderService({ store, config });
  const topicBridge = new TopicBridge({ telegram, orderService, config });
  const router = new BotRouter({ telegram, orderService, topicBridge, zoho: null, config });
  const user = { id: 707, username: 'repeat_dir', first_name: 'Олег' };

  await router.handleUpdate({ update_id: 1, message: { message_id: 1, from: user, chat: { id: 707, type: 'private' }, text: '/start direct' } });
  const first = await orderService.getActiveOrder(707);
  await orderService.transitionStatus(first.orderId, ORDER_STATUS.CANCELLED);

  await router.handleUpdate({ update_id: 2, message: { message_id: 2, from: user, chat: { id: 707, type: 'private' }, text: '/start direct' } });
  const second = await orderService.getActiveOrder(707);
  assert.notEqual(second.orderId, first.orderId);
  assert.equal(second.status, ORDER_STATUS.MANAGER_CONSULT);

  const copiedBefore = telegram.copiedMessages.length;
  await router.handleUpdate({
    update_id: 3,
    message: { message_id: 3, from: user, chat: { id: 707, type: 'private' }, photo: [{ file_id: 'ph_d2', file_unique_id: 'u_d2', file_size: 4000 }] },
  });
  assert.equal(telegram.copiedMessages.length, copiedBefore + 1);
});

// P0-7: Concurrent addDocument preserves all docs + SubmissionService isolates Zoho/Telegram failures
test('P0-7: Concurrent addDocument preserves all files and SubmissionService isolates Zoho/topic failures with warning', async () => {
  const store = new MemoryOrderStore();
  const uploadStore = new MemoryUploadStore({ maxFileBytes: 50 * 1024 * 1024 });
  const telegram = createFakeTelegram({
    async sendDocumentBuffer() {
      throw new Error('Topic buffer error');
    },
  });
  const config = { managerGroupId: -100111222, siteBaseUrl: 'https://do-cu.me' };
  const orderService = new OrderService({ store, config });
  const topicBridge = new TopicBridge({ telegram, orderService, config });

  await orderService.handleOrderCreated(sampleOrder({ order_id: 'DC-RACE', order_token: 'tok_race_abcdef1', status: 'paid' }));
  await orderService.bindTelegramUser('DC-RACE', { id: 808, firstName: 'Рейс' });

  // 5 concurrent addDocument calls must ALL persist
  await Promise.all(
    [1, 2, 3, 4, 5].map((i) =>
      orderService.addDocument('DC-RACE', { fileId: `f${i}`, fileUniqueId: `u${i}`, fileName: `doc_${i}.jpg`, source: 'telegram' })
    )
  );
  const afterRace = await orderService.getOrderById('DC-RACE');
  assert.equal(afterRace.documents.length, 5);

  const failingZoho = {
    async upsertOrder() {
      return { recordId: 'z_race_1', action: 'updated' };
    },
    async uploadAttachment() {
      throw new Error('Zoho 413 payload too large');
    },
  };
  const submissionService = new SubmissionService({ orderService, telegram, topicBridge, zoho: failingZoho, uploadStore, config });
  const finalized = await submissionService.finalize('DC-RACE', { chatIdOverride: 808 });
  assert.equal(finalized.status, ORDER_STATUS.DOCS_RECEIVED);
  // Client still received confirmation
  assert.equal(telegram.sentMessages.some((m) => m.chat.id === 808 && /отримано/i.test(m.text)), true);
  // Manager topic received warning about failed Zoho attachments
  assert.equal(telegram.sentMessages.some((m) => m.chat.id === -100111222 && /Не вдалося прикріпити до Zoho/i.test(m.text)), true);
});

// P0-8: Prevent hijacking another user's order via Email or deep-link
test('P0-8: bindTelegramUser blocks hijacking another Telegram user order via Email or deep-link', async () => {
  const store = new MemoryOrderStore();
  const telegram = createFakeTelegram();
  const config = { managerGroupId: -100111222, siteBaseUrl: 'https://do-cu.me' };
  const orderService = new OrderService({ store, config });
  const topicBridge = new TopicBridge({ telegram, orderService, config });
  const router = new BotRouter({ telegram, orderService, topicBridge, zoho: null, config });

  const owner = { id: 1001, username: 'real_owner', first_name: 'Власник' };
  const attacker = { id: 2002, username: 'attacker', first_name: 'Чужий' };

  await orderService.handleOrderCreated(
    sampleOrder({ order_id: 'DC-OWN', order_token: 'tok_own_abcdef12', status: 'paid', customer: { email: 'owner@example.com' } })
  );
  await orderService.bindTelegramUser('DC-OWN', owner);

  await assert.rejects(
    () => orderService.bindTelegramUser('DC-OWN', attacker),
    (err) => err.code === 'ORDER_OWNED_BY_ANOTHER_USER'
  );

  // Attacker tries /start paid_ token
  await router.handleUpdate({ update_id: 10, message: { message_id: 1, from: attacker, chat: { id: 2002, type: 'private' }, text: '/start paid_tok_own_abcdef12' } });
  assert.equal((await orderService.getOrderById('DC-OWN')).telegramUser.id, 1001);
  assert.match(telegram.sentMessages.at(-1).text, /інш(?:ого|им).*Telegram/i);

  // Attacker tries Email lookup
  await router.handleUpdate({ update_id: 11, message: { message_id: 2, from: attacker, chat: { id: 2002, type: 'private' }, text: 'owner@example.com' } });
  assert.equal((await orderService.getOrderById('DC-OWN')).telegramUser.id, 1001);
  assert.match(telegram.sentMessages.at(-1).text, /інш(?:ого|им).*Telegram/i);
});
