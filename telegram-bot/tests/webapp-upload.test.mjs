import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryOrderStore } from '../src/storage/memory-store.mjs';
import { MemoryUploadStore } from '../src/storage/upload-store.mjs';
import { OrderService } from '../src/domain/order-service.mjs';
import { SubmissionService } from '../src/domain/submission-service.mjs';
import { TopicBridge } from '../src/bot/topic-bridge.mjs';
import { SiteWebhookHandler } from '../src/http/site-webhook-handler.mjs';
import { createHttpServer } from '../src/http/server.mjs';
import { ORDER_STATUS } from '../src/domain/order-states.mjs';
import { signTelegramInitData } from '../src/webapp/init-data-auth.mjs';
import { WebAppHandler } from '../src/webapp/webapp-handler.mjs';

test('WebApp upload flow: serves UI, enforces initData/auth, uploads multi-page docs, validates delivery, syncs Zoho & Topic', async () => {
  const botToken = '123456:TEST_BOT_TOKEN';
  const nowSec = Math.floor(Date.now() / 1000);
  const ownerUser = { id: 505, username: 'client_ua', first_name: 'Олена' };
  const otherUser = { id: 999, username: 'stranger', first_name: 'Чужий' };

  const ownerInitData = signTelegramInitData({ user: ownerUser, auth_date: nowSec }, botToken);
  const strangerInitData = signTelegramInitData({ user: otherUser, auth_date: nowSec }, botToken);

  const store = new MemoryOrderStore();
  const uploadStore = new MemoryUploadStore({ maxFileBytes: 1024 * 1024 });
  const sentMessages = [];
  const sentDocumentBuffers = [];
  const zohoCalls = [];

  const telegram = {
    async sendMessage(chatId, text, opts = {}) {
      const m = { message_id: sentMessages.length + 1, chat: { id: chatId }, text, ...opts };
      sentMessages.push(m);
      return m;
    },
    async sendDocumentBuffer(chatId, buffer, filename, mimeType, opts = {}) {
      sentDocumentBuffers.push({ chatId, size: buffer.byteLength, filename, mimeType, ...opts });
      return { message_id: sentDocumentBuffers.length + 100 };
    },
    async createForumTopic(chatId, name) {
      return { message_thread_id: 8801, name, chatId };
    },
    async editForumTopic() {
      return true;
    },
  };

  const zoho = {
    async upsertOrder(order) {
      zohoCalls.push({
        op: 'upsert',
        orderId: order.orderId,
        status: order.status,
        translatorComment: order.translatorComment,
        delivery: order.delivery,
      });
      return { recordId: `zoho_${order.orderId}`, action: 'updated', dryRun: true };
    },
    async uploadAttachment(recordId, filename, buffer) {
      zohoCalls.push({ op: 'attach', recordId, filename, size: buffer.byteLength });
      return { attachmentId: `att_${filename}`, dryRun: true };
    },
  };

  const config = {
    port: 0,
    telegramBotToken: botToken,
    managerGroupId: -100555666,
    siteBaseUrl: 'https://do-cu.me',
    webappBaseUrl: 'https://bot.do-cu.me',
    webappInitDataMaxAgeSeconds: 3600,
    maxWebappFileBytes: 1024 * 1024,
    deliveryRequireForNz: true,
    deliveryRequireForPb: false,
  };

  const orderService = new OrderService({ store, config });
  const topicBridge = new TopicBridge({ telegram, orderService, config });
  const submissionService = new SubmissionService({ orderService, telegram, topicBridge, zoho, uploadStore, config });
  const siteWebhookHandler = new SiteWebhookHandler({ orderService, topicBridge, telegram, zoho, config });
  const webappHandler = new WebAppHandler({ orderService, uploadStore, submissionService, config });
  const server = createHttpServer({ config, store, siteWebhookHandler, botRouter: null, webappHandler });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. HTML page served
    const pageRes = await fetch(`${baseUrl}/webapp/upload?token=tok_paid_nz`);
    assert.equal(pageRes.status, 200);
    assert.match(pageRes.headers.get('content-type') || '', /text\/html/);
    const html = await pageRes.text();
    assert.match(html, /DOCU/);
    assert.match(html, /telegram-web-app\.js/);
    assert.match(html, /id="submitBtn"/);
    assert.match(html, /env\(safe-area-inset-bottom/);
    assert.match(html, /tg\.MainButton\.hide\(\)/);
    assert.doesNotMatch(html, /tg\.MainButton\.show\(/);
    assert.doesNotMatch(html, /tg\.MainButton\.setText\(/);
    assert.doesNotMatch(html, /tg\.MainButton\.onClick\(/);

    // Prepare 3 orders: unpaid, paid NZ, paid PB-only
    await orderService.handleOrderCreated({
      order_id: 'D-1001',
      order_token: 'tok_unpaid_123456',
      status: 'awaiting_payment',
      customer: { email: 'unpaid@example.com', consent_accepted: true },
      amount: 500,
      currency: 'UAH',
      items: [{ title: 'Паспорт (книжечка)', document_type: 'passport', target_lang: 'Англійська', notarization: true, bureau_stamp: false }],
    });

    await orderService.handleOrderCreated({
      order_id: 'D-4821',
      order_token: 'tok_paid_nz_123456',
      status: 'paid',
      customer: { email: 'olena@example.com', consent_accepted: true },
      amount: 1450,
      currency: 'UAH',
      items: [
        { title: 'Паспорт (книжечка)', document_type: 'passport', target_lang: 'Англійська', notarization: true, bureau_stamp: false },
        { title: 'Свідоцтво про народження', document_type: 'birth', target_lang: 'Англійська', notarization: false, bureau_stamp: true },
      ],
    });
    await orderService.bindTelegramUser('D-4821', ownerUser);

    await orderService.handleOrderCreated({
      order_id: 'D-4822',
      order_token: 'tok_paid_pb_123456',
      status: 'paid',
      customer: { email: 'pb@example.com', consent_accepted: true },
      amount: 700,
      currency: 'UAH',
      items: [
        { title: 'Свідоцтво про шлюб', document_type: 'marriage', target_lang: 'Польська', notarization: false, bureau_stamp: true },
      ],
    });
    await orderService.bindTelegramUser('D-4822', ownerUser);

    // 2. Auth & status checks
    const noAuth = await fetch(`${baseUrl}/api/v1/webapp/order?token=tok_paid_nz_123456`);
    assert.equal(noAuth.status, 401);

    const unpaidRes = await fetch(`${baseUrl}/api/v1/webapp/order?token=tok_unpaid_123456`, {
      headers: { 'x-telegram-init-data': ownerInitData },
    });
    assert.equal(unpaidRes.status, 403);

    const strangerRes = await fetch(`${baseUrl}/api/v1/webapp/order?token=tok_paid_nz_123456`, {
      headers: { 'x-telegram-init-data': strangerInitData },
    });
    assert.equal(strangerRes.status, 403);

    // PB-only order respects deliveryRequireForPb = false
    const pbRes = await fetch(`${baseUrl}/api/v1/webapp/order?token=tok_paid_pb_123456`, {
      headers: { 'x-telegram-init-data': ownerInitData },
    });
    assert.equal(pbRes.status, 200);
    const pbJson = await pbRes.json();
    assert.equal(pbJson.order.requiresDelivery, false);

    // Flip PB flag -> requiresDelivery becomes true immediately
    config.deliveryRequireForPb = true;
    const pbResEnabled = await fetch(`${baseUrl}/api/v1/webapp/order?token=tok_paid_pb_123456`, {
      headers: { 'x-telegram-init-data': ownerInitData },
    });
    assert.equal((await pbResEnabled.json()).order.requiresDelivery, true);
    config.deliveryRequireForPb = false;

    // NZ order requires delivery
    const nzRes = await fetch(`${baseUrl}/api/v1/webapp/order?token=tok_paid_nz_123456`, {
      headers: { 'x-telegram-init-data': ownerInitData },
    });
    assert.equal(nzRes.status, 200);
    const nzJson = await nzRes.json();
    assert.equal(nzJson.order.requiresDelivery, true);
    assert.deepEqual(nzJson.order.deliveryCertificationLabels, ['НЗ']);

    // 3. Upload multi-page passport + birth PDF + reject .exe & oversize
    const badExt = await fetch(`${baseUrl}/api/v1/webapp/upload?token=tok_paid_nz_123456&itemIndex=0`, {
      method: 'POST',
      headers: {
        'x-telegram-init-data': ownerInitData,
        'content-type': 'application/octet-stream',
        'x-file-name': encodeURIComponent('virus.exe'),
      },
      body: Buffer.from('MZ'),
    });
    assert.equal(badExt.status, 415);

    const tooBig = await fetch(`${baseUrl}/api/v1/webapp/upload?token=tok_paid_nz_123456&itemIndex=0`, {
      method: 'POST',
      headers: {
        'x-telegram-init-data': ownerInitData,
        'content-type': 'image/jpeg',
        'x-file-name': encodeURIComponent('huge.jpg'),
      },
      body: Buffer.alloc(1024 * 1024 + 10, 1),
    });
    assert.equal(tooBig.status, 413);

    const up1 = await fetch(`${baseUrl}/api/v1/webapp/upload?token=tok_paid_nz_123456&itemIndex=0`, {
      method: 'POST',
      headers: {
        'x-telegram-init-data': ownerInitData,
        'content-type': 'image/jpeg',
        'x-file-name': encodeURIComponent('Паспорт стор 1.jpg'),
      },
      body: Buffer.from('jpg-page-1'),
    });
    assert.equal(up1.status, 200);
    const doc1 = (await up1.json()).document;
    assert.equal(doc1.fileName, 'D-4821_passport_01.jpg');

    const up2 = await fetch(`${baseUrl}/api/v1/webapp/upload?token=tok_paid_nz_123456&itemIndex=0`, {
      method: 'POST',
      headers: {
        'x-telegram-init-data': ownerInitData,
        'content-type': 'image/jpeg',
        'x-file-name': encodeURIComponent('Паспорт стор 2.jpg'),
      },
      body: Buffer.from('jpg-page-2'),
    });
    assert.equal(up2.status, 200);
    const doc2 = (await up2.json()).document;
    assert.equal(doc2.fileName, 'D-4821_passport_02.jpg');

    // Upload temporary file and delete it
    const upTemp = await fetch(`${baseUrl}/api/v1/webapp/upload?token=tok_paid_nz_123456&itemIndex=1`, {
      method: 'POST',
      headers: {
        'x-telegram-init-data': ownerInitData,
        'content-type': 'application/pdf',
        'x-file-name': encodeURIComponent('wrong.pdf'),
      },
      body: Buffer.from('%PDF-wrong'),
    });
    const docTemp = (await upTemp.json()).document;
    const delRes = await fetch(`${baseUrl}/api/v1/webapp/files/${docTemp.id}?token=tok_paid_nz_123456`, {
      method: 'DELETE',
      headers: { 'x-telegram-init-data': ownerInitData },
    });
    assert.equal(delRes.status, 200);

    // Upload real birth certificate PDF
    const up3 = await fetch(`${baseUrl}/api/v1/webapp/upload?token=tok_paid_nz_123456&itemIndex=1`, {
      method: 'POST',
      headers: {
        'x-telegram-init-data': ownerInitData,
        'content-type': 'application/pdf',
        'x-file-name': encodeURIComponent('svidotstvo.pdf'),
      },
      body: Buffer.from('%PDF-1.4-real'),
    });
    assert.equal(up3.status, 200);

    // 4. Submit validation: missing delivery for NZ -> 400
    const badSubmit = await fetch(`${baseUrl}/api/v1/webapp/submit`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-telegram-init-data': ownerInitData,
      },
      body: JSON.stringify({
        token: 'tok_paid_nz_123456',
        translatorComment: 'Прізвище як у закордонному: Kovalenko',
      }),
    });
    assert.equal(badSubmit.status, 400);

    // Valid submit
    const goodSubmit = await fetch(`${baseUrl}/api/v1/webapp/submit`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-telegram-init-data': ownerInitData,
      },
      body: JSON.stringify({
        token: 'tok_paid_nz_123456',
        translatorComment: 'Прізвище як у закордонному: Kovalenko',
        deliveryMode: 'nova_poshta',
        delivery: {
          fullName: 'Коваленко Олена Іванівна',
          phone: '+380671234567',
          branch: 'Київ, відділення № 12',
        },
      }),
    });
    assert.equal(goodSubmit.status, 200);
    const submitJson = await goodSubmit.json();
    assert.equal(submitJson.ok, true);

    const finalized = await orderService.getOrderById('D-4821');
    assert.equal(finalized.status, ORDER_STATUS.DOCS_RECEIVED);
    assert.equal(finalized.documents.length, 3);
    assert.equal(finalized.translatorComment, 'Прізвище як у закордонному: Kovalenko');
    assert.match(finalized.delivery, /Нова Пошта.*Коваленко Олена Іванівна.*відділення № 12/);

    // Files pushed to manager topic & Zoho CRM + confirmation sent to client
    assert.equal(sentDocumentBuffers.length, 3);
    assert.equal(zohoCalls.filter((c) => c.op === 'attach').length, 3);
    assert.equal(
      zohoCalls.some((c) => c.op === 'upsert' && c.status === 'DOCS_RECEIVED' && c.translatorComment?.includes('Kovalenko')),
      true
    );
    assert.equal(sentMessages.some((m) => m.chat.id === 505 && /отримано/i.test(m.text)), true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
