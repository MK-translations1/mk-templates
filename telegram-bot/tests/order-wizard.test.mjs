import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryOrderStore } from '../src/storage/memory-store.mjs';
import { OrderService } from '../src/domain/order-service.mjs';
import { ORDER_STATUS } from '../src/domain/order-states.mjs';
import { TopicBridge } from '../src/bot/topic-bridge.mjs';
import { BotRouter } from '../src/bot/bot-router.mjs';

function createWizardHarness(configOverrides = {}) {
  const store = new MemoryOrderStore();
  const sentMessages = [];
  const editedMessages = [];
  const createdTopics = [];
  const editedTopics = [];
  const zohoCalls = [];
  let msgSeq = 100;
  let topicSeq = 400;

  const telegram = {
    sentMessages,
    editedMessages,
    createdTopics,
    editedTopics,
    async sendMessage(chatId, text, opts = {}) {
      const msg = { message_id: ++msgSeq, chat: { id: chatId }, text, ...opts };
      sentMessages.push(msg);
      return msg;
    },
    async editMessageText(chatId, messageId, text, opts = {}) {
      const msg = { message_id: messageId, chat: { id: chatId }, text, ...opts };
      editedMessages.push(msg);
      return msg;
    },
    async createForumTopic(chatId, name) {
      const t = { message_thread_id: ++topicSeq, chatId, name };
      createdTopics.push(t);
      return t;
    },
    async editForumTopic(chatId, threadId, name) {
      editedTopics.push({ chatId, threadId, name });
      return true;
    },
    async answerCallbackQuery() {
      return true;
    },
  };

  const zoho = {
    async upsertOrder(order) {
      zohoCalls.push({ op: 'upsert', orderId: order.orderId, status: order.status, amount: order.amount });
      return { recordId: `zoho_${order.orderId}`, action: 'created', dryRun: true };
    },
  };

  const config = {
    managerGroupId: -1000000000001,
    siteBaseUrl: 'https://do-cu.me',
    enableTestPaymentButton: true,
    deliveryRequireForNz: true,
    deliveryRequireForPb: false,
    ...configOverrides,
  };

  const orderService = new OrderService({ store, config });
  const topicBridge = new TopicBridge({ telegram, orderService, config });
  const router = new BotRouter({ telegram, orderService, topicBridge, zoho, config });

  return { store, telegram, zohoCalls, orderService, topicBridge, router, config };
}

test('OrderWizard runs full in-bot order flow: /start -> lang -> docs -> NZ/PB -> email validation -> confirm -> test pay -> checklist', async () => {
  const { telegram, orderService, zohoCalls, router } = createWizardHarness({ enableTestPaymentButton: true });
  const user = { id: 1001, username: 'vitalii', first_name: 'Віталій' };

  // 1. /start presents welcome menu with both order wizard and email mention
  await router.handleUpdate({
    update_id: 1,
    message: { message_id: 1, from: user, chat: { id: 1001, type: 'private' }, text: '/start' },
  });
  const startMsg = telegram.sentMessages.at(-1);
  assert.match(startMsg.text, /Email/i);
  assert.equal(startMsg.replyMarkup.inline_keyboard.flat().some((b) => b.callback_data === 'wiz:start'), true);

  // 2. Start wizard -> pick English
  await router.handleUpdate({
    update_id: 2,
    callback_query: {
      id: 'cb1',
      from: user,
      message: { message_id: startMsg.message_id, chat: { id: 1001, type: 'private' } },
      data: 'wiz:start',
    },
  });
  await router.handleUpdate({
    update_id: 3,
    callback_query: {
      id: 'cb2',
      from: user,
      message: { message_id: startMsg.message_id, chat: { id: 1001, type: 'private' } },
      data: 'wiz:lang:en',
    },
  });

  // 3. Toggle passport and birth certificate
  await router.handleUpdate({
    update_id: 4,
    callback_query: {
      id: 'cb3',
      from: user,
      message: { message_id: startMsg.message_id, chat: { id: 1001, type: 'private' } },
      data: 'wiz:doc:passport',
    },
  });
  await router.handleUpdate({
    update_id: 5,
    callback_query: {
      id: 'cb4',
      from: user,
      message: { message_id: startMsg.message_id, chat: { id: 1001, type: 'private' } },
      data: 'wiz:doc:birth',
    },
  });

  // 4. Extras step: passport + NZ (200), birth + PB (100)
  await router.handleUpdate({
    update_id: 6,
    callback_query: {
      id: 'cb5',
      from: user,
      message: { message_id: startMsg.message_id, chat: { id: 1001, type: 'private' } },
      data: 'wiz:step_extras',
    },
  });
  await router.handleUpdate({
    update_id: 7,
    callback_query: {
      id: 'cb6',
      from: user,
      message: { message_id: startMsg.message_id, chat: { id: 1001, type: 'private' } },
      data: 'wiz:extra:passport:nz',
    },
  });
  await router.handleUpdate({
    update_id: 8,
    callback_query: {
      id: 'cb7',
      from: user,
      message: { message_id: startMsg.message_id, chat: { id: 1001, type: 'private' } },
      data: 'wiz:extra:birth:pb',
    },
  });

  // 5. Email step: invalid then valid
  await router.handleUpdate({
    update_id: 9,
    callback_query: {
      id: 'cb8',
      from: user,
      message: { message_id: startMsg.message_id, chat: { id: 1001, type: 'private' } },
      data: 'wiz:step_email',
    },
  });
  await router.handleUpdate({
    update_id: 10,
    message: { message_id: 2, from: user, chat: { id: 1001, type: 'private' }, text: 'not-an-email' },
  });
  assert.match(telegram.sentMessages.at(-1).text, /некоректн|email/i);

  await router.handleUpdate({
    update_id: 11,
    message: { message_id: 3, from: user, chat: { id: 1001, type: 'private' }, text: 'vitalii@example.com' },
  });
  const confirmPrompt = telegram.sentMessages.at(-1);
  assert.match(confirmPrompt.text, /1100/);
  assert.equal(confirmPrompt.replyMarkup.inline_keyboard.flat().some((b) => b.callback_data === 'wiz:confirm'), true);

  // 6. Confirm order -> creates TG-XXXX order, manager topic, Zoho record, and shows payment + test pay button
  await router.handleUpdate({
    update_id: 12,
    callback_query: {
      id: 'cb9',
      from: user,
      message: { message_id: confirmPrompt.message_id, chat: { id: 1001, type: 'private' } },
      data: 'wiz:confirm',
    },
  });

  const orders = await orderService.listUserOrders(1001);
  assert.equal(orders.length, 1);
  const created = orders[0];
  assert.match(created.orderId, /^TG-/);
  assert.equal(created.amount, 1100);
  assert.equal(created.customer.consentAccepted, true);
  assert.equal(telegram.createdTopics.length, 1);
  assert.equal(zohoCalls.some((c) => c.op === 'upsert' && c.orderId === created.orderId && c.amount === 1100), true);

  const createdMsg = telegram.sentMessages.at(-1);
  assert.equal(
    createdMsg.replyMarkup.inline_keyboard.flat().some((b) => b.callback_data === `wiz:test_pay:${created.orderId}`),
    true
  );

  // 7. Click simulated test payment -> PAID -> AWAITING_DOCS checklist appears
  await router.handleUpdate({
    update_id: 13,
    callback_query: {
      id: 'cb10',
      from: user,
      message: { message_id: createdMsg.message_id, chat: { id: 1001, type: 'private' } },
      data: `wiz:test_pay:${created.orderId}`,
    },
  });

  const paidOrder = await orderService.getOrderById(created.orderId);
  assert.equal(paidOrder.status, ORDER_STATUS.AWAITING_DOCS);
  assert.match(telegram.sentMessages.at(-1).text, /Чек-лист документів/i);
});

test('OrderWizard hides and rejects test payment button when enableTestPaymentButton=false (production)', async () => {
  const { telegram, orderService, router } = createWizardHarness({ enableTestPaymentButton: false });
  const user = { id: 2002, username: 'prod_user', first_name: 'Анна' };

  await router.handleUpdate({
    update_id: 1,
    message: { message_id: 10, from: user, chat: { id: 2002, type: 'private' }, text: '/new' },
  });
  const msg = telegram.sentMessages.at(-1);
  for (const data of ['wiz:lang:pl', 'wiz:doc:diploma', 'wiz:step_email']) {
    await router.handleUpdate({
      update_id: 2,
      callback_query: { id: data, from: user, message: { message_id: msg.message_id, chat: { id: 2002, type: 'private' } }, data },
    });
  }
  await router.handleUpdate({
    update_id: 3,
    message: { message_id: 11, from: user, chat: { id: 2002, type: 'private' }, text: 'anna@example.com' },
  });
  await router.handleUpdate({
    update_id: 4,
    callback_query: {
      id: 'c_ok',
      from: user,
      message: { message_id: telegram.sentMessages.at(-1).message_id, chat: { id: 2002, type: 'private' } },
      data: 'wiz:confirm',
    },
  });

  const orders = await orderService.listUserOrders(2002);
  const created = orders[0];
  const createdMsg = telegram.sentMessages.at(-1);
  assert.equal(
    createdMsg.replyMarkup.inline_keyboard.flat().some((b) => String(b.callback_data || '').startsWith('wiz:test_pay:')),
    false
  );

  // Spoofed callback must be rejected
  await router.handleUpdate({
    update_id: 5,
    callback_query: {
      id: 'spoof',
      from: user,
      message: { message_id: createdMsg.message_id, chat: { id: 2002, type: 'private' } },
      data: `wiz:test_pay:${created.orderId}`,
    },
  });
  const stillUnpaid = await orderService.getOrderById(created.orderId);
  assert.equal(stillUnpaid.status, ORDER_STATUS.AWAITING_PAYMENT);
});

test('OrderWizard wiz:direct opens consultation topic without requiring email', async () => {
  const { telegram, router } = createWizardHarness();
  const user = { id: 3003, username: 'direct_tester', first_name: 'Олег' };

  await router.handleUpdate({
    update_id: 1,
    callback_query: {
      id: 'cb_dir',
      from: user,
      message: { message_id: 99, chat: { id: 3003, type: 'private' } },
      data: 'wiz:direct',
    },
  });
  assert.equal(telegram.createdTopics.length, 1);
  assert.match(telegram.sentMessages.at(-1).text, /менеджер/i);
});

test('OrderWizard runs Zoho upsert BEFORE topic creation / Atlas sync so Zoho ID lands immediately, and survives Zoho failure', async () => {
  const events = [];
  const store = new MemoryOrderStore();
  const telegram = {
    sentMessages: [],
    editedMessages: [],
    async sendMessage(chatId, text, opts = {}) {
      const msg = { message_id: this.sentMessages.length + 1, chat: { id: chatId }, text, ...opts };
      this.sentMessages.push(msg);
      return msg;
    },
    async editMessageText(chatId, messageId, text, opts = {}) {
      return { message_id: messageId, chat: { id: chatId }, text, ...opts };
    },
    async createForumTopic(chatId, name) {
      events.push('createForumTopic');
      return { message_thread_id: 701, chatId, name };
    },
    async editForumTopic() {
      return true;
    },
    async answerCallbackQuery() {
      return true;
    },
  };
  const atlasBridge = {
    isConfigured: () => true,
    async syncOrderCard(order) {
      events.push({ op: 'syncOrderCard', zohoRecordId: order.zohoRecordId, zohoContactId: order.zohoContactId });
    },
  };
  let shouldFailZoho = false;
  const zoho = {
    async upsertOrder(order) {
      events.push('zoho.upsertOrder');
      if (shouldFailZoho) throw new Error('Zoho temporarily unavailable');
      return { recordId: `zoho_${order.orderId}`, contactId: `zc_${order.orderId}` };
    },
  };
  const config = {
    managerGroupId: -1000000000001,
    siteBaseUrl: 'https://do-cu.me',
    zohoUrlTemplate: 'https://crm.zoho.eu/crm/tab/Potentials/{id}',
    enableTestPaymentButton: false,
  };
  const orderService = new OrderService({ store, config });
  const topicBridge = new TopicBridge({ telegram, orderService, atlasBridge, config });
  const router = new BotRouter({ telegram, orderService, topicBridge, zoho, atlasBridge, config });

  const user = { id: 4004, username: 'wizard_zoho', first_name: 'Анна' };
  const runWizardConfirm = async () => {
    await router.handleUpdate({
      update_id: 1,
      callback_query: { id: 'c1', from: user, message: { message_id: 1, chat: { id: user.id, type: 'private' } }, data: 'wiz:start' },
    });
    await router.handleUpdate({
      update_id: 2,
      callback_query: { id: 'c2', from: user, message: { message_id: 1, chat: { id: user.id, type: 'private' } }, data: 'wiz:lang:en' },
    });
    await router.handleUpdate({
      update_id: 3,
      callback_query: { id: 'c3', from: user, message: { message_id: 1, chat: { id: user.id, type: 'private' } }, data: 'wiz:doc:passport' },
    });
    await router.handleUpdate({
      update_id: 4,
      callback_query: { id: 'c4', from: user, message: { message_id: 1, chat: { id: user.id, type: 'private' } }, data: 'wiz:step_extras' },
    });
    await router.handleUpdate({
      update_id: 5,
      callback_query: { id: 'c5', from: user, message: { message_id: 1, chat: { id: user.id, type: 'private' } }, data: 'wiz:step_email' },
    });
    await router.handleUpdate({
      update_id: 6,
      message: { message_id: 2, from: user, chat: { id: user.id, type: 'private' }, text: 'anna@example.com' },
    });
    await router.handleUpdate({
      update_id: 7,
      callback_query: { id: 'c7', from: user, message: { message_id: 3, chat: { id: user.id, type: 'private' } }, data: 'wiz:confirm' },
    });
  };

  await runWizardConfirm();
  const zohoIdx = events.indexOf('zoho.upsertOrder');
  const topicIdx = events.indexOf('createForumTopic');
  assert.ok(zohoIdx >= 0 && topicIdx >= 0 && zohoIdx < topicIdx, `expected zoho before topic, got ${JSON.stringify(events)}`);
  const firstSync = events.find((e) => e && typeof e === 'object' && e.op === 'syncOrderCard');
  assert.ok(firstSync);
  assert.match(firstSync.zohoRecordId || '', /^zoho_TG-/);
  assert.match(firstSync.zohoContactId || '', /^zc_TG-/);

  const topicCardMsg = telegram.sentMessages.find((m) => m.chat?.id === config.managerGroupId);
  assert.equal(
    topicCardMsg?.replyMarkup?.inline_keyboard?.flat().some((b) => String(b.url || '').includes('crm.zoho.eu')),
    true
  );

  // Even when Zoho fails, order creation and topic sync still succeed cleanly
  shouldFailZoho = true;
  events.length = 0;
  await runWizardConfirm();
  assert.equal(events.includes('createForumTopic'), true);
  assert.equal(events.some((e) => e && typeof e === 'object' && e.op === 'syncOrderCard'), true);
});
