import crypto from 'node:crypto';
import {
  buildOrderItemsFromDraft,
  calculateCartSummary,
  getDocumentBasePrice,
} from '../domain/catalog-service.mjs';

function escapeHtml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(email || '').trim());
}

function generateToken() {
  return crypto.randomBytes(12).toString('base64url');
}

/**
 * Modular multi-step in-bot order configurator:
 * language -> documents -> NZ/PB addons -> Email & terms -> order creation (+ optional test pay).
 */
export class OrderWizard {
  constructor({ catalogService, orderService, topicBridge, telegram, zoho = null, config = {}, callbacks = {} }) {
    this.catalogService = catalogService;
    this.orderService = orderService;
    this.topicBridge = topicBridge;
    this.telegram = telegram;
    this.zoho = zoho;
    this.config = config;
    this.callbacks = callbacks;
    this.draftsByUser = new Map();
    this._testPayingOrders = new Set();
  }

  _pruneStaleDrafts(maxAgeMs = 2 * 60 * 60 * 1000) {
    const cutoff = Date.now() - maxAgeMs;
    for (const [uid, draft] of this.draftsByUser.entries()) {
      if (draft?.updatedAt && draft.updatedAt < cutoff) {
        this.draftsByUser.delete(uid);
      }
    }
  }

  isAwaitingInput(userId) {
    const draft = this.draftsByUser.get(Number(userId));
    return draft?.step === 'awaiting_email';
  }

  clearDraft(userId) {
    this.draftsByUser.delete(Number(userId));
  }

  async _render(chatId, messageId, text, replyMarkup) {
    if (messageId && this.telegram.editMessageText) {
      try {
        return await this.telegram.editMessageText(chatId, messageId, text, { replyMarkup });
      } catch {
        // Fallback to sending a new message if message cannot be edited
      }
    }
    return this.telegram.sendMessage(chatId, text, { replyMarkup });
  }

  async start(chatId, user, messageId = null) {
    this._pruneStaleDrafts();
    const userId = Number(user.id);
    this.draftsByUser.set(userId, {
      step: 'lang',
      langId: null,
      langLabel: null,
      items: {},
      email: null,
      messageId,
      updatedAt: Date.now(),
    });
    await this._showLanguageStep(chatId, userId, messageId);
  }

  async _showLanguageStep(chatId, userId, messageId) {
    const catalog = this.catalogService.getCatalog();
    const text = [
      '🛒 <b>Оформлення замовлення в DOCU</b> · Крок 1/4',
      '',
      'Оберіть <b>мову перекладу</b>:',
    ].join('\n');

    const rows = catalog.languages.map((lang) => [
      { text: `${lang.flag || '🌐'} ${lang.label}`, callback_data: `wiz:lang:${lang.id}`, style: 'primary' },
    ]);
    rows.push([{ text: '💬 Інша мова (написати менеджеру)', callback_data: 'wiz:direct' }]);
    rows.push([{ text: '❌ Скасувати', callback_data: 'wiz:cancel', style: 'danger' }]);

    const sent = await this._render(chatId, messageId, text, { inline_keyboard: rows });
    const draft = this.draftsByUser.get(userId);
    if (draft && sent?.message_id) draft.messageId = sent.message_id;
  }

  async _showDocsStep(chatId, userId, messageId) {
    const draft = this.draftsByUser.get(userId);
    const catalog = this.catalogService.getCatalog();
    const summary = calculateCartSummary(catalog, draft);

    const lines = [
      `🛒 <b>Оформлення замовлення</b> · Крок 2/4`,
      `Мова перекладу: <b>${escapeHtml(draft.langLabel || '')}</b>`,
      '',
      'Оберіть потрібні <b>документи</b> (можна кілька):',
    ];
    if (summary.items.length > 0) {
      lines.push('', `Обрано: <b>${summary.items.length}</b> · сума: <b>${summary.totalAmount} ${escapeHtml(summary.currency)}</b>`);
    }
    if (catalog.pricingNote) {
      lines.push(`<i>${escapeHtml(catalog.pricingNote)}</i>`);
    }

    const rows = catalog.documents.map((doc) => {
      const selected = Boolean(draft.items[doc.id]?.selected);
      const price = getDocumentBasePrice(catalog, doc.id, draft.langId);
      const icon = selected ? '✅' : '⬜';
      return [
        {
          text: `${icon} ${doc.title} — ${price} ${catalog.currency}`,
          callback_data: `wiz:doc:${doc.id}`,
          ...(selected ? { style: 'primary' } : {}),
        },
      ];
    });

    if (summary.items.length > 0) {
      rows.push([
        {
          text: `Далі: засвідчення НЗ/ПБ (${summary.totalAmount} ${summary.currency}) ➡️`,
          callback_data: 'wiz:step_extras',
          style: 'success',
        },
      ]);
    }
    rows.push([
      { text: '⬅️ Змінити мову', callback_data: 'wiz:start' },
      { text: '❌ Скасувати', callback_data: 'wiz:cancel', style: 'danger' },
    ]);

    const sent = await this._render(chatId, messageId, lines.join('\n'), { inline_keyboard: rows });
    if (draft && sent?.message_id) draft.messageId = sent.message_id;
  }

  async _showExtrasStep(chatId, userId, messageId) {
    const draft = this.draftsByUser.get(userId);
    const catalog = this.catalogService.getCatalog();
    const summary = calculateCartSummary(catalog, draft);

    const nzLabel = catalog.addons.notarization.shortLabel || 'НЗ';
    const nzPrice = catalog.addons.notarization.price;
    const pbLabel = catalog.addons.bureau_stamp.shortLabel || 'ПБ';
    const pbPrice = catalog.addons.bureau_stamp.price;

    const itemLines = summary.items.map((it, idx) => {
      const tags = [];
      if (it.notarization) tags.push(`${nzLabel} +${nzPrice}`);
      if (it.bureau_stamp) tags.push(`${pbLabel} +${pbPrice}`);
      const tagStr = tags.length ? ` [${tags.join(', ')}]` : '';
      return `${idx + 1}. <b>${escapeHtml(it.title)}</b>${tagStr} — <b>${it.total} ${escapeHtml(summary.currency)}</b>`;
    });

    const text = [
      '🛒 <b>Засвідчення до документів</b> · Крок 3/4',
      '',
      ...itemLines,
      '',
      `<b>Разом: ${summary.totalAmount} ${escapeHtml(summary.currency)}</b>`,
      `Натисніть кнопки нижче, щоб додати або прибрати <b>${nzLabel} (+${nzPrice} ${summary.currency})</b> та <b>${pbLabel} (+${pbPrice} ${summary.currency})</b>:`,
    ].join('\n');

    const rows = [];
    for (const it of summary.items) {
      const nzOn = it.notarization ? '✅' : '➕';
      const pbOn = it.bureau_stamp ? '✅' : '➕';
      const shortName = it.docId === 'birth' ? 'Свідоцтво' : it.title.split(' ')[0];
      rows.push([
        {
          text: `${nzOn} ${shortName}: ${nzLabel} (+${nzPrice})`,
          callback_data: `wiz:extra:${it.docId}:nz`,
          ...(it.notarization ? { style: 'primary' } : {}),
        },
        {
          text: `${pbOn} ${shortName}: ${pbLabel} (+${pbPrice})`,
          callback_data: `wiz:extra:${it.docId}:pb`,
          ...(it.bureau_stamp ? { style: 'primary' } : {}),
        },
      ]);
    }
    rows.push([{ text: `Далі: вказати Email (${summary.totalAmount} ${summary.currency}) ➡️`, callback_data: 'wiz:step_email', style: 'success' }]);
    rows.push([
      { text: '⬅️ Назад до документів', callback_data: 'wiz:step_docs' },
      { text: '❌ Скасувати', callback_data: 'wiz:cancel', style: 'danger' },
    ]);

    const sent = await this._render(chatId, messageId, text, { inline_keyboard: rows });
    if (draft && sent?.message_id) draft.messageId = sent.message_id;
  }

  async _showEmailPrompt(chatId, userId, messageId) {
    const draft = this.draftsByUser.get(userId);
    if (!draft) return;
    draft.step = 'awaiting_email';
    const text = [
      '📧 <b>Ваш Email</b> · Крок 4/4',
      '',
      'Напишіть у чат ваш <b>Email</b> (на нього ми надішлемо квитанцію та готовий скан перекладу):',
    ].join('\n');
    await this._render(chatId, messageId, text, {
      inline_keyboard: [[{ text: '⬅️ Назад', callback_data: 'wiz:step_extras' }, { text: '❌ Скасувати', callback_data: 'wiz:cancel', style: 'danger' }]],
    });
  }

  async _showConfirmStep(chatId, userId) {
    const draft = this.draftsByUser.get(userId);
    const catalog = this.catalogService.getCatalog();
    const summary = calculateCartSummary(catalog, draft);

    const lines = summary.items.map((it, idx) => {
      const flags = [];
      if (it.notarization) flags.push('НЗ');
      if (it.bureau_stamp) flags.push('ПБ');
      const flagStr = flags.length ? ` + ${flags.join(' + ')}` : '';
      return `${idx + 1}. ${escapeHtml(it.title)} (${escapeHtml(it.targetLang)})${flagStr} — <b>${it.total} ${escapeHtml(summary.currency)}</b>`;
    });

    const text = [
      '📋 <b>Підтвердження замовлення</b>',
      '',
      ...lines,
      '',
      `Email: <b>${escapeHtml(draft.email)}</b>`,
      `<b>До сплати: ${summary.totalAmount} ${escapeHtml(summary.currency)}</b>`,
      '',
      'Натискаючи «Підтвердити», ви погоджуєтесь з угодою користувача, публічною офертою та політикою конфіденційності сервісу DOCU.',
    ].join('\n');

    await this.telegram.sendMessage(chatId, text, {
      replyMarkup: {
        inline_keyboard: [
          [{ text: '✅ Погоджуюсь з умовами та оформлюю', callback_data: 'wiz:confirm', style: 'success' }],
          [{ text: '✏️ Змінити Email', callback_data: 'wiz:step_email' }, { text: '❌ Скасувати', callback_data: 'wiz:cancel', style: 'danger' }],
        ],
      },
    });
  }

  async handleText(chatId, user, text) {
    const userId = Number(user.id);
    const draft = this.draftsByUser.get(userId);
    if (!draft || draft.step !== 'awaiting_email') return false;

    const clean = String(text || '').trim();
    if (!isValidEmail(clean)) {
      await this.telegram.sendMessage(
        chatId,
        'Схоже на некоректний Email. Введіть, будь ласка, адресу формату <code>name@example.com</code>:'
      );
      return true;
    }

    draft.email = clean;
    draft.step = 'confirm';
    await this._showConfirmStep(chatId, userId);
    return true;
  }

  async _generateUniqueOrderId() {
    for (let i = 0; i < 10; i += 1) {
      const candidate = `TG-${1000 + Math.floor(Math.random() * 9000)}`;
      const exists = await this.orderService.getOrderById(candidate);
      if (!exists) return candidate;
    }
    return `TG-${Date.now().toString().slice(-6)}`;
  }

  async _confirmOrder(chatId, user, messageId) {
    const userId = Number(user.id);
    const draft = this.draftsByUser.get(userId);
    if (!draft || draft.confirming) return;

    const catalog = this.catalogService.getCatalog();
    const summary = calculateCartSummary(catalog, draft);
    if (!summary.items.length || !draft.email) {
      await this.telegram.sendMessage(chatId, 'Кошик порожній або не вказано Email. Почніть оформлення командою /new.');
      return;
    }

    draft.confirming = true;
    try {
      const orderId = await this._generateUniqueOrderId();
      const orderToken = generateToken();
      const siteBase = String(this.config.siteBaseUrl || 'https://do-cu.me').replace(/\/+$/, '');
      const botPublicBase = String(this.config.webappBaseUrl || '').replace(/\/+$/, '');
      const paymentUrl =
        this.config.wayforpay?.enabled && botPublicBase
          ? `${botPublicBase}/pay/${orderToken}`
          : `${siteBase}/pay/${orderToken}`;
      const items = buildOrderItemsFromDraft(catalog, draft);

      await this.orderService.handleOrderCreated({
        event: 'order.created',
        event_id: `wiz_${orderId}_${Date.now()}`,
        order_id: orderId,
        order_token: orderToken,
        status: 'awaiting_payment',
        customer: {
          email: draft.email,
          consent_accepted: true,
          consent_at: new Date().toISOString(),
        },
        amount: summary.totalAmount,
        currency: summary.currency,
        order_url: null,
        payment_url: paymentUrl,
        items,
      });

      let bound = await this.orderService.bindTelegramUser(orderId, user);

      if (this.zoho) {
        try {
          const zohoRes = await this.zoho.upsertOrder(bound);
          if (zohoRes?.recordId) {
            bound = await this.orderService.setZohoRecordId(bound.orderId, zohoRes.recordId, zohoRes.contactId || null);
          }
        } catch (err) {
          console.warn('[zoho] wizard upsertOrder failed:', err?.message || err);
        }
      }

      await this.topicBridge.ensureOrderTopic(bound, { forceRefresh: true });

      this.draftsByUser.delete(userId);

      const rows = [
        [{ text: `💳 Оплатити зараз (${bound.amount} ${bound.currency})`, url: bound.paymentUrl, style: 'success' }],
        [{ text: '💬 Поставити питання менеджеру', callback_data: `ask_mgr:${bound.orderId}`, style: 'primary' }],
      ];
      if (this.config.enableTestPaymentButton) {
        rows.push([{ text: '🧪 Тестова оплата (симуляція)', callback_data: `wiz:test_pay:${bound.orderId}` }]);
      }

      await this.telegram.sendMessage(
        chatId,
        `✅ Замовлення <b>#${bound.orderId}</b> створено!\n\nСума до сплати: <b>${bound.amount} ${bound.currency}</b>\nEmail: ${escapeHtml(bound.customer.email)}\n\nОберіть дію нижче:`,
        { replyMarkup: { inline_keyboard: rows } }
      );
    } catch (err) {
      draft.confirming = false;
      throw err;
    }
  }

  async _handleTestPayment(chatId, user, orderId) {
    if (!this.config.enableTestPaymentButton) {
      await this.telegram.sendMessage(chatId, 'Тестова оплата вимкнена в production-режимі.');
      return;
    }
    if (this._testPayingOrders.has(orderId)) return;
    this._testPayingOrders.add(orderId);
    try {
      const order = await this.orderService.getOrderById(orderId);
      if (!order) {
        await this.telegram.sendMessage(chatId, 'Замовлення не знайдено.');
        return;
      }

      const paidRes = await this.orderService.handleOrderPaid({
        event: 'order.paid',
        event_id: null,
        order_id: order.orderId,
        order_token: order.orderToken,
        status: 'paid',
        payment_id: `sim_tg_${Date.now()}`,
        paid_at: new Date().toISOString(),
      });

      let updated = paidRes.order;
      if (this.zoho) {
        try {
          const zohoRes = await this.zoho.upsertOrder(updated);
          if (zohoRes?.recordId && (zohoRes.recordId !== updated.zohoRecordId || (zohoRes.contactId && !updated.zohoContactId))) {
            updated = await this.orderService.setZohoRecordId(updated.orderId, zohoRes.recordId, zohoRes.contactId || null);
          }
        } catch (err) {
          console.warn(`[zoho] test_pay upsertOrder failed for ${updated.orderId}:`, err?.message || err);
        }
      }

      if (this.callbacks.onOrderPaidInBot) {
        await this.callbacks.onOrderPaidInBot(chatId, user, updated);
      } else {
        await this.topicBridge.ensureOrderTopic(updated, { forceRefresh: true });
      }
    } finally {
      this._testPayingOrders.delete(orderId);
    }
  }

  async handleCallbackQuery(callback) {
    const data = String(callback.data || '');
    const chatId = callback.message?.chat?.id || callback.from.id;
    const msgId = callback.message?.message_id || null;
    const user = callback.from;
    const userId = Number(user.id);

    if (data === 'wiz:start') {
      await this.start(chatId, user, msgId);
      return true;
    }
    if (data === 'wiz:direct') {
      this.clearDraft(userId);
      if (this.callbacks.onDirectConsult) await this.callbacks.onDirectConsult(chatId, user);
      return true;
    }
    if (data === 'wiz:find_email') {
      this.clearDraft(userId);
      if (this.callbacks.onFindByEmail) await this.callbacks.onFindByEmail(chatId, user);
      return true;
    }
    if (data === 'wiz:cancel') {
      this.clearDraft(userId);
      await this._render(chatId, msgId, 'Оформлення скасовано. Щоб почати знову, натисніть /new.', undefined);
      return true;
    }
    if (data.startsWith('wiz:test_pay:')) {
      await this._handleTestPayment(chatId, user, data.slice('wiz:test_pay:'.length));
      return true;
    }

    let draft = this.draftsByUser.get(userId);
    if (!draft) {
      await this.start(chatId, user, msgId);
      return true;
    }

    if (data.startsWith('wiz:lang:')) {
      const langId = data.slice('wiz:lang:'.length);
      const catalog = this.catalogService.getCatalog();
      const lang = catalog.languages.find((l) => l.id === langId);
      if (!lang) return true;
      draft.langId = lang.id;
      draft.langLabel = lang.label;
      draft.step = 'docs';
      await this._showDocsStep(chatId, userId, msgId);
      return true;
    }
    if (data === 'wiz:step_docs') {
      draft.step = 'docs';
      await this._showDocsStep(chatId, userId, msgId);
      return true;
    }
    if (data.startsWith('wiz:doc:')) {
      const docId = data.slice('wiz:doc:'.length);
      const prev = draft.items[docId] || { selected: false, notarization: false, bureau_stamp: false };
      draft.items[docId] = { ...prev, selected: !prev.selected };
      await this._showDocsStep(chatId, userId, msgId);
      return true;
    }
    if (data === 'wiz:step_extras') {
      draft.step = 'extras';
      await this._showExtrasStep(chatId, userId, msgId);
      return true;
    }
    if (data.startsWith('wiz:extra:')) {
      const [, , docId, kind] = data.split(':');
      if (draft.items[docId]?.selected) {
        if (kind === 'nz') draft.items[docId].notarization = !draft.items[docId].notarization;
        if (kind === 'pb') draft.items[docId].bureau_stamp = !draft.items[docId].bureau_stamp;
      }
      await this._showExtrasStep(chatId, userId, msgId);
      return true;
    }
    if (data === 'wiz:step_email') {
      await this._showEmailPrompt(chatId, userId, msgId);
      return true;
    }
    if (data === 'wiz:confirm') {
      await this._confirmOrder(chatId, user, msgId);
      return true;
    }

    return false;
  }
}
