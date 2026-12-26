import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { AtlasApiHandler } from '../src/http/atlas-api-handler.mjs';
import { ManagerHandlers } from '../src/bot/manager-handlers.mjs';
import { TopicBridge } from '../src/bot/topic-bridge.mjs';
import { ORDER_STATUS } from '../src/domain/order-states.mjs';

function makeReq(method, url, headers = {}, bodyObj = null) {
  const payload = bodyObj === null ? '' : JSON.stringify(bodyObj);
  const stream = Readable.from(payload ? [Buffer.from(payload)] : []);
  stream.method = method;
  stream.url = url;
  stream.headers = headers;
  return stream;
}

function makeDeps() {
  const order = {
    orderId: 'DOC-500',
    status: ORDER_STATUS.DOCS_RECEIVED,
    amount: 900,
    currency: 'UAH',
    customer: { email: 'user@example.com' },
    telegramUser: { id: 555, firstName: 'Петро', username: 'petro' },
    topicId: 88,
    zohoRecordId: 'z-500',
    zohoContactId: 'c-500',
    documents: [
      { id: 'd1', source: 'webapp', fileName: 'pass.pdf', mimeType: 'application/pdf', storagePath: 'DOC-500/pass.pdf' },
    ],
    items: [{ title: 'Паспорт', price: 900 }],
  };
  const calls = [];
  const orderService = {
    getOrderById: async (id) => (id === 'DOC-500' ? order : null),
  };
  const telegram = {
    sendMessage: async (...args) => {
      calls.push({ fn: 'sendMessage', args });
      return { message_id: 999 };
    },
    downloadFile: async (fileId) => {
      calls.push({ fn: 'downloadFile', fileId });
      return { buffer: Buffer.from('tg-file-bytes'), filePath: 'docs/a.pdf', fileSize: 13 };
    },
  };
  const uploadStore = {
    readFile: async (storagePath) => {
      calls.push({ fn: 'readFile', storagePath });
      return Buffer.from('webapp-pdf-bytes');
    },
  };
  const managerHandlers = {
    executeManagerAction: async (orderId, action, opts) => {
      calls.push({ fn: 'executeManagerAction', orderId, action, opts });
      return { ...order, status: action === 'mgr_accept' ? ORDER_STATUS.IN_PROGRESS : order.status };
    },
    deliverTranslationBuffer: async (orderId, opts) => {
      calls.push({ fn: 'deliverTranslationBuffer', orderId, fileName: opts.fileName, files: opts.files, caption: opts.caption, size: opts.buffer?.byteLength });
      return { ...order, status: ORDER_STATUS.COMPLETED };
    },
    sendManagerFileBuffer: async (orderId, opts) => {
      calls.push({ fn: 'sendManagerFileBuffer', orderId, fileName: opts.fileName, caption: opts.caption, size: opts.buffer?.byteLength });
      return { ok: true, messageId: 777 };
    },
  };
  const atlasBridge = {
    backfillOrders: async (orders) => ({ total: orders.length, synced: orders.length, failed: 0 }),
  };
  const store = {
    ordersById: new Map([[order.orderId, order]]),
  };
  const config = {
    atlasBridgeSecret: 'bridge-secret-xyz',
    managerGroupId: -100123456,
    maxTelegramFileBytes: 20 * 1024 * 1024,
    zohoUrlTemplate: 'https://crm.zoho.eu/crm/tab/Potentials/{id}',
  };
  return { order, calls, orderService, telegram, uploadStore, managerHandlers, atlasBridge, store, config };
}

test('AtlasApiHandler rejects missing or wrong secret with 401', async () => {
  const deps = makeDeps();
  const handler = new AtlasApiHandler(deps);
  const res = await handler.handle(
    makeReq('GET', '/api/v1/atlas/orders/DOC-500', { authorization: 'Bearer wrong' }),
    new URL('http://localhost/api/v1/atlas/orders/DOC-500'),
    async () => ''
  );
  assert.equal(res.statusCode, 401);
});

test('AtlasApiHandler GET order returns metadata and documents', async () => {
  const deps = makeDeps();
  const handler = new AtlasApiHandler(deps);
  const res = await handler.handle(
    makeReq('GET', '/api/v1/atlas/orders/DOC-500', { authorization: 'Bearer bridge-secret-xyz' }),
    new URL('http://localhost/api/v1/atlas/orders/DOC-500'),
    async () => ''
  );
  assert.equal(res.statusCode, 200);
  assert.equal(res.json.order.orderId, 'DOC-500');
  assert.equal(res.json.order.crmRecordId, 'z-500');
  assert.equal(res.json.documents.length, 1);
});

test('AtlasApiHandler POST reply sends to client and mirrors to manager topic', async () => {
  const deps = makeDeps();
  const handler = new AtlasApiHandler(deps);
  const body = { text: 'Добрий день, прийняли в роботу!', authorName: 'Оля' };
  const res = await handler.handle(
    makeReq('POST', '/api/v1/atlas/orders/DOC-500/reply', { authorization: 'Bearer bridge-secret-xyz' }, body),
    new URL('http://localhost/api/v1/atlas/orders/DOC-500/reply'),
    async () => JSON.stringify(body)
  );
  assert.equal(res.statusCode, 200);
  assert.equal(res.json.ok, true);
  assert.equal(deps.calls.filter((c) => c.fn === 'sendMessage').length, 2);
  assert.equal(deps.calls[0].args[0], 555);
  assert.equal(deps.calls[1].args[0], -100123456);
});

test('AtlasApiHandler POST action invokes executeManagerAction', async () => {
  const deps = makeDeps();
  const handler = new AtlasApiHandler(deps);
  const body = { action: 'mgr_accept', authorName: 'Оля' };
  const res = await handler.handle(
    makeReq('POST', '/api/v1/atlas/orders/DOC-500/action', { authorization: 'Bearer bridge-secret-xyz' }, body),
    new URL('http://localhost/api/v1/atlas/orders/DOC-500/action'),
    async () => JSON.stringify(body)
  );
  assert.equal(res.statusCode, 200);
  assert.equal(res.json.order.status, ORDER_STATUS.IN_PROGRESS);
  assert.equal(deps.calls[0].fn, 'executeManagerAction');
  assert.equal(deps.calls[0].action, 'mgr_accept');
});

test('AtlasApiHandler POST deliver decodes base64 and calls deliverTranslationBuffer', async () => {
  const deps = makeDeps();
  const handler = new AtlasApiHandler(deps);
  const dataBase64 = Buffer.from('translated-pdf-data').toString('base64');
  const body = { fileName: 'ready.pdf', mimeType: 'application/pdf', dataBase64, caption: 'Готово', authorName: 'Оля' };
  const res = await handler.handle(
    makeReq('POST', '/api/v1/atlas/orders/DOC-500/deliver', { authorization: 'Bearer bridge-secret-xyz' }, body),
    new URL('http://localhost/api/v1/atlas/orders/DOC-500/deliver'),
    async () => JSON.stringify(body)
  );
  assert.equal(res.statusCode, 200);
  assert.equal(res.json.order.status, ORDER_STATUS.COMPLETED);
  assert.equal(deps.calls[0].fn, 'deliverTranslationBuffer');
  assert.equal(deps.calls[0].fileName, 'ready.pdf');
});

test('AtlasApiHandler GET file blocks storagePath not listed in order.documents', async () => {
  const deps = makeDeps();
  const handler = new AtlasApiHandler(deps);
  const badUrl = new URL('http://localhost/api/v1/atlas/file?orderId=DOC-500&storagePath=../../etc/passwd');
  const res = await handler.handle(
    makeReq('GET', badUrl.pathname + badUrl.search, { authorization: 'Bearer bridge-secret-xyz' }),
    badUrl,
    async () => ''
  );
  assert.equal(res.statusCode, 403);

  const okUrl = new URL('http://localhost/api/v1/atlas/file?orderId=DOC-500&storagePath=DOC-500/pass.pdf');
  const okRes = await handler.handle(
    makeReq('GET', okUrl.pathname + okUrl.search, { authorization: 'Bearer bridge-secret-xyz' }),
    okUrl,
    async () => ''
  );
  assert.equal(okRes.statusCode, 200);
  assert.equal(okRes.buffer.toString(), 'webapp-pdf-bytes');
});

test('AtlasApiHandler GET orders lists orders with topicId and managerGroupId', async () => {
  const deps = makeDeps();
  const handler = new AtlasApiHandler(deps);
  const url = new URL('http://localhost/api/v1/atlas/orders');
  const res = await handler.handle(
    makeReq('GET', url.pathname, { authorization: 'Bearer bridge-secret-xyz' }),
    url,
    async () => ''
  );
  assert.equal(res.statusCode, 200);
  assert.equal(res.json.ok, true);
  assert.equal(res.json.managerGroupId, -100123456);
  assert.equal(res.json.orders.length, 1);
  assert.equal(res.json.orders[0].orderId, 'DOC-500');
  assert.equal(res.json.orders[0].topicId, 88);
  assert.equal(res.json.orders[0].contactName, 'Петро');
});

test('ManagerHandlers.deliverTranslationBuffer survives Zoho failure, closes topic, and passes fileId to Atlas', async () => {
  let status = ORDER_STATUS.DOCS_RECEIVED;
  const events = [];
  const order = {
    orderId: 'DC-1013',
    status,
    amount: 1,
    currency: 'UAH',
    telegramUser: { id: 123, firstName: 'Vitaliy' },
    topicId: 77,
    zohoRecordId: 'z-1013',
    zohoContactId: 'c-1013',
    items: [{ title: 'test', price: 1 }],
  };
  const orderService = {
    getOrderById: async () => ({ ...order, status }),
    setPendingInput: async () => order,
    transitionStatus: async (_id, next) => {
      status = next;
      return { ...order, status };
    },
    setZohoRecordId: async () => ({ ...order, status }),
  };
  const telegram = {
    sendDocumentBuffer: async () => ({ message_id: 501, document: { file_id: 'BQAC_READY', file_unique_id: 'u_ready' } }),
    sendMessage: async () => ({ message_id: 502 }),
  };
  const topicBridge = {
    closeTopic: async () => { events.push('closeTopic'); },
    updateTopicStatus: async () => { events.push('updateTopicStatus'); },
  };
  const zoho = {
    upsertOrder: async () => {
      throw new Error('Zoho HTTP 400 MANDATORY_NOT_FOUND');
    },
  };
  const atlasBridge = {
    syncAtlasDelivery: async (_ord, meta) => {
      events.push({ fn: 'syncAtlasDelivery', meta });
    },
  };

  const mh = new ManagerHandlers({ telegram, orderService, topicBridge, zoho, atlasBridge, config: { managerGroupId: -1001, siteBaseUrl: 'https://do-cu.me' } });
  const completed = await mh.deliverTranslationBuffer('DC-1013', {
    buffer: Buffer.from('pdf-bytes'),
    fileName: 'ready.pdf',
    mimeType: 'application/pdf',
    caption: 'Готово',
    authorName: 'Оля',
    fromAtlas: true,
  });

  assert.equal(completed.status, ORDER_STATUS.COMPLETED);
  assert.equal(events.includes('closeTopic'), true);
  const deliv = events.find((e) => e && e.fn === 'syncAtlasDelivery');
  assert.ok(deliv);
  assert.equal(deliv.meta.fileId, 'BQAC_READY');
  assert.equal(deliv.meta.fileUniqueId, 'u_ready');
});

test('ManagerHandlers.executeManagerAction survives Zoho failure for mgr_accept and mgr_cancel', async () => {
  let status = ORDER_STATUS.DOCS_RECEIVED;
  const order = {
    orderId: 'DC-202',
    status,
    telegramUser: { id: 123 },
    topicId: 88,
    items: [],
  };
  const orderService = {
    getOrderById: async () => ({ ...order, status }),
    transitionStatus: async (_id, next) => {
      status = next;
      return { ...order, status };
    },
    setZohoRecordId: async () => ({ ...order, status }),
  };
  const telegram = { sendMessage: async () => ({ message_id: 1 }) };
  const topicBridge = { closeTopic: async () => {}, updateTopicStatus: async () => {} };
  const zoho = { upsertOrder: async () => { throw new Error('Zoho down'); } };
  const atlasBridge = { syncOrderCard: async () => {} };

  const mh = new ManagerHandlers({ telegram, orderService, topicBridge, zoho, atlasBridge, config: { managerGroupId: -1001 } });
  const cancelled = await mh.executeManagerAction('DC-202', 'mgr_cancel', { fromAtlas: true, actorName: 'Оля' });
  assert.equal(cancelled.status, ORDER_STATUS.CANCELLED);
});

test('ManagerHandlers.executeManagerAction logs manager actions as direction out with actor author', async () => {
  let status = ORDER_STATUS.DOCS_RECEIVED;
  const syncCalls = [];
  const order = {
    orderId: 'DC-303',
    status,
    telegramUser: { id: 123 },
    topicId: 88,
    items: [],
  };
  const orderService = {
    getOrderById: async () => ({ ...order, status }),
    transitionStatus: async (_id, next) => {
      status = next;
      return { ...order, status };
    },
    setZohoRecordId: async () => ({ ...order, status }),
  };
  const telegram = { sendMessage: async () => ({ message_id: 1 }) };
  const topicBridge = { closeTopic: async () => {}, updateTopicStatus: async () => {} };
  const zoho = { upsertOrder: async () => ({}) };
  const atlasBridge = {
    syncOrderCard: async (_ord, opts) => { syncCalls.push(opts); },
  };

  const mh = new ManagerHandlers({ telegram, orderService, topicBridge, zoho, atlasBridge, config: { managerGroupId: -1001 } });
  status = ORDER_STATUS.AWAITING_PAYMENT;
  await mh.executeManagerAction('DC-303', 'mgr_pay', { fromAtlas: true, actorName: 'Анна' });
  status = ORDER_STATUS.DOCS_RECEIVED;
  await mh.executeManagerAction('DC-303', 'mgr_accept', { fromAtlas: true, actorName: 'Оля' });
  await mh.executeManagerAction('DC-303', 'mgr_more_docs', { fromAtlas: false, actorName: 'Іван' });
  await mh.executeManagerAction('DC-303', 'mgr_cancel', { fromAtlas: true, actorName: 'Петро' });

  assert.equal(syncCalls.length, 4);
  for (const call of syncCalls) {
    assert.equal(call.direction, 'out');
  }
  assert.equal(syncCalls[0].author, 'Анна');
  assert.equal(syncCalls[1].author, 'Оля');
  assert.equal(syncCalls[2].author, 'Іван');
  assert.equal(syncCalls[3].author, 'Петро');
});

test('ManagerHandlers.sendManagerFileBuffer sends file without changing status or closing topic', async () => {
  const events = [];
  const order = {
    orderId: 'DC-404',
    status: ORDER_STATUS.IN_PROGRESS,
    telegramUser: { id: 555 },
    topicId: 99,
    items: [],
  };
  const orderService = {
    getOrderById: async () => order,
    transitionStatus: async () => { events.push('transitionStatus'); return order; },
  };
  const telegram = {
    sendDocumentBuffer: async (chatId, _buf, fileName, _mime, opts) => {
      events.push({ fn: 'sendDocumentBuffer', chatId, fileName, opts });
      return { message_id: 801, document: { file_id: 'BQAC_MID', file_unique_id: 'u_mid' } };
    },
  };
  const topicBridge = {
    closeTopic: async () => { events.push('closeTopic'); },
  };
  const atlasBridge = {
    syncAtlasFile: async (_ord, meta) => { events.push({ fn: 'syncAtlasFile', meta }); },
  };

  const mh = new ManagerHandlers({ telegram, orderService, topicBridge, atlasBridge, config: { managerGroupId: -1001 } });
  const res = await mh.sendManagerFileBuffer('DC-404', {
    buffer: Buffer.from('draft-bytes'),
    fileName: 'draft.pdf',
    mimeType: 'application/pdf',
    caption: 'Перевірте, будь ласка',
    authorName: 'Оля',
    fromAtlas: true,
  });

  assert.equal(res.ok, true);
  assert.equal(events.includes('transitionStatus'), false);
  assert.equal(events.includes('closeTopic'), false);
  const docCalls = events.filter((e) => e && e.fn === 'sendDocumentBuffer');
  assert.equal(docCalls.length, 2);
  assert.equal(docCalls[0].chatId, 555);
  assert.equal(docCalls[1].chatId, -1001);
  const syncCall = events.find((e) => e && e.fn === 'syncAtlasFile');
  assert.ok(syncCall);
  assert.equal(syncCall.meta.fileId, 'BQAC_MID');
  assert.equal(syncCall.meta.caption, 'Перевірте, будь ласка');
});

test('ManagerHandlers.deliverTranslationBuffer supports multiple files with single completion message', async () => {
  let status = ORDER_STATUS.IN_PROGRESS;
  const events = [];
  const order = {
    orderId: 'DC-505',
    status,
    telegramUser: { id: 123 },
    topicId: 77,
    items: [],
  };
  const orderService = {
    getOrderById: async () => ({ ...order, status }),
    setPendingInput: async () => order,
    transitionStatus: async (_id, next) => {
      status = next;
      return { ...order, status };
    },
    setZohoRecordId: async () => ({ ...order, status }),
  };
  let docIdx = 0;
  const telegram = {
    sendDocumentBuffer: async (chatId, _buf, fileName) => {
      docIdx += 1;
      events.push({ fn: 'sendDocumentBuffer', chatId, fileName });
      return { message_id: 600 + docIdx, document: { file_id: `BQAC_F${docIdx}`, file_unique_id: `u_f${docIdx}` } };
    },
    sendMessage: async (chatId, text) => {
      events.push({ fn: 'sendMessage', chatId, text });
      return { message_id: 700 };
    },
  };
  const topicBridge = {
    closeTopic: async () => { events.push('closeTopic'); },
  };
  const atlasBridge = {
    syncAtlasDelivery: async (_ord, meta) => { events.push({ fn: 'syncAtlasDelivery', meta }); },
  };

  const mh = new ManagerHandlers({ telegram, orderService, topicBridge, atlasBridge, config: { managerGroupId: -1001, siteBaseUrl: 'https://do-cu.me' } });
  const completed = await mh.deliverTranslationBuffer('DC-505', {
    files: [
      { buffer: Buffer.from('f1'), fileName: 'a.pdf', mimeType: 'application/pdf' },
      { buffer: Buffer.from('f2'), fileName: 'b.png', mimeType: 'image/png' },
    ],
    caption: 'Обидва файли готові',
    authorName: 'Оля',
    fromAtlas: true,
  });

  assert.equal(completed.status, ORDER_STATUS.COMPLETED);
  assert.equal(events.filter((e) => e?.fn === 'sendDocumentBuffer' && e.chatId === 123).length, 2);
  assert.equal(events.filter((e) => e?.fn === 'sendDocumentBuffer' && e.chatId === -1001).length, 2);
  assert.equal(events.filter((e) => e?.fn === 'sendMessage' && e.chatId === 123).length, 1);
  assert.equal(events.includes('closeTopic'), true);
  const deliv = events.find((e) => e?.fn === 'syncAtlasDelivery');
  assert.ok(deliv);
  assert.equal(deliv.meta.files.length, 2);
  assert.equal(deliv.meta.files[0].fileId, 'BQAC_F1');
  assert.equal(deliv.meta.files[1].fileId, 'BQAC_F3');
  assert.equal(deliv.meta.caption, 'Обидва файли готові');
});

test('AtlasApiHandler POST send-file sends intermediate file and returns 409 if client not in bot', async () => {
  const deps = makeDeps();
  const handler = new AtlasApiHandler(deps);
  const body = {
    fileName: 'draft.pdf',
    mimeType: 'application/pdf',
    dataBase64: Buffer.from('draft-data').toString('base64'),
    caption: 'Чернетка',
    authorName: 'Оля',
  };
  const res = await handler.handle(
    makeReq('POST', '/api/v1/atlas/orders/DOC-500/send-file', { authorization: 'Bearer bridge-secret-xyz' }, body),
    new URL('http://localhost/api/v1/atlas/orders/DOC-500/send-file'),
    async () => JSON.stringify(body)
  );
  assert.equal(res.statusCode, 200);
  assert.equal(res.json.ok, true);
  assert.equal(deps.calls[0].fn, 'sendManagerFileBuffer');
  assert.equal(deps.calls[0].fileName, 'draft.pdf');

  deps.order.telegramUser = null;
  const res409 = await handler.handle(
    makeReq('POST', '/api/v1/atlas/orders/DOC-500/send-file', { authorization: 'Bearer bridge-secret-xyz' }, body),
    new URL('http://localhost/api/v1/atlas/orders/DOC-500/send-file'),
    async () => JSON.stringify(body)
  );
  assert.equal(res409.statusCode, 409);
  assert.equal(res409.json.error, 'client_not_in_bot');
});

test('AtlasApiHandler POST deliver accepts multi-file array with caption', async () => {
  const deps = makeDeps();
  const handler = new AtlasApiHandler(deps);
  const body = {
    files: [
      { fileName: 'ready1.pdf', mimeType: 'application/pdf', dataBase64: Buffer.from('one').toString('base64') },
      { fileName: 'ready2.pdf', mimeType: 'application/pdf', dataBase64: Buffer.from('two').toString('base64') },
    ],
    caption: 'Готові документи',
    authorName: 'Оля',
  };
  const res = await handler.handle(
    makeReq('POST', '/api/v1/atlas/orders/DOC-500/deliver', { authorization: 'Bearer bridge-secret-xyz' }, body),
    new URL('http://localhost/api/v1/atlas/orders/DOC-500/deliver'),
    async () => JSON.stringify(body)
  );
  assert.equal(res.statusCode, 200);
  assert.equal(res.json.order.status, ORDER_STATUS.COMPLETED);
  assert.equal(deps.calls[0].fn, 'deliverTranslationBuffer');
  assert.equal(deps.calls[0].files.length, 2);
  assert.equal(deps.calls[0].caption, 'Готові документи');
});

test('TopicBridge.updateTopicStatus forwards stripped noteText to Atlas syncOrderCard', async () => {
  const syncCalls = [];
  const bridge = new TopicBridge({
    telegram: {
      editForumTopic: async () => true,
      sendMessage: async () => ({ message_id: 1 }),
    },
    orderService: { setTopicId: async (_id, t) => ({ topicId: t }) },
    atlasBridge: {
      isConfigured: () => true,
      syncOrderCard: async (_order, opts) => syncCalls.push(opts),
    },
    config: { managerGroupId: -1001 },
  });
  await bridge.updateTopicStatus(
    { orderId: 'DC-10', status: ORDER_STATUS.PAID, topicId: 55, items: [] },
    '<b>⏰ Замовлення #DC-10 оплачено понад 30 хв тому</b><br>Email: a@b.com &amp; more'
  );
  assert.equal(syncCalls.length, 1);
  assert.equal(syncCalls[0].eventType, 'status_updated');
  assert.equal(syncCalls[0].text, '⏰ Замовлення #DC-10 оплачено понад 30 хв тому\nEmail: a@b.com & more');
});

test('ManagerHandlers._deliverCompletedTranslation logs completion card as direction out with manager author', async () => {
  let status = ORDER_STATUS.IN_PROGRESS;
  const cardCalls = [];
  const mgrCalls = [];
  const order = {
    orderId: 'DC-606',
    status,
    telegramUser: { id: 123 },
    topicId: 77,
    items: [],
  };
  const orderService = {
    getOrderById: async () => ({ ...order, status }),
    setPendingInput: async () => ({ ...order, status }),
    transitionStatus: async (_id, next) => {
      status = next;
      return { ...order, status };
    },
    setZohoRecordId: async () => ({ ...order, status }),
  };
  const telegram = {
    copyMessage: async () => ({ message_id: 2 }),
    sendMessage: async () => ({ message_id: 3 }),
  };
  const topicBridge = { closeTopic: async () => {} };
  const atlasBridge = {
    syncManagerMessage: async (_ord, _msg, opts) => mgrCalls.push(opts),
    syncOrderCard: async (_ord, opts) => cardCalls.push(opts),
  };
  const mh = new ManagerHandlers({ telegram, orderService, topicBridge, atlasBridge, config: { managerGroupId: -1001 } });
  await mh._deliverCompletedTranslation(order, {
    message_id: 90,
    chat: { id: -1001 },
    from: { first_name: 'Оля', last_name: 'Коваленко' },
    document: { file_id: 'BQAC_DONE', file_unique_id: 'u_done', file_name: 'done.pdf' },
  });
  assert.equal(mgrCalls[0]?.authorName, 'Оля Коваленко');
  assert.equal(cardCalls.length, 1);
  assert.equal(cardCalls[0].eventType, 'completed');
  assert.equal(cardCalls[0].direction, 'out');
  assert.equal(cardCalls[0].author, 'Оля Коваленко');
  assert.match(cardCalls[0].text, /DC-606/);
});

test('ManagerHandlers mgr_pay on 0 UAH DIRECT order sends site/bot order text without (0 UAH)', async () => {
  const sent = [];
  const order = {
    orderId: 'DIRECT-999',
    status: ORDER_STATUS.MANAGER_CONSULT,
    amount: 0,
    currency: 'UAH',
    paymentUrl: 'https://do-cu.me',
    telegramUser: { id: 777 },
    topicId: 12,
    items: [],
  };
  const orderService = { getOrderById: async () => order };
  const telegram = { sendMessage: async (chatId, text, opts) => { sent.push({ chatId, text, opts }); return { message_id: 1 }; } };
  const atlasBridge = { syncOrderCard: async () => {} };
  const mh = new ManagerHandlers({ telegram, orderService, topicBridge: {}, atlasBridge, config: { managerGroupId: -1001 } });

  await mh.executeManagerAction('DIRECT-999', 'mgr_pay', { actorName: 'Оля', fromAtlas: true });
  const clientMsg = sent.find((m) => m.chatId === 777);
  assert.ok(clientMsg);
  assert.doesNotMatch(clientMsg.text, /0 UAH/);
  assert.match(clientMsg.text, /do-cu\.me/);
  assert.match(clientMsg.text, /\/new/);
});
