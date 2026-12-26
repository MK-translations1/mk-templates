import { ORDER_STATUS, canTransition, isPaidOrBeyond } from '../domain/order-states.mjs';
import { completedKeyboard, managerTopicKeyboard, unpaidPaymentKeyboard } from './keyboards.mjs';

const SERVICE_KEYS = [
  'forum_topic_closed',
  'forum_topic_created',
  'forum_topic_edited',
  'forum_topic_reopened',
  'pinned_message',
  'new_chat_members',
  'left_chat_member',
];

function escapeHtml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function isRelayableGroupMessage(message) {
  if (!message) return false;
  if (SERVICE_KEYS.some((k) => message[k] !== undefined)) return false;
  return Boolean(
    message.text ||
      message.caption ||
      message.document ||
      (Array.isArray(message.photo) && message.photo.length > 0) ||
      message.voice ||
      message.audio ||
      message.video ||
      message.video_note ||
      message.sticker ||
      message.animation ||
      message.contact ||
      message.location
  );
}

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

  async _safeZohoUpsert(order) {
    if (!this.zoho) return order;
    try {
      const res = await this.zoho.upsertOrder(order);
      if (res?.recordId && (res.recordId !== order.zohoRecordId || (res.contactId && !order.zohoContactId))) {
        return await this.orderService.setZohoRecordId(order.orderId, res.recordId, res.contactId || null);
      }
      return order;
    } catch (err) {
      console.warn(`[zoho] upsertOrder failed for ${order?.orderId}:`, err?.message || err);
      return order;
    }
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

  async _safeNotifyClient(chatId, text, opts = {}) {
    if (!chatId || !this.telegram?.sendMessage) return null;
    try {
      return await this.telegram.sendMessage(chatId, text, opts);
    } catch (err) {
      console.warn(`[manager][telegram] notify failed for chat ${chatId}:`, err?.message || err);
      return null;
    }
  }

  async handleGroupMessage(message) {
    if (!message.message_thread_id || message.from?.is_bot) return;
    if (!isRelayableGroupMessage(message)) return;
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

    if (action === 'mgr_accept') {
      if (order.status === ORDER_STATUS.IN_PROGRESS || order.status === ORDER_STATUS.COMPLETED) {
        await this.telegram.answerCallbackQuery(callback.id, 'Замовлення вже прийнято в роботу!', true);
        await this._syncClickedMessageMarkup(callback, order);
        return;
      }
      if (!canTransition(order.status, ORDER_STATUS.IN_PROGRESS)) {
        await this.telegram.answerCallbackQuery(callback.id, `Неможливо прийняти замовлення у статусі ${order.status}.`, true);
        return;
      }
      await this.telegram.answerCallbackQuery(callback.id, 'Прийнято в роботу (ПМ) ✅');
    } else if (action === 'mgr_pay' && (isPaidOrBeyond(order.status) || order.status === ORDER_STATUS.CANCELLED || order.status === ORDER_STATUS.REFUNDED)) {
      await this.telegram.answerCallbackQuery(callback.id, `Неможливо надіслати оплату у статусі ${order.status}.`, true);
      return;
    } else if (action === 'mgr_more_docs' && !canTransition(order.status, ORDER_STATUS.AWAITING_DOCS)) {
      await this.telegram.answerCallbackQuery(callback.id, `Неможливо запросити файли у статусі ${order.status}.`, true);
      return;
    } else if (action === 'mgr_complete' && (order.status === ORDER_STATUS.COMPLETED || !canTransition(order.status, ORDER_STATUS.COMPLETED))) {
      await this.telegram.answerCallbackQuery(callback.id, `Неможливо видати переклад у статусі ${order.status}.`, true);
      return;
    } else if (action === 'mgr_cancel' && (order.status === ORDER_STATUS.CANCELLED || !canTransition(order.status, ORDER_STATUS.CANCELLED))) {
      await this.telegram.answerCallbackQuery(callback.id, `Неможливо скасувати замовлення у статусі ${order.status}.`, true);
      return;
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
    const actorTag = fromAtlas && actorName ? ` (${escapeHtml(actorName)} · Atlas)` : '';

    if (action === 'mgr_pay') {
      if (isPaidOrBeyond(order.status) || order.status === ORDER_STATUS.CANCELLED || order.status === ORDER_STATUS.REFUNDED) {
        await this._syncClickedMessageMarkup(callback, order);
        return order;
      }
      const hasAmount = Number(order.amount || 0) > 0;
      const clientText = hasAmount
        ? `Посилання для оплати замовлення <b>#${order.orderId}</b> (${order.amount} ${order.currency}):`
        : 'Оформити та оплатити замовлення можна на сайті do-cu.me або через команду /new у цьому боті:';
      if (order.telegramUser?.id) {
        await this._safeNotifyClient(order.telegramUser.id, clientText, {
          replyMarkup: unpaidPaymentKeyboard(order),
        });
      }
      const topicText = hasAmount
        ? `💳 Посилання на оплату надіслано клієнту${actorTag}.`
        : `💳 Посилання на сайт для оформлення надіслано клієнту${actorTag}.`;
      if (this.config.managerGroupId && targetThreadId) {
        await this.telegram.sendMessage(this.config.managerGroupId, topicText, {
          messageThreadId: targetThreadId,
        });
      }
      await this.atlasBridge?.syncOrderCard(order, {
        eventType: 'mgr_pay',
        text: topicText,
        direction: 'out',
        author: actorName || 'Менеджер',
      });
      return order;
    }

    if (action === 'mgr_accept') {
      if (order.status === ORDER_STATUS.IN_PROGRESS || order.status === ORDER_STATUS.COMPLETED) {
        await this._syncClickedMessageMarkup(callback, order);
        return order;
      }
      if (!canTransition(order.status, ORDER_STATUS.IN_PROGRESS)) {
        return order;
      }
      let updated = await this.orderService.transitionStatus(order.orderId, ORDER_STATUS.IN_PROGRESS);
      updated = await this._safeZohoUpsert(updated);
      await this._syncClickedMessageMarkup(callback, updated);
      await this.topicBridge.updateTopicStatus(updated, `✅ Замовлення прийнято в роботу (ПМ)${actorTag}.`, { skipAtlasSync: true });
      if (updated.telegramUser?.id) {
        await this._safeNotifyClient(
          updated.telegramUser.id,
          `Ваші документи за замовленням <b>#${updated.orderId}</b> перевірено і передано в переклад!`
        );
      }
      await this.atlasBridge?.syncOrderCard(updated, {
        eventType: 'mgr_accept',
        text: `✅ Замовлення прийнято в роботу (ПМ)${actorTag}.`,
        direction: 'out',
        author: actorName || 'Менеджер',
      });
      return updated;
    }

    if (action === 'mgr_more_docs') {
      if (!canTransition(order.status, ORDER_STATUS.AWAITING_DOCS)) {
        return order;
      }
      if (order.pendingInput === 'awaiting_result_file') {
        await this.orderService.setPendingInput(order.orderId, null);
      }
      let updated = await this.orderService.transitionStatus(order.orderId, ORDER_STATUS.AWAITING_DOCS);
      updated = await this._safeZohoUpsert(updated);
      await this._syncClickedMessageMarkup(callback, updated);
      await this.topicBridge.updateTopicStatus(
        updated,
        `⚠️ Менеджер запросив додаткові файли${actorTag}. Напишіть у цю тему, чого саме не вистачає.`,
        { skipAtlasSync: true }
      );
      if (updated.telegramUser?.id) {
        await this._safeNotifyClient(
          updated.telegramUser.id,
          `Менеджер уточнює файли за замовленням <b>#${updated.orderId}</b>. Завантажте додаткові документи сюди.`
        );
      }
      await this.atlasBridge?.syncOrderCard(updated, {
        eventType: 'mgr_more_docs',
        text: `⚠️ Запрошено додаткові файли${actorTag}.`,
        direction: 'out',
        author: actorName || 'Менеджер',
      });
      return updated;
    }

    if (action === 'mgr_complete') {
      if (fromAtlas) {
        return order;
      }
      if (order.status === ORDER_STATUS.COMPLETED || !canTransition(order.status, ORDER_STATUS.COMPLETED)) {
        return order;
      }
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
      if (order.status === ORDER_STATUS.CANCELLED || !canTransition(order.status, ORDER_STATUS.CANCELLED)) {
        return order;
      }
      if (order.pendingInput === 'awaiting_result_file') {
        await this.orderService.setPendingInput(order.orderId, null);
      }
      let updated = await this.orderService.transitionStatus(order.orderId, ORDER_STATUS.CANCELLED);
      updated = await this._safeZohoUpsert(updated);
      await this._syncClickedMessageMarkup(callback, updated);
      await this.topicBridge.closeTopic(updated, { skipAtlasSync: true });
      if (updated.telegramUser?.id) {
        await this._safeNotifyClient(
          updated.telegramUser.id,
          `Замовлення <b>#${updated.orderId}</b> скасовано. Якщо це помилка — зверніться на ${this.config.supportEmail || 'support@do-cu.me'}.`
        );
      }
      await this.atlasBridge?.syncOrderCard(updated, {
        eventType: 'mgr_cancel',
        text: `❌ Замовлення скасовано${actorTag}.`,
        direction: 'out',
        author: actorName || 'Менеджер',
      });
      return updated;
    }

    return order;
  }

  async sendManagerFileBuffer(
    orderId,
    { buffer, fileName, mimeType = 'application/octet-stream', caption = '', authorName = null, fromAtlas = false } = {}
  ) {
    const order = await this.orderService.getOrderById(orderId);
    if (!order) throw new Error(`Заказ не найден: ${orderId}`);
    if (!buffer || !fileName) throw new Error('buffer and fileName are required');
    if (!order.telegramUser?.id) {
      const err = new Error('client_not_in_bot');
      err.code = 'client_not_in_bot';
      throw err;
    }

    const sentClientDoc = this.telegram?.sendDocumentBuffer
      ? await this.telegram.sendDocumentBuffer(order.telegramUser.id, buffer, fileName, mimeType, {
          ...(caption ? { caption } : {}),
        })
      : null;

    let sentTopicDoc = null;
    if (this.config.managerGroupId && order.topicId && this.telegram?.sendDocumentBuffer) {
      try {
        const tag = fromAtlas && authorName ? ` [${escapeHtml(authorName)} · Atlas]` : '';
        sentTopicDoc = await this.telegram.sendDocumentBuffer(this.config.managerGroupId, buffer, fileName, mimeType, {
          messageThreadId: order.topicId,
          caption: `📎${tag}${caption ? ` ${caption}` : ''}`,
        });
      } catch {
        // Mirroring to topic is best-effort
      }
    }

    const fileId = sentClientDoc?.document?.file_id || sentTopicDoc?.document?.file_id || null;
    const fileUniqueId = sentClientDoc?.document?.file_unique_id || sentTopicDoc?.document?.file_unique_id || null;
    await this.atlasBridge?.syncAtlasFile(order, {
      fileName,
      mimeType,
      fileSize: buffer.byteLength,
      caption,
      authorName,
      fileId,
      fileUniqueId,
    });
    return { ok: true, messageId: sentClientDoc?.message_id ?? null, fileId };
  }

  async deliverTranslationBuffer(
    orderId,
    { buffer, fileName, mimeType = 'application/octet-stream', files = null, caption = '', authorName = null, fromAtlas = false } = {}
  ) {
    const order = await this.orderService.getOrderById(orderId);
    if (!order) throw new Error(`Заказ не найден: ${orderId}`);
    const fileList =
      Array.isArray(files) && files.length > 0
        ? files
        : buffer && fileName
          ? [{ buffer, fileName, mimeType }]
          : [];
    if (fileList.length === 0) throw new Error('buffer and fileName are required');
    if (!order.telegramUser?.id) {
      throw Object.assign(new Error('client_not_in_bot'), { code: 'client_not_in_bot', statusCode: 409 });
    }
    if (order.status === ORDER_STATUS.COMPLETED || !canTransition(order.status, ORDER_STATUS.COMPLETED)) {
      throw Object.assign(new Error(`invalid_order_status: ${order.status}`), { code: 'invalid_order_status', statusCode: 409 });
    }

    const sentFiles = [];
    for (let i = 0; i < fileList.length; i += 1) {
      const f = fileList[i];
      const safeMime = f.mimeType || 'application/octet-stream';
      const isLast = i === fileList.length - 1;
      let sentClientDoc = null;
      if (order.telegramUser?.id && this.telegram?.sendDocumentBuffer) {
        sentClientDoc = await this.telegram.sendDocumentBuffer(order.telegramUser.id, f.buffer, f.fileName, safeMime, {
          ...(isLast && caption ? { caption } : {}),
        });
      }
      let sentTopicDoc = null;
      if (this.config.managerGroupId && order.topicId && this.telegram?.sendDocumentBuffer) {
        try {
          const tag = fromAtlas && authorName ? ` (${escapeHtml(authorName)} · Atlas)` : '';
          sentTopicDoc = await this.telegram.sendDocumentBuffer(this.config.managerGroupId, f.buffer, f.fileName, safeMime, {
            messageThreadId: order.topicId,
            caption: `✅ Готовий переклад надіслано клієнту${tag}${isLast && caption ? `: ${caption}` : ''}`,
          });
        } catch {
          // Mirroring to topic is best-effort
        }
      }
      const fileId = sentClientDoc?.document?.file_id || sentTopicDoc?.document?.file_id || null;
      const fileUniqueId = sentClientDoc?.document?.file_unique_id || sentTopicDoc?.document?.file_unique_id || null;
      sentFiles.push({
        fileName: f.fileName,
        mimeType: safeMime,
        fileSize: f.buffer.byteLength,
        fileId,
        fileUniqueId,
      });
    }

    if (order.telegramUser?.id && this.telegram?.sendMessage) {
      await this.telegram.sendMessage(
        order.telegramUser.id,
        `Готовий переклад за замовленням <b>#${order.orderId}</b> надіслано вище! Дякуємо, що обрали Do-cu.me.`,
        { replyMarkup: completedKeyboard(this.config.siteBaseUrl, order.orderId) }
      );
    }

    await this.orderService.setPendingInput(order.orderId, null);
    let completed = await this.orderService.transitionStatus(order.orderId, ORDER_STATUS.COMPLETED);
    completed = await this._safeZohoUpsert(completed);
    await this.topicBridge.closeTopic(completed, { skipAtlasSync: true });
    const first = sentFiles[0] || {};
    await this.atlasBridge?.syncAtlasDelivery(completed, {
      fileName: first.fileName,
      mimeType: first.mimeType,
      fileSize: sentFiles.reduce((acc, f) => acc + Number(f.fileSize || 0), 0),
      caption,
      authorName,
      fileId: first.fileId,
      fileUniqueId: first.fileUniqueId,
      ...(sentFiles.length > 1 ? { files: sentFiles } : {}),
    });
    return completed;
  }

  async _deliverCompletedTranslation(order, message) {
    if (!order.telegramUser?.id) {
      await this.orderService.setPendingInput(order.orderId, null);
      if (this.config.managerGroupId && order.topicId) {
        await this.telegram.sendMessage(
          this.config.managerGroupId,
          '⚠️ Неможливо надіслати готовий переклад: клієнт ще не зайшов у бот.',
          { messageThreadId: order.topicId }
        );
      }
      return;
    }
    if (order.status === ORDER_STATUS.COMPLETED || !canTransition(order.status, ORDER_STATUS.COMPLETED)) {
      await this.orderService.setPendingInput(order.orderId, null);
      if (this.config.managerGroupId && order.topicId) {
        await this.telegram.sendMessage(
          this.config.managerGroupId,
          `⚠️ Неможливо видати переклад у поточному статусі замовлення (${order.status}).`,
          { messageThreadId: order.topicId }
        );
      }
      return;
    }
    await this.telegram.copyMessage(order.telegramUser.id, message.chat.id, message.message_id);
    await this.telegram.sendMessage(
      order.telegramUser.id,
      `Готовий переклад за замовленням <b>#${order.orderId}</b> надіслано вище! Дякуємо, що обрали Do-cu.me.`,
      { replyMarkup: completedKeyboard(this.config.siteBaseUrl, order.orderId) }
    );
    await this.orderService.setPendingInput(order.orderId, null);
    let completed = await this.orderService.transitionStatus(order.orderId, ORDER_STATUS.COMPLETED);
    completed = await this._safeZohoUpsert(completed);
    await this.topicBridge.closeTopic(completed, { skipAtlasSync: true });
    const mgrName =
      [message.from?.first_name, message.from?.last_name].filter(Boolean).join(' ').trim() ||
      message.from?.username ||
      'Менеджер (Telegram)';
    await this.atlasBridge?.syncManagerMessage(completed, message, { authorName: mgrName });
    await this.atlasBridge?.syncOrderCard(completed, {
      eventType: 'completed',
      text: `✅ Замовлення #${completed.orderId} виконано (${mgrName} · Telegram).`,
      direction: 'out',
      author: mgrName,
    });
  }
}
