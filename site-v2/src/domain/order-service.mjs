import crypto from 'node:crypto';

/**
 * Mirror of DOCU-premium-motion.html catalog rates so prices are always
 * calculated authoritatively on the server.
 */
export const SITE_CATALOG = Object.freeze({
  currency: 'UAH',
  notarizationFee: 200,
  bureauStampFee: 100,
  documents: Object.freeze([
    Object.freeze({ index: 0, type: 'passport', title: 'Паспорт (книжечка)', basePrice: 400 }),
    Object.freeze({ index: 1, type: 'birth', title: 'Свідоцтво про народження', basePrice: 400 }),
    Object.freeze({ index: 2, type: 'marriage', title: 'Свідоцтво про шлюб', basePrice: 400 }),
    Object.freeze({ index: 3, type: 'diploma', title: 'Диплом', basePrice: 400 }),
    Object.freeze({ index: 4, type: 'reserve', title: 'Резерв+', basePrice: 400 }),
  ]),
});

function makeHttpError(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

function generateOrderToken() {
  return crypto.randomBytes(18).toString('base64url');
}

function generateOrderId() {
  return `DC-${10000 + Math.floor(Math.random() * 90000)}`;
}

/**
 * Core domain service managing site-v2 orders, server-side pricing,
 * idempotent test payment confirmation, and bot webhook synchronization.
 */
export class SiteOrderService {
  constructor({ store, botClient = null, config = {} }) {
    this.store = store;
    this.botClient = botClient;
    this.siteBaseUrl = String(config.siteBaseUrl || 'https://docu-v2.mk-group.duckdns.org').replace(/\/+$/, '');
    this.botUsername = String(config.botUsername || 'docu_me_bot').trim().replace(/^@/, '');
  }

  buildLinks(order) {
    return {
      orderUrl: `${this.siteBaseUrl}/order/${order.orderToken}`,
      payUrl: `${this.siteBaseUrl}/pay/${order.orderToken}`,
      managerBotUrl: `https://t.me/${this.botUsername}?start=mgr_${order.orderToken}`,
      paidBotUrl: `https://t.me/${this.botUsername}?start=paid_${order.orderToken}`,
      directBotUrl: `https://t.me/${this.botUsername}?start=direct`,
    };
  }

  toContractJson(order, eventName = 'order.created') {
    const links = this.buildLinks(order);
    return {
      event: eventName,
      event_id: `evt_${order.orderId}_${eventName.replace('.', '_')}_${order.updatedAt}`,
      order_id: order.orderId,
      order_token: order.orderToken,
      status: order.status,
      customer: {
        email: order.customer.email,
        consent_accepted: Boolean(order.customer.consentAccepted),
        consent_at: order.customer.consentAt,
      },
      amount: order.amount,
      currency: order.currency,
      order_url: links.orderUrl,
      payment_url: links.payUrl,
      payment_id: order.paymentId || null,
      paid_at: order.paidAt || null,
      zoho_record_id: null,
      items: order.items,
    };
  }

  async getOrderById(orderId) {
    const id = String(orderId || '').trim();
    if (!id) return null;
    return this.store.getById(id);
  }

  async getOrderByToken(orderToken) {
    const token = String(orderToken || '').trim();
    if (!token || !/^[A-Za-z0-9_-]{8,64}$/.test(token)) return null;
    return this.store.getByToken(token);
  }

  async createOrder({ email, consentAccepted, targetLang = 'Англійська', items = [] } = {}) {
    const cleanEmail = String(email || '').trim().toLowerCase();
    if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      throw makeHttpError(400, 'Вкажіть коректний Email');
    }
    if (!consentAccepted) {
      throw makeHttpError(400, 'Потрібно підтвердити згоду з умовами');
    }
    if (!Array.isArray(items) || items.length === 0) {
      throw makeHttpError(400, 'Кошик порожній');
    }

    const cleanLang = String(targetLang || 'Англійська').trim().slice(0, 80);
    const normalizedItems = [];
    let totalAmount = 0;

    for (const raw of items) {
      const idx = Number(raw?.docIndex);
      const spec = SITE_CATALOG.documents.find((d) => d.index === idx);
      if (!spec) {
        throw makeHttpError(400, 'Невідомий документ у кошику');
      }
      const notarization = Boolean(raw?.notarization);
      const bureauStamp = Boolean(raw?.bureauStamp);
      const price =
        spec.basePrice +
        (notarization ? SITE_CATALOG.notarizationFee : 0) +
        (bureauStamp ? SITE_CATALOG.bureauStampFee : 0);
      totalAmount += price;

      normalizedItems.push({
        title: spec.title,
        document_type: spec.type,
        source_lang: 'UK',
        target_lang: cleanLang,
        notarization,
        bureau_stamp: bureauStamp,
        qty: 1,
        price,
      });
    }

    let orderId = generateOrderId();
    for (let i = 0; i < 8; i += 1) {
      if (!(await this.store.getById(orderId))) break;
      orderId = generateOrderId();
    }

    const nowIso = new Date().toISOString();
    const orderToken = generateOrderToken();
    const order = {
      orderId,
      orderToken,
      status: 'awaiting_payment',
      customer: {
        email: cleanEmail,
        consentAccepted: true,
        consentAt: nowIso,
      },
      amount: totalAmount,
      currency: SITE_CATALOG.currency,
      paymentId: null,
      paidAt: null,
      items: normalizedItems,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const saved = await this.store.save(order);
    let botSync = { ok: false, skipped: true };
    if (this.botClient) {
      botSync = await this.botClient.sendEvent(
        'order-created',
        this.toContractJson(saved, 'order.created')
      );
    }

    return {
      order: saved,
      contract: this.toContractJson(saved, 'order.created'),
      links: this.buildLinks(saved),
      botSynced: Boolean(botSync?.ok),
      botSyncError: botSync?.ok ? null : (botSync?.error || botSync?.reason || null),
    };
  }

  async confirmTestPayment(orderToken) {
    const order = await this.getOrderByToken(orderToken);
    if (!order) {
      throw makeHttpError(404, 'Замовлення не знайдено');
    }
    if (order.status === 'paid') {
      return {
        order,
        contract: this.toContractJson(order, 'order.paid'),
        links: this.buildLinks(order),
        alreadyPaid: true,
        botSynced: true,
        botSyncError: null,
      };
    }

    const nowIso = new Date().toISOString();
    order.status = 'paid';
    order.paymentId = `wfp_test_${Date.now()}`;
    order.paidAt = nowIso;
    order.updatedAt = nowIso;

    const saved = await this.store.save(order);
    let botSync = { ok: false, skipped: true };
    if (this.botClient) {
      botSync = await this.botClient.sendEvent(
        'order-paid',
        this.toContractJson(saved, 'order.paid')
      );
    }

    return {
      order: saved,
      contract: this.toContractJson(saved, 'order.paid'),
      links: this.buildLinks(saved),
      alreadyPaid: false,
      botSynced: Boolean(botSync?.ok),
      botSyncError: botSync?.ok ? null : (botSync?.error || botSync?.reason || null),
    };
  }

  async confirmWayForPayPayment(orderId, { paymentId = null, paidAt = null } = {}) {
    const order = await this.getOrderById(orderId);
    if (!order) {
      return { ok: false, found: false, alreadyPaid: false };
    }
    if (order.status === 'paid') {
      return {
        ok: true,
        found: true,
        alreadyPaid: true,
        order,
        contract: this.toContractJson(order, 'order.paid'),
        links: this.buildLinks(order),
        botSynced: true,
        botSyncError: null,
      };
    }

    const nowIso = new Date().toISOString();
    order.status = 'paid';
    order.paymentId = paymentId || `wfp_${Date.now()}`;
    order.paidAt = paidAt || nowIso;
    order.updatedAt = nowIso;

    const saved = await this.store.save(order);
    let botSync = { ok: false, skipped: true };
    if (this.botClient) {
      botSync = await this.botClient.sendEvent(
        'order-paid',
        this.toContractJson(saved, 'order.paid')
      );
    }

    return {
      ok: true,
      found: true,
      alreadyPaid: false,
      order: saved,
      contract: this.toContractJson(saved, 'order.paid'),
      links: this.buildLinks(saved),
      botSynced: Boolean(botSync?.ok),
      botSyncError: botSync?.ok ? null : (botSync?.error || botSync?.reason || null),
    };
  }
}
