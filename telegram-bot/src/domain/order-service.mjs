import { ORDER_STATUS, canTransition, isPaidOrBeyond } from '../domain/order-states.mjs';

const TOKEN_RE = /^[A-Za-z0-9_-]{8,64}$/;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeSiteStatus(rawStatus) {
  const s = String(rawStatus || '').trim().toLowerCase();
  if (s === 'paid' || s === 'approved') return ORDER_STATUS.PAID;
  if (s === 'cancelled' || s === 'canceled') return ORDER_STATUS.CANCELLED;
  if (s === 'refunded') return ORDER_STATUS.REFUNDED;
  return ORDER_STATUS.AWAITING_PAYMENT;
}

function normalizeItems(items) {
  if (!Array.isArray(items)) return [];
  return items.map((item) => ({
    title: String(item.title || 'Переклад документа'),
    document_type: item.document_type || null,
    source_lang: item.source_lang || 'UK',
    target_lang: item.target_lang || null,
    notarization: Boolean(item.notarization),
    bureau_stamp: Boolean(item.bureau_stamp),
    qty: Number(item.qty || 1),
    price: Number(item.price || 0),
  }));
}

/**
 * Core domain service managing Do-cu.me v2 orders, payment verification,
 * user bindings, documents, and state transitions.
 */
export class OrderService {
  constructor({ store, siteClient = null, config = {} }) {
    this.store = store;
    this.siteClient = siteClient;
    this.siteBaseUrl = String(config.siteBaseUrl || 'https://do-cu.me').replace(/\/+$/, '');
    this.pollAttempts = Number(config.sitePollAttempts ?? 3);
    this.pollDelayMs = Number(config.sitePollDelayMs ?? 1500);
    this._orderLocks = new Map();
  }

  async _withOrderLock(key, fn) {
    const lockKey = String(key || '__global__');
    const prev = this._orderLocks.get(lockKey) || Promise.resolve();
    let release;
    const next = new Promise((resolve) => {
      release = resolve;
    });
    const queued = prev.then(() => next);
    this._orderLocks.set(lockKey, queued);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this._orderLocks.get(lockKey) === queued) {
        this._orderLocks.delete(lockKey);
      }
    }
  }

  async markEventProcessed(eventId) {
    if (eventId) {
      await this.store.markEventProcessed(eventId);
    }
  }

  async getOrderById(orderId) {
    return this.store.getByOrderId(orderId);
  }

  async getOrderByToken(token) {
    return this.store.getByToken(token);
  }

  async getOrderByTopicId(topicId) {
    return this.store.findByTopicId(topicId);
  }

  async findOrdersByEmail(email) {
    return this.store.findByEmail(email);
  }

  async listUserOrders(telegramUserId) {
    return this.store.listByTelegramUser(telegramUserId);
  }

  async handleOrderCreated(payload) {
    if (!payload?.order_id || !payload?.order_token) {
      throw new Error('order_id и order_token обязательны');
    }
    if (!TOKEN_RE.test(String(payload.order_token))) {
      throw new Error('Некорректный формат order_token');
    }

    if (payload.event_id && (await this.store.hasProcessedEvent(payload.event_id))) {
      const existing = await this.store.getByOrderId(payload.order_id);
      return { order: existing, duplicate: true };
    }

    const existing = await this.store.getByOrderId(payload.order_id);
    if (existing) {
      await this.store.markEventProcessed(payload.event_id);
      return { order: existing, duplicate: true };
    }

    const nowIso = new Date().toISOString();
    const initialStatus = normalizeSiteStatus(payload.status);
    const order = {
      orderId: String(payload.order_id),
      orderToken: String(payload.order_token),
      status: initialStatus,
      customer: {
        email: payload.customer?.email || '',
        ...(payload.customer?.phone ? { phone: String(payload.customer.phone).trim() } : {}),
        ...(payload.customer?.name ? { name: String(payload.customer.name).trim() } : {}),
        consentAccepted: Boolean(payload.customer?.consent_accepted),
        consentAt: payload.customer?.consent_at || null,
      },
      amount: Number(payload.amount || 0),
      currency: payload.currency || 'UAH',
      orderUrl:
        payload.order_url === null
          ? null
          : payload.order_url || `${this.siteBaseUrl}/order/${payload.order_token}`,
      paymentUrl: payload.payment_url || `${this.siteBaseUrl}/pay/${payload.order_token}`,
      zohoRecordId: payload.zoho_record_id || null,
      paymentId: payload.payment_id || null,
      paidAt: initialStatus === ORDER_STATUS.PAID ? (payload.paid_at || nowIso) : null,
      items: normalizeItems(payload.items),
      telegramUser: null,
      topicId: null,
      documents: [],
      delivery: null,
      translatorComment: null,
      activeDocSlotIndex: 0,
      checklistMessageId: null,
      pendingInput: null,
      staleNotifiedAt: null,
      createdAt: payload.created_at || nowIso,
      updatedAt: nowIso,
    };

    const saved = await this.store.saveOrder(order);
    await this.store.markEventProcessed(payload.event_id);
    return { order: saved, duplicate: false };
  }

  async handleOrderPaid(payload, { deferMarkProcessed = false } = {}) {
    if (!payload?.order_id && !payload?.order_token) {
      throw new Error('order_id или order_token обязательны для order.paid');
    }

    const lockKey =
      payload.order_id ||
      (payload.order_token && (await this.store.getByToken(payload.order_token))?.orderId) ||
      payload.order_token;

    return this._withOrderLock(lockKey, async () => {
      if (payload.event_id && (await this.store.hasProcessedEvent(payload.event_id))) {
        const existing =
          (payload.order_token && (await this.store.getByToken(payload.order_token))) ||
          (payload.order_id && (await this.store.getByOrderId(payload.order_id)));
        return { order: existing, duplicate: true, newlyPaid: false, previousStatus: existing?.status || null };
      }

      let order =
        (payload.order_token && (await this.store.getByToken(payload.order_token))) ||
        (payload.order_id && (await this.store.getByOrderId(payload.order_id)));

      if (!order) {
        const created = await this.handleOrderCreated({
          ...payload,
          event_id: null,
          status: 'awaiting_payment',
        });
        order = created.order;
      }

      const previousStatus = order.status;
      let newlyPaid = false;

      if (!isPaidOrBeyond(order.status) && order.status !== ORDER_STATUS.CANCELLED && order.status !== ORDER_STATUS.REFUNDED) {
        order.status = ORDER_STATUS.PAID;
        newlyPaid = true;
      }

      if (payload.amount !== undefined) order.amount = Number(payload.amount);
      if (payload.currency) order.currency = payload.currency;
      if (payload.payment_id) order.paymentId = payload.payment_id;
      if (payload.zoho_record_id && !order.zohoRecordId) order.zohoRecordId = payload.zoho_record_id;
      if (!order.paidAt) order.paidAt = payload.paid_at || new Date().toISOString();
      order.updatedAt = new Date().toISOString();

      const saved = await this.store.saveOrder(order);
      if (!deferMarkProcessed) {
        await this.store.markEventProcessed(payload.event_id);
      }
      return { order: saved, duplicate: false, newlyPaid, previousStatus };
    });
  }

  async handleOrderUpdated(payload, { deferMarkProcessed = false } = {}) {
    if (payload.event_id && (await this.store.hasProcessedEvent(payload.event_id))) {
      const existing = await this.store.getByOrderId(payload.order_id);
      return { order: existing, duplicate: true };
    }
    const existingByToken = payload.order_token && (await this.store.getByToken(payload.order_token));
    const lockKey = existingByToken?.orderId || payload.order_id || payload.order_token;

    return this._withOrderLock(lockKey, async () => {
      if (payload.event_id && (await this.store.hasProcessedEvent(payload.event_id))) {
        const existing = await this.store.getByOrderId(payload.order_id);
        return { order: existing, duplicate: true };
      }
      let order =
        (payload.order_token && (await this.store.getByToken(payload.order_token))) ||
        (payload.order_id && (await this.store.getByOrderId(payload.order_id)));

      if (!order) {
        return this.handleOrderCreated(payload);
      }

      if (isPaidOrBeyond(order.status) || order.status === ORDER_STATUS.CANCELLED || order.status === ORDER_STATUS.REFUNDED) {
        if (!deferMarkProcessed) {
          await this.store.markEventProcessed(payload.event_id);
        }
        return { order, duplicate: false, ignored: true };
      }

      if (payload.amount !== undefined) order.amount = Number(payload.amount);
      if (payload.currency) order.currency = payload.currency;
      if (payload.payment_url) order.paymentUrl = payload.payment_url;
      if (payload.customer?.phone) {
        order.customer = { ...(order.customer || {}), phone: String(payload.customer.phone).trim() };
      }
      if (Array.isArray(payload.items)) order.items = normalizeItems(payload.items);
      order.updatedAt = new Date().toISOString();

      const saved = await this.store.saveOrder(order);
      if (!deferMarkProcessed) {
        await this.store.markEventProcessed(payload.event_id);
      }
      return { order: saved, duplicate: false, ignored: false };
    });
  }

  async handleOrderCancelled(payload, { deferMarkProcessed = false } = {}) {
    if (payload.event_id && (await this.store.hasProcessedEvent(payload.event_id))) {
      const existing = await this.store.getByOrderId(payload.order_id);
      return { order: existing, duplicate: true, previousStatus: existing?.status || null };
    }
    const existingByToken = payload.order_token && (await this.store.getByToken(payload.order_token));
    const lockKey = existingByToken?.orderId || payload.order_id || payload.order_token;

    return this._withOrderLock(lockKey, async () => {
      if (payload.event_id && (await this.store.hasProcessedEvent(payload.event_id))) {
        const existing = await this.store.getByOrderId(payload.order_id);
        return { order: existing, duplicate: true, previousStatus: existing?.status || null };
      }
      const order =
        (payload.order_token && (await this.store.getByToken(payload.order_token))) ||
        (payload.order_id && (await this.store.getByOrderId(payload.order_id)));

      if (!order) {
        return { order: null, duplicate: false, previousStatus: null };
      }
      const previousStatus = order.status;
      const next = normalizeSiteStatus(payload.status || 'cancelled');
      const targetStatus = next === ORDER_STATUS.REFUNDED ? ORDER_STATUS.REFUNDED : ORDER_STATUS.CANCELLED;
      if (!canTransition(order.status, targetStatus)) {
        if (!deferMarkProcessed) {
          await this.store.markEventProcessed(payload.event_id);
        }
        return { order, duplicate: false, ignored: true, previousStatus };
      }
      order.status = targetStatus;
      order.pendingInput = null;
      order.updatedAt = new Date().toISOString();

      const saved = await this.store.saveOrder(order);
      if (!deferMarkProcessed) {
        await this.store.markEventProcessed(payload.event_id);
      }
      return { order: saved, duplicate: false, ignored: false, previousStatus };
    });
  }

  /**
   * Resolves /start paid_<token> safely: never trusts URL prefix alone.
   * Uses fallback GET requests to the site API when webhook is delayed.
   */
  async resolveOrderForPaidEntry(token) {
    if (!TOKEN_RE.test(String(token || ''))) {
      return { status: 'not_found', allowed: false, order: null, fetchedFromSite: false };
    }
    let order = await this.store.getByToken(token);
    if (order && isPaidOrBeyond(order.status)) {
      return { status: 'ok', allowed: true, order, fetchedFromSite: false };
    }
    if (order && (order.status === ORDER_STATUS.CANCELLED || order.status === ORDER_STATUS.REFUNDED)) {
      return { status: 'cancelled', allowed: false, order, fetchedFromSite: false };
    }

    let fetchedFromSite = false;
    if (this.siteClient) {
      const attempts = Math.max(1, this.pollAttempts);
      for (let i = 0; i < attempts; i += 1) {
        const remote = await this.siteClient.fetchOrder(token);
        if (remote) {
          fetchedFromSite = true;
          if (!order) {
            order = (await this.handleOrderCreated({ ...remote, event_id: null })).order;
          }
          const remoteStatus = normalizeSiteStatus(remote.status);
          if (remoteStatus === ORDER_STATUS.CANCELLED || remoteStatus === ORDER_STATUS.REFUNDED) {
            const cancelledRes = await this.handleOrderCancelled({ ...remote, event_id: null });
            return { status: 'cancelled', allowed: false, order: cancelledRes.order || order, fetchedFromSite: true };
          }
          if (remoteStatus === ORDER_STATUS.PAID) {
            const paidRes = await this.handleOrderPaid({ ...remote, event_id: null });
            return { status: 'ok', allowed: true, order: paidRes.order, fetchedFromSite: true };
          }
        }
        if (i < attempts - 1 && this.pollDelayMs > 0) {
          await sleep(this.pollDelayMs);
        }
      }
    }

    if (!order) {
      return { status: 'not_found', allowed: false, order: null, fetchedFromSite };
    }
    return { status: 'unpaid', allowed: false, order, fetchedFromSite };
  }

  async resolveOrderForManagerEntry(token) {
    if (!TOKEN_RE.test(String(token || ''))) {
      return { order: null, fetchedFromSite: false };
    }
    let order = await this.store.getByToken(token);
    if (order) return { order, fetchedFromSite: false };

    if (this.siteClient) {
      const remote = await this.siteClient.fetchOrder(token);
      if (remote) {
        order = (await this.handleOrderCreated({ ...remote, event_id: null })).order;
        if (normalizeSiteStatus(remote.status) === ORDER_STATUS.PAID) {
          order = (await this.handleOrderPaid({ ...remote, event_id: null })).order;
        }
        return { order, fetchedFromSite: true };
      }
    }
    return { order: null, fetchedFromSite: false };
  }

  async _bindTelegramUserUnlocked(orderId, user) {
    const order = await this.store.getByOrderId(orderId);
    if (!order) throw new Error(`Заказ не найден: ${orderId}`);
    if (order.telegramUser?.id && Number(order.telegramUser.id) !== Number(user.id)) {
      throw Object.assign(new Error('Замовлення вже прив’язане до іншого Telegram-акаунту'), {
        code: 'ORDER_OWNED_BY_ANOTHER_USER',
        statusCode: 403,
      });
    }

    order.telegramUser = {
      id: Number(user.id),
      username: user.username || null,
      firstName: user.firstName || user.first_name || null,
      lastName: user.lastName || user.last_name || null,
    };
    order.updatedAt = new Date().toISOString();
    const saved = await this.store.saveOrder(order);
    await this.store.setActiveOrderId(user.id, order.orderId);
    return saved;
  }

  async bindTelegramUser(orderId, user) {
    return this._withOrderLock(orderId, () => this._bindTelegramUserUnlocked(orderId, user));
  }

  async setActiveOrder(telegramUserId, orderId) {
    const order = await this.store.getByOrderId(orderId);
    if (!order) throw new Error(`Заказ не найден: ${orderId}`);
    await this.store.setActiveOrderId(telegramUserId, orderId);
    return order;
  }

  async getActiveOrder(telegramUserId) {
    const activeId = await this.store.getActiveOrderId(telegramUserId);
    if (activeId) {
      const found = await this.store.getByOrderId(activeId);
      if (found) return found;
    }
    const list = await this.store.listByTelegramUser(telegramUserId);
    return list[0] || null;
  }

  async setTopicId(orderId, topicId) {
    return this._withOrderLock(orderId, async () => {
      const order = await this.store.getByOrderId(orderId);
      if (!order) throw new Error(`Заказ не найден: ${orderId}`);
      order.topicId = Number(topicId);
      order.updatedAt = new Date().toISOString();
      return this.store.saveOrder(order);
    });
  }

  async setZohoRecordId(orderId, zohoRecordId, zohoContactId = null) {
    return this._withOrderLock(orderId, async () => {
      const order = await this.store.getByOrderId(orderId);
      if (!order) throw new Error(`Заказ не найден: ${orderId}`);
      order.zohoRecordId = zohoRecordId;
      if (zohoContactId) order.zohoContactId = zohoContactId;
      order.updatedAt = new Date().toISOString();
      return this.store.saveOrder(order);
    });
  }

  async setPendingInput(orderId, pendingInput) {
    return this._withOrderLock(orderId, async () => {
      const order = await this.store.getByOrderId(orderId);
      if (!order) throw new Error(`Заказ не найден: ${orderId}`);
      order.pendingInput = pendingInput;
      order.updatedAt = new Date().toISOString();
      return this.store.saveOrder(order);
    });
  }

  async addDocument(orderId, docMeta) {
    return this._withOrderLock(orderId, async () => {
      const order = await this.store.getByOrderId(orderId);
      if (!order) throw new Error(`Заказ не найден: ${orderId}`);
      const uniqueKey = docMeta.fileUniqueId || docMeta.id || docMeta.fileId;
      const already = uniqueKey && order.documents.some((d) => d.fileUniqueId === uniqueKey || (d.id && d.id === docMeta.id));
      if (!already) {
        const slotIdx = Number.isInteger(docMeta.itemIndex) ? docMeta.itemIndex : Number(order.activeDocSlotIndex || 0);
        const itemTitle = docMeta.itemTitle || order.items?.[slotIdx]?.title || null;
        const docId = docMeta.id || `doc_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        order.documents.push({
          id: docId,
          source: docMeta.source || 'telegram',
          fileId: docMeta.fileId || null,
          fileUniqueId: uniqueKey || docId,
          fileName: docMeta.fileName || 'document',
          mimeType: docMeta.mimeType || 'application/octet-stream',
          fileSize: Number(docMeta.fileSize || 0),
          itemIndex: slotIdx,
          itemTitle,
          storagePath: docMeta.storagePath || null,
          mediaGroupId: docMeta.mediaGroupId || null,
          uploadedAt: new Date().toISOString(),
          topicRelayed: Boolean(docMeta.topicRelayed),
          zohoAttached: false,
        });
        order.updatedAt = new Date().toISOString();
        return this.store.saveOrder(order);
      }
      return order;
    });
  }

  async setTranslatorComment(orderId, commentText) {
    return this._withOrderLock(orderId, async () => {
      const order = await this.store.getByOrderId(orderId);
      if (!order) throw new Error(`Заказ не найден: ${orderId}`);
      const trimmed = String(commentText || '').trim();
      order.translatorComment = trimmed || null;
      if (order.pendingInput === 'comment') {
        order.pendingInput = null;
      }
      order.updatedAt = new Date().toISOString();
      return this.store.saveOrder(order);
    });
  }

  async setActiveDocSlot(orderId, itemIndex) {
    return this._withOrderLock(orderId, async () => {
      const order = await this.store.getByOrderId(orderId);
      if (!order) throw new Error(`Заказ не найден: ${orderId}`);
      const maxIdx = Math.max(0, (order.items?.length || 1) - 1);
      const bounded = Math.max(0, Math.min(maxIdx, Number(itemIndex || 0)));
      order.activeDocSlotIndex = bounded;
      order.updatedAt = new Date().toISOString();
      return this.store.saveOrder(order);
    });
  }

  async setChecklistMessageId(orderId, messageId) {
    return this._withOrderLock(orderId, async () => {
      const order = await this.store.getByOrderId(orderId);
      if (!order) throw new Error(`Заказ не найден: ${orderId}`);
      order.checklistMessageId = Number(messageId);
      order.updatedAt = new Date().toISOString();
      return this.store.saveOrder(order);
    });
  }

  async removeDocument(orderId, docId) {
    return this._withOrderLock(orderId, async () => {
      const order = await this.store.getByOrderId(orderId);
      if (!order) throw new Error(`Заказ не найден: ${orderId}`);
      const idx = order.documents.findIndex((d) => d.id === docId || d.fileUniqueId === docId);
      if (idx === -1) return { order, removed: null };
      const [removed] = order.documents.splice(idx, 1);
      order.updatedAt = new Date().toISOString();
      const saved = await this.store.saveOrder(order);
      return { order: saved, removed };
    });
  }

  async removeLastDocument(orderId) {
    return this._withOrderLock(orderId, async () => {
      const order = await this.store.getByOrderId(orderId);
      if (!order) throw new Error(`Заказ не найден: ${orderId}`);
      if (!order.documents.length) return { order, removed: null };
      const removed = order.documents.pop();
      order.updatedAt = new Date().toISOString();
      const saved = await this.store.saveOrder(order);
      return { order: saved, removed };
    });
  }

  async markDocumentTopicRelayed(orderId, docId) {
    return this._withOrderLock(orderId, async () => {
      const order = await this.store.getByOrderId(orderId);
      if (!order) return null;
      for (const d of order.documents) {
        if (d.id === docId || d.fileUniqueId === docId) {
          d.topicRelayed = true;
        }
      }
      order.updatedAt = new Date().toISOString();
      return this.store.saveOrder(order);
    });
  }

  async createDirectConsultationOrder(user) {
    const userOrders = await this.store.listByTelegramUser(user.id);
    const activeDirect = userOrders.find(
      (o) => String(o.orderId || '').startsWith('DIRECT-') && o.status === ORDER_STATUS.MANAGER_CONSULT
    );
    if (activeDirect) {
      return this.bindTelegramUser(activeDirect.orderId, user);
    }

    const baseOrderId = `DIRECT-${user.id}`;
    const existingBase = await this.store.getByOrderId(baseOrderId);
    const suffix = existingBase ? `-${Date.now().toString(36)}` : '';
    const orderId = `${baseOrderId}${suffix}`;
    const orderToken = `direct_${user.id}${suffix ? '_' + Date.now().toString(36) : ''}`;
    const nowIso = new Date().toISOString();
    const order = {
      orderId,
      orderToken,
      status: ORDER_STATUS.MANAGER_CONSULT,
      customer: { email: '', consentAccepted: false, consentAt: null },
      amount: 0,
      currency: 'UAH',
      orderUrl: this.siteBaseUrl,
      paymentUrl: this.siteBaseUrl,
      zohoRecordId: null,
      paymentId: null,
      paidAt: null,
      items: [{ title: 'Консультація з перекладу (з шапки сайту)', document_type: 'consult', source_lang: 'UK', target_lang: null, notarization: false, bureau_stamp: false, qty: 1, price: 0 }],
      telegramUser: {
        id: Number(user.id),
        username: user.username || null,
        firstName: user.firstName || user.first_name || null,
        lastName: user.lastName || user.last_name || null,
      },
      topicId: null,
      documents: [],
      delivery: null,
      translatorComment: null,
      activeDocSlotIndex: 0,
      checklistMessageId: null,
      pendingInput: null,
      staleNotifiedAt: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    const saved = await this.store.saveOrder(order);
    await this.store.setActiveOrderId(user.id, saved.orderId);
    return saved;
  }

  async markDocumentAttached(orderId, fileUniqueId) {
    return this._withOrderLock(orderId, async () => {
      const order = await this.store.getByOrderId(orderId);
      if (!order) return null;
      for (const d of order.documents) {
        if (d.fileUniqueId === fileUniqueId) {
          d.zohoAttached = true;
        }
      }
      order.updatedAt = new Date().toISOString();
      return this.store.saveOrder(order);
    });
  }

  async setDeliveryInfo(orderId, deliveryText) {
    return this._withOrderLock(orderId, async () => {
      const order = await this.store.getByOrderId(orderId);
      if (!order) throw new Error(`Заказ не найден: ${orderId}`);
      order.delivery = String(deliveryText || '').trim();
      order.pendingInput = null;
      order.updatedAt = new Date().toISOString();
      return this.store.saveOrder(order);
    });
  }

  async markDocsSubmitted(orderId) {
    return this.transitionStatus(orderId, ORDER_STATUS.DOCS_RECEIVED);
  }

  async markStaleNotified(orderId) {
    return this._withOrderLock(orderId, async () => {
      const order = await this.store.getByOrderId(orderId);
      if (!order) return null;
      order.staleNotifiedAt = new Date().toISOString();
      return this.store.saveOrder(order);
    });
  }

  async transitionStatus(orderId, nextStatus) {
    return this._withOrderLock(orderId, async () => {
      const order = await this.store.getByOrderId(orderId);
      if (!order) throw new Error(`Заказ не найден: ${orderId}`);
      if (!canTransition(order.status, nextStatus)) {
        throw new Error(`Недопустимый переход статуса заказа ${orderId}: ${order.status} -> ${nextStatus}`);
      }
      order.status = nextStatus;
      order.updatedAt = new Date().toISOString();
      return this.store.saveOrder(order);
    });
  }
}
