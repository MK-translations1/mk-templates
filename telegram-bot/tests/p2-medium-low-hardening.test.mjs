import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { FileOrderStore } from '../src/storage/file-store.mjs';
import { MemoryOrderStore } from '../src/storage/memory-store.mjs';
import { DiskUploadStore } from '../src/storage/upload-store.mjs';
import { OrderService } from '../src/domain/order-service.mjs';
import { ORDER_STATUS } from '../src/domain/order-states.mjs';
import { TopicBridge } from '../src/bot/topic-bridge.mjs';
import { ManagerHandlers } from '../src/bot/manager-handlers.mjs';
import { ClientHandlers } from '../src/bot/client-handlers.mjs';
import { unpaidPaymentKeyboard } from '../src/bot/keyboards.mjs';
import { formatManagerCard } from '../src/bot/messages.mjs';
import { SiteWebhookHandler } from '../src/http/site-webhook-handler.mjs';
import { AtlasApiHandler } from '../src/http/atlas-api-handler.mjs';
import { createHttpServer } from '../src/http/server.mjs';
import { WebAppHandler } from '../src/webapp/webapp-handler.mjs';
import { AtlasBridge, buildOrderMeta } from '../src/integrations/atlas-bridge.mjs';
import { ZohoCrmClient } from '../src/integrations/zoho-crm.mjs';
import { buildDealPayload } from '../src/integrations/zoho-mapper.mjs';
import { TelegramClient } from '../src/integrations/telegram-client.mjs';
import { validateConfig } from '../src/config/env.mjs';

test('M1: FileOrderStore recovers write queue after a transient flush error', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'docume-m1-'));
  try {
    // Point to a path where a file occupies the parent directory so first flush fails
    const blockerFile = path.join(tmpDir, 'blocker');
    await fs.writeFile(blockerFile, 'x', 'utf8');
    const store = new FileOrderStore(path.join(blockerFile, 'state.json'));

    await assert.rejects(() =>
      store.saveOrder({ orderId: 'DC-M1-1', orderToken: 'tok_m1_1111', status: ORDER_STATUS.PAID })
    );

    // Fix the path and confirm queue is NOT permanently poisoned
    store.filePath = path.join(tmpDir, 'recovered', 'state.json');
    await store.saveOrder({ orderId: 'DC-M1-2', orderToken: 'tok_m1_2222', status: ORDER_STATUS.PAID });
    const raw = JSON.parse(await fs.readFile(store.filePath, 'utf8'));
    assert.equal(raw.orders.length, 2);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('M2: ManagerHandlers escapes actorName in HTML and skips awaiting_result_file when mgr_complete comes from Atlas', async () => {
  const sent = [];
  const store = new MemoryOrderStore();
  const orderService = new OrderService({ store, config: {} });
  await store.saveOrder({
    orderId: 'DC-M2',
    orderToken: 'tok_m2_1234',
    status: ORDER_STATUS.IN_PROGRESS,
    amount: 400,
    currency: 'UAH',
    topicId: 77,
    pendingInput: null,
    telegramUser: { id: 10 },
    items: [],
  });
  const telegram = {
    async sendMessage(chatId, text, opts = {}) {
      sent.push({ chatId, text, ...opts });
      return { message_id: 1 };
    },
    async editForumTopic() { return true; },
  };
  const topicBridge = new TopicBridge({ telegram, orderService, config: { managerGroupId: -1001 } });
  const mgr = new ManagerHandlers({ telegram, orderService, topicBridge, zoho: null, config: { managerGroupId: -1001 } });

  await mgr.executeManagerAction('DC-M2', 'mgr_more_docs', { fromAtlas: true, actorName: 'Ann <PM> & Co' });
  const topicMsg = sent.find((m) => m.chatId === -1001);
  assert.ok(topicMsg.text.includes('Ann &lt;PM&gt; &amp; Co'));
  assert.equal(topicMsg.text.includes('<PM>'), false);

  await orderService.transitionStatus('DC-M2', ORDER_STATUS.IN_PROGRESS);
  await mgr.executeManagerAction('DC-M2', 'mgr_complete', { fromAtlas: true, actorName: 'AtlasPM' });
  assert.equal((await orderService.getOrderById('DC-M2')).pendingInput, null);
});

test('M3: SiteWebhookHandler saves checklistMessageId on order-paid and syncs Zoho/topic on already-paid order-created', async () => {
  const store = new MemoryOrderStore();
  const orderService = new OrderService({ store, config: {} });
  const createdTopics = [];
  const zohoUpserts = [];
  const telegram = {
    isConfigured: () => true,
    async sendMessage() { return { message_id: 4321 }; },
    async createForumTopic(chatId, name) {
      createdTopics.push({ chatId, name });
      return { message_thread_id: 88, chatId, name };
    },
    async editForumTopic() { return true; },
  };
  const zoho = {
    async upsertOrder(order) {
      zohoUpserts.push(order.orderId);
      return { recordId: `z_${order.orderId}`, contactId: `c_${order.orderId}` };
    },
  };
  const topicBridge = new TopicBridge({ telegram, orderService, config: { managerGroupId: -1001 } });
  const wh = new SiteWebhookHandler({ orderService, topicBridge, telegram, zoho, config: { managerGroupId: -1001 } });

  // order-created already PAID creates Zoho Deal and topic
  await wh.handleEvent('order-created', {
    event_id: 'evt_m3_c',
    order_id: 'DC-M3A',
    order_token: 'tok_m3a_1234',
    status: 'paid',
    amount: 400,
    currency: 'UAH',
    customer: { email: 'm3a@example.test' },
  });
  assert.ok(zohoUpserts.includes('DC-M3A'));
  assert.equal(createdTopics.length, 1);

  // order-paid for bound user stores checklistMessageId
  await orderService.handleOrderCreated({
    event_id: 'evt_m3_b1',
    order_id: 'DC-M3B',
    order_token: 'tok_m3b_1234',
    status: 'awaiting_payment',
    amount: 400,
    currency: 'UAH',
    customer: { email: 'm3b@example.test' },
  });
  await orderService.bindTelegramUser('DC-M3B', { id: 501, first_name: 'Olena' });
  await wh.handleEvent('order-paid', {
    event_id: 'evt_m3_b2',
    order_id: 'DC-M3B',
    order_token: 'tok_m3b_1234',
    status: 'paid',
    amount: 400,
    currency: 'UAH',
  });
  assert.equal((await orderService.getOrderById('DC-M3B')).checklistMessageId, 4321);
});

test('M4: DIRECT 0 UAH /start avoids unpaid 0 UAH prompt, unpaidPaymentKeyboard omits ask_mgr for 0 UAH, and /start mgr_ uses forceRefresh', async () => {
  const sent = [];
  const editedTopics = [];
  const store = new MemoryOrderStore();
  const orderService = new OrderService({ store, config: {} });
  const telegram = {
    isConfigured: () => true,
    async sendMessage(chatId, text, opts = {}) {
      sent.push({ chatId, text, ...opts });
      return { message_id: 1 };
    },
    async createForumTopic() { return { message_thread_id: 99 }; },
    async editForumTopic(chatId, tid, name) { editedTopics.push({ chatId, tid, name }); return true; },
  };
  const topicBridge = new TopicBridge({ telegram, orderService, config: { managerGroupId: -1001 } });
  const ch = new ClientHandlers({ telegram, orderService, topicBridge, zoho: null, config: { managerGroupId: -1001, siteBaseUrl: 'https://do-cu.me' } });

  const user = { id: 601, first_name: 'Max' };
  const direct = await orderService.createDirectConsultationOrder(user);
  await ch.handleMessage({ chat: { id: 601, type: 'private' }, from: user, text: '/start' });
  const last = sent.at(-1);
  assert.equal(/0 UAH|очікує оплати/i.test(last.text), false);

  const kb0 = unpaidPaymentKeyboard({ orderId: direct.orderId, amount: 0, paymentUrl: 'https://do-cu.me' }).inline_keyboard.flat();
  assert.equal(kb0.some((b) => String(b.callback_data || '').startsWith('ask_mgr:')), false);
  assert.equal(kb0.some((b) => b.callback_data === 'wiz:start'), true);

  // /start mgr_ calls ensureOrderTopic with forceRefresh: true
  await orderService.handleOrderCreated({
    event_id: 'evt_m4',
    order_id: 'DC-M4',
    order_token: 'tok_m4_12345',
    status: 'awaiting_payment',
    amount: 400,
    currency: 'UAH',
  });
  await orderService.setTopicId('DC-M4', 123);
  editedTopics.length = 0;
  await ch.handleMessage({ chat: { id: 602, type: 'private' }, from: { id: 602 }, text: '/start mgr_tok_m4_12345' });
  assert.ok(editedTopics.some((t) => t.tid === 123));
});

test('M5: Zoho exact Deal_Name prefix & criteria escape, delivery before cart in Order_Info, sandbox validateConfig', async () => {
  const queries = [];
  const zoho = new ZohoCrmClient(
    { enabled: true, region: 'eu', clientId: 'c', clientSecret: 's', refreshToken: 'r' },
    {
      fetchImpl: async (url) => {
        queries.push(decodeURIComponent(String(url)));
        return new Response(null, { status: 204 });
      },
    }
  );
  await zoho.findRecordIdByOrderId('123', 'tok');
  assert.ok(queries[0].includes('DOCU #123 )'));

  queries.length = 0;
  await zoho.findContactId({ customer: { email: 'a(b),c@example.test' }, telegramUser: null }, 'tok');
  assert.ok(queries[0].includes('\\(b\\)\\,c@example.test'));

  const bigItems = Array.from({ length: 60 }, (_, i) => ({ title: `Довгий документ номер ${i + 1} з детальним описом послуги`, price: 400, qty: 1 }));
  const deal = buildDealPayload({
    orderId: 'DC-M5',
    status: 'DOCS_RECEIVED',
    amount: 24000,
    currency: 'UAH',
    delivery: 'Нова Пошта: Іван Іваненко, +380501112233, Київ №5',
    items: bigItems,
    documents: [{ id: '1' }],
  });
  assert.ok(deal.Order_Info.includes('Доставка оригіналу: Нова Пошта'));
  assert.ok(deal.Order_Info.indexOf('Доставка оригіналу:') < deal.Order_Info.indexOf('Склад кошика:'));

  const val = validateConfig({
    nodeEnv: 'production',
    siteWebhookSecret: 's',
    telegramMode: 'webhook',
    telegramWebhookSecret: 't',
    zoho: { enabled: true, env: 'sandbox', clientId: 'cid', clientSecret: 'csec', refreshToken: '', sandboxRefreshToken: 'sbx_tok' },
  });
  assert.equal(val.valid, true);
});

test('M6 & L2: AtlasBridge hides dryrun_ Zoho IDs; AtlasApiHandler backfill 503, 409 on TG 403, 413/404 on /file, sanitized header, 36MB limit', async () => {
  const meta = buildOrderMeta(
    { orderId: 'DC-M6', status: ORDER_STATUS.PAID, zohoRecordId: 'dryrun_DC-M6', zohoContactId: 'dryrun_contact_DC-M6' },
    'https://crm.zoho.eu/crm/tab/Potentials/{id}'
  );
  assert.equal(meta.crmRecordId, null);
  assert.equal(meta.crmContactId, null);
  assert.equal(meta.zohoUrl, null);

  const store = new MemoryOrderStore();
  const orderService = new OrderService({ store, config: {} });
  await store.saveOrder({
    orderId: 'DC-M6',
    orderToken: 'tok_m6_1234',
    status: ORDER_STATUS.IN_PROGRESS,
    telegramUser: { id: 701 },
    documents: [
      { id: 'd1', fileId: 'tg_big_file_12345', fileName: 'bad"\r\nname.pdf', mimeType: 'application/pdf' },
      { id: 'd2', source: 'webapp', storagePath: 'DC-M6/missing.pdf', fileName: 'missing.pdf', mimeType: 'application/pdf' },
    ],
  });
  const telegram = {
    async sendMessage() {
      const e = new Error('Forbidden: bot was blocked by the user');
      e.telegramErrorCode = 403;
      throw e;
    },
    async downloadFile() {
      const e = new Error('FILE_TOO_BIG');
      e.code = 'FILE_TOO_BIG';
      throw e;
    },
  };
  const uploadStore = {
    async readFile() {
      const e = new Error('ENOENT');
      e.code = 'ENOENT';
      throw e;
    },
  };
  const atlasHandler = new AtlasApiHandler({
    config: { atlasBridgeSecret: 'sec_atlas' },
    store,
    orderService,
    telegram,
    uploadStore,
    managerHandlers: {},
    atlasBridge: new AtlasBridge({ ingestUrl: '', ingestSecret: '' }),
  });

  const makeHeaders = { authorization: 'Bearer sec_atlas' };
  const bfRes = await atlasHandler.handle(
    { method: 'POST', headers: makeHeaders },
    new URL('http://localhost/api/v1/atlas/backfill'),
    async () => '{}'
  );
  assert.equal(bfRes.statusCode, 503);

  const repRes = await atlasHandler.handle(
    { method: 'POST', headers: makeHeaders },
    new URL('http://localhost/api/v1/atlas/orders/DC-M6/reply'),
    async () => JSON.stringify({ text: 'hello' })
  );
  assert.equal(repRes.statusCode, 409);
  assert.equal(repRes.json.error, 'client_blocked_bot');

  const bigRes = await atlasHandler.handle(
    { method: 'GET', headers: makeHeaders },
    new URL('http://localhost/api/v1/atlas/file?orderId=DC-M6&fileId=tg_big_file_12345'),
    async () => ''
  );
  assert.equal(bigRes.statusCode, 413);

  const missingRes = await atlasHandler.handle(
    { method: 'GET', headers: makeHeaders },
    new URL('http://localhost/api/v1/atlas/file?orderId=DC-M6&storagePath=DC-M6/missing.pdf'),
    async () => ''
  );
  assert.equal(missingRes.statusCode, 404);

  // Verify Content-Disposition filename sanitization via HTTP server
  const okAtlas = new AtlasApiHandler({
    config: { atlasBridgeSecret: 'sec_atlas' },
    store,
    orderService,
    telegram: { async downloadFile() { return { buffer: Buffer.from('pdf') }; } },
    uploadStore: null,
    managerHandlers: {},
    atlasBridge: null,
  });
  const srv = createHttpServer({ config: { atlasBridgeSecret: 'sec_atlas' }, store, siteWebhookHandler: null, botRouter: null, atlasApiHandler: okAtlas });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const { port } = srv.address();
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/atlas/file?orderId=DC-M6&fileId=tg_big_file_12345`, {
      headers: makeHeaders,
    });
    assert.equal(res.status, 200);
    const cd = res.headers.get('content-disposition') || '';
    assert.equal(/[\r\n]/.test(cd), false);
    assert.equal(cd.includes('%0D') || cd.includes('%0A'), false);
  } finally {
    await new Promise((r) => srv.close(r));
  }
});

test('M7: OrderWizard._handleTestPayment survives Zoho error & DiskUploadStore.cleanupOldFiles prunes expired unreferenced files', async () => {
  const store = new MemoryOrderStore();
  const orderService = new OrderService({ store, config: {} });
  let topicCalls = 0;
  const telegram = {
    async sendMessage() { return { message_id: 1 }; },
    async createForumTopic() { topicCalls += 1; return { message_thread_id: 55 }; },
    async editForumTopic() { return true; },
  };
  const topicBridge = new TopicBridge({ telegram, orderService, config: { managerGroupId: -1001 } });
  const zoho = { async upsertOrder() { throw new Error('Zoho down'); } };
  const ch = new ClientHandlers({ telegram, orderService, topicBridge, zoho, config: { managerGroupId: -1001, enableTestPaymentButton: true } });

  await orderService.handleOrderCreated({
    event_id: 'evt_m7',
    order_id: 'TG-M7',
    order_token: 'tok_m7_1234',
    status: 'awaiting_payment',
    amount: 400,
    currency: 'UAH',
  });
  await Promise.all([
    ch.orderWizard._handleTestPayment(901, { id: 901 }, 'TG-M7'),
    ch.orderWizard._handleTestPayment(901, { id: 901 }, 'TG-M7'),
  ]);
  assert.equal((await orderService.getOrderById('TG-M7')).status, ORDER_STATUS.AWAITING_DOCS);
  assert.equal(topicCalls, 1);

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'docume-m7-'));
  try {
    const uStore = new DiskUploadStore(tmpDir);
    const keepPath = await uStore.saveFile({ orderId: 'DC-1', fileName: 'keep.pdf', buffer: Buffer.from('keep') });
    const dropPath = await uStore.saveFile({ orderId: 'DC-2', fileName: 'drop.pdf', buffer: Buffer.from('drop') });
    const res = await uStore.cleanupOldFiles({ maxAgeMs: 0, activeStoragePaths: new Set([keepPath]), nowMs: Date.now() + 1000 });
    assert.equal(res.deletedFiles, 1);
    assert.ok((await uStore.readFile(keepPath)).equals(Buffer.from('keep')));
    await assert.rejects(() => uStore.readFile(dropPath));
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('L1: malformed URL encoding returns 400 (never 500) on /pay/, webapp DELETE, and atlas GET /orders/', async () => {
  const store = new MemoryOrderStore();
  const orderService = new OrderService({ store, config: {} });
  const webappHandler = new WebAppHandler({ orderService, uploadStore: null, submissionService: null, config: { telegramBotToken: '1:a' } });
  const atlasHandler = new AtlasApiHandler({ config: { atlasBridgeSecret: 's' }, store, orderService, telegram: null, managerHandlers: {} });
  const server = createHttpServer({ config: { atlasBridgeSecret: 's' }, store, siteWebhookHandler: null, botRouter: null, webappHandler, atlasApiHandler: atlasHandler });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const { port } = server.address();
    const payRes = await fetch(`http://127.0.0.1:${port}/pay/%E0%A4%A`);
    assert.equal(payRes.status, 400);

    const waRes = await fetch(`http://127.0.0.1:${port}/api/v1/webapp/files/%E0%A4%A`, { method: 'DELETE' });
    assert.equal(waRes.status, 400);

    const atRes = await fetch(`http://127.0.0.1:${port}/api/v1/atlas/orders/%E0%A4%A`, { headers: { Authorization: 'Bearer s' } });
    assert.equal(atRes.status, 400);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('L3 & L4: bounded processedEvents, token format guard, id: format without @, sendPhoto thread/markup, catalog reference prices', async () => {
  // MemoryOrderStore caps processedEvents
  const store = new MemoryOrderStore({ maxProcessedEvents: 3 });
  for (let i = 1; i <= 5; i += 1) {
    await store.markEventProcessed(`e${i}`);
  }
  assert.equal(store.processedEvents.size, 3);
  assert.equal(await store.hasProcessedEvent('e1'), false);
  assert.equal(await store.hasProcessedEvent('e5'), true);

  // resolveOrderForPaidEntry skips polling on malformed token
  let polled = 0;
  const orderService = new OrderService({
    store,
    siteClient: { async fetchOrder() { polled += 1; return null; } },
  });
  const badTok = await orderService.resolveOrderForPaidEntry('../bad token!');
  assert.equal(badTok.status, 'not_found');
  assert.equal(polled, 0);

  // formatManagerCard renders id:12345 (not @id:12345)
  const card = formatManagerCard({
    orderId: 'DC-L3',
    status: ORDER_STATUS.PAID,
    amount: 400,
    currency: 'UAH',
    telegramUser: { id: 12345, username: null },
    items: [],
  });
  assert.ok(card.includes('id:12345'));
  assert.equal(card.includes('@id:12345'), false);

  // TelegramClient.sendPhoto forwards message_thread_id and reply_markup
  let sentBody = null;
  const tg = new TelegramClient({
    botToken: '123:abc',
    fetchImpl: async (_url, init) => {
      sentBody = JSON.parse(init.body);
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
    },
  });
  await tg.sendPhoto(100, 'photo_id', { message_thread_id: 77, replyMarkup: { inline_keyboard: [] } });
  assert.equal(sentBody.message_thread_id, 77);
  assert.deepEqual(sentBody.reply_markup, { inline_keyboard: [] });

  // L4: 04_catalog_reference.json matches live MVP prices 400 / 200 / 100
  const catPath = path.resolve('docs/site-integration-kit/04_catalog_reference.json');
  const cat = JSON.parse(await fs.readFile(catPath, 'utf8'));
  assert.equal(cat.addons.notarization.price, 200);
  assert.equal(cat.addons.bureau_stamp.price, 100);
  assert.ok(cat.documents.length === 5 && cat.documents.every((d) => d.basePrice === 400));
});
