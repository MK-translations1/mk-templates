import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildContactPayload,
  buildDealPayload,
  extractClientIdentity,
  validateZohoPayloads,
} from '../src/integrations/zoho-mapper.mjs';

test('extractClientIdentity & buildContactPayload handle order WITHOUT delivery using Клієнт / DOCU #<orderId>', () => {
  const orderWithTgFirst = {
    orderId: 'TG-3912',
    status: 'AWAITING_PAYMENT',
    amount: 1300,
    currency: 'UAH',
    customer: { email: 'vitalii@example.com', consentAccepted: true },
    telegramUser: { id: 505, username: 'vit_k', firstName: 'Віталій', lastName: null },
    delivery: null,
    items: [{ title: 'Паспорт', target_lang: 'Англійська', notarization: false, bureau_stamp: false, qty: 1, price: 500 }],
  };

  const identity = extractClientIdentity(orderWithTgFirst);
  assert.equal(identity.firstName, 'Віталій');
  assert.equal(identity.lastName, 'DOCU #TG-3912');

  const contact = buildContactPayload(orderWithTgFirst);
  assert.equal(contact.First_Name, 'Віталій');
  assert.equal(contact.Last_Name, 'DOCU #TG-3912');
  assert.equal(contact.Email, 'vitalii@example.com');
  assert.equal(contact.Telegram, 'https://t.me/vit_k');
  assert.equal(contact.field4, '@vit_k');
  assert.equal(contact.field8, 'Бот DOCU');
  assert.equal(contact.field9, 'Telegram bot');
  assert.equal(contact.field10, 'Телеграм бот');
  assert.equal(contact.Contact_Type, 'B2C');

  // Even when client has not entered Telegram yet (site order without delivery)
  const siteOrderNoTg = {
    orderId: 'D-4821',
    status: 'PAID',
    amount: 500,
    currency: 'UAH',
    customer: { email: 'site@example.com', consentAccepted: true },
    telegramUser: null,
    delivery: null,
    items: [],
  };
  const fallbackContact = buildContactPayload(siteOrderNoTg);
  assert.equal(fallbackContact.First_Name, 'Клієнт');
  assert.equal(fallbackContact.Last_Name, 'DOCU #D-4821');
  assert.equal(fallbackContact.field8, 'Бот DOCU');
});

test('extractClientIdentity parses Nova Poshta delivery name and phone when present', () => {
  const orderWithDelivery = {
    orderId: 'D-4821',
    status: 'DOCS_RECEIVED',
    amount: 1450,
    currency: 'UAH',
    customer: { email: 'olena@example.com', consentAccepted: true },
    telegramUser: { id: 707, username: 'olena_tg', firstName: 'Олена' },
    delivery: 'Нова Пошта: Коваленко Олена Іванівна, +380671234567, Київ, відділення № 12',
    translatorComment: 'Прізвище: Olena Kovalenko',
    items: [
      { title: 'Паспорт (книжечка)', target_lang: 'Англійська', notarization: true, bureau_stamp: false, qty: 1, price: 1300 },
    ],
  };

  const identity = extractClientIdentity(orderWithDelivery);
  assert.equal(identity.firstName, 'Олена');
  assert.equal(identity.lastName, 'Коваленко');
  assert.equal(identity.phone, '+380671234567');

  const contact = buildContactPayload(orderWithDelivery);
  assert.equal(contact.Phone, '+380671234567');

  const deal = buildDealPayload(orderWithDelivery, {
    contactId: 'contact_999',
    pipeline: 'Воронка продажів',
    stages: { DOCS_RECEIVED: 'Лід в роботі' },
  });

  assert.equal(deal.Pipeline, 'Воронка продажів');
  assert.equal(deal.Stage, 'Лід в роботі');
  assert.deepEqual(deal.Contact_Name, { id: 'contact_999' });
  assert.equal(deal.Currency, 'UAH');
  assert.equal(deal.Expected_Amount, 1450);
  assert.equal(deal.field87, 'D-4821');
  assert.equal('Amount' in deal, false);
  assert.equal('field91' in deal, false);
  assert.equal('Order_Number' in deal, false);
  assert.equal(deal.Product_Type, 'Переклад');
  assert.equal(deal.Service_Subtype, 'Нотаріальне засвідчення');
  assert.equal(contact.field8, 'Бот DOCU');
  assert.equal(deal.field, 'Бот DOCU');
  assert.equal(deal.field1, 'Telegram bot');
  assert.equal(deal.field52, 'Прізвище: Olena Kovalenko');
  assert.equal('Description' in deal, false);
  assert.match(deal.Order_Info, /#D-4821/);
  assert.match(deal.Order_Info, /Нова Пошта/);

  const validation = validateZohoPayloads(contact, deal);
  assert.equal(validation.valid, true);
  assert.deepEqual(validation.errors, []);
});

test('validateZohoPayloads catches missing mandatory fields', () => {
  const res = validateZohoPayloads({ First_Name: '', Last_Name: 'Test' }, { Deal_Name: '', Stage: '', Pipeline: '' });
  assert.equal(res.valid, false);
  assert.equal(res.errors.length >= 3, true);
});
