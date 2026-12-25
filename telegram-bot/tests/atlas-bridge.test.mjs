import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AtlasBridge,
  buildOrderMeta,
  extractClientName,
  extractClientPhone,
  extractOrderDocumentAttachments,
  extractTelegramAttachments,
  extractWebAppAttachments,
  mapOrderStatusToAtlasStage,
} from '../src/integrations/atlas-bridge.mjs';
import { ORDER_STATUS } from '../src/domain/order-states.mjs';

test('mapOrderStatusToAtlasStage maps Docume order statuses to Atlas stages', () => {
  assert.equal(mapOrderStatusToAtlasStage(ORDER_STATUS.AWAITING_PAYMENT), 'new_lead');
  assert.equal(mapOrderStatusToAtlasStage(ORDER_STATUS.MANAGER_CONSULT), 'new_lead');
  assert.equal(mapOrderStatusToAtlasStage(ORDER_STATUS.PAID), 'in_work');
  assert.equal(mapOrderStatusToAtlasStage(ORDER_STATUS.AWAITING_DOCS), 'in_work');
  assert.equal(mapOrderStatusToAtlasStage(ORDER_STATUS.DOCS_RECEIVED), 'in_work');
  assert.equal(mapOrderStatusToAtlasStage(ORDER_STATUS.IN_PROGRESS), 'order_in_work');
  assert.equal(mapOrderStatusToAtlasStage(ORDER_STATUS.COMPLETED), 'won');
  assert.equal(mapOrderStatusToAtlasStage(ORDER_STATUS.CANCELLED), 'lost');
  assert.equal(mapOrderStatusToAtlasStage(ORDER_STATUS.REFUNDED), 'lost');
});

test('extractClientName never returns orderId and prefers full name, username, then email', () => {
  assert.equal(
    extractClientName({
      orderId: 'DOC-1001',
      telegramUser: { id: 1, firstName: 'Олена', lastName: 'Коваль', username: 'olena_k' },
      customer: { email: 'olena@example.com' },
    }),
    'Олена Коваль'
  );
  assert.equal(
    extractClientName({
      orderId: 'DOC-1002',
      telegramUser: { id: 2, username: 'ivan_p' },
      customer: { email: 'ivan@example.com' },
    }),
    '@ivan_p'
  );
  assert.equal(
    extractClientName({
      orderId: 'DOC-1003',
      telegramUser: null,
      customer: { email: 'maria.smith@example.com' },
    }),
    'maria.smith'
  );
  assert.equal(
    extractClientName({
      orderId: 'DOC-1004',
      telegramUser: null,
      customer: {},
    }),
    'Клієнт Do-cu.me'
  );
});

test('buildOrderMeta builds normalized metadata with Zoho URL', () => {
  const order = {
    orderId: 'DOC-2026-42',
    status: ORDER_STATUS.DOCS_RECEIVED,
    amount: 1450,
    currency: 'UAH',
    customer: { email: 'client@example.com', phone: '+380671112233' },
    zohoRecordId: '987654321',
    zohoContactId: '123456789',
    delivery: 'Нова Пошта №5',
    translatorComment: 'Як у паспорті',
    documents: [{ id: 'd1', fileName: 'passport.pdf' }],
    items: [{ title: 'Паспорт', target_lang: 'EN', price: 1450, notarization: true, bureau_stamp: false }],
  };
  const meta = buildOrderMeta(order, 'https://crm.zoho.eu/crm/tab/Potentials/{id}');
  assert.equal(meta.orderId, 'DOC-2026-42');
  assert.equal(meta.status, ORDER_STATUS.DOCS_RECEIVED);
  assert.equal(meta.amount, 1450);
  assert.equal(meta.email, 'client@example.com');
  assert.equal(meta.phone, '+380671112233');
  assert.equal(meta.crmRecordId, '987654321');
  assert.equal(meta.crmContactId, '123456789');
  assert.equal(meta.zohoUrl, 'https://crm.zoho.eu/crm/tab/Potentials/987654321');
  assert.equal(meta.documentsCount, 1);
  assert.equal(meta.items.length, 1);
});

test('extractTelegramAttachments and extractWebAppAttachments build docume media refs', () => {
  const tgAtts = extractTelegramAttachments(
    {
      document: { file_id: 'BQACAgIAAxk', file_unique_id: 'uniq1', file_name: 'diploma.pdf', mime_type: 'application/pdf', file_size: 4096 },
    },
    'DOC-10',
    'docu_me_bot'
  );
  assert.equal(tgAtts.length, 1);
  assert.deepEqual(tgAtts[0], {
    id: 'docu:DOC-10:uniq1',
    name: 'diploma.pdf',
    type: 'document',
    mimeType: 'application/pdf',
    size: 4096,
    ref: { kind: 'docume', instance: 'docu_me_bot', orderId: 'DOC-10', fileId: 'BQACAgIAAxk' },
  });

  const waAtts = extractWebAppAttachments(
    [{ id: 'wa1', source: 'webapp', fileName: 'scan.jpg', mimeType: 'image/jpeg', fileSize: 2048, storagePath: 'DOC-10/scan.jpg' }],
    'DOC-10',
    'docu_me_bot'
  );
  assert.equal(waAtts.length, 1);
  assert.deepEqual(waAtts[0], {
    id: 'docu:DOC-10:wa1',
    name: 'scan.jpg',
    type: 'image',
    mimeType: 'image/jpeg',
    size: 2048,
    ref: { kind: 'docume', instance: 'docu_me_bot', orderId: 'DOC-10', storagePath: 'DOC-10/scan.jpg' },
  });
});

test('AtlasBridge syncClientMessage sends expected payload with Bearer auth', async () => {
  const calls = [];
  const bridge = new AtlasBridge({
    ingestUrl: 'https://atlas-worker.example/ingest/docume',
    ingestSecret: 'secret-123',
    instance: 'docu_me_bot',
    zohoUrlTemplate: 'https://crm.zoho.eu/crm/tab/Potentials/{id}',
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  });

  assert.equal(bridge.isConfigured(), true);
  const order = {
    orderId: 'DOC-99',
    status: ORDER_STATUS.PAID,
    amount: 500,
    currency: 'UAH',
    customer: { email: 'anna@example.com' },
    telegramUser: { id: 777, firstName: 'Анна', username: 'anna_tg' },
    zohoRecordId: 'z-1',
    zohoContactId: 'c-1',
    items: [{ title: 'Свідоцтво', target_lang: 'DE', price: 500 }],
  };

  const res = await bridge.syncClientMessage(order, {
    message_id: 123,
    text: 'Добрий день, ось файл',
    date: 1700000000,
  });
  assert.equal(res.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://atlas-worker.example/ingest/docume');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer secret-123');
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.instance, 'docu_me_bot');
  assert.equal(body.externalChatId, 'docu:DOC-99');
  assert.equal(body.direction, 'in');
  assert.equal(body.contactName, 'Анна');
  assert.equal(body.text, 'Добрий день, ось файл');
  assert.equal(body.documeMeta.orderId, 'DOC-99');
  assert.equal(body.documeMeta.crmContactId, 'c-1');
  assert.equal(body.documeMeta.crmRecordId, 'z-1');
});

test('AtlasBridge swallows network errors and returns ok: false', async () => {
  const bridge = new AtlasBridge({
    ingestUrl: 'https://atlas-worker.example/ingest/docume',
    ingestSecret: 'secret-123',
    fetchImpl: async () => {
      throw new Error('network down');
    },
    logger: { warn: () => {}, error: () => {} },
  });
  const res = await bridge.syncOrderCard({ orderId: 'DOC-1', status: ORDER_STATUS.PAID, amount: 100, currency: 'UAH', customer: {} });
  assert.equal(res.ok, false);
  assert.match(res.error, /network down/);
});

test('extractClientPhone prefers customer.phone and falls back to Nova Poshta delivery', () => {
  assert.equal(
    extractClientPhone({ customer: { phone: '+380671112233' }, delivery: 'Нова Пошта: Іван, 0991234567' }),
    '+380671112233'
  );
  assert.equal(
    extractClientPhone({ customer: {}, delivery: 'Нова Пошта: Шевченко Анастасія, 380996279408, Харків, 151 відділення' }),
    '+380996279408'
  );
  assert.equal(
    extractClientPhone({ customer: {}, delivery: 'Нова Пошта: Петренко Олена, 099 123 45 67, Київ' }),
    '+380991234567'
  );
  assert.equal(extractClientPhone({ customer: {}, delivery: 'Самовивіз із офісу бюро' }), null);
});

test('extractOrderDocumentAttachments handles both webapp and telegram docs', () => {
  const order = {
    orderId: 'DC-1024',
    documents: [
      { id: 'd1', source: 'webapp', fileName: 'scan.png', mimeType: 'image/png', fileSize: 1000, storagePath: 'DC-1024/scan.png' },
      { id: 'd2', source: 'telegram', fileName: 'doc.pdf', mimeType: 'application/pdf', fileSize: 2000, fileId: 'BQAC123', fileUniqueId: 'u2' },
    ],
  };
  const atts = extractOrderDocumentAttachments(order, 'docu_me_bot');
  assert.equal(atts.length, 2);
  assert.equal(atts[0].id, 'docu:DC-1024:d1');
  assert.equal(atts[0].type, 'image');
  assert.equal(atts[0].ref.storagePath, 'DC-1024/scan.png');
  assert.equal(atts[1].id, 'docu:DC-1024:u2');
  assert.equal(atts[1].type, 'document');
  assert.equal(atts[1].ref.fileId, 'BQAC123');
});

test('backfillOrders includes delivery phone and document attachments on card', async () => {
  const bodies = [];
  const bridge = new AtlasBridge({
    ingestUrl: 'https://atlas-worker.example/ingest/docume',
    ingestSecret: 'secret-123',
    instance: 'docu_me_bot',
    fetchImpl: async (_url, init) => {
      bodies.push(JSON.parse(init.body));
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  });
  const res = await bridge.backfillOrders([
    {
      orderId: 'DC-1024',
      status: ORDER_STATUS.AWAITING_DOCS,
      amount: 2,
      currency: 'UAH',
      customer: { email: 'nsevcenko738@gmail.com' },
      telegramUser: { id: 8285, firstName: 'Anastasiia' },
      delivery: 'Нова Пошта: Шевченко Анастасія, 380996279408, Харків, 151 відділення',
      documents: [
        { id: 'd1', source: 'webapp', fileName: 'DC-1024_test_01.png', mimeType: 'image/png', fileSize: 2774928, storagePath: 'DC-1024/test.png' },
      ],
      items: [{ title: 'test', price: 2 }],
    },
  ]);
  assert.deepEqual(res, { total: 1, synced: 1, failed: 0 });
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].externalMsgId, 'docu:DC-1024:card');
  assert.equal(bodies[0].phone, '+380996279408');
  assert.equal(bodies[0].documeMeta.phone, '+380996279408');
  assert.equal(bodies[0].attachments.length, 1);
  assert.equal(bodies[0].attachments[0].name, 'DC-1024_test_01.png');
});

test('syncAtlasDelivery includes attachment ref when fileId is provided', async () => {
  const bodies = [];
  const bridge = new AtlasBridge({
    ingestUrl: 'https://atlas-worker.example/ingest/docume',
    ingestSecret: 'secret-123',
    instance: 'docu_me_bot',
    fetchImpl: async (_url, init) => {
      bodies.push(JSON.parse(init.body));
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  });
  await bridge.syncAtlasDelivery(
    { orderId: 'DC-1013', status: ORDER_STATUS.COMPLETED, amount: 1, currency: 'UAH', customer: {} },
    { fileName: 'ready.pdf', mimeType: 'application/pdf', fileSize: 1234, caption: 'Готово', authorName: 'Оля', fileId: 'BQAC_DELIV', fileUniqueId: 'u_deliv' }
  );
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].direction, 'out');
  assert.equal(bodies[0].attachments.length, 1);
  assert.deepEqual(bodies[0].attachments[0], {
    id: 'docu:DC-1013:u_deliv',
    name: 'ready.pdf',
    type: 'document',
    mimeType: 'application/pdf',
    size: 1234,
    ref: { kind: 'docume', instance: 'docu_me_bot', orderId: 'DC-1013', fileId: 'BQAC_DELIV' },
  });
});

test('syncOrderCard defaults to direction in and supports direction out with custom author', async () => {
  const bodies = [];
  const bridge = new AtlasBridge({
    ingestUrl: 'https://atlas-worker.example/ingest/docume',
    ingestSecret: 'secret-123',
    instance: 'docu_me_bot',
    fetchImpl: async (_url, init) => {
      bodies.push(JSON.parse(init.body));
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  });
  const order = { orderId: 'DC-300', status: ORDER_STATUS.IN_PROGRESS, amount: 500, currency: 'UAH', customer: {} };

  await bridge.syncOrderCard(order, { eventType: 'order_updated', text: 'Картка' });
  assert.equal(bodies[0].direction, 'in');
  assert.equal(bodies[0].author, 'Do-cu.me');

  await bridge.syncOrderCard(order, {
    eventType: 'mgr_accept',
    text: '✅ Замовлення прийнято в роботу (ПМ).',
    direction: 'out',
    author: 'Оля',
  });
  assert.equal(bodies[1].direction, 'out');
  assert.equal(bodies[1].author, 'Оля');
  assert.equal(bodies[1].text, '✅ Замовлення прийнято в роботу (ПМ).');
});

test('syncAtlasDelivery supports multiple files array with caption', async () => {
  const bodies = [];
  const bridge = new AtlasBridge({
    ingestUrl: 'https://atlas-worker.example/ingest/docume',
    ingestSecret: 'secret-123',
    instance: 'docu_me_bot',
    fetchImpl: async (_url, init) => {
      bodies.push(JSON.parse(init.body));
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  });
  await bridge.syncAtlasDelivery(
    { orderId: 'DC-1050', status: ORDER_STATUS.COMPLETED, amount: 100, currency: 'UAH', customer: {} },
    {
      caption: 'Переклад готовий',
      authorName: 'Оля',
      files: [
        { fileName: 'part1.pdf', mimeType: 'application/pdf', fileSize: 111, fileId: 'BQAC_1', fileUniqueId: 'u_1' },
        { fileName: 'scan2.png', mimeType: 'image/png', fileSize: 222, fileId: 'BQAC_2', fileUniqueId: 'u_2' },
      ],
    }
  );
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].direction, 'out');
  assert.equal(bodies[0].author, 'Оля');
  assert.equal(bodies[0].attachments.length, 2);
  assert.equal(bodies[0].attachments[0].name, 'part1.pdf');
  assert.equal(bodies[0].attachments[0].ref.fileId, 'BQAC_1');
  assert.equal(bodies[0].attachments[1].name, 'scan2.png');
  assert.equal(bodies[0].attachments[1].type, 'image');
  assert.equal(bodies[0].attachments[1].ref.fileId, 'BQAC_2');
  assert.match(bodies[0].text, /part1\.pdf/);
  assert.match(bodies[0].text, /scan2\.png/);
  assert.match(bodies[0].text, /Переклад готовий/);
});

test('syncAtlasFile sends outgoing non-closing file message with attachment ref', async () => {
  const bodies = [];
  const bridge = new AtlasBridge({
    ingestUrl: 'https://atlas-worker.example/ingest/docume',
    ingestSecret: 'secret-123',
    instance: 'docu_me_bot',
    fetchImpl: async (_url, init) => {
      bodies.push(JSON.parse(init.body));
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  });
  await bridge.syncAtlasFile(
    { orderId: 'DC-1051', status: ORDER_STATUS.IN_PROGRESS, amount: 100, currency: 'UAH', customer: {} },
    {
      fileName: 'draft.pdf',
      mimeType: 'application/pdf',
      fileSize: 555,
      caption: 'Чернетка на перевірку',
      authorName: 'Марія',
      fileId: 'BQAC_DRAFT',
      fileUniqueId: 'u_draft',
    }
  );
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].direction, 'out');
  assert.equal(bodies[0].author, 'Марія');
  assert.match(bodies[0].externalMsgId, /^docu:DC-1051:file:/);
  assert.equal(bodies[0].text, 'Чернетка на перевірку');
  assert.doesNotMatch(bodies[0].text, /Готовий переклад/);
  assert.equal(bodies[0].attachments.length, 1);
  assert.equal(bodies[0].attachments[0].ref.fileId, 'BQAC_DRAFT');
});
