export function welcomeMenuKeyboard(userOrdersCount = 0) {
  const rows = [
    [{ text: '🛒 Оформити замовлення в боті', callback_data: 'wiz:start', style: 'success' }],
    [{ text: '💬 Поставити питання менеджеру', callback_data: 'wiz:direct', style: 'primary' }],
    [{ text: '🔎 Знайти замовлення з сайту', callback_data: 'wiz:find_email' }],
  ];
  if (userOrdersCount > 0) {
    rows.push([{ text: '📋 Мої замовлення', callback_data: 'pick_order_menu' }]);
  }
  return { inline_keyboard: rows };
}

export function managerConsultKeyboard(order, userOrdersCount = 1) {
  const rows = [
    [{ text: '💳 Оплатити зараз', url: order.paymentUrl, style: 'success' }],
  ];
  if (order.orderUrl) {
    rows.push([{ text: '📄 Моє замовлення на сайті', url: order.orderUrl, style: 'primary' }]);
  }
  if (userOrdersCount > 1) {
    rows.push([{ text: '📋 Мої замовлення', callback_data: 'pick_order_menu' }]);
  }
  return { inline_keyboard: rows };
}

export function unpaidPaymentKeyboard(order) {
  if (Number(order.amount || 0) === 0) {
    return {
      inline_keyboard: [
        [{ text: '🌐 Оформити на do-cu.me', url: order.paymentUrl, style: 'success' }],
        [{ text: '🛒 Оформити замовлення в боті', callback_data: 'wiz:start', style: 'primary' }],
      ],
    };
  }
  return {
    inline_keyboard: [
      [{ text: '💳 Оплатити замовлення', url: order.paymentUrl, style: 'success' }],
      [{ text: '💬 Зв’язатись з менеджером', callback_data: `ask_mgr:${order.orderId}`, style: 'primary' }],
    ],
  };
}

export function awaitingDocsKeyboard(order, userOrdersCount = 1, options = {}) {
  const rows = [];

  if (options.webappBaseUrl && order.orderToken) {
    const cleanBase = String(options.webappBaseUrl).replace(/\/+$/, '');
    rows.push([
      {
        text: '📤 Відкрити вікно завантаження',
        web_app: { url: `${cleanBase}/webapp/upload?token=${encodeURIComponent(order.orderToken)}` },
        style: 'primary',
      },
    ]);
  }

  const items = Array.isArray(order.items) ? order.items : [];
  if (items.length > 1) {
    const activeIdx = Math.max(0, Math.min(items.length - 1, Number(order.activeDocSlotIndex || 0)));
    const slotButtons = items.map((item, idx) => {
      const count = (order.documents || []).filter((d) => Number(d.itemIndex ?? 0) === idx).length;
      const prefix = idx === activeIdx ? '👉 ' : '';
      const shortTitle = String(item.title || `Док ${idx + 1}`).slice(0, 18);
      return {
        text: `${prefix}${shortTitle} (${count})`,
        callback_data: `slot:${order.orderId}:${idx}`,
      };
    });
    for (let i = 0; i < slotButtons.length; i += 2) {
      rows.push(slotButtons.slice(i, i + 2));
    }
  }

  const utilityRow = [{ text: '💬 Коментар перекладачу', callback_data: `add_comment:${order.orderId}` }];
  if (Array.isArray(order.documents) && order.documents.length > 0) {
    utilityRow.push({ text: '🗑 Видалити останній', callback_data: `undo_doc:${order.orderId}` });
  }
  rows.push(utilityRow);

  rows.push([{ text: '✅ Усі документи надіслано', callback_data: `docs_done:${order.orderId}`, style: 'success' }]);
  rows.push([{ text: '💬 Запитати менеджера', callback_data: `ask_mgr:${order.orderId}`, style: 'primary' }]);

  if (userOrdersCount > 1) {
    rows.push([{ text: '📋 Мої замовлення', callback_data: 'pick_order_menu' }]);
  }
  return { inline_keyboard: rows };
}

export function deliveryChoiceKeyboard(orderId) {
  return {
    inline_keyboard: [
      [{ text: '🏢 Самовивіз із офісу бюро', callback_data: `delivery_pickup:${orderId}`, style: 'primary' }],
      [{ text: '💬 Узгодити доставку з менеджером', callback_data: `delivery_later:${orderId}` }],
    ],
  };
}

export function inProgressKeyboard(order, userOrdersCount = 1) {
  const rows = [
    [{ text: '💬 Написати менеджеру', callback_data: `ask_mgr:${order.orderId}`, style: 'primary' }],
  ];
  if (order.orderUrl) {
    rows.push([{ text: '📄 Статус замовлення', url: order.orderUrl }]);
  }
  if (userOrdersCount > 1) {
    rows.push([{ text: '📋 Мої замовлення', callback_data: 'pick_order_menu' }]);
  }
  return { inline_keyboard: rows };
}

export function completedKeyboard(siteBaseUrl = 'https://do-cu.me', orderId = '') {
  return {
    inline_keyboard: [
      [{ text: '🛒 Нове замовлення в боті', callback_data: 'wiz:start', style: 'success' }],
      [{ text: '🌐 Оформити на do-cu.me', url: siteBaseUrl, style: 'primary' }],
      ...(orderId ? [[{ text: '💬 Питання щодо перекладу', callback_data: `ask_mgr:${orderId}` }]] : []),
    ],
  };
}

export function orderPickerKeyboard(orders) {
  return {
    inline_keyboard: [
      ...orders.slice(0, 8).map((o) => [
        { text: `${o.orderId} (${o.amount} ${o.currency}) — ${o.status}`, callback_data: `select_order:${o.orderId}`, style: 'primary' },
      ]),
      [{ text: '🛒 Нове замовлення в боті', callback_data: 'wiz:start', style: 'success' }],
    ],
  };
}

export function managerTopicKeyboard(order, zohoUrlTemplate = '') {
  const rows = [];
  if (order.status === 'AWAITING_PAYMENT' || order.status === 'MANAGER_CONSULT') {
    rows.push([{ text: '💳 Надіслати посилання на оплату', callback_data: `mgr_pay:${order.orderId}`, style: 'primary' }]);
    rows.push([{ text: '❌ Скасувати замовлення', callback_data: `mgr_cancel:${order.orderId}`, style: 'danger' }]);
  } else if (order.status === 'PAID' || order.status === 'AWAITING_DOCS' || order.status === 'DOCS_RECEIVED') {
    rows.push([{ text: '✅ Прийняти в роботу (ПМ)', callback_data: `mgr_accept:${order.orderId}`, style: 'success' }]);
    rows.push([{ text: '⚠️ Запросити додаткові файли', callback_data: `mgr_more_docs:${order.orderId}` }]);
  } else if (order.status === 'IN_PROGRESS') {
    rows.push([{ text: '⏳ Замовлення прийнято в роботу (ПМ)', callback_data: 'mgr_noop:in_progress' }]);
    rows.push([{ text: '📤 Надіслати готовий переклад клієнту', callback_data: `mgr_complete:${order.orderId}`, style: 'success' }]);
    rows.push([{ text: '⚠️ Запросити додаткові файли', callback_data: `mgr_more_docs:${order.orderId}` }]);
  } else if (order.status === 'COMPLETED') {
    rows.push([{ text: '✅ Замовлення виконано', callback_data: 'mgr_noop:completed' }]);
  } else if (order.status === 'CANCELLED' || order.status === 'REFUNDED') {
    rows.push([{ text: '❌ Замовлення скасовано', callback_data: 'mgr_noop:cancelled' }]);
  }

  if (order.zohoRecordId && zohoUrlTemplate && !String(order.zohoRecordId).startsWith('dryrun_')) {
    rows.push([{ text: '🔗 Відкрити в Zoho CRM', url: zohoUrlTemplate.replace('{id}', order.zohoRecordId), style: 'primary' }]);
  }
  return rows.length ? { inline_keyboard: rows } : undefined;
}
