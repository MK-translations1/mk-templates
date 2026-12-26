import { ORDER_STATUS, isPaidOrBeyond } from '../domain/order-states.mjs';

const ALLOWED_CURRENCIES = new Set(['UAH', 'USD', 'EUR']);

const DEFAULT_STAGES = Object.freeze({
  AWAITING_PAYMENT: 'Новий лід',
  MANAGER_CONSULT: 'Новий лід',
  PAID: 'Лід в роботі',
  AWAITING_DOCS: 'Лід в роботі',
  DOCS_RECEIVED: 'Лід в роботі',
  IN_PROGRESS: 'Замовлення в роботі',
  COMPLETED: 'Успішна угода',
  CANCELLED: 'Програна угода',
  REFUNDED: 'Програна угода',
});

const BOT_STATUS_LABELS = Object.freeze({
  [ORDER_STATUS.AWAITING_PAYMENT]: 'Очікує оплати',
  [ORDER_STATUS.MANAGER_CONSULT]: 'Консультація з менеджером',
  [ORDER_STATUS.PAID]: 'Оплачено',
  [ORDER_STATUS.AWAITING_DOCS]: 'Очікуємо файли клієнта',
  [ORDER_STATUS.DOCS_RECEIVED]: 'Документи отримано',
  [ORDER_STATUS.IN_PROGRESS]: 'У роботі (ПМ)',
  [ORDER_STATUS.COMPLETED]: 'Виконано',
  [ORDER_STATUS.CANCELLED]: 'Скасовано',
  [ORDER_STATUS.REFUNDED]: 'Повернення коштів',
});

/**
 * Derives human-readable payment status, Zoho `field80`, and Zoho `Tag`
 * from order lifecycle state and paymentId without requiring Zoho schema changes.
 */
export function buildPaymentMeta(order) {
  const status = order?.status || ORDER_STATUS.AWAITING_PAYMENT;
  const currency = ALLOWED_CURRENCIES.has(order?.currency) ? order.currency : 'UAH';
  const amount = Number(order?.amount || 0);
  const payId = String(order?.paymentId || '').trim();
  const botStatusLabel = BOT_STATUS_LABELS[status] || status;

  if (status === ORDER_STATUS.REFUNDED) {
    return {
      paymentStatusLine: `ПОВЕРНЕННЯ КОШТІВ${payId ? ` (${payId})` : ''}`,
      paymentTerms: payId ? `Повернення коштів (${payId})` : 'Повернення коштів',
      paymentTag: 'Повернення',
      botStatusLabel,
    };
  }
  if (status === ORDER_STATUS.CANCELLED) {
    return {
      paymentStatusLine: 'СКАСОВАНО',
      paymentTerms: 'Скасовано',
      paymentTag: 'Скасовано',
      botStatusLabel,
    };
  }
  if (isPaidOrBeyond(status) || Boolean(payId)) {
    const idNote = payId ? ` (${payId})` : '';
    return {
      paymentStatusLine: `ОПЛАЧЕНО${idNote} — ${amount} ${currency}`,
      paymentTerms: payId ? `Оплачено онлайн (WayForPay: ${payId})` : 'Оплачено онлайн',
      paymentTag: 'Оплачено',
      botStatusLabel,
    };
  }
  return {
    paymentStatusLine: `ОЧІКУЄ ОПЛАТИ — ${amount} ${currency}`,
    paymentTerms: 'Очікує оплати онлайн',
    paymentTag: 'Очікує оплати',
    botStatusLabel,
  };
}

function trimLimit(val, maxLen) {
  return String(val || '').trim().slice(0, maxLen);
}

function formatCartForOrderInfo(order) {
  if (!Array.isArray(order.items) || order.items.length === 0) return 'Послуги перекладу (без деталей)';
  return order.items
    .map((item, idx) => {
      const flags = [];
      if (item.notarization) flags.push('НЗ');
      if (item.bureau_stamp) flags.push('ПБ');
      const flagStr = flags.length ? ` [${flags.join(', ')}]` : '';
      const langStr = item.target_lang ? ` (${item.target_lang})` : '';
      return `${idx + 1}. ${item.title}${langStr}${flagStr} x${item.qty || 1} — ${item.price || 0} ${order.currency || 'UAH'}`;
    })
    .join('\n');
}

/**
 * Extracts client First_Name, Last_Name and Phone from Nova Poshta delivery string
 * or Telegram profile. When client has no delivery and no lastName, assigns
 * Last_Name = "DOCU #<orderId>" so managers can locate the topic immediately.
 */
export function extractClientIdentity(order) {
  const directPhone = String(order?.customer?.phone || '').trim().replace(/[^\d+]/g, '');
  const deliveryStr = String(order?.delivery || '').trim();
  const phoneMatch = deliveryStr.match(/(\+?\d[\d\s()-]{8,17}\d)/);
  const deliveryPhone = phoneMatch ? phoneMatch[1].replace(/[^\d+]/g, '') : '';
  const phone = directPhone || deliveryPhone;

  let deliveryFirst = '';
  let deliveryLast = '';
  if (deliveryStr && /^Нова Пошта:/i.test(deliveryStr)) {
    const body = deliveryStr.replace(/^Нова Пошта:\s*/i, '');
    const firstChunk = body.split(',')[0].trim();
    const words = firstChunk.split(/\s+/).filter(Boolean);
    if (words.length >= 2 && !/\d/.test(firstChunk)) {
      // Format stored by Mini App: "Прізвище Ім'я По-батькові"
      deliveryLast = words[0];
      deliveryFirst = words[1];
    }
  }

  const tgFirst = String(order?.telegramUser?.firstName || '').trim();
  const tgLast = String(order?.telegramUser?.lastName || '').trim();

  const isFallbackFirstName = !deliveryFirst && !tgFirst;
  const isFallbackLastName = !deliveryLast && !tgLast;
  const firstName = trimLimit(deliveryFirst || tgFirst || 'Клієнт', 40);
  const lastName = trimLimit(deliveryLast || tgLast || `DOCU #${order?.orderId || 'NEW'}`, 80);

  return {
    firstName,
    lastName,
    phone: phone ? trimLimit(phone, 50) : '',
    isFallbackFirstName,
    isFallbackLastName,
  };
}

/**
 * Maps a Do-cu.me v2 order to Zoho CRM Contacts payload (layout Standard).
 */
export function buildContactPayload(order) {
  const identity = extractClientIdentity(order);
  const email = String(order?.customer?.email || '').trim();
  const username = String(order?.telegramUser?.username || '').trim().replace(/^@/, '');
  const tgId = order?.telegramUser?.id;

  const payload = {
    First_Name: identity.firstName,
    Last_Name: identity.lastName,
    field8: 'Бот DOCU',
    field9: 'Telegram bot',
    field10: 'Телеграм бот',
    Contact_Type: 'B2C',
  };

  if (email && email.includes('@')) {
    payload.Email = trimLimit(email, 100);
  }
  if (identity.phone) {
    payload.Phone = identity.phone;
  }
  if (username) {
    payload.Telegram = trimLimit(`https://t.me/${username}`, 255);
    payload.field4 = trimLimit(`@${username}`, 255);
  } else if (tgId) {
    payload.Telegram = trimLimit(`tg_id:${tgId}`, 255);
  }

  return payload;
}

/**
 * Maps a Do-cu.me v2 order to Zoho CRM Deals payload (mk_translations Standard layout).
 */
export function buildDealPayload(order, options = {}) {
  const stages = { ...DEFAULT_STAGES, ...(options.stages || {}) };
  const stage = stages[order.status] || 'Новий лід';
  const pipeline = options.pipeline || 'Воронка продажів';
  const closingDate = String(order.createdAt || new Date().toISOString()).slice(0, 10);
  const hasNz = Array.isArray(order.items) && order.items.some((i) => Boolean(i?.notarization));
  const currency = ALLOWED_CURRENCIES.has(order.currency) ? order.currency : 'UAH';

  const contactHint = order.customer?.email || (order.telegramUser?.username ? `@${order.telegramUser.username}` : 'Telegram');
  const dealName = trimLimit(`DOCU #${order.orderId} (${contactHint})`, 120);

  const tgUser = order.telegramUser
    ? `@${order.telegramUser.username || 'id:' + order.telegramUser.id} (ID: ${order.telegramUser.id})`
    : 'ще не зайшов у бот';

  const paymentMeta = buildPaymentMeta(order);

  const infoLines = [
    `Замовлення Do-cu.me v2: #${order.orderId}`,
    `Статус оплати: ${paymentMeta.paymentStatusLine}`,
    `Статус у боті: ${paymentMeta.botStatusLabel}`,
    `Email клієнта: ${order.customer?.email || '—'}`,
    `Згода з умовами: ${order.customer?.consentAccepted ? 'Так' : 'Ні'} (${order.customer?.consentAt || '—'})`,
    `Telegram: ${tgUser}`,
    `Оплата WayForPay: ${order.paymentId || 'очікується'} (${order.amount || 0} ${currency})`,
    `Посилання: ${order.orderUrl || '—'}`,
    '',
    'Склад кошика:',
    formatCartForOrderInfo(order),
  ];

  if (order.delivery) {
    infoLines.push('', `Доставка оригіналу: ${order.delivery}`);
  }
  if (Array.isArray(order.documents) && order.documents.length > 0) {
    infoLines.push('', `Завантажено файлів у бот: ${order.documents.length}`);
  }

  const payload = {
    Deal_Name: dealName,
    Pipeline: pipeline,
    Stage: stage,
    Expected_Amount: Number(order.amount || 0),
    Currency: currency,
    Closing_Date: closingDate,
    Order_Info: trimLimit(infoLines.join('\n'), 2000),
    field80: trimLimit(paymentMeta.paymentTerms, 255),
    field87: trimLimit(order.orderId, 120),
    Tag: [{ name: paymentMeta.paymentTag }],
    Product_Type: 'Переклад',
    Service_Subtype: hasNz ? 'Нотаріальне засвідчення' : 'Особисті документи',
    field: 'Бот DOCU',
    field1: 'Telegram bot',
    Contact_Type: 'B2C',
  };

  if (options.contactId) {
    payload.Contact_Name = { id: options.contactId };
  }
  if (order.translatorComment) {
    payload.field52 = trimLimit(order.translatorComment, 2000);
  }
  if (options.orderIdField) {
    payload[options.orderIdField] = trimLimit(order.orderId, 120);
  }

  return payload;
}

/**
 * Validates mandatory fields and length limits against live Zoho CRM schema before sending.
 */
export function validateZohoPayloads(contactPayload, dealPayload) {
  const errors = [];
  if (!String(contactPayload?.First_Name || '').trim()) errors.push('Contacts.First_Name обов’язкове');
  if (!String(contactPayload?.Last_Name || '').trim()) errors.push('Contacts.Last_Name обов’язкове');
  if (!String(dealPayload?.Deal_Name || '').trim()) errors.push('Deals.Deal_Name обов’язкове');
  if (!String(dealPayload?.Pipeline || '').trim()) errors.push('Deals.Pipeline обов’язкове');
  if (!String(dealPayload?.Stage || '').trim()) errors.push('Deals.Stage обов’язкове');

  if (String(contactPayload?.First_Name || '').length > 40) errors.push('Contacts.First_Name > 40 символів');
  if (String(contactPayload?.Last_Name || '').length > 80) errors.push('Contacts.Last_Name > 80 символів');
  if (String(dealPayload?.Deal_Name || '').length > 120) errors.push('Deals.Deal_Name > 120 символів');
  if (String(dealPayload?.Order_Info || '').length > 2000) errors.push('Deals.Order_Info > 2000 символів');

  return { valid: errors.length === 0, errors };
}
