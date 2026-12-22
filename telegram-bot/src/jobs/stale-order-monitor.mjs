/**
 * Periodic monitor for orders that were PAID on the site/email
 * but the client has not entered the Telegram bot to upload documents yet.
 */
export class StaleOrderMonitor {
  constructor({ store, orderService, topicBridge, telegram, config = {} }) {
    this.store = store;
    this.orderService = orderService;
    this.topicBridge = topicBridge;
    this.telegram = telegram;
    this.stalePaidMinutes = Number(config.stalePaidMinutes ?? 30);
    this.intervalMs = Number(config.staleCheckIntervalMs ?? 60000);
    this._timer = null;
  }

  async checkOnce(nowMs = Date.now()) {
    const cutoffMs = nowMs - this.stalePaidMinutes * 60 * 1000;
    const staleOrders = await this.store.listStalePaid(cutoffMs);
    for (const order of staleOrders) {
      if (this.topicBridge) {
        await this.topicBridge.ensureOrderTopic(order);
        await this.topicBridge.updateTopicStatus(
          order,
          `⏰ <b>Замовлення #${order.orderId} оплачено понад ${this.stalePaidMinutes} хв тому</b>, але клієнт ще не надіслав документи в бот.\nEmail клієнта: ${order.customer?.email || '—'}`
        );
      }
      await this.orderService.markStaleNotified(order.orderId);
    }
    return staleOrders.length;
  }

  start() {
    if (this._timer) return;
    this._timer = setInterval(() => {
      this.checkOnce().catch((err) => {
        console.error('[stale-monitor] error:', err.message);
      });
    }, this.intervalMs);
    this._timer.unref?.();
  }

  stop() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
  }
}
