import { getDeliveryCertificationLabels, ORDER_STATUS } from '../domain/order-states.mjs';

const STATUS_LABELS_UA = {
  [ORDER_STATUS.AWAITING_PAYMENT]: 'Очікує оплати',
  [ORDER_STATUS.MANAGER_CONSULT]: 'Питання менеджеру',
  [ORDER_STATUS.PAID]: 'Оплачено · чекаємо документи',
  [ORDER_STATUS.AWAITING_DOCS]: 'Очікуємо файли клієнта',
  [ORDER_STATUS.DOCS_RECEIVED]: 'Документи отримано',
  [ORDER_STATUS.IN_PROGRESS]: 'У роботі (ПМ)',
  [ORDER_STATUS.COMPLETED]: 'Виконано',
  [ORDER_STATUS.CANCELLED]: 'Скасовано',
  [ORDER_STATUS.REFUNDED]: 'Повернення коштів',
};

function escapeHtml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function formatItemsListHtml(order) {
  if (!Array.isArray(order.items) || order.items.length === 0) {
    return '• Послуга перекладу';
  }
  return order.items
    .map((item) => {
      const flags = [];
      if (item.notarization) flags.push('НЗ');
      if (item.bureau_stamp) flags.push('ПБ');
      const flagsText = flags.length ? ` <b>[${flags.join(' + ')}]</b>` : '';
      const langText = item.target_lang ? ` (${escapeHtml(item.target_lang)})` : '';
      return `• ${escapeHtml(item.title)}${langText}${flagsText} — ${item.price} ${escapeHtml(order.currency)}`;
    })
    .join('\n');
}

export function formatTopicTitle(order) {
  const statusLabel = STATUS_LABELS_UA[order.status] || order.status;
  return `#${order.orderId} | ${statusLabel} | ${order.amount} ${order.currency}`.slice(0, 128);
}

export function formatManagerCard(order) {
  const tg = order.telegramUser
    ? `${order.telegramUser.username ? '@' + escapeHtml(order.telegramUser.username) : 'id:' + order.telegramUser.id} (ID: ${order.telegramUser.id})`
    : 'ще не зайшов у бот';
  const lines = [
    `<b>Замовлення #${escapeHtml(order.orderId)}</b>`,
    `Статус: <b>${escapeHtml(STATUS_LABELS_UA[order.status] || order.status)}</b>`,
    `Сума: <b>${order.amount} ${escapeHtml(order.currency)}</b>`,
    `Email: ${escapeHtml(order.customer?.email || '—')}`,
    `Telegram: ${tg}`,
    '',
    '<b>Склад кошика:</b>',
    formatItemsListHtml(order),
  ];
  if (order.translatorComment) {
    lines.push('', `<b>Коментар перекладачу:</b> ${escapeHtml(order.translatorComment)}`);
  }
  if (order.delivery) {
    lines.push('', `<b>Доставка оригіналу:</b> ${escapeHtml(order.delivery)}`);
  }
  if (order.zohoRecordId) {
    lines.push('', `<b>Zoho CRM ID:</b> <code>${escapeHtml(order.zohoRecordId)}</code>`);
  }
  return lines.join('\n');
}

export function formatManagerConsultWelcome(order) {
  return [
    `Вітаємо! Замовлення <b>#${escapeHtml(order.orderId)}</b> очікує оплати.`,
    '',
    '<b>Склад вашого кошика:</b>',
    formatItemsListHtml(order),
    `До сплати: <b>${order.amount} ${escapeHtml(order.currency)}</b>`,
    '',
    'Напишіть ваше запитання прямо в цей чат — менеджер відповість тут, або скористайтеся кнопкою нижче для оплати.',
  ].join('\n');
}

export function formatAskDocsMessage(order, options = {}) {
  const items = Array.isArray(order.items) && order.items.length > 0
    ? order.items
    : [{ title: 'Документ на переклад' }];
  const activeIdx = Math.max(0, Math.min(items.length - 1, Number(order.activeDocSlotIndex || 0)));

  const checklistLines = items.map((item, idx) => {
    const count = (order.documents || []).filter((d) => Number(d.itemIndex ?? 0) === idx).length;
    const pointer = items.length > 1 && idx === activeIdx ? '👉 ' : '';
    const icon = count > 0 ? '✅' : '⬜';
    const flags = [];
    if (item.notarization) flags.push('НЗ');
    if (item.bureau_stamp) flags.push('ПБ');
    const flagStr = flags.length ? ` [${flags.join('+')}]` : '';
    return `${pointer}${icon} <b>${idx + 1}. ${escapeHtml(item.title)}</b>${flagStr} — <i>${count} файл(ів)</i>`;
  });

  const lines = [
    `Дякуємо, замовлення <b>#${escapeHtml(order.orderId)}</b> оплачено!`,
    '',
    '<b>Чек-лист документів:</b>',
    ...checklistLines,
    '',
    `Усього завантажено: <b>${order.documents?.length || 0}</b> файл(ів).`,
  ];

  if (order.translatorComment) {
    lines.push(`Коментар перекладачу: <i>${escapeHtml(order.translatorComment)}</i>`);
  }

  lines.push('');
  if (options.webappBaseUrl) {
    lines.push(
      'Натисніть <b>«📤 Відкрити вікно завантаження»</b>, щоб зручно додати всі сторінки по кожному документу (до 50 МБ), або надішліть фото/PDF прямо сюди в чат.'
    );
  } else {
    lines.push(
      'Надішліть, будь ласка, чіткі фото або документи (PDF / DOCX / JPG, до 20 МБ) сюди в чат — можна кількома фото чи альбомом.'
    );
  }
  lines.push('Коли всі файли додано, натисніть <b>«✅ Усі документи надіслано»</b>.');
  return lines.join('\n');
}

export function formatUnpaidPrompt(order) {
  return [
    `Оплату для замовлення <b>#${escapeHtml(order.orderId)}</b> ще не підтверджено (статус: ${escapeHtml(STATUS_LABELS_UA[order.status] || order.status)}).`,
    '',
    'Щоб ми могли прийняти документи на переклад, будь ласка, оплатіть замовлення за кнопкою нижче або поставте запитання менеджеру.',
  ].join('\n');
}

export function formatFileTooBigMessage(supportEmail) {
  return [
    'Цей файл перевищує обмеження Telegram (<b>20 МБ</b>), тому бот не може автоматично його завантажити.',
    '',
    `Будь ласка, стисніть або розділіть PDF на кілька частин до 20 МБ, або надішліть файл на пошту <b>${escapeHtml(supportEmail)}</b> із зазначенням номера замовлення.`,
  ].join('\n');
}

export function formatDeliveryRequest(order, deliveryOptions = {}) {
  const labels = getDeliveryCertificationLabels(order, deliveryOptions);
  const labelText = labels.length ? labels.join(' / ') : 'НЗ';
  return [
    `У вашому замовленні <b>#${escapeHtml(order.orderId)}</b> є послуги з паперовим оригіналом (<b>${escapeHtml(labelText)}</b>).`,
    '',
    'Надішліть, будь ласка, одним повідомленням дані для доставки Новою Поштою (місто, № відділення/поштомату, ПІБ отримувача, телефон) або оберіть варіант кнопкою нижче:',
  ].join('\n');
}

export function formatDocsReceivedClient(order) {
  return [
    `Дякуємо! Усі документи за замовленням <b>#${escapeHtml(order.orderId)}</b> отримано (${order.documents.length} файл(ів)) і передано менеджеру та в CRM.`,
    '',
    'Менеджер перевірить файли та передасть замовлення перекладачу. Ми повідомимо вас про зміну статусу прямо тут.',
  ].join('\n');
}

export function formatOrderStatusClient(order) {
  return [
    `<b>Замовлення #${escapeHtml(order.orderId)}</b>`,
    `Статус: <b>${escapeHtml(STATUS_LABELS_UA[order.status] || order.status)}</b>`,
    `Сума: ${order.amount} ${escapeHtml(order.currency)}`,
    `Файлів завантажено: ${order.documents?.length || 0}`,
  ].join('\n');
}
