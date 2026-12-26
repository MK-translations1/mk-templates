import { ORDER_STATUS } from '../domain/order-states.mjs';

function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

/**
 * In-memory order and session store implementing the OrderStore contract.
 */
export class MemoryOrderStore {
  constructor({ maxProcessedEvents = 5000 } = {}) {
    this.ordersById = new Map();
    this.idByToken = new Map();
    this.activeOrderByUser = new Map();
    this.processedEvents = new Set();
    this.maxProcessedEvents = Math.max(1, Number(maxProcessedEvents || 5000));
  }

  async init() {}

  async getByToken(token) {
    const orderId = this.idByToken.get(token);
    return orderId ? clone(this.ordersById.get(orderId) || null) : null;
  }

  async getByOrderId(orderId) {
    return clone(this.ordersById.get(orderId) || null);
  }

  async findByEmail(email) {
    const normalized = String(email || '').trim().toLowerCase();
    if (!normalized) return [];
    const results = [];
    for (const order of this.ordersById.values()) {
      if (String(order.customer?.email || '').trim().toLowerCase() === normalized) {
        results.push(clone(order));
      }
    }
    return results;
  }

  async listByTelegramUser(telegramUserId) {
    const uid = Number(telegramUserId);
    const results = [];
    for (const order of this.ordersById.values()) {
      if (Number(order.telegramUser?.id) === uid) {
        results.push(clone(order));
      }
    }
    results.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    return results;
  }

  async findByTopicId(topicId) {
    const tid = Number(topicId);
    for (const order of this.ordersById.values()) {
      if (Number(order.topicId) === tid) {
        return clone(order);
      }
    }
    return null;
  }

  async listStalePaid(cutoffMs) {
    const results = [];
    for (const order of this.ordersById.values()) {
      const isAwaitingClientDocs =
        order.status === ORDER_STATUS.PAID ||
        (order.status === ORDER_STATUS.AWAITING_DOCS && (order.documents?.length || 0) === 0);
      if (!isAwaitingClientDocs || order.staleNotifiedAt || !order.paidAt) continue;
      const paidMs = Date.parse(order.paidAt);
      if (Number.isFinite(paidMs) && paidMs <= cutoffMs) {
        results.push(clone(order));
      }
    }
    return results;
  }

  async saveOrder(order) {
    const copy = clone(order);
    this.ordersById.set(copy.orderId, copy);
    if (copy.orderToken) {
      this.idByToken.set(copy.orderToken, copy.orderId);
    }
    return clone(copy);
  }

  async getActiveOrderId(telegramUserId) {
    return this.activeOrderByUser.get(Number(telegramUserId)) || null;
  }

  async setActiveOrderId(telegramUserId, orderId) {
    this.activeOrderByUser.set(Number(telegramUserId), orderId);
  }

  async hasProcessedEvent(eventId) {
    return Boolean(eventId) && this.processedEvents.has(String(eventId));
  }

  async markEventProcessed(eventId) {
    if (!eventId) return;
    const key = String(eventId);
    if (this.processedEvents.has(key)) {
      this.processedEvents.delete(key);
    }
    this.processedEvents.add(key);
    while (this.processedEvents.size > this.maxProcessedEvents) {
      const oldest = this.processedEvents.values().next().value;
      if (oldest === undefined) break;
      this.processedEvents.delete(oldest);
    }
  }

  exportState() {
    return {
      orders: Array.from(this.ordersById.values()).map(clone),
      activeOrderByUser: Object.fromEntries(this.activeOrderByUser.entries()),
      processedEvents: Array.from(this.processedEvents.values()),
    };
  }

  importState(data) {
    this.ordersById.clear();
    this.idByToken.clear();
    this.activeOrderByUser.clear();
    this.processedEvents.clear();

    for (const order of data?.orders || []) {
      this.ordersById.set(order.orderId, clone(order));
      if (order.orderToken) this.idByToken.set(order.orderToken, order.orderId);
    }
    for (const [uid, oid] of Object.entries(data?.activeOrderByUser || {})) {
      this.activeOrderByUser.set(Number(uid), oid);
    }
    for (const evtId of data?.processedEvents || []) {
      this.processedEvents.add(String(evtId));
    }
  }
}
