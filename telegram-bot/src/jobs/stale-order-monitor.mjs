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
    if (this._running) return 0;
    this._running = true;
    try {
      const cutoffMs = nowMs - this.stalePaidMinutes * 60 * 1000;
      const staleOrders = await this.store.listStalePaid(cutoffMs);
      let notified = 0;
      for (const order of staleOrders) {
        try {
          if (this.topicBridge) {
            await this.topicBridge.ensureOrderTopic(order);
            const freshOrder = (await this.orderService.getOrderById(order.orderId)) || order;
            await this.topicBridge.updateTopicStatus(
              freshOrder,
              `⏰ <b>Замовлення #${freshOrder.orderId} оплачено понад ${this.stalePaidMinutes} хв тому</b>, але клієнт ще не надіслав документи в бот.\nEmail клієнта: ${freshOrder.customer?.email || '—'}`
            );
          }
          await this.orderService.markStaleNotified(order.orderId);
          notified += 1;
        } catch (err) {
          console.warn(`[stale-monitor] failed for ${order.orderId}:`, err?.message || err);
        }
      }
      return notified;
    } finally {
      this._running = false;
    }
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
