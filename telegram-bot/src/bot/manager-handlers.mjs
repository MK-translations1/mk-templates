import { ORDER_STATUS } from '../domain/order-states.mjs';
import { completedKeyboard, managerTopicKeyboard, unpaidPaymentKeyboard } from './keyboards.mjs';

/**
 * Handles manager replies inside Forum Topics and manager inline actions
 * (accept into work, request additional docs, resend payment link, complete, cancel).
 */
export class ManagerHandlers {
  constructor({ telegram, orderService, topicBridge, zoho, config = {} }) {
    this.telegram = telegram;
    this.orderService = orderService;
    this.topicBridge = topicBridge;
    this.zoho = zoho;
    this.config = config;
  }

  async _syncClickedMessageMarkup(callback, order) {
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

    if (action === 'mgr_pay') {
      await this.telegram.answerCallbackQuery(callback.id);
      if (order.telegramUser?.id) {
        await this.telegram.sendMessage(
          order.telegramUser.id,
          `Посилання для оплати замовлення <b>#${order.orderId}</b> (${order.amount} ${order.currency}):`,
          { replyMarkup: unpaidPaymentKeyboard(order) }
        );
      }
      await this.telegram.sendMessage(this.config.managerGroupId, '💳 Посилання на оплату надіслано клієнту.', {
        messageThreadId: threadId || order.topicId,
      });
      return;
    }

    if (action === 'mgr_accept') {
      if (order.status === ORDER_STATUS.IN_PROGRESS || order.status === ORDER_STATUS.COMPLETED) {
        await this.telegram.answerCallbackQuery(callback.id, 'Замовлення вже прийнято в роботу!', true);
        await this._syncClickedMessageMarkup(callback, order);
        return;
      }

      await this.telegram.answerCallbackQuery(callback.id, 'Прийнято в роботу (ПМ) ✅');
      let updated = await this.orderService.transitionStatus(order.orderId, ORDER_STATUS.IN_PROGRESS);
      if (this.zoho) {
        const res = await this.zoho.upsertOrder(updated);
        if (res?.recordId && res.recordId !== updated.zohoRecordId) {
          updated = await this.orderService.setZohoRecordId(updated.orderId, res.recordId);
        }
      }
      await this._syncClickedMessageMarkup(callback, updated);
      await this.topicBridge.updateTopicStatus(updated, '✅ Замовлення прийнято в роботу (ПМ).');
      if (updated.telegramUser?.id) {
        await this.telegram.sendMessage(
          updated.telegramUser.id,
          `Ваші документи за замовленням <b>#${updated.orderId}</b> перевірено і передано в переклад!`
        );
      }
      return;
    }

    if (action === 'mgr_more_docs') {
      await this.telegram.answerCallbackQuery(callback.id);
      let updated = await this.orderService.transitionStatus(order.orderId, ORDER_STATUS.AWAITING_DOCS);
      if (this.zoho) {
        const res = await this.zoho.upsertOrder(updated);
        if (res?.recordId && res.recordId !== updated.zohoRecordId) {
          updated = await this.orderService.setZohoRecordId(updated.orderId, res.recordId);
        }
      }
      await this._syncClickedMessageMarkup(callback, updated);
      await this.topicBridge.updateTopicStatus(updated, '⚠️ Менеджер запросив додаткові файли. Напишіть у цю тему, чого саме не вистачає.');
      if (updated.telegramUser?.id) {
        await this.telegram.sendMessage(
          updated.telegramUser.id,
          `Менеджер уточнює файли за замовленням <b>#${updated.orderId}</b>. Завантажте додаткові документи сюди.`
        );
      }
      return;
    }

    if (action === 'mgr_complete') {
      await this.telegram.answerCallbackQuery(callback.id);
      await this.orderService.setPendingInput(order.orderId, 'awaiting_result_file');
      await this.telegram.sendMessage(
        this.config.managerGroupId,
        '📤 Надішліть у цю тему готовий файл перекладу — бот одразу передасть його клієнту і закриє замовлення.',
        { messageThreadId: threadId || order.topicId }
      );
      return;
    }

    if (action === 'mgr_cancel') {
      await this.telegram.answerCallbackQuery(callback.id);
      let updated = await this.orderService.transitionStatus(order.orderId, ORDER_STATUS.CANCELLED);
      if (this.zoho) {
        const res = await this.zoho.upsertOrder(updated);
        if (res?.recordId && res.recordId !== updated.zohoRecordId) {
          updated = await this.orderService.setZohoRecordId(updated.orderId, res.recordId);
        }
      }
      await this._syncClickedMessageMarkup(callback, updated);
      await this.topicBridge.closeTopic(updated);
      if (updated.telegramUser?.id) {
        await this.telegram.sendMessage(
          updated.telegramUser.id,
          `Замовлення <b>#${updated.orderId}</b> скасовано. Якщо це помилка — зверніться на ${this.config.supportEmail || 'support@do-cu.me'}.`
        );
      }
    }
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
    const completed = await this.orderService.transitionStatus(order.orderId, ORDER_STATUS.COMPLETED);
    if (this.zoho) await this.zoho.upsertOrder(completed);
    await this.topicBridge.closeTopic(completed);
  }
}
