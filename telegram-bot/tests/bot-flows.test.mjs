import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryOrderStore } from '../src/storage/memory-store.mjs';
import { OrderService } from '../src/domain/order-service.mjs';
import { ORDER_STATUS } from '../src/domain/order-states.mjs';
import { ZohoCrmClient } from '../src/integrations/zoho-crm.mjs';
import { TopicBridge } from '../src/bot/topic-bridge.mjs';
import { BotRouter } from '../src/bot/bot-router.mjs';

function createFakeTelegram() {
  const sentMessages = [];
  const editedMessages = [];
  const copiedMessages = [];
  const sentDocuments = [];
  const sentDocumentBuffers = [];
  const createdTopics = [];
  const editedTopics = [];
  const closedTopics = [];
  const callbackAnswers = [];
  let nextTopicId = 9000;
  let nextMsgId = 100;

  return {
    sentMessages,
    editedMessages,
    copiedMessages,
    sentDocuments,
    sentDocumentBuffers,
    createdTopics,
    editedTopics,
    closedTopics,
    callbackAnswers,
    async sendMessage(chatId, text, opts = {}) {
      const msg = { message_id: ++nextMsgId, chat: { id: chatId }, text, ...opts };
      sentMessages.push(msg);
      return msg;
    },
    async editMessageText(chatId, messageId, text, opts = {}) {
      const msg = { message_id: messageId, chat: { id: chatId }, text, ...opts };
      editedMessages.push(msg);
      return msg;
    },
    async editMessageReplyMarkup(chatId, messageId, replyMarkup) {
      const msg = { message_id: messageId, chat: { id: chatId }, replyMarkup };
      editedMessages.push(msg);
      return msg;
    },
    async copyMessage(chatId, fromChatId, messageId, opts = {}) {
      const msg = { message_id: ++nextMsgId, chatId, fromChatId, messageId, ...opts };
      copiedMessages.push(msg);
      return { message_id: msg.message_id };
    },
    async sendDocument(chatId, fileData, opts = {}) {
      sentDocuments.push({ chatId, fileData, ...opts });
      return { message_id: ++nextMsgId };
    },
    async sendDocumentBuffer(chatId, buffer, filename, mimeType, opts = {}) {
      sentDocumentBuffers.push({ chatId, size: buffer.byteLength, filename, mimeType, ...opts });
      return { message_id: ++nextMsgId };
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
      if (fileId === 'too_big_file') {
        const err = new Error('FILE_TOO_BIG');
        err.code = 'FILE_TOO_BIG';
        throw err;
      }
      return {
        buffer: Buffer.from(`content:${fileId}`),
        filePath: `docs/${fileId}.pdf`,
        fileSize: 512,
      };
    },
  };
}

function createHarness(siteClient = null) {
  const store = new MemoryOrderStore();
  const telegram = createFakeTelegram();
  const zohoCalls = [];
  const zoho = {
    async upsertOrder(order) {
      zohoCalls.push({ op: 'upsert', orderId: order.orderId, status: order.status, delivery: order.delivery });
      return { recordId: `zoho_${order.orderId}`, action: 'created', dryRun: true };
    },
    async uploadAttachment(recordId, filename) {
      zohoCalls.push({ op: 'attach', recordId, filename });
      return { attachmentId: `att_${filename}`, dryRun: true };
    },
  };

  const config = {
    managerGroupId: -100999888,
    siteBaseUrl: 'https://do-cu.me',
    supportEmail: 'support@do-cu.me',
    maxTelegramFileBytes: 20 * 1024 * 1024,
    sitePollAttempts: 2,
    sitePollDelayMs: 1,
    zohoUrlTemplate: 'https://crm.zoho.eu/crm/tab/Potentials/{id}',
  };

  const orderService = new OrderService({ store, siteClient, config });
  const topicBridge = new TopicBridge({ telegram, orderService, config });
  const router = new BotRouter({ telegram, orderService, topicBridge, zoho, config });

  return { store, telegram, zohoCalls, orderService, topicBridge, router, config };
}

function sampleOrderPayload(overrides = {}) {
  return {
    event: 'order.created',
    event_id: 'evt_1',
    order_id: 'DC-1042',
    order_token: 'tok_valid_1234567890',
    status: 'awaiting_payment',
    customer: { email: 'client@example.com', consent_accepted: true, consent_at: '2026-12-15T10:30:00Z' },
    amount: 1250,
    currency: 'UAH',
    order_url: 'https://do-cu.me/order/tok_valid_1234567890',
    payment_url: 'https://do-cu.me/pay/tok_valid_1234567890',
    items: [
      { title: 'Переклад паспорта (DE)', document_type: 'passport', target_lang: 'DE', notarization: true, bureau_stamp: false, qty: 1, price: 1250 },
    ],
    ...overrides,
  };
}

test('Entry 1 (paid_TOKEN): paid order prompts automatically for documents; forged link is blocked', async () => {
  const { telegram, orderService, router } = createHarness();
  await orderService.handleOrderCreated(sampleOrderPayload());

  // Attempt forged paid_ link before payment
  await router.handleUpdate({
    update_id: 1,
    message: {
      message_id: 10,
      from: { id: 101, username: 'olena', first_name: 'Олена' },
      chat: { id: 101, type: 'private' },
      text: '/start paid_tok_valid_1234567890',
    },
  });
  assert.match(telegram.sentMessages.at(-1).text, /не знайдено|очікує оплати/i);

  // Payment confirmed -> paid_ link opens document upload automatically
  await orderService.handleOrderPaid({
    event: 'order.paid',
    event_id: 'evt_p1',
    order_id: 'DC-1042',
    order_token: 'tok_valid_1234567890',
    status: 'paid',
  });
  await router.handleUpdate({
    update_id: 2,
    message: {
      message_id: 11,
      from: { id: 101, username: 'olena', first_name: 'Олена' },
      chat: { id: 101, type: 'private' },
      text: '/start paid_tok_valid_1234567890',
    },
  });
  const order = await orderService.getOrderById('DC-1042');
  assert.equal(order.status, ORDER_STATUS.AWAITING_DOCS);
  assert.match(telegram.sentMessages.at(-1).text, /Надішліть.*документ/i);
});

test('Entry 2 (mgr_TOKEN): creates manager topic, relays chat both ways, and transitions on payment', async () => {
  const { telegram, orderService, router } = createHarness();
  await orderService.handleOrderCreated(sampleOrderPayload());

  await router.handleUpdate({
    update_id: 1,
    message: {
      message_id: 20,
      from: { id: 202, username: 'ivan', first_name: 'Іван' },
      chat: { id: 202, type: 'private' },
      text: '/start mgr_tok_valid_1234567890',
    },
  });

  assert.equal(telegram.createdTopics.length, 1);
  const topicId = telegram.createdTopics[0].message_thread_id;

  // Client asks a question -> relayed to manager topic
  await router.handleUpdate({
    update_id: 2,
    message: {
      message_id: 21,
      from: { id: 202, username: 'ivan' },
      chat: { id: 202, type: 'private' },
      text: 'Скільки часу триває нотаріальне засвідчення?',
    },
  });
  assert.equal(telegram.copiedMessages.some((m) => m.chatId === -100999888 && m.message_thread_id === topicId), true);

  // Manager replies in topic -> relayed back to client
  await router.handleUpdate({
    update_id: 3,
    message: {
      message_id: 22,
      from: { id: 999, is_bot: false, first_name: 'Сейл Марія' },
      chat: { id: -100999888, type: 'supergroup' },
      message_thread_id: topicId,
      text: 'Добрий день! 1-2 робочі дні.',
    },
  });
  assert.equal(telegram.copiedMessages.some((m) => m.chatId === 202 && m.messageId === 22), true);
});

test('Document upload flow handles media groups, >20MB rejection, NZ/PB delivery, Zoho sync, and manager actions', async () => {
  const { telegram, orderService, zohoCalls, router } = createHarness();
  await orderService.handleOrderCreated(sampleOrderPayload());
  await orderService.handleOrderPaid({
    event: 'order.paid',
    event_id: 'evt_p2',
    order_id: 'DC-1042',
    order_token: 'tok_valid_1234567890',
    status: 'paid',
  });

  await router.handleUpdate({
    update_id: 1,
    message: {
      message_id: 30,
      from: { id: 303, first_name: 'Анна' },
      chat: { id: 303, type: 'private' },
      text: '/start paid_tok_valid_1234567890',
    },
  });

  // Oversized file > 20MB
  await router.handleUpdate({
    update_id: 2,
    message: {
      message_id: 31,
      from: { id: 303 },
      chat: { id: 303, type: 'private' },
      document: { file_id: 'too_big_file', file_unique_id: 'u_big', file_name: 'huge.pdf', file_size: 25 * 1024 * 1024 },
    },
  });
  assert.match(telegram.sentMessages.at(-1).text, /20 МБ/);

  // Album of 2 photos (media_group_id) -> updates live checklist via editMessageText without spamming chat
  const beforeAck = telegram.sentMessages.length;
  const beforeEdit = telegram.editedMessages.length;
  await router.handleUpdate({
    update_id: 3,
    message: {
      message_id: 32,
      from: { id: 303 },
      chat: { id: 303, type: 'private' },
      media_group_id: 'alb_1',
      photo: [{ file_id: 'ph_1', file_unique_id: 'u_ph1', file_size: 1000 }],
    },
  });
  await router.handleUpdate({
    update_id: 4,
    message: {
      message_id: 33,
      from: { id: 303 },
      chat: { id: 303, type: 'private' },
      media_group_id: 'alb_1',
      photo: [{ file_id: 'ph_2', file_unique_id: 'u_ph2', file_size: 1200 }],
    },
  });
  const newClientMsgs = telegram.sentMessages.slice(beforeAck).filter((m) => m.chat.id === 303);
  const newClientEdits = telegram.editedMessages.slice(beforeEdit).filter((m) => m.chat.id === 303);
  assert.equal(newClientMsgs.length, 0);
  assert.ok(newClientEdits.length >= 1);
  assert.match(newClientEdits.at(-1).text, /Усього завантажено:\s*<b>2<\/b>/);

  // Client clicks "Усі документи надіслано" -> NZ/PB triggers delivery question
  await router.handleUpdate({
    update_id: 5,
    callback_query: {
      id: 'cb_1',
      from: { id: 303 },
      message: { message_id: 34, chat: { id: 303, type: 'private' } },
      data: 'docs_done:DC-1042',
    },
  });
  assert.match(telegram.sentMessages.at(-1).text, /НЗ|ПБ|Нова Пошта|доставк/i);

  // Client enters Nova Poshta delivery details
  await router.handleUpdate({
    update_id: 6,
    message: {
      message_id: 35,
      from: { id: 303 },
      chat: { id: 303, type: 'private' },
      text: 'Нова Пошта, Львів, відд. 5, +380671234567',
    },
  });

  let order = await orderService.getOrderById('DC-1042');
  assert.equal(order.status, ORDER_STATUS.DOCS_RECEIVED);
  assert.equal(zohoCalls.some((c) => c.op === 'upsert' && c.status === 'DOCS_RECEIVED'), true);
  assert.equal(zohoCalls.filter((c) => c.op === 'attach').length, 2);

  // Manager clicks "Прийняти в роботу (ПМ)"
  const topicId = order.topicId;
  await router.handleUpdate({
    update_id: 7,
    callback_query: {
      id: 'cb_2',
      from: { id: 999 },
      message: { message_id: 36, chat: { id: -100999888, type: 'supergroup' }, message_thread_id: topicId },
      data: 'mgr_accept:DC-1042',
    },
  });
  order = await orderService.getOrderById('DC-1042');
  assert.equal(order.status, ORDER_STATUS.IN_PROGRESS);
});

test('Plain /start without payload finds existing order by email', async () => {
  const { telegram, orderService, router } = createHarness();
  await orderService.handleOrderCreated(sampleOrderPayload());

  await router.handleUpdate({
    update_id: 1,
    message: {
      message_id: 40,
      from: { id: 404, first_name: 'Петро' },
      chat: { id: 404, type: 'private' },
      text: '/start',
    },
  });
  assert.match(telegram.sentMessages.at(-1).text, /Email/i);

  await router.handleUpdate({
    update_id: 2,
    message: {
      message_id: 41,
      from: { id: 404 },
      chat: { id: 404, type: 'private' },
      text: 'client@example.com',
    },
  });
  assert.match(telegram.sentMessages.at(-1).text, /DC-1042/);
});

test('Live checklist supports slot switching, undo last file, translator comment, web_app button, and /start direct', async () => {
  const { telegram, orderService, router, config } = createHarness();
  config.webappBaseUrl = 'https://bot.do-cu.me';

  await orderService.handleOrderCreated(
    sampleOrderPayload({
      order_id: 'D-9001',
      order_token: 'tok_multi_doc_1234',
      status: 'paid',
      items: [
        { title: 'Паспорт (книжечка)', document_type: 'passport', target_lang: 'Англійська', notarization: false, bureau_stamp: true, qty: 1, price: 600 },
        { title: 'Диплом', document_type: 'diploma', target_lang: 'Англійська', notarization: false, bureau_stamp: false, qty: 1, price: 650 },
      ],
    })
  );

  await router.handleUpdate({
    update_id: 10,
    message: {
      message_id: 50,
      from: { id: 707, username: 'multi', first_name: 'Марія' },
      chat: { id: 707, type: 'private' },
      text: '/start paid_tok_multi_doc_1234',
    },
  });

  const welcomeMsg = telegram.sentMessages.at(-1);
  const flatButtons = welcomeMsg.replyMarkup.inline_keyboard.flat();
  assert.equal(flatButtons.some((b) => b.web_app?.url?.includes('/webapp/upload?token=tok_multi_doc_1234')), true);

  // Switch active slot to Диплом (index 1)
  await router.handleUpdate({
    update_id: 11,
    callback_query: {
      id: 'cb_slot',
      from: { id: 707 },
      message: { message_id: welcomeMsg.message_id, chat: { id: 707, type: 'private' } },
      data: 'slot:D-9001:1',
    },
  });

  // Upload photo into slot 1, then undo
  await router.handleUpdate({
    update_id: 12,
    message: {
      message_id: 51,
      from: { id: 707 },
      chat: { id: 707, type: 'private' },
      photo: [{ file_id: 'dip_1', file_unique_id: 'u_dip1', file_size: 800 }],
    },
  });
  let order = await orderService.getOrderById('D-9001');
  assert.equal(order.documents[0].itemIndex, 1);

  await router.handleUpdate({
    update_id: 13,
    callback_query: {
      id: 'cb_undo',
      from: { id: 707 },
      message: { message_id: welcomeMsg.message_id, chat: { id: 707, type: 'private' } },
      data: 'undo_doc:D-9001',
    },
  });
  order = await orderService.getOrderById('D-9001');
  assert.equal(order.documents.length, 0);

  // Re-upload photo + add translator comment
  await router.handleUpdate({
    update_id: 14,
    message: {
      message_id: 52,
      from: { id: 707 },
      chat: { id: 707, type: 'private' },
      photo: [{ file_id: 'dip_2', file_unique_id: 'u_dip2', file_size: 900 }],
    },
  });
  await router.handleUpdate({
    update_id: 15,
    callback_query: {
      id: 'cb_comment',
      from: { id: 707 },
      message: { message_id: welcomeMsg.message_id, chat: { id: 707, type: 'private' } },
      data: 'add_comment:D-9001',
    },
  });
  await router.handleUpdate({
    update_id: 16,
    message: {
      message_id: 53,
      from: { id: 707 },
      chat: { id: 707, type: 'private' },
      text: 'Транслітерація: Mariia Shevchenko',
    },
  });
  order = await orderService.getOrderById('D-9001');
  assert.equal(order.translatorComment, 'Транслітерація: Mariia Shevchenko');

  // PB-only order finalizes WITHOUT asking Nova Poshta when deliveryRequireForPb=false
  await router.handleUpdate({
    update_id: 17,
    callback_query: {
      id: 'cb_done_pb',
      from: { id: 707 },
      message: { message_id: welcomeMsg.message_id, chat: { id: 707, type: 'private' } },
      data: 'docs_done:D-9001',
    },
  });
  order = await orderService.getOrderById('D-9001');
  assert.equal(order.status, ORDER_STATUS.DOCS_RECEIVED);

  // /start direct from site header opens consultation topic without email
  const topicsBefore = telegram.createdTopics.length;
  await router.handleUpdate({
    update_id: 18,
    message: {
      message_id: 54,
      from: { id: 808, username: 'direct_user', first_name: 'Олег' },
      chat: { id: 808, type: 'private' },
      text: '/start direct',
    },
  });
  assert.equal(telegram.createdTopics.length, topicsBefore + 1);
  assert.match(telegram.sentMessages.at(-1).text, /менеджер/i);
});

test('Manager clicking mgr_accept from PAID updates dryrun ID to real Zoho ID, swaps button status, and blocks duplicate clicks', async () => {
  const { telegram, orderService, zohoCalls, router } = createHarness();
  await orderService.handleOrderCreated(
    sampleOrderPayload({
      order_id: 'D-7777',
      order_token: 'tok_mgr_accept_777',
      status: 'paid',
      zoho_record_id: 'dryrun_D-7777',
    })
  );
  const topic = await router.clientHandlers.topicBridge.ensureOrderTopic(await orderService.getOrderById('D-7777'));
  const cardMsg = telegram.sentMessages.at(-1);

  // 1. Click "Прийняти в роботу (ПМ)" from PAID status
  await router.handleUpdate({
    update_id: 20,
    callback_query: {
      id: 'cb_accept_1',
      from: { id: 999, first_name: 'Адмін' },
      message: {
        message_id: cardMsg.message_id,
        chat: { id: -100999888, type: 'supergroup' },
        message_thread_id: topic,
        text: cardMsg.text,
      },
      data: 'mgr_accept:D-7777',
    },
  });

  const updated = await orderService.getOrderById('D-7777');
  assert.equal(updated.status, ORDER_STATUS.IN_PROGRESS);
  assert.equal(updated.zohoRecordId, 'zoho_D-7777');

  // Original message keyboard must no longer contain mgr_accept and must display status + Zoho CRM URL
  const editedCard = telegram.editedMessages.find((m) => m.message_id === cardMsg.message_id);
  assert.ok(editedCard);
  const editedButtons = editedCard.replyMarkup.inline_keyboard.flat();
  assert.equal(editedButtons.some((b) => String(b.callback_data || '').startsWith('mgr_accept:')), false);
  assert.equal(editedButtons.some((b) => b.callback_data === 'mgr_noop:in_progress'), true);
  assert.equal(editedButtons.some((b) => String(b.url || '').includes('zoho_D-7777')), true);

  // 2. Duplicate click on stale mgr_accept must NOT hit Zoho again
  const zohoCallsBefore = zohoCalls.length;
  await router.handleUpdate({
    update_id: 21,
    callback_query: {
      id: 'cb_accept_dup',
      from: { id: 999, first_name: 'Адмін' },
      message: {
        message_id: cardMsg.message_id,
        chat: { id: -100999888, type: 'supergroup' },
        message_thread_id: topic,
      },
      data: 'mgr_accept:D-7777',
    },
  });
  assert.equal(zohoCalls.length, zohoCallsBefore);
  assert.match(telegram.callbackAnswers.at(-1).text, /вже прийнято/i);
});

test('MANAGER_CONSULT allows client photo/document relay (<=20MB) to topic & Atlas without paid checklist, while AWAITING_PAYMENT still requires payment', async () => {
  const { telegram, orderService, topicBridge, router } = createHarness();
  const atlasCalls = [];
  topicBridge.atlasBridge = {
    isConfigured: () => true,
    async syncOrderCard(order, opts = {}) {
      atlasCalls.push({ op: 'card', orderId: order.orderId, status: order.status, ...opts });
    },
    async syncClientMessage(order, message) {
      atlasCalls.push({ op: 'client_msg', orderId: order.orderId, messageId: message.message_id });
    },
    async syncManagerMessage() {},
  };

  // 1. Direct consultation (/start direct -> MANAGER_CONSULT)
  const directUser = { id: 901, username: 'consult_client', first_name: 'Ігор' };
  await router.handleUpdate({
    update_id: 100,
    message: {
      message_id: 1,
      from: directUser,
      chat: { id: 901, type: 'private' },
      text: '/start direct',
    },
  });

  const directOrder = await orderService.getActiveOrder(901);
  assert.equal(directOrder.status, ORDER_STATUS.MANAGER_CONSULT);
  const sentBefore = telegram.sentMessages.length;

  // Send photo in MANAGER_CONSULT -> relayed to topic + Atlas, no unpaid prompt, no paid checklist
  await router.handleUpdate({
    update_id: 101,
    message: {
      message_id: 2,
      from: directUser,
      chat: { id: 901, type: 'private' },
      photo: [{ file_id: 'ph_small', file_unique_id: 'u_ph_s', file_size: 12000 }],
    },
  });

  // Send PDF document (<=20MB) in MANAGER_CONSULT -> relayed to topic + Atlas
  await router.handleUpdate({
    update_id: 102,
    message: {
      message_id: 3,
      from: directUser,
      chat: { id: 901, type: 'private' },
      document: { file_id: 'doc_ok', file_unique_id: 'u_doc_ok', file_name: 'passport.pdf', file_size: 500_000 },
    },
  });

  assert.equal(telegram.copiedMessages.length, 2);
  assert.equal(telegram.copiedMessages[0].messageId, 2);
  assert.equal(telegram.copiedMessages[1].messageId, 3);
  assert.equal(atlasCalls.filter((c) => c.op === 'client_msg').length, 2);
  assert.equal(telegram.sentMessages.length, sentBefore);
  assert.equal((await orderService.getOrderById(directOrder.orderId)).documents.length, 0);

  // 2. Oversized document (>20MB) in MANAGER_CONSULT -> rejected with 20 MB message, NOT relayed
  await router.handleUpdate({
    update_id: 103,
    message: {
      message_id: 4,
      from: directUser,
      chat: { id: 901, type: 'private' },
      document: { file_id: 'doc_big', file_unique_id: 'u_doc_big', file_name: 'huge.pdf', file_size: 25 * 1024 * 1024 },
    },
  });
  assert.equal(telegram.copiedMessages.length, 2);
  assert.match(telegram.sentMessages.at(-1).text, /20 МБ/);

  // 3. Unpaid order in AWAITING_PAYMENT (client did NOT click manager consultation) -> still blocked with payment button
  const unpaidUser = { id: 902, username: 'unpaid_client', first_name: 'Марія' };
  await orderService.handleOrderCreated(
    sampleOrderPayload({
      event_id: 'evt_unpaid_902',
      order_id: 'TG-9020',
      order_token: 'tok_unpaid_9020',
      status: 'awaiting_payment',
    })
  );
  await orderService.bindTelegramUser('TG-9020', unpaidUser);
  const copiedBeforeUnpaid = telegram.copiedMessages.length;

  await router.handleUpdate({
    update_id: 104,
    message: {
      message_id: 10,
      from: unpaidUser,
      chat: { id: 902, type: 'private' },
      photo: [{ file_id: 'ph_unpaid', file_unique_id: 'u_ph_unpaid', file_size: 10000 }],
    },
  });
  assert.equal(telegram.copiedMessages.length, copiedBeforeUnpaid);
  assert.match(telegram.sentMessages.at(-1).text, /не підтверджено/i);
  assert.equal(
    telegram.sentMessages.at(-1).replyMarkup?.inline_keyboard?.flat().some((b) => /Оплатити замовлення/i.test(b.text)),
    true
  );

  // 4. Client clicks ask_mgr:TG-9020 -> transitions to MANAGER_CONSULT, updates topic, subsequent photo relays cleanly
  await router.handleUpdate({
    update_id: 105,
    callback_query: {
      id: 'cb_ask_mgr_9020',
      from: unpaidUser,
      message: { message_id: 11, chat: { id: 902, type: 'private' } },
      data: 'ask_mgr:TG-9020',
    },
  });
  const afterAsk = await orderService.getOrderById('TG-9020');
  assert.equal(afterAsk.status, ORDER_STATUS.MANAGER_CONSULT);
  assert.equal(atlasCalls.some((c) => c.op === 'card' && c.orderId === 'TG-9020' && c.status === ORDER_STATUS.MANAGER_CONSULT), true);
  const sentAfterAsk = telegram.sentMessages.length;

  await router.handleUpdate({
    update_id: 106,
    message: {
      message_id: 12,
      from: unpaidUser,
      chat: { id: 902, type: 'private' },
      photo: [{ file_id: 'ph_consult_9020', file_unique_id: 'u_ph_c_9020', file_size: 15000 }],
    },
  });
  assert.equal(telegram.copiedMessages.length, copiedBeforeUnpaid + 1);
  assert.equal(telegram.copiedMessages.at(-1).messageId, 12);
  assert.equal(atlasCalls.some((c) => c.op === 'client_msg' && c.orderId === 'TG-9020' && c.messageId === 12), true);
  assert.equal(telegram.sentMessages.length, sentAfterAsk);
  assert.equal((await orderService.getOrderById('TG-9020')).documents.length, 0);
});
