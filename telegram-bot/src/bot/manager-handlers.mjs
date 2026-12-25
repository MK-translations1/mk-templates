import { ORDER_STATUS } from '../domain/order-states.mjs';
import { completedKeyboard, managerTopicKeyboard, unpaidPaymentKeyboard } from './keyboards.mjs';

/**
 * Handles manager replies inside Forum Topics and manager inline actions
 * (accept into work, request additional docs, resend payment link, complete, cancel).
 */
export class ManagerHandlers {
  constructor({ telegram, orderService, topicBridge, zoho, atlasBridge = null, config = {} }) {
    this.telegram = telegram;
    this.orderService = orderService;
    this.topicBridge = topicBridge;
    this.zoho = zoho;
    this.atlasBridge = atlasBridge;
    this.config = config;
  }

  async _syncClickedMessageMarkup(callback, order) {
    if (!callback) return;
    const chatId = callback.message?.chat?.id;
    const msgId = callback.message?.message_id;
    if (!chatId || !msgId || !this.telegram.editMessageReplyMarkup) return;
    const zohoUrlTpl = this.topicBridge?.zohoUrlTemplate || this.config.zohoUrlTemplate || '';
    const markup = managerTopicKeyboard(order, zohoUrlTpl);
    try {
      await this.telegram.editMessageReplyMarkup(chatId, msgId, markup);
    } catch {
      // Ignore if Telegram says message is not modified or deleted
    }
  }

  async handleGroupMessage(message) {
    if (!message.message_thread_id || message.from?.is_bot) return;
    const order = await this.orderService.getOrderByTopicId(message.message_thread_id);
    if (!order) return;

    const hasFile = Boolean(message.document || (Array.isArray(message.photo) && message.photo.length > 0));
    if (order.pendingInput === 'awaiting_result_file' && hasFile) {
      await this._deliverCompletedTranslation(order, message);
      return;
    }

    await this.topicBridge.relayManagerToClient(order, message);
  }

  async handleCallbackQuery(callback) {
    const data = String(callback.data || '');
    const threadId = callback.message?.message_thread_id;
    const [action, orderId] = data.split(':');

    if (action === 'mgr_noop') {
      await this.telegram.answerCallbackQuery(callback.id, 'Статус замовлення вже зафіксовано.');
      return;
    }

    if (!orderId) {
      await this.telegram.answerCallbackQuery(callback.id);
      return;
    }
    const order = await this.orderService.getOrderById(orderId);
    if (!order) {
      await this.telegram.answerCallbackQuery(callback.id, 'Замовлення не знайдено.');
      return;
    }

    if (action === 'mgr_accept' && (order.status === ORDER_STATUS.IN_PROGRESS || order.status === ORDER_STATUS.COMPLETED)) {
      await this.telegram.answerCallbackQuery(callback.id, 'Замовлення вже прийнято в роботу!', true);
      await this._syncClickedMessageMarkup(callback, order);
      return;
    }

    if (action === 'mgr_accept') {
      await this.telegram.answerCallbackQuery(callback.id, 'Прийнято в роботу (ПМ) ✅');
    } else {
      await this.telegram.answerCallbackQuery(callback.id);
    }

    const actorName =
      [callback.from?.first_name, callback.from?.last_name].filter(Boolean).join(' ').trim() ||
      callback.from?.username ||
      null;
    await this.executeManagerAction(orderId, action, { actorName, callback, threadId });
  }

  async executeManagerAction(orderId, action, { actorName = null, callback = null, threadId = null, fromAtlas = false } = {}) {
    const order = await this.orderService.getOrderById(orderId);
    if (!order) throw new Error(`Заказ не найден: ${orderId}`);
    const targetThreadId = threadId || order.topicId;
    const actorTag = fromAtlas && actorName ? ` (${actorName} · Atlas)` : '';

    if (action === 'mgr_pay') {
      if (order.telegramUser?.id) {
        await this.telegram.sendMessage(
          order.telegramUser.id,
          `Посилання для оплати замовлення <b>#${order.orderId}</b> (${order.amount} ${order.currency}):`,
          { replyMarkup: unpaidPaymentKeyboard(order) }
        );
      }
      if (this.config.managerGroupId && targetThreadId) {
        await this.telegram.sendMessage(this.config.managerGroupId, `💳 Посилання на оплату надіслано клієнту${actorTag}.`, {
          messageThreadId: targetThreadId,
        });
      }
      await this.atlasBridge?.syncOrderCard(order, {
        eventType: 'mgr_pay',
        text: `💳 Посилання на оплату надіслано клієнту${actorTag}.`,
      });
      return order;
    }

    if (action === 'mgr_accept') {
      if (order.status === ORDER_STATUS.IN_PROGRESS || order.status === ORDER_STATUS.COMPLETED) {
        await this._syncClickedMessageMarkup(callback, order);
        return order;
      }
      let updated = await this.orderService.transitionStatus(order.orderId, ORDER_STATUS.IN_PROGRESS);
      if (this.zoho) {
        const res = await this.zoho.upsertOrder(updated);
        if (res?.recordId && (res.recordId !== updated.zohoRecordId || (res.contactId && !updated.zohoContactId))) {
          updated = await this.orderService.setZohoRecordId(updated.orderId, res.recordId, res.contactId || null);
        }
      }
      await this._syncClickedMessageMarkup(callback, updated);
      await this.topicBridge.updateTopicStatus(updated, `✅ Замовлення прийнято в роботу (ПМ)${actorTag}.`, { skipAtlasSync: true });
      if (updated.telegramUser?.id) {
        await this.telegram.sendMessage(
          updated.telegramUser.id,
          `Ваші документи за замовленням <b>#${updated.orderId}</b> перевірено і передано в переклад!`
        );
      }
      await this.atlasBridge?.syncOrderCard(updated, {
        eventType: 'mgr_accept',
        text: `✅ Замовлення прийнято в роботу (ПМ)${actorTag}.`,
      });
      return updated;
    }

    if (action === 'mgr_more_docs') {
      let updated = await this.orderService.transitionStatus(order.orderId, ORDER_STATUS.AWAITING_DOCS);
      if (this.zoho) {
        const res = await this.zoho.upsertOrder(updated);
        if (res?.recordId && (res.recordId !== updated.zohoRecordId || (res.contactId && !updated.zohoContactId))) {
          updated = await this.orderService.setZohoRecordId(updated.orderId, res.recordId, res.contactId || null);
        }
      }
      await this._syncClickedMessageMarkup(callback, updated);
      await this.topicBridge.updateTopicStatus(
        updated,
        `⚠️ Менеджер запросив додаткові файли${actorTag}. Напишіть у цю тему, чого саме не вистачає.`,
        { skipAtlasSync: true }
      );
      if (updated.telegramUser?.id) {
        await this.telegram.sendMessage(
          updated.telegramUser.id,
          `Менеджер уточнює файли за замовленням <b>#${updated.orderId}</b>. Завантажте додаткові документи сюди.`
        );
      }
      await this.atlasBridge?.syncOrderCard(updated, {
        eventType: 'mgr_more_docs',
        text: `⚠️ Запрошено додаткові файли${actorTag}.`,
      });
      return updated;
    }

    if (action === 'mgr_complete') {
      const updated = await this.orderService.setPendingInput(order.orderId, 'awaiting_result_file');
      if (this.config.managerGroupId && targetThreadId) {
        await this.telegram.sendMessage(
          this.config.managerGroupId,
          `📤 Надішліть у цю тему готовий файл перекладу${actorTag} — бот одразу передасть його клієнту і закриє замовлення.`,
          { messageThreadId: targetThreadId }
        );
      }
      return updated;
    }

    if (action === 'mgr_cancel') {
      let updated = await this.orderService.transitionStatus(order.orderId, ORDER_STATUS.CANCELLED);
      if (this.zoho) {
        const res = await this.zoho.upsertOrder(updated);
        if (res?.recordId && (res.recordId !== updated.zohoRecordId || (res.contactId && !updated.zohoContactId))) {
          updated = await this.orderService.setZohoRecordId(updated.orderId, res.recordId, res.contactId || null);
        }
      }
      await this._syncClickedMessageMarkup(callback, updated);
      await this.topicBridge.closeTopic(updated, { skipAtlasSync: true });
      if (updated.telegramUser?.id) {
        await this.telegram.sendMessage(
          updated.telegramUser.id,
          `Замовлення <b>#${updated.orderId}</b> скасовано. Якщо це помилка — зверніться на ${this.config.supportEmail || 'support@do-cu.me'}.`
        );
      }
      await this.atlasBridge?.syncOrderCard(updated, {
        eventType: 'mgr_cancel',
        text: `❌ Замовлення скасовано${actorTag}.`,
      });
      return updated;
    }

    return order;
  }

  async deliverTranslationBuffer(orderId, { buffer, fileName, mimeType = 'application/octet-stream', caption = '', authorName = null, fromAtlas = false } = {}) {
    const order = await this.orderService.getOrderById(orderId);
    if (!order) throw new Error(`Заказ не найден: ${orderId}`);
    if (!buffer || !fileName) throw new Error('buffer and fileName are required');

    if (order.telegramUser?.id && this.telegram?.sendDocumentBuffer) {
      await this.telegram.sendDocumentBuffer(order.telegramUser.id, buffer, fileName, mimeType, {
        ...(caption ? { caption } : {}),
      });
      await this.telegram.sendMessage(
        order.telegramUser.id,
        `Готовий переклад за замовленням <b>#${order.orderId}</b> надіслано вище! Дякуємо, що обрали Do-cu.me.`,
        { replyMarkup: completedKeyboard(this.config.siteBaseUrl, order.orderId) }
      );
    }

    if (this.config.managerGroupId && order.topicId && this.telegram?.sendDocumentBuffer) {
      try {
        const tag = fromAtlas && authorName ? ` (${authorName} · Atlas)` : '';
        await this.telegram.sendDocumentBuffer(this.config.managerGroupId, buffer, fileName, mimeType, {
          messageThreadId: order.topicId,
          caption: `✅ Готовий переклад надіслано клієнту${tag}${caption ? `: ${caption}` : ''}`,
        });
      } catch {
        // Mirroring to topic is best-effort
      }
    }

    await this.orderService.setPendingInput(order.orderId, null);
    let completed = await this.orderService.transitionStatus(order.orderId, ORDER_STATUS.COMPLETED);
    if (this.zoho) {
      const res = await this.zoho.upsertOrder(completed);
      if (res?.recordId && (res.recordId !== completed.zohoRecordId || (res.contactId && !completed.zohoContactId))) {
        completed = await this.orderService.setZohoRecordId(completed.orderId, res.recordId, res.contactId || null);
      }
    }
    await this.topicBridge.closeTopic(completed, { skipAtlasSync: true });
    await this.atlasBridge?.syncAtlasDelivery(completed, {
      fileName,
      mimeType,
      fileSize: buffer.byteLength,
      caption,
      authorName,
    });
    return completed;
  }

  async _deliverCompletedTranslation(order, message) {
    if (order.telegramUser?.id) {
      await this.telegram.copyMessage(order.telegramUser.id, message.chat.id, message.message_id);
      await this.telegram.sendMessage(
        order.telegramUser.id,
        `Готовий переклад за замовленням <b>#${order.orderId}</b> надіслано вище! Дякуємо, що обрали Do-cu.me.`,
        { replyMarkup: completedKeyboard(this.config.siteBaseUrl, order.orderId) }
      );
    }
    await this.orderService.setPendingInput(order.orderId, null);
    let completed = await this.orderService.transitionStatus(order.orderId, ORDER_STATUS.COMPLETED);
    if (this.zoho) {
      const res = await this.zoho.upsertOrder(completed);
      if (res?.recordId && (res.recordId !== completed.zohoRecordId || (res.contactId && !completed.zohoContactId))) {
        completed = await this.orderService.setZohoRecordId(completed.orderId, res.recordId, res.contactId || null);
      }
    }
    await this.topicBridge.closeTopic(completed, { skipAtlasSync: true });
    await this.atlasBridge?.syncManagerMessage(completed, message);
    await this.atlasBridge?.syncOrderCard(completed, { eventType: 'completed' });
  }
}
