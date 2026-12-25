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
    return { ok: true, duplicate: res.duplicate, orderId: res.order?.orderId };
  }

  async _onOrderPaid(payload) {
    const res = await this.orderService.handleOrderPaid(payload);
    if (res.duplicate) {
      return { ok: true, duplicate: true, orderId: res.order?.orderId };
    }

    let order = res.order;

    // 1. Sync deal into Zoho CRM immediately (upsert by orderId prevents duplicates)
    if (this.zoho) {
      const zohoRes = await this.zoho.upsertOrder(order);
      if (zohoRes?.recordId && (zohoRes.recordId !== order.zohoRecordId || (zohoRes.contactId && !order.zohoContactId))) {
        order = await this.orderService.setZohoRecordId(order.orderId, zohoRes.recordId, zohoRes.contactId || null);
      }
    }

    // 2. Always ensure manager topic exists even if client hasn't opened the bot yet (stale guard)
    if (this.topicBridge) {
      await this.topicBridge.ensureOrderTopic(order, { forceRefresh: true });
      if (res.newlyPaid) {
        await this.topicBridge.updateTopicStatus(
          order,
          order.telegramUser?.id
            ? `💳 <b>Оплату підтверджено!</b> (${order.amount} ${order.currency}). Запитуємо документи у клієнта.`
            : `💳 <b>Оплату підтверджено (${order.amount} ${order.currency})</b>, але клієнт ще не зайшов у бот. Чекаємо переходу клієнта.`
        );
      }
    }

    // 3. If client was already chatting in the manager branch, automatically switch them to doc upload
    if (res.newlyPaid && order.telegramUser?.id && this.telegram?.isConfigured?.() !== false) {
      const updated = await this.orderService.transitionStatus(order.orderId, ORDER_STATUS.AWAITING_DOCS);
      const userOrders = await this.orderService.listUserOrders(updated.telegramUser.id);
      await this.telegram.sendMessage(
        updated.telegramUser.id,
        formatAskDocsMessage(updated, { webappBaseUrl: this.config.webappBaseUrl }),
        {
          replyMarkup: awaitingDocsKeyboard(updated, userOrders.length, {
            webappBaseUrl: this.config.webappBaseUrl,
          }),
        }
      );
      await this.topicBridge?.updateTopicStatus(updated);
      order = updated;
    }

    return { ok: true, duplicate: false, orderId: order.orderId, status: order.status };
  }

  async _onOrderUpdated(payload) {
    const res = await this.orderService.handleOrderUpdated(payload);
    if (!res.duplicate && res.order) {
      if (this.zoho && res.order.zohoRecordId) {
        await this.zoho.upsertOrder(res.order);
      }
      if (res.order.topicId && this.topicBridge) {
        await this.topicBridge.updateTopicStatus(res.order, `🔄 <b>Замовлення оновлено із сайту:</b>\n\n${formatManagerCard(res.order)}`);
      }
    }
    return { ok: true, duplicate: res.duplicate, orderId: res.order?.orderId };
  }

  async _onOrderCancelled(payload) {
    const res = await this.orderService.handleOrderCancelled(payload);
    if (!res.duplicate && res.order) {
      if (this.zoho && res.order.zohoRecordId) {
        await this.zoho.upsertOrder(res.order);
      }
      if (this.topicBridge) {
        await this.topicBridge.closeTopic(res.order);
      }
      if (res.order.telegramUser?.id && this.telegram?.isConfigured?.() !== false) {
        await this.telegram.sendMessage(
          res.order.telegramUser.id,
          `Замовлення <b>#${res.order.orderId}</b> скасовано / оформлено повернення. Якщо виникли питання — зверніться на ${this.config.supportEmail || 'support@do-cu.me'}.`
        );
      }
    }
    return { ok: true, duplicate: res.duplicate, orderId: res.order?.orderId || null };
  }
}
