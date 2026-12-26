import { ORDER_STATUS, hasPhysicalCertification, isPaidOrBeyond } from '../domain/order-states.mjs';
import { SubmissionService } from '../domain/submission-service.mjs';
import { CatalogService } from '../domain/catalog-service.mjs';
import { OrderWizard } from './order-wizard.mjs';
import {
  awaitingDocsKeyboard,
  completedKeyboard,
  deliveryChoiceKeyboard,
  inProgressKeyboard,
  managerConsultKeyboard,
  orderPickerKeyboard,
  unpaidPaymentKeyboard,
  welcomeMenuKeyboard,
} from './keyboards.mjs';
import {
  formatAskDocsMessage,
  formatDeliveryRequest,
  formatFileTooBigMessage,
  formatManagerConsultWelcome,
  formatOrderStatusClient,
  formatUnpaidPrompt,
} from './messages.mjs';

function extractAttachment(message) {
  if (message.document) {
    return {
      fileId: message.document.file_id,
      fileUniqueId: message.document.file_unique_id,
      fileName: message.document.file_name || `doc_${message.document.file_unique_id}`,
      mimeType: message.document.mime_type || 'application/octet-stream',
      fileSize: Number(message.document.file_size || 0),
    };
  }
  if (Array.isArray(message.photo) && message.photo.length > 0) {
    const largest = message.photo[message.photo.length - 1];
    return {
      fileId: largest.file_id,
      fileUniqueId: largest.file_unique_id,
      fileName: `photo_${largest.file_unique_id}.jpg`,
      mimeType: 'image/jpeg',
      fileSize: Number(largest.file_size || 0),
    };
  }
  return null;
}

function hasOtherMedia(message) {
  return Boolean(
    message.voice ||
      message.video ||
      message.audio ||
      message.video_note ||
      message.sticker ||
      message.animation ||
      message.contact ||
      message.location
  );
}

/**
 * Handles all client private chat commands, deep-links, document uploads,
 * album deduplication, NZ/PB delivery collection, and Zoho CRM sync.
 */
export class ClientHandlers {
  constructor({ telegram, orderService, topicBridge, zoho, submissionService = null, catalogService = null, config = {} }) {
    this.telegram = telegram;
    this.orderService = orderService;
    this.topicBridge = topicBridge;
    this.zoho = zoho;
    this.config = config;
    this.submissionService =
      submissionService || new SubmissionService({ orderService, telegram, topicBridge, zoho, config });
    this.catalogService = catalogService || new CatalogService({ catalogPath: config.catalogPath || null });

    this.awaitingEmailByUser = new Set();
    this.ackedMediaGroups = new Set();
    this._checklistLocks = new Map();

    this.orderWizard = new OrderWizard({
      catalogService: this.catalogService,
      orderService,
      topicBridge,
      telegram,
      zoho,
      config,
      callbacks: {
        onDirectConsult: async (chatId, user) => {
          this.awaitingEmailByUser.delete(Number(user.id));
          const directOrder = await this.orderService.createDirectConsultationOrder(user);
          await this.topicBridge.ensureOrderTopic(directOrder);
          await this.telegram.sendMessage(
            chatId,
            'Вітаємо у сервісі <b>DOCU</b>!\n\nНапишіть ваше запитання або надішліть документ, який потрібно перекласти — менеджер відповість вам у цьому чаті.'
          );
        },
        onFindByEmail: async (chatId, user) => {
          this.awaitingEmailByUser.add(Number(user.id));
          await this.telegram.sendMessage(
            chatId,
            'Введіть <b>Email</b>, який ви вказували під час оформлення замовлення на сайті:'
          );
        },
        onOrderPaidInBot: async (chatId, user, paidOrder) => {
          await this._showOrderEntryState(chatId, user, paidOrder);
        },
      },
    });
  }

  _getDeliveryOptions() {
    return {
      includeNotarization: this.config.deliveryRequireForNz ?? true,
      includeBureauStamp: this.config.deliveryRequireForPb ?? false,
    };
  }

  _isAcceptingOrderDocuments(status) {
    return status === ORDER_STATUS.PAID || status === ORDER_STATUS.AWAITING_DOCS;
  }

  async _safeBindOrder(chatId, orderId, user) {
    try {
      return await this.orderService.bindTelegramUser(orderId, user);
    } catch (err) {
      if (err?.code === 'ORDER_OWNED_BY_ANOTHER_USER') {
        await this.telegram.sendMessage(
          chatId,
          `Це замовлення вже прив’язане до іншого Telegram-акаунту. Якщо це ваше замовлення — зверніться на ${this.config.supportEmail || 'support@do-cu.me'}.`
        );
        return null;
      }
      throw err;
    }
  }

  async _withChecklistLock(orderId, fn) {
    const key = String(orderId || '__global__');
    const prev = this._checklistLocks.get(key) || Promise.resolve();
    let release;
    const next = new Promise((resolve) => {
      release = resolve;
    });
    const queued = prev.then(() => next);
    this._checklistLocks.set(key, queued);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this._checklistLocks.get(key) === queued) {
        this._checklistLocks.delete(key);
      }
    }
  }

  async _sendOrUpdateChecklist(chatId, userId, order, preferEdit = false) {
    return this._withChecklistLock(order.orderId, async () => {
      const fresh = (await this.orderService.getOrderById(order.orderId)) || order;
      const orders = await this.orderService.listUserOrders(userId);
      const text = formatAskDocsMessage(fresh, { webappBaseUrl: this.config.webappBaseUrl });
      const replyMarkup = awaitingDocsKeyboard(fresh, orders.length, { webappBaseUrl: this.config.webappBaseUrl });

      if (preferEdit && fresh.checklistMessageId && this.telegram.editMessageText) {
        try {
          await this.telegram.editMessageText(chatId, fresh.checklistMessageId, text, { replyMarkup });
          return fresh;
        } catch {
          // Fallback to sending a fresh checklist message if edit fails
        }
      }

      const sent = await this.telegram.sendMessage(chatId, text, { replyMarkup });
      if (sent?.message_id) {
        return this.orderService.setChecklistMessageId(fresh.orderId, sent.message_id);
      }
      return fresh;
    });
  }

  async handleMessage(message) {
    const chatId = message.chat.id;
    const user = message.from || { id: chatId };
    const text = String(message.text || '').trim();

    if (text.startsWith('/start')) {
      const arg = text.slice(6).trim();
      await this._handleStart(chatId, user, arg);
      return;
    }

    if (text === '/new' || text === '/order') {
      this.awaitingEmailByUser.delete(Number(user.id));
      await this.orderWizard.start(chatId, user);
      return;
    }

    if (text.startsWith('/')) {
      await this._handleCommand(chatId, user, text.split(/\s+/)[0].split('@')[0].toLowerCase());
      return;
    }

    const attachment = extractAttachment(message);
    if (attachment) {
      await this._handleAttachment(chatId, user, message, attachment);
      return;
    }

    if (hasOtherMedia(message)) {
      await this._handleOtherMedia(chatId, user, message);
      return;
    }

    await this._handleText(chatId, user, message, text);
  }

  async _handleCommand(chatId, user, cmd) {
    if (cmd === '/orders') {
      const orders = await this.orderService.listUserOrders(user.id);
      if (orders.length === 0) {
        await this.telegram.sendMessage(chatId, 'У вас поки немає замовлень. Ви можете оформити нове командою /new.', {
          replyMarkup: welcomeMenuKeyboard(0),
        });
        return;
      }
      await this.telegram.sendMessage(chatId, 'Ваші замовлення:', {
        replyMarkup: orderPickerKeyboard(orders),
      });
      return;
    }

    if (cmd === '/status') {
      const active = await this.orderService.getActiveOrder(user.id);
      if (!active) {
        await this.telegram.sendMessage(chatId, 'Активного замовлення не знайдено. Оберіть /orders або /new.', {
          replyMarkup: welcomeMenuKeyboard(0),
        });
        return;
      }
      await this._showOrderEntryState(chatId, user, active);
      return;
    }

    await this.telegram.sendMessage(
      chatId,
      'Доступні команди:\n/new — оформити нове замовлення\n/orders — мої замовлення\n/status — статус активного замовлення\n/start — головне меню'
    );
  }

  async _handleOtherMedia(chatId, user, message) {
    const order = await this.orderService.getActiveOrder(user.id);
    if (!order) {
      await this.telegram.sendMessage(
        chatId,
        'Спочатку оберіть замовлення (/orders), введіть Email із сайту або почніть нове (/new).'
      );
      return;
    }
    if (order.status === ORDER_STATUS.AWAITING_PAYMENT) {
      await this.telegram.sendMessage(chatId, formatUnpaidPrompt(order), {
        replyMarkup: unpaidPaymentKeyboard(order),
      });
      return;
    }
    if (this._isAcceptingOrderDocuments(order.status)) {
      await this.telegram.sendMessage(
        chatId,
        'Будь ласка, надішліть документ у вигляді <b>фото</b> або файлу <b>PDF / DOCX / JPG</b> (голосові/відео не додаються до архіву перекладу).'
      );
      return;
    }
    await this.topicBridge.relayClientToManager(order, message);
  }

  async handleCallbackQuery(callback) {
    const data = String(callback.data || '');
    const chatId = callback.message?.chat?.id || callback.from.id;
    const userId = callback.from.id;

    await this.telegram.answerCallbackQuery(callback.id);

    if (data.startsWith('wiz:')) {
      this.awaitingEmailByUser.delete(Number(userId));
      await this.orderWizard.handleCallbackQuery(callback);
      return;
    }

    if (data.startsWith('docs_done:')) {
      const orderId = data.slice('docs_done:'.length);
      const order = await this.orderService.getOrderById(orderId);
      if (!order) return;
      if (!this._isAcceptingOrderDocuments(order.status)) {
        await this.telegram.sendMessage(chatId, 'Документи за цим замовленням вже надіслано в роботу або замовлення завершено.');
        return;
      }
      await this._handleDocsDoneClick(chatId, orderId);
      return;
    }
    if (data.startsWith('slot:')) {
      const parts = data.split(':');
      const orderId = parts[1];
      const existing = await this.orderService.getOrderById(orderId);
      if (!existing || !this._isAcceptingOrderDocuments(existing.status)) return;
      const slotIdx = Number.parseInt(parts[2] || '0', 10);
      const updated = await this.orderService.setActiveDocSlot(orderId, slotIdx);
      await this._sendOrUpdateChecklist(chatId, userId, updated, true);
      return;
    }
    if (data.startsWith('undo_doc:')) {
      const orderId = data.slice('undo_doc:'.length);
      const existing = await this.orderService.getOrderById(orderId);
      if (!existing || !this._isAcceptingOrderDocuments(existing.status)) {
        await this.telegram.sendMessage(chatId, 'Неможливо видалити файл після передачі замовлення в роботу.');
        return;
      }
      const { order: updated } = await this.orderService.removeLastDocument(orderId);
      await this._sendOrUpdateChecklist(chatId, userId, updated, true);
      return;
    }
    if (data.startsWith('add_comment:')) {
      this.orderWizard.clearDraft(userId);
      const orderId = data.slice('add_comment:'.length);
      const existing = await this.orderService.getOrderById(orderId);
      if (!existing || !this._isAcceptingOrderDocuments(existing.status)) return;
      await this.orderService.setPendingInput(orderId, 'comment');
      await this.telegram.sendMessage(
        chatId,
        'Напишіть коментар перекладачу (наприклад, бажане написання ПІБ латиницею як у закордонному паспорті):'
      );
      return;
    }
    if (data.startsWith('delivery_pickup:')) {
      this.orderWizard.clearDraft(userId);
      const orderId = data.slice('delivery_pickup:'.length);
      const existing = await this.orderService.getOrderById(orderId);
      if (!existing || !this._isAcceptingOrderDocuments(existing.status)) return;
      const order = await this.orderService.setDeliveryInfo(orderId, 'Самовивіз із офісу бюро');
      await this._finalizeDocsSubmission(chatId, order);
      return;
    }
    if (data.startsWith('delivery_later:')) {
      this.orderWizard.clearDraft(userId);
      const orderId = data.slice('delivery_later:'.length);
      const existing = await this.orderService.getOrderById(orderId);
      if (!existing || !this._isAcceptingOrderDocuments(existing.status)) return;
      const order = await this.orderService.setDeliveryInfo(orderId, 'Узгодити доставку з менеджером');
      await this._finalizeDocsSubmission(chatId, order);
      return;
    }
    if (data.startsWith('ask_mgr:')) {
      this.orderWizard.clearDraft(userId);
      const orderId = data.slice('ask_mgr:'.length);
      let order = await this.orderService.getOrderById(orderId);
      if (order) {
        if (order.status === ORDER_STATUS.AWAITING_PAYMENT) {
          order = await this.orderService.transitionStatus(order.orderId, ORDER_STATUS.MANAGER_CONSULT);
          await this.topicBridge.ensureOrderTopic(order, { forceRefresh: true });
        } else {
          await this.topicBridge.ensureOrderTopic(order);
        }
        await this.orderService.setActiveOrder(userId, order.orderId);
        await this.telegram.sendMessage(
          chatId,
          `Напишіть ваше запитання або надішліть файл щодо замовлення <b>#${order.orderId}</b> прямо сюди — ми передамо його менеджеру.`
        );
      }
      return;
    }
    if (data === 'pick_order_menu') {
      const orders = await this.orderService.listUserOrders(userId);
      if (orders.length > 0) {
        await this.telegram.sendMessage(chatId, 'Оберіть активне замовлення:', {
          replyMarkup: orderPickerKeyboard(orders),
        });
      }
      return;
    }
    if (data.startsWith('select_order:')) {
      this.orderWizard.clearDraft(userId);
      const orderId = data.slice('select_order:'.length);
      const order = await this.orderService.setActiveOrder(userId, orderId);
      await this._showOrderEntryState(chatId, { id: userId }, order);
    }
  }

  async _handleStart(chatId, user, payload) {
    this.awaitingEmailByUser.delete(Number(user.id));
    this.orderWizard.clearDraft(user.id);

    if (payload.startsWith('paid_')) {
      const token = payload.slice(5);
      let order = await this.orderService.getOrderByToken(token);
      if (!order || (!isPaidOrBeyond(order.status) && order.status !== ORDER_STATUS.CANCELLED && order.status !== ORDER_STATUS.REFUNDED)) {
        // Tell client politely if polling is needed
        if (this.orderService.siteClient) {
          await this.telegram.sendMessage(chatId, 'Перевіряємо оплату замовлення…');
        }
      }
      const res = await this.orderService.resolveOrderForPaidEntry(token);
      if (!res.allowed) {
        if (res.status === 'cancelled' && res.order) {
          await this.telegram.sendMessage(
            chatId,
            `Замовлення <b>#${res.order.orderId}</b> скасовано / оформлено повернення. Якщо це помилка — зверніться на ${this.config.supportEmail || 'support@do-cu.me'}.`
          );
          return;
        }
        if (res.order) {
          const bound = await this._safeBindOrder(chatId, res.order.orderId, user);
          if (!bound) return;
          await this.telegram.sendMessage(chatId, formatUnpaidPrompt(bound), {
            replyMarkup: unpaidPaymentKeyboard(bound),
          });
        } else {
          this.awaitingEmailByUser.add(Number(user.id));
          await this.telegram.sendMessage(
            chatId,
            'Замовлення за цим посиланням не знайдено. Введіть, будь ласка, Email, який ви вказували на сайті:'
          );
        }
        return;
      }

      const bound = await this._safeBindOrder(chatId, res.order.orderId, user);
      if (!bound) return;
      await this._showOrderEntryState(chatId, user, bound);
      return;
    }

    if (payload.startsWith('mgr_')) {
      const token = payload.slice(4);
      const res = await this.orderService.resolveOrderForManagerEntry(token);
      if (!res.order) {
        this.awaitingEmailByUser.add(Number(user.id));
        await this.telegram.sendMessage(
          chatId,
          'Не вдалося знайти замовлення. Введіть Email, який ви вказували на сайті do-cu.me:'
        );
        return;
      }
      const bound = await this._safeBindOrder(chatId, res.order.orderId, user);
      if (!bound) return;
      if (bound.status === ORDER_STATUS.AWAITING_PAYMENT) {
        const consulted = await this.orderService.transitionStatus(bound.orderId, ORDER_STATUS.MANAGER_CONSULT);
        await this.topicBridge.ensureOrderTopic(consulted, { forceRefresh: true });
        const orders = await this.orderService.listUserOrders(user.id);
        await this.telegram.sendMessage(chatId, formatManagerConsultWelcome(consulted), {
          replyMarkup: managerConsultKeyboard(consulted, orders.length),
        });
        return;
      }
      await this._showOrderEntryState(chatId, user, bound);
      return;
    }

    if (payload === 'direct') {
      const directOrder = await this.orderService.createDirectConsultationOrder(user);
      await this.topicBridge.ensureOrderTopic(directOrder);
      await this.telegram.sendMessage(
        chatId,
        'Вітаємо у сервісі <b>DOCU</b>!\n\nНапишіть ваше запитання або надішліть документ, який потрібно перекласти — менеджер відповість вам у цьому чаті.'
      );
      return;
    }

    // Plain /start without parameter
    this.orderWizard.clearDraft(user.id);
    const existing = await this.orderService.listUserOrders(user.id);
    if (existing.length === 1) {
      await this._showOrderEntryState(chatId, user, existing[0]);
      return;
    }
    if (existing.length > 1) {
      await this.telegram.sendMessage(chatId, 'У вас є кілька замовлень. Оберіть потрібне або створіть нове (/new):', {
        replyMarkup: orderPickerKeyboard(existing),
      });
      return;
    }

    this.awaitingEmailByUser.add(Number(user.id));
    await this.telegram.sendMessage(
      chatId,
      `Вітаємо у сервісі перекладу <b>DOCU</b>!\n\nВи можете <b>оформити замовлення прямо в боті</b>, поставити питання менеджеру або ввести <b>Email</b> замовлення із сайту ${this.config.siteBaseUrl || 'https://do-cu.me'}:`,
      { replyMarkup: welcomeMenuKeyboard(0) }
    );
  }

  async _showOrderEntryState(chatId, user, order) {
    const orders = await this.orderService.listUserOrders(user.id);
    if (order.status === ORDER_STATUS.PAID) {
      const updated = await this.orderService.transitionStatus(order.orderId, ORDER_STATUS.AWAITING_DOCS);
      await this.topicBridge.ensureOrderTopic(updated, { forceRefresh: true });
      await this._sendOrUpdateChecklist(chatId, user.id, updated, false);
      return;
    }
    if (order.status === ORDER_STATUS.AWAITING_DOCS) {
      await this.topicBridge.ensureOrderTopic(order, { forceRefresh: true });
      await this._sendOrUpdateChecklist(chatId, user.id, order, false);
      return;
    }
    if (order.status === ORDER_STATUS.AWAITING_PAYMENT || order.status === ORDER_STATUS.MANAGER_CONSULT) {
      await this.topicBridge.ensureOrderTopic(order);
      if (order.status === ORDER_STATUS.MANAGER_CONSULT && Number(order.amount || 0) === 0) {
        await this.telegram.sendMessage(
          chatId,
          'Вітаємо у сервісі <b>DOCU</b>!\n\nНапишіть ваше запитання або надішліть документ, який потрібно перекласти — менеджер відповість вам у цьому чаті.',
          { replyMarkup: welcomeMenuKeyboard(orders.length) }
        );
        return;
      }
      await this.telegram.sendMessage(chatId, formatManagerConsultWelcome(order), {
        replyMarkup: managerConsultKeyboard(order, orders.length),
      });
      return;
    }
    if (order.status === ORDER_STATUS.COMPLETED) {
      await this.telegram.sendMessage(chatId, formatOrderStatusClient(order), {
        replyMarkup: completedKeyboard(this.config.siteBaseUrl, order.orderId),
      });
      return;
    }
    await this.telegram.sendMessage(chatId, formatOrderStatusClient(order), {
      replyMarkup: inProgressKeyboard(order, orders.length),
    });
  }

  async _handleText(chatId, user, message, text) {
    if (this.orderWizard.isAwaitingInput(user.id) && text && !text.startsWith('/')) {
      const handled = await this.orderWizard.handleText(chatId, user, text);
      if (handled) return;
    }

    const activeOrder = await this.orderService.getActiveOrder(user.id);

    if (activeOrder?.pendingInput === 'delivery' && text && !text.startsWith('/')) {
      const cleaned = text.trim();
      if (cleaned.length < 8 || /^\s*[^0-9]*\?\s*$/.test(cleaned)) {
        await this.telegram.sendMessage(
          chatId,
          'Будь ласка, вкажіть повні дані для доставки Новою Поштою (місто, № відділення/поштомату, ПІБ, телефон) або оберіть варіант кнопкою нижче:',
          { replyMarkup: deliveryChoiceKeyboard(activeOrder.orderId) }
        );
        return;
      }
      const updated = await this.orderService.setDeliveryInfo(activeOrder.orderId, cleaned);
      await this._finalizeDocsSubmission(chatId, updated);
      return;
    }

    if (activeOrder?.pendingInput === 'comment' && text && !text.startsWith('/')) {
      const updated = await this.orderService.setTranslatorComment(activeOrder.orderId, text);
      await this._sendOrUpdateChecklist(chatId, user.id, updated, true);
      return;
    }

    if ((this.awaitingEmailByUser.has(Number(user.id)) || !activeOrder) && text.includes('@')) {
      const matches = await this.orderService.findOrdersByEmail(text);
      if (matches.length === 0) {
        await this.telegram.sendMessage(
          chatId,
          `Замовлень для <b>${text}</b> не знайдено. Перевірте адресу або оформіть замовлення на ${this.config.siteBaseUrl || 'https://do-cu.me'}.`
        );
        return;
      }
      this.awaitingEmailByUser.delete(Number(user.id));
      const eligible = matches.filter((o) => !o.telegramUser?.id || Number(o.telegramUser.id) === Number(user.id));
      const candidate = eligible.length > 0 ? eligible[eligible.length - 1] : matches[matches.length - 1];
      const bound = await this._safeBindOrder(chatId, candidate.orderId, user);
      if (!bound) return;
      await this._showOrderEntryState(chatId, user, bound);
      return;
    }

    if (!activeOrder) {
      await this.telegram.sendMessage(
        chatId,
        `Щоб розпочати, перейдіть за посиланням із сайту / листа або введіть ваш <b>Email</b> замовлення.`
      );
      return;
    }

    await this.topicBridge.relayClientToManager(activeOrder, message);
  }

  async _handleAttachment(chatId, user, message, attachment) {
    const order = await this.orderService.getActiveOrder(user.id);
    if (!order) {
      await this.telegram.sendMessage(
        chatId,
        'Спочатку вкажіть Email вашого замовлення або перейдіть у бот за посиланням після оплати на сайті.'
      );
      return;
    }

    if (order.status === ORDER_STATUS.MANAGER_CONSULT) {
      const maxBytes = Number(this.config.maxTelegramFileBytes || 20 * 1024 * 1024);
      if (attachment.fileSize && attachment.fileSize > maxBytes) {
        await this.telegram.sendMessage(chatId, formatFileTooBigMessage(this.config.supportEmail || 'support@do-cu.me'));
        return;
      }
      await this.topicBridge.relayClientToManager(order, message);
      return;
    }

    if (!isPaidOrBeyond(order.status)) {
      await this.telegram.sendMessage(chatId, formatUnpaidPrompt(order), {
        replyMarkup: unpaidPaymentKeyboard(order),
      });
      return;
    }

    const maxBytes = Number(this.config.maxTelegramFileBytes || 20 * 1024 * 1024);
    if (attachment.fileSize && attachment.fileSize > maxBytes) {
      await this.telegram.sendMessage(chatId, formatFileTooBigMessage(this.config.supportEmail || 'support@do-cu.me'));
      return;
    }

    // For already submitted / in-progress / completed orders, forward follow-up files to manager without mutating the paid checklist
    if (!this._isAcceptingOrderDocuments(order.status)) {
      await this.topicBridge.relayClientToManager(order, message);
      return;
    }

    const updated = await this.orderService.addDocument(order.orderId, {
      ...attachment,
      source: 'telegram',
      topicRelayed: true,
      mediaGroupId: message.media_group_id || null,
    });
    await this.topicBridge.relayClientToManager(updated, message);

    const mediaGroupKey = message.media_group_id ? `${updated.orderId}:${message.media_group_id}` : null;
    if (mediaGroupKey && this.ackedMediaGroups.has(mediaGroupKey)) {
      if (updated.checklistMessageId) {
        await this._sendOrUpdateChecklist(chatId, user.id, updated, true);
      }
      return;
    }
    if (mediaGroupKey) {
      this.ackedMediaGroups.add(mediaGroupKey);
      while (this.ackedMediaGroups.size > 1000) {
        const oldest = this.ackedMediaGroups.values().next().value;
        if (oldest === undefined) break;
        this.ackedMediaGroups.delete(oldest);
      }
    }

    await this._sendOrUpdateChecklist(chatId, user.id, updated, true);
  }

  async _handleDocsDoneClick(chatId, orderId) {
    const order = await this.orderService.getOrderById(orderId);
    if (!order) return;

    if (!order.documents || order.documents.length === 0) {
      await this.telegram.sendMessage(
        chatId,
        'Ви ще не надіслали жодного файлу. Будь ласка, надішліть фото або PDF документа у цей чат.'
      );
      return;
    }

    const deliveryOpts = this._getDeliveryOptions();
    if (hasPhysicalCertification(order, deliveryOpts) && !order.delivery) {
      await this.orderService.setPendingInput(order.orderId, 'delivery');
      await this.telegram.sendMessage(chatId, formatDeliveryRequest(order, deliveryOpts), {
        replyMarkup: deliveryChoiceKeyboard(order.orderId),
      });
      return;
    }

    await this._finalizeDocsSubmission(chatId, order);
  }

  async _finalizeDocsSubmission(chatId, order) {
    await this.submissionService.finalize(order.orderId, { chatIdOverride: chatId });
  }
}
