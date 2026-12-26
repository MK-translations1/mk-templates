import test from 'node:test';
import assert from 'node:assert/strict';
import { ZohoCrmClient } from '../src/integrations/zoho-crm.mjs';
import { AtlasBridge } from '../src/integrations/atlas-bridge.mjs';
import { TelegramClient } from '../src/integrations/telegram-client.mjs';
import { TopicBridge } from '../src/bot/topic-bridge.mjs';
import { SiteWebhookHandler } from '../src/http/site-webhook-handler.mjs';
import { ManagerHandlers } from '../src/bot/manager-handlers.mjs';
import { OrderService } from '../src/domain/order-service.mjs';
import { ORDER_STATUS } from '../src/domain/order-states.mjs';
import { MemoryOrderStore } from '../src/storage/memory-store.mjs';

function makeOrder(overrides = {}) {
  return {
    orderId: 'DC-2100',
    orderToken: 'tok_p1_2100_abc',
    status: ORDER_STATUS.PAID,
    amount: 600,
    currency: 'UAH',
    customer: { email: 'p1@example.test', phone: '+380671112233', consentAccepted: true },
    telegramUser: { id: 1001, username: 'p1_user', firstName: 'Олег', lastName: 'Петренко' },
    items: [{ title: 'Паспорт', notarization: false, bureau_stamp: false, qty: 1, price: 600 }],
    documents: [],
    topicId: null,
    pendingInput: null,
    zohoRecordId: null,
    zohoContactId: null,
    createdAt: '2026-12-26T00:00:00.000Z',
    updatedAt: '2026-12-26T00:00:00.000Z',
    ...overrides,
  };
}

test('P1-9: ZohoCrmClient serializes concurrent upsertOrder, retries POST on Blueprint, protects Contact names on PUT, and searches by Phone & tg_id', async () => {
  let dealPostCount = 0;
  let contactPutBody = null;
  const searchQueries = [];
  const dealPostBodies = [];
  let savedDealId = null;

  const mockFetch = async (url, options = {}) => {
    const u = String(url);
    if (u.includes('/oauth/v2/token')) {
      return new Response(JSON.stringify({ access_token: 'tok_p1', expires_in: 3600 }), { status: 200 });
    }
    if (u.includes('/Contacts/search')) {
      const crit = decodeURIComponent(u.split('criteria=')[1] || '');
      searchQueries.push(crit);
      if (crit.includes('Phone:equals:+380671112233') || crit.includes('tg_id:1001')) {
        return new Response(JSON.stringify({ data: [{ id: 'zc_existing_1' }] }), { status: 200 });
      }
      return new Response(null, { status: 204 });
    }
    if (u.includes('/Contacts/zc_existing_1') && options.method === 'PUT') {
      contactPutBody = JSON.parse(options.body).data[0];
      return new Response(JSON.stringify({ data: [{ details: { id: 'zc_existing_1' } }] }), { status: 200 });
    }
    if (u.endsWith('/crm/v6/Contacts') && options.method === 'POST') {
      return new Response(JSON.stringify({ data: [{ details: { id: 'zc_new_1' } }] }), { status: 201 });
    }
    if (u.includes('/Deals/search')) {
      if (savedDealId) {
        return new Response(JSON.stringify({ data: [{ id: savedDealId }] }), { status: 200 });
      }
      return new Response(null, { status: 204 });
    }
    if (u.endsWith('/crm/v6/Deals') && options.method === 'POST') {
      const body = JSON.parse(options.body).data[0];
      dealPostBodies.push(body);
      dealPostCount += 1;
      await new Promise((r) => setTimeout(r, 20));
      if (body.Stage !== undefined && dealPostCount === 1) {
        return new Response(JSON.stringify({ data: [{ code: 'RECORD_IN_BLUEPRINT', status: 'error' }] }), { status: 400 });
      }
      savedDealId = 'zd_created_1';
      return new Response(JSON.stringify({ data: [{ details: { id: savedDealId } }] }), { status: 201 });
    }
    if (u.endsWith('/crm/v6/Deals/zd_created_1') && options.method === 'PUT') {
      return new Response(JSON.stringify({ data: [{ details: { id: savedDealId } }] }), { status: 200 });
    }
    throw new Error(`Unexpected fetch: ${options.method} ${u}`);
  };

  const client = new ZohoCrmClient(
    { enabled: true, region: 'eu', clientId: 'c', clientSecret: 's', refreshToken: 'r', pipeline: 'Воронка продажів' },
    { fetchImpl: mockFetch }
  );

  // Concurrent upsertOrder on same orderId -> only 1 logical Deal creation (POST + blueprint retry)
  const orderFallbackName = makeOrder({
    customer: { email: 'no-match@example.test', phone: '+380671112233' },
    telegramUser: { id: 1001, username: null, firstName: null, lastName: null },
    delivery: null,
  });
  const [r1, r2] = await Promise.all([
    client.upsertOrder(orderFallbackName),
    client.upsertOrder({ ...orderFallbackName }),
  ]);

  assert.equal(r1.recordId, 'zd_created_1');
  assert.equal(r2.recordId, 'zd_created_1');
  assert.equal(r1.stageLockedByBlueprint, true);
  assert.equal(r2.action, 'updated');
  assert.equal(dealPostBodies.length, 2); // initial POST + blueprint Stage-stripped retry
  assert.equal('Stage' in dealPostBodies[1], false);
  // Contact PUT must NOT overwrite existing contact's real name with fallback placeholders
  assert.ok(contactPutBody);
  assert.equal('First_Name' in contactPutBody, false);
  assert.equal('Last_Name' in contactPutBody, false);
  // Search must have checked Phone
  assert.ok(searchQueries.some((q) => q.includes('Phone:equals:+380671112233')));

  // When email and phone don't match, search must check tg_id:<id>
  searchQueries.length = 0;
  await client.findContactId(
    makeOrder({
      customer: { email: 'other@example.test', phone: '' },
      telegramUser: { id: 1001, username: null, firstName: null, lastName: null },
      delivery: null,
    }),
    'tok_p1'
  );
  assert.ok(searchQueries.some((q) => q.includes('tg_id:1001')));
});

test('P1-10: ZohoCrmClient & AtlasBridge use AbortSignal timeouts, Zoho serializes OAuth and retries once on 401; TopicBridge relays before Atlas', async () => {
  const zohoSignals = [];
  let oauthCalls = 0;
  let searchAttempts = 0;

  const zohoFetch = async (url, options = {}) => {
    zohoSignals.push(Boolean(options.signal));
    const u = String(url);
    if (u.includes('/oauth/v2/token')) {
      oauthCalls += 1;
      await new Promise((r) => setTimeout(r, 15));
      return new Response(JSON.stringify({ access_token: `tok_${oauthCalls}`, expires_in: 3600 }), { status: 200 });
    }
    if (u.includes('/Contacts/search')) {
      searchAttempts += 1;
      if (searchAttempts === 1) {
        return new Response(JSON.stringify({ code: 'INVALID_TOKEN' }), { status: 401 });
      }
      return new Response(JSON.stringify({ data: [{ id: 'zc_401_ok' }] }), { status: 200 });
    }
    throw new Error(`Unexpected: ${u}`);
  };

  const zoho = new ZohoCrmClient(
    { enabled: true, region: 'eu', clientId: 'c', clientSecret: 's', refreshToken: 'r', timeoutMs: 5000 },
    { fetchImpl: zohoFetch }
  );
  const [t1, t2] = await Promise.all([zoho.getAccessToken(), zoho.getAccessToken()]);
  assert.equal(t1, t2);
  assert.equal(oauthCalls, 1);

  const cid = await zoho.findContactId(makeOrder(), t1);
  assert.equal(cid, 'zc_401_ok');
  assert.equal(oauthCalls, 2);
  assert.ok(zohoSignals.every(Boolean), 'All Zoho fetches must include AbortSignal');

  let atlasHasSignal = false;
  const atlasBridge = new AtlasBridge({
    ingestUrl: 'https://atlas.example/ingest/docume',
    ingestSecret: 'sec',
    timeoutMs: 4000,
    fetchImpl: async (_url, init) => {
      atlasHasSignal = Boolean(init.signal);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  });
  await atlasBridge.syncOrderCard(makeOrder(), { eventType: 'status_updated' });
  assert.equal(atlasHasSignal, true);

  // Relay order: copyMessage to Telegram topic BEFORE Atlas sync completes
  const callOrder = [];
  const store = new MemoryOrderStore();
  const orderService = new OrderService({ store, config: {} });
  const order = makeOrder({ orderId: 'DC-RELAY-1', topicId: 777 });
  await store.saveOrder(order);

  const telegram = {
    async copyMessage() {
      callOrder.push('copyMessage');
      return { message_id: 99 };
    },
  };
  const orderedAtlas = {
    isConfigured: () => true,
    async syncClientMessage() {
      callOrder.push('syncClientMessage');
    },
  };
  const bridge = new TopicBridge({ telegram, orderService, atlasBridge: orderedAtlas, config: { managerGroupId: -1001 } });
  await bridge.relayClientToManager(order, { chat: { id: 1001 }, message_id: 5, text: 'hi' });
  assert.deepEqual(callOrder, ['copyMessage', 'syncClientMessage']);
});

test('P1-11: AtlasBridge produces distinct externalMsgId for consecutive events with same updatedAt while keeping backfill stable', async () => {
  const ids = [];
  const bridge = new AtlasBridge({
    ingestUrl: 'https://atlas.example/ingest/docume',
    ingestSecret: 'sec',
    fetchImpl: async (_url, init) => {
      ids.push(JSON.parse(init.body).externalMsgId);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  });
  const o = makeOrder({ updatedAt: '2026-12-26T01:00:00.000Z' });
  await bridge.syncOrderCard(o, { eventType: 'status_updated', text: 'first' });
  await bridge.syncOrderCard(o, { eventType: 'status_updated', text: 'second' });
  await bridge.syncOrderCard(o, { eventType: 'backfill' });

  assert.notEqual(ids[0], ids[1]);
  assert.equal(ids[2], `docu:${o.orderId}:card`);
});

test('P1-12: SiteWebhookHandler syncs Atlas without topicId, and ManagerHandlers isolates TG 403 before Atlas sync', async () => {
  const atlasEvents = [];
  const atlasBridge = {
    isConfigured: () => true,
    async syncOrderCard(order, opts = {}) {
      atlasEvents.push({ orderId: order.orderId, status: order.status, eventType: opts.eventType });
    },
  };
  const store = new MemoryOrderStore();
  const orderService = new OrderService({ store, config: {} });
  await orderService.handleOrderCreated({
    event_id: 'e1',
    order_id: 'DC-P12',
    order_token: 'tok_p12_123456',
    status: 'awaiting_payment',
    amount: 400,
    currency: 'UAH',
    customer: { email: 'p12@example.test' },
  });

  const telegram = {
    isConfigured: () => true,
    async sendMessage() {
      const err = new Error('Forbidden: bot was blocked by the user');
      err.telegramErrorCode = 403;
      throw err;
    },
    async editForumTopic() { return true; },
    async closeForumTopic() { return true; },
  };
  const topicBridge = new TopicBridge({ telegram, orderService, atlasBridge, config: { managerGroupId: -1001 } });
  const wh = new SiteWebhookHandler({ orderService, topicBridge, telegram, zoho: null, config: {} });

  // order-updated without topicId still syncs Atlas
  await wh.handleEvent('order-updated', { event_id: 'e_upd', order_id: 'DC-P12', amount: 500 });
  assert.ok(atlasEvents.some((e) => e.orderId === 'DC-P12' && e.eventType === 'order_updated'));

  // order-cancelled without topicId still syncs Atlas
  atlasEvents.length = 0;
  await wh.handleEvent('order-cancelled', { event_id: 'e_can', order_id: 'DC-P12', status: 'cancelled' });
  assert.ok(atlasEvents.some((e) => e.orderId === 'DC-P12' && e.status === ORDER_STATUS.CANCELLED));

  // ManagerHandlers isolates TG 403 on mgr_pay / mgr_accept / mgr_more_docs / mgr_cancel
  await orderService.handleOrderCreated({
    event_id: 'e2',
    order_id: 'DC-P12B',
    order_token: 'tok_p12b_123456',
    status: 'awaiting_payment',
    amount: 400,
    currency: 'UAH',
    customer: { email: 'p12b@example.test' },
  });
  await orderService.bindTelegramUser('DC-P12B', { id: 222, first_name: 'Client' });
  const mgr = new ManagerHandlers({ telegram, orderService, topicBridge, zoho: null, atlasBridge, config: { managerGroupId: -1001 } });

  atlasEvents.length = 0;
  await mgr.executeManagerAction('DC-P12B', 'mgr_pay');
  assert.ok(atlasEvents.some((e) => e.eventType === 'mgr_pay'));

  await orderService.handleOrderPaid({ event_id: 'e3', order_id: 'DC-P12B', status: 'paid' });
  atlasEvents.length = 0;
  await mgr.executeManagerAction('DC-P12B', 'mgr_more_docs');
  assert.ok(atlasEvents.some((e) => e.eventType === 'mgr_more_docs'));

  atlasEvents.length = 0;
  await mgr.executeManagerAction('DC-P12B', 'mgr_accept');
  assert.ok(atlasEvents.some((e) => e.eventType === 'mgr_accept'));

  atlasEvents.length = 0;
  await mgr.executeManagerAction('DC-P12B', 'mgr_cancel');
  assert.ok(atlasEvents.some((e) => e.eventType === 'mgr_cancel'));
});

test('P1-13: TelegramClient.reopenForumTopic, TopicBridge auto-reopen, ignore service messages, and ManagerHandlers state guards', async () => {
  // 1. TelegramClient.reopenForumTopic
  const apiCalls = [];
  const tgClient = new TelegramClient({
    botToken: '123:abc',
    fetchImpl: async (url, init) => {
      apiCalls.push({ url: String(url), body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
    },
  });
  await tgClient.reopenForumTopic(-1001, 55);
  assert.ok(apiCalls[0].url.endsWith('/reopenForumTopic'));
  assert.equal(apiCalls[0].body.message_thread_id, 55);

  // 2. TopicBridge reopens closed topic on COMPLETED order or TOPIC_CLOSED error
  const store = new MemoryOrderStore();
  const orderService = new OrderService({ store, config: {} });
  const closedOrder = makeOrder({ orderId: 'DC-CLOSED', status: ORDER_STATUS.COMPLETED, topicId: 88 });
  await store.saveOrder(closedOrder);

  const reopened = [];
  let copyAttempts = 0;
  const fakeTg = {
    sentMessages: [],
    copiedMessages: [],
    callbackAnswers: [],
    async reopenForumTopic(chatId, threadId) {
      reopened.push({ chatId, threadId });
      return true;
    },
    async copyMessage(chatId, fromChatId, messageId, opts = {}) {
      copyAttempts += 1;
      if (copyAttempts === 2) {
        throw new Error('Bad Request: TOPIC_CLOSED');
      }
      this.copiedMessages.push({ chatId, fromChatId, messageId, ...opts });
      return { message_id: 200 + copyAttempts };
    },
    async sendMessage(chatId, text, opts = {}) {
      this.sentMessages.push({ chatId, text, ...opts });
      return { message_id: 1 };
    },
    async editForumTopic() { return true; },
    async closeForumTopic() { return true; },
    async answerCallbackQuery(id, text, showAlert) {
      this.callbackAnswers.push({ id, text, showAlert });
    },
  };
  const bridge = new TopicBridge({ telegram: fakeTg, orderService, config: { managerGroupId: -1001 } });
  await bridge.relayClientToManager(closedOrder, { chat: { id: 1001 }, message_id: 10, text: 'Question after done' });
  assert.equal(reopened.length, 1);

  const activeOrder = makeOrder({ orderId: 'DC-ACT', status: ORDER_STATUS.IN_PROGRESS, topicId: 89 });
  await store.saveOrder(activeOrder);
  await bridge.relayClientToManager(activeOrder, { chat: { id: 1001 }, message_id: 11, text: 'Oops closed' });
  assert.equal(reopened.length, 2);
  assert.equal(fakeTg.copiedMessages.length, 2);

  // 3. ManagerHandlers ignores service updates
  const mgr = new ManagerHandlers({ telegram: fakeTg, orderService, topicBridge: bridge, zoho: null, config: { managerGroupId: -1001 } });
  const copiedBefore = fakeTg.copiedMessages.length;
  await mgr.handleGroupMessage({ message_thread_id: 89, chat: { id: -1001 }, from: { id: 1 }, forum_topic_closed: {} });
  await mgr.handleGroupMessage({ message_thread_id: 89, chat: { id: -1001 }, from: { id: 1 }, pinned_message: { text: 'pin' } });
  await mgr.handleGroupMessage({ message_thread_id: 89, chat: { id: -1001 }, from: { id: 1 } });
  assert.equal(fakeTg.copiedMessages.length, copiedBefore);

  // 4. ManagerHandlers state guards
  const unpaid = makeOrder({ orderId: 'DC-UNP', status: ORDER_STATUS.AWAITING_PAYMENT, topicId: 90 });
  await store.saveOrder(unpaid);
  await mgr.handleCallbackQuery({ id: 'cb1', from: { id: 9 }, data: 'mgr_accept:DC-UNP', message: { chat: { id: -1001 }, message_thread_id: 90 } });
  assert.equal((await orderService.getOrderById('DC-UNP')).status, ORDER_STATUS.AWAITING_PAYMENT);
  assert.equal(fakeTg.callbackAnswers.at(-1).showAlert, true);

  await mgr.executeManagerAction('DC-UNP', 'mgr_complete');
  assert.equal((await orderService.getOrderById('DC-UNP')).pendingInput, null);

  const sentBefore = fakeTg.sentMessages.length;
  await mgr.executeManagerAction('DC-CLOSED', 'mgr_pay');
  assert.equal(fakeTg.sentMessages.length, sentBefore);
  await mgr.executeManagerAction('DC-CLOSED', 'mgr_cancel');
  assert.equal((await orderService.getOrderById('DC-CLOSED')).status, ORDER_STATUS.COMPLETED);

  // mgr_more_docs and mgr_cancel clear pendingInput='awaiting_result_file'
  const inProg = makeOrder({ orderId: 'DC-IP', status: ORDER_STATUS.IN_PROGRESS, topicId: 91, pendingInput: 'awaiting_result_file' });
  await store.saveOrder(inProg);
  await mgr.executeManagerAction('DC-IP', 'mgr_more_docs');
  assert.equal((await orderService.getOrderById('DC-IP')).pendingInput, null);

  await orderService.setPendingInput('DC-IP', 'awaiting_result_file');
  await mgr.executeManagerAction('DC-IP', 'mgr_cancel');
  assert.equal((await orderService.getOrderById('DC-IP')).pendingInput, null);
  assert.equal((await orderService.getOrderById('DC-IP')).status, ORDER_STATUS.CANCELLED);
});
