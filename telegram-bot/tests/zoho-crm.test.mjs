import test from 'node:test';
import assert from 'node:assert/strict';
import { ZohoCrmClient } from '../src/integrations/zoho-crm.mjs';

function makeSampleOrder(overrides = {}) {
  return {
    orderId: 'DC-1042',
    orderToken: 'k9X2mP8qR4vL7nB1wZ3y',
    status: 'DOCS_RECEIVED',
    amount: 1250,
    currency: 'UAH',
    paymentId: 'wfp_987654',
    zohoRecordId: null,
    zohoContactId: null,
    customer: {
      email: 'client@example.com',
      consentAccepted: true,
      consentAt: '2026-12-15T10:30:00Z',
    },
    telegramUser: { id: 555001, username: 'olena_k', firstName: 'Олена', lastName: null },
    items: [
      {
        title: 'Переклад паспорта (DE)',
        document_type: 'passport',
        target_lang: 'DE',
        notarization: true,
        bureau_stamp: false,
        qty: 1,
        price: 1250,
      },
    ],
    translatorComment: 'Транслітерація: Olena Ivanenko',
    delivery: 'Нова Пошта: Іваненко Олена, +380501112233, Київ, відд. №12',
    documents: [{ fileName: 'passport.pdf', size: 12345 }],
    ...overrides,
  };
}

test('ZohoCrmClient operates cleanly in dry-run mode when disabled and returns validated mapped payloads', async () => {
  let called = false;
  const client = new ZohoCrmClient(
    { enabled: false, pipeline: 'Воронка продажів' },
    {
      fetchImpl: async () => {
        called = true;
        return new Response('{}', { status: 200 });
      },
    }
  );

  const res = await client.upsertOrder(makeSampleOrder({ delivery: null }));
  assert.equal(called, false);
  assert.equal(res.dryRun, true);
  assert.equal(res.recordId, 'dryrun_DC-1042');
  assert.equal(res.contactPayload.First_Name, 'Олена');
  assert.equal(res.contactPayload.Last_Name, 'DOCU #DC-1042');
  assert.equal(res.dealPayload.Pipeline, 'Воронка продажів');
  assert.equal(res.dealPayload.Stage, 'Лід в роботі');
  assert.equal(res.dealPayload.field52, 'Транслітерація: Olena Ivanenko');

  const att = await client.uploadAttachment(res.recordId, 'passport.pdf', Buffer.from('pdf'), 'application/pdf');
  assert.equal(att.dryRun, true);
  assert.equal(called, false);
});

test('ZohoCrmClient searches/creates Contact, links Deal without duplicates, and uploads attachment', async () => {
  const requests = [];
  let dealCreated = false;

  const mockFetch = async (url, options = {}) => {
    requests.push({ url: String(url), method: options.method || 'GET', body: options.body, headers: options.headers });
    const u = String(url);

    if (u.includes('/oauth/v2/token')) {
      return new Response(JSON.stringify({ access_token: 'zoho_acc_tok_1', expires_in: 3600 }), { status: 200 });
    }
    if (u.includes('/Contacts/search')) {
      return new Response(null, { status: 204 });
    }
    if (u.endsWith('/crm/v6/Contacts') && options.method === 'POST') {
      return new Response(JSON.stringify({ data: [{ status: 'success', details: { id: 'contact_111' } }] }), {
        status: 201,
      });
    }
    if (u.includes('/Contacts/contact_111') && options.method === 'PUT') {
      return new Response(JSON.stringify({ data: [{ status: 'success', details: { id: 'contact_111' } }] }), {
        status: 200,
      });
    }
    if (u.includes('/Deals/search')) {
      if (!dealCreated) {
        return new Response(null, { status: 204 });
      }
      return new Response(JSON.stringify({ data: [{ id: '9988776655' }] }), { status: 200 });
    }
    if (u.endsWith('/crm/v6/Deals') && options.method === 'POST') {
      dealCreated = true;
      return new Response(JSON.stringify({ data: [{ status: 'success', details: { id: '9988776655' } }] }), {
        status: 201,
      });
    }
    if (u.endsWith('/crm/v6/Deals/9988776655') && options.method === 'PUT') {
      return new Response(JSON.stringify({ data: [{ status: 'success', details: { id: '9988776655' } }] }), {
        status: 200,
      });
    }
    if (u.endsWith('/crm/v6/Deals/9988776655/Attachments') && options.method === 'POST') {
      return new Response(JSON.stringify({ data: [{ status: 'success', details: { id: 'att_443322' } }] }), {
        status: 200,
      });
    }
    throw new Error(`Unexpected Zoho fetch: ${options.method} ${u}`);
  };

  const client = new ZohoCrmClient(
    {
      enabled: true,
      region: 'eu',
      clientId: 'cid',
      clientSecret: 'csec',
      refreshToken: 'rtok',
      module: 'Deals',
      pipeline: 'Воронка продажів',
      orderIdField: '',
      stages: {
        AWAITING_PAYMENT: 'Новий лід',
        PAID: 'Лід в роботі',
        DOCS_RECEIVED: 'Лід в роботі',
        IN_PROGRESS: 'Замовлення в роботі',
        COMPLETED: 'Успішна угода',
      },
    },
    { fetchImpl: mockFetch }
  );

  // 1. First call creates Contact + Deal linked via Contact_Name (ignoring stale dryrun_ IDs)
  const created = await client.upsertOrder(makeSampleOrder({ zohoRecordId: 'dryrun_DC-1042', zohoContactId: 'dryrun_contact_DC-1042' }));
  assert.equal(created.action, 'created');
  assert.equal(created.recordId, '9988776655');
  assert.equal(created.contactId, 'contact_111');

  const contactReq = requests.find((r) => r.method === 'POST' && r.url.endsWith('/crm/v6/Contacts'));
  const sentContact = JSON.parse(contactReq.body).data[0];
  assert.equal(sentContact.First_Name, 'Олена');
  assert.equal(sentContact.Last_Name, 'Іваненко');
  assert.equal(sentContact.Phone, '+380501112233');
  assert.equal(sentContact.field9, 'Telegram bot');

  const dealReq = requests.find((r) => r.method === 'POST' && r.url.endsWith('/crm/v6/Deals'));
  const sentDeal = JSON.parse(dealReq.body).data[0];
  assert.deepEqual(sentDeal.Contact_Name, { id: 'contact_111' });
  assert.equal(sentDeal.Pipeline, 'Воронка продажів');
  assert.equal(sentDeal.Stage, 'Лід в роботі');
  assert.equal(sentDeal.field52, 'Транслітерація: Olena Ivanenko');
  assert.match(sentDeal.Order_Info, /НЗ/);
  assert.match(sentDeal.Order_Info, /Нова Пошта/);

  // 2. Second call updates existing Contact & Deal cleanly without duplicate OAuth token request
  const updated = await client.upsertOrder(
    makeSampleOrder({ zohoRecordId: '9988776655', zohoContactId: 'contact_111', status: 'IN_PROGRESS' })
  );
  assert.equal(updated.action, 'updated');
  assert.equal(requests.filter((r) => r.url.includes('/oauth/v2/token')).length, 1);

  // 3. Upload attachment uses FormData and EU endpoint
  const attRes = await client.uploadAttachment('9988776655', 'passport.pdf', Buffer.from('%PDF-1.4'), 'application/pdf');
  assert.equal(attRes.attachmentId, 'att_443322');
});

test('ZohoCrmClient env=sandbox isolates requests to crmsandbox.zoho.eu with sandboxRefreshToken', async () => {
  const requests = [];
  const mockFetch = async (url, options = {}) => {
    requests.push({ url: String(url), method: options.method || 'GET', body: String(options.body || '') });
    if (String(url).includes('/oauth/v2/token')) {
      return new Response(JSON.stringify({ access_token: 'sb_acc_1', expires_in: 3600 }), { status: 200 });
    }
    if (String(url).includes('/Contacts/search') || String(url).includes('/Deals/search')) {
      return new Response(null, { status: 204 });
    }
    if (String(url).endsWith('/crm/v6/Contacts')) {
      return new Response(JSON.stringify({ data: [{ details: { id: 'sb_c_1' } }] }), { status: 201 });
    }
    if (String(url).endsWith('/crm/v6/Deals')) {
      return new Response(JSON.stringify({ data: [{ details: { id: 'sb_d_1' } }] }), { status: 201 });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  const client = new ZohoCrmClient(
    {
      enabled: true,
      env: 'sandbox',
      region: 'eu',
      clientId: 'cid',
      clientSecret: 'csec',
      refreshToken: 'prod_secret_tok',
      sandboxRefreshToken: 'sandbox_secret_tok',
      pipeline: 'Воронка продажів',
    },
    { fetchImpl: mockFetch }
  );

  const res = await client.upsertOrder(makeSampleOrder({ zohoRecordId: 'dryrun_DC-1042' }));
  assert.equal(res.recordId, 'sb_d_1');
  const oauthReq = requests.find((r) => r.url.includes('/oauth/v2/token'));
  assert.match(oauthReq.body, /refresh_token=sandbox_secret_tok/);
  assert.equal(requests.some((r) => r.url.startsWith('https://crmsandbox.zoho.eu/crm/v6/')), true);
  assert.equal(requests.some((r) => r.url.startsWith('https://www.zohoapis.eu/crm/v6/')), false);
});

test('ZohoCrmClient maps payment status into Order_Info, field80, field87, and Tag for all payment states', async () => {
  const client = new ZohoCrmClient({ enabled: false, pipeline: 'Воронка продажів' });

  const awaiting = await client.upsertOrder(
    makeSampleOrder({ status: 'AWAITING_PAYMENT', paymentId: null })
  );
  assert.match(awaiting.dealPayload.Order_Info, /Статус оплати: ОЧІКУЄ ОПЛАТИ/);
  assert.match(awaiting.dealPayload.Order_Info, /Статус у боті: Очікує оплати/);
  assert.equal(awaiting.dealPayload.field80, 'Очікує оплати онлайн');
  assert.equal(awaiting.dealPayload.field87, 'DC-1042');
  assert.deepEqual(awaiting.dealPayload.Tag, [{ name: 'Очікує оплати' }]);

  const paid = await client.upsertOrder(
    makeSampleOrder({ status: 'DOCS_RECEIVED', paymentId: 'wfp_987654' })
  );
  assert.match(paid.dealPayload.Order_Info, /Статус оплати: ОПЛАЧЕНО \(wfp_987654\)/);
  assert.match(paid.dealPayload.Order_Info, /Статус у боті: Документи отримано/);
  assert.equal(paid.dealPayload.field80, 'Оплачено онлайн (WayForPay: wfp_987654)');
  assert.equal(paid.dealPayload.field87, 'DC-1042');
  assert.equal(paid.dealPayload.Expected_Amount, 1250);
  assert.equal('Amount' in paid.dealPayload, false);
  assert.equal('field91' in paid.dealPayload, false);
  assert.equal('Order_Number' in paid.dealPayload, false);
  assert.deepEqual(paid.dealPayload.Tag, [{ name: 'Оплачено' }]);

  const cancelled = await client.upsertOrder(
    makeSampleOrder({ status: 'CANCELLED', paymentId: null })
  );
  assert.match(cancelled.dealPayload.Order_Info, /Статус оплати: СКАСОВАНО/);
  assert.equal(cancelled.dealPayload.field80, 'Скасовано');
  assert.equal(cancelled.dealPayload.field87, 'DC-1042');
  assert.deepEqual(cancelled.dealPayload.Tag, [{ name: 'Скасовано' }]);

  const refunded = await client.upsertOrder(
    makeSampleOrder({ status: 'REFUNDED', paymentId: 'wfp_987654' })
  );
  assert.match(refunded.dealPayload.Order_Info, /Статус оплати: ПОВЕРНЕННЯ КОШТІВ/);
  assert.equal(refunded.dealPayload.field80, 'Повернення коштів (wfp_987654)');
  assert.equal(refunded.dealPayload.field87, 'DC-1042');
  assert.deepEqual(refunded.dealPayload.Tag, [{ name: 'Повернення' }]);
});

test('ZohoCrmClient retries PUT without Stage on RECORD_IN_BLUEPRINT and preserves payment fields', async () => {
  const dealPutBodies = [];
  const mockFetch = async (url, options = {}) => {
    const u = String(url);
    if (u.includes('/oauth/v2/token')) {
      return new Response(JSON.stringify({ access_token: 'tok_bp', expires_in: 3600 }), { status: 200 });
    }
    if (u.includes('/Contacts/contact_1') && options.method === 'PUT') {
      return new Response(JSON.stringify({ data: [{ status: 'success', details: { id: 'contact_1' } }] }), { status: 200 });
    }
    if (u.endsWith('/crm/v6/Deals/deal_bp_1') && options.method === 'PUT') {
      const parsed = JSON.parse(options.body);
      dealPutBodies.push(parsed.data[0]);
      if (parsed.data[0].Stage !== undefined) {
        return new Response(
          JSON.stringify({
            data: [
              {
                code: 'RECORD_IN_BLUEPRINT',
                details: { api_name: 'Stage', json_path: '$.data[0].Stage' },
                message: 'Stage cannot be updated as it is in blueprint',
                status: 'error',
              },
            ],
          }),
          { status: 400 }
        );
      }
      return new Response(JSON.stringify({ data: [{ status: 'success', details: { id: 'deal_bp_1' } }] }), { status: 200 });
    }
    throw new Error(`Unexpected fetch: ${options.method} ${u}`);
  };

  const client = new ZohoCrmClient(
    {
      enabled: true,
      region: 'eu',
      clientId: 'cid',
      clientSecret: 'csec',
      refreshToken: 'rtok',
      pipeline: 'Воронка продажів',
    },
    { fetchImpl: mockFetch }
  );

  const res = await client.upsertOrder(
    makeSampleOrder({
      zohoRecordId: 'deal_bp_1',
      zohoContactId: 'contact_1',
      status: 'IN_PROGRESS',
      paymentId: 'wfp_987654',
    })
  );

  assert.equal(res.action, 'updated');
  assert.equal(res.stageLockedByBlueprint, true);
  assert.equal(dealPutBodies.length, 2);
  assert.equal('Stage' in dealPutBodies[0], true);
  assert.equal('Stage' in dealPutBodies[1], false);
  assert.equal(dealPutBodies[1].field80, 'Оплачено онлайн (WayForPay: wfp_987654)');
  assert.equal(dealPutBodies[1].field87, 'DC-1042');
  assert.deepEqual(dealPutBodies[1].Tag, [{ name: 'Оплачено' }]);
  assert.match(dealPutBodies[1].Order_Info, /Статус оплати: ОПЛАЧЕНО/);
});

test('ZohoCrmClient retries PUT without Stage on MANDATORY_NOT_FOUND or INVALID_DATA', async () => {
  for (const code of ['MANDATORY_NOT_FOUND', 'INVALID_DATA']) {
    const dealPutBodies = [];
    const mockFetch = async (url, options = {}) => {
      const u = String(url);
      if (u.includes('/oauth/v2/token')) {
        return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), { status: 200 });
      }
      if (u.includes('/Contacts/contact_1') && options.method === 'PUT') {
        return new Response(JSON.stringify({ data: [{ status: 'success', details: { id: 'contact_1' } }] }), { status: 200 });
      }
      if (u.endsWith('/crm/v6/Deals/deal_1') && options.method === 'PUT') {
        const parsed = JSON.parse(options.body);
        dealPutBodies.push(parsed.data[0]);
        if (parsed.data[0].Stage !== undefined) {
          return new Response(JSON.stringify({ data: [{ code, status: 'error' }] }), { status: 400 });
        }
        return new Response(JSON.stringify({ data: [{ status: 'success', details: { id: 'deal_1' } }] }), { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${options.method} ${u}`);
    };
    const client = new ZohoCrmClient(
      { enabled: true, region: 'eu', clientId: 'c', clientSecret: 's', refreshToken: 'r', pipeline: 'Воронка продажів' },
      { fetchImpl: mockFetch }
    );
    const res = await client.upsertOrder(makeSampleOrder({ zohoRecordId: 'deal_1', zohoContactId: 'contact_1', status: 'COMPLETED' }));
    assert.equal(res.action, 'updated');
    assert.equal(dealPutBodies.length, 2);
    assert.equal('Stage' in dealPutBodies[1], false);
  }
});
