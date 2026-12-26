import { ORDER_STATUS } from '../domain/order-states.mjs';
import { awaitingDocsKeyboard } from '../bot/keyboards.mjs';
import { formatAskDocsMessage, formatManagerCard } from '../bot/messages.mjs';

/**
 * Handles verified incoming webhooks from the Do-cu.me v2 website:
 * - order.created
 * - order.paid
 * - order.updated
 * - order.cancelled
 */
export class SiteWebhookHandler {
  constructor({ orderService, topicBridge, telegram, zoho, config = {} }) {
    this.orderService = orderService;
    this.topicBridge = topicBridge;
    this.telegram = telegram;
    this.zoho = zoho;
    this.config = config;
  }

  async handleEvent(routeName, payload) {
    if (routeName === 'order-created') {
      return this._onOrderCreated(payload);
    }
    if (routeName === 'order-paid') {
      return this._onOrderPaid(payload);
    }
    if (routeName === 'order-updated') {
      return this._onOrderUpdated(payload);
    }
    if (routeName === 'order-cancelled') {
      return this._onOrderCancelled(payload);
    }
    throw new Error(`Unknown webhook route: ${routeName}`);
  }

  async _onOrderCreated(payload) {
    const res = await this.orderService.handleOrderCreated(payload);
    if (!res.duplicate && res.order && res.order.status === ORDER_STATUS.PAID) {
      let order = await this._safeZohoUpsert(res.order);
      if (this.topicBridge) {
        await this.topicBridge.ensureOrderTopic(order);
      }
    }
    return { ok: true, duplicate: res.duplicate, orderId: res.order?.orderId };
  }

  async _safeZohoUpsert(order) {
    if (!this.zoho || !order) return order;
    try {
      const zohoRes = await this.zoho.upsertOrder(order);
      if (zohoRes?.recordId && (zohoRes.recordId !== order.zohoRecordId || (zohoRes.contactId && !order.zohoContactId))) {
        return await this.orderService.setZohoRecordId(order.orderId, zohoRes.recordId, zohoRes.contactId || null);
      }
      return order;
    } catch (err) {
      console.warn(`[webhook][zoho] upsertOrder failed for ${order?.orderId}:`, err?.message || err);
      return order;
    }
  }

  async _onOrderPaid(payload) {
    const res = await this.orderService.handleOrderPaid(payload, { deferMarkProcessed: true });
    if (res.duplicate) {
      return { ok: true, duplicate: true, orderId: res.order?.orderId };
    }

    let order = res.order;
    const hadTopicBefore = Boolean(order.topicId);

    // 1. Sync deal into Zoho CRM (isolated so temporary Zoho outage never blocks payment processing)
    order = await this._safeZohoUpsert(order);

    // 2. Always ensure manager topic exists even if client hasn't opened the bot yet (stale guard)
    if (this.topicBridge) {
      const willPostNote = res.newlyPaid || !hadTopicBefore;
      await this.topicBridge.ensureOrderTopic(order, { forceRefresh: !willPostNote });
      order = (await this.orderService.getOrderById(order.orderId)) || order;
      if (willPostNote) {
        await this.topicBridge.updateTopicStatus(
          order,
          order.telegramUser?.id
            ? `💳 <b>Оплату підтверджено!</b> (${order.amount} ${order.currency}). Запитуємо документи у клієнта.`
            : `💳 <b>Оплату підтверджено (${order.amount} ${order.currency})</b>, але клієнт ще не зайшов у бот. Чекаємо переходу клієнта.`
        );
      }
    }

    // 3. If client was already chatting in the manager branch, automatically switch them to doc upload
    if (
      (res.newlyPaid || order.status === ORDER_STATUS.PAID) &&
      order.telegramUser?.id &&
      this.telegram?.isConfigured?.() !== false
    ) {
      const updated =
        order.status === ORDER_STATUS.PAID
          ? await this.orderService.transitionStatus(order.orderId, ORDER_STATUS.AWAITING_DOCS)
          : order;
      const userOrders = await this.orderService.listUserOrders(updated.telegramUser.id);
      try {
        const sent = await this.telegram.sendMessage(
          updated.telegramUser.id,
          formatAskDocsMessage(updated, { webappBaseUrl: this.config.webappBaseUrl }),
          {
            replyMarkup: awaitingDocsKeyboard(updated, userOrders.length, {
              webappBaseUrl: this.config.webappBaseUrl,
            }),
          }
        );
        if (sent?.message_id) {
          await this.orderService.setChecklistMessageId(updated.orderId, sent.message_id);
        }
      } catch (err) {
        console.warn(`[webhook][telegram] askDocs failed for ${updated.orderId}:`, err?.message || err);
      }
      await this.topicBridge?.updateTopicStatus(updated);
      order = updated;
    }

    if (payload.event_id) {
      await this.orderService.markEventProcessed(payload.event_id);
    }

    return { ok: true, duplicate: false, orderId: order.orderId, status: order.status };
  }

  async _onOrderUpdated(payload) {
    const res = await this.orderService.handleOrderUpdated(payload, { deferMarkProcessed: true });
    if (!res.duplicate && res.order && !res.ignored) {
      if (this.zoho && res.order.zohoRecordId) {
        await this._safeZohoUpsert(res.order);
      }
      if (res.order.topicId && this.topicBridge) {
        await this.topicBridge.updateTopicStatus(res.order, `🔄 <b>Замовлення оновлено із сайту:</b>\n\n${formatManagerCard(res.order)}`);
      } else if (this.topicBridge?.atlasBridge?.isConfigured?.()) {
        await this.topicBridge.atlasBridge.syncOrderCard(res.order, { eventType: 'order_updated' });
      }
    }
    if (!res.duplicate && payload.event_id) {
      await this.orderService.markEventProcessed(payload.event_id);
    }
    return { ok: true, duplicate: res.duplicate, ignored: Boolean(res.ignored), orderId: res.order?.orderId };
  }

  async _onOrderCancelled(payload) {
    const res = await this.orderService.handleOrderCancelled(payload, { deferMarkProcessed: true });
    if (!res.duplicate && res.order && !res.ignored) {
      if (this.zoho && res.order.zohoRecordId) {
        await this._safeZohoUpsert(res.order);
      }
      if (this.topicBridge) {
        await this.topicBridge.closeTopic(res.order);
      }
      if (res.order.telegramUser?.id && this.telegram?.isConfigured?.() !== false) {
        try {
          await this.telegram.sendMessage(
            res.order.telegramUser.id,
            `Замовлення <b>#${res.order.orderId}</b> скасовано / оформлено повернення. Якщо виникли питання — зверніться на ${this.config.supportEmail || 'support@do-cu.me'}.`
          );
        } catch (err) {
          console.warn(`[webhook][telegram] cancel notice failed for ${res.order.orderId}:`, err?.message || err);
        }
      }
    }
    if (!res.duplicate && payload.event_id) {
      await this.orderService.markEventProcessed(payload.event_id);
    }
    return { ok: true, duplicate: res.duplicate, ignored: Boolean(res.ignored), orderId: res.order?.orderId || null };
  }
}
