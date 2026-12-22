import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryOrderStore } from '../src/storage/memory-store.mjs';
import { OrderService } from '../src/domain/order-service.mjs';
import { ORDER_STATUS, hasPhysicalCertification } from '../src/domain/order-states.mjs';

function makeCreatedPayload(overrides = {}) {
  return {
    event: 'order.created',
    event_id: 'evt_created_1',
    order_id: 'DC-1042',
    order_token: 'k9X2mP8qR4vL7nB1wZ3y',
    status: 'awaiting_payment',
    customer: {
      email: 'client@example.com',
      consent_accepted: true,
      consent_at: '2026-12-15T10:30:00Z',
    },
    amount: 1250,
    currency: 'UAH',
    order_url: 'https://do-cu.me/order/k9X2mP8qR4vL7nB1wZ3y',
    payment_url: 'https://do-cu.me/pay/k9X2mP8qR4vL7nB1wZ3y',
    zoho_record_id: null,
    items: [
      {
        title: 'Переклад паспорта (DE)',
        document_type: 'passport',
        target_lang: 'DE',
        notarization: true,
        bureau_stamp: false,
        qty: 1,
        price: 1250,
      },
    ],
    created_at: '2026-12-15T10:30:00Z',
    ...overrides,
  };
}

test('handleOrderCreated stores order with NZ/PB flags and is idempotent by event_id', async () => {
  const store = new MemoryOrderStore();
  const service = new OrderService({ store });

  const first = await service.handleOrderCreated(makeCreatedPayload());
  assert.equal(first.duplicate, false);
  assert.equal(first.order.orderId, 'DC-1042');
  assert.equal(first.order.status, ORDER_STATUS.AWAITING_PAYMENT);
  assert.equal(hasPhysicalCertification(first.order), true);
  assert.equal(first.order.customer.consentAccepted, true);

  const second = await service.handleOrderCreated(makeCreatedPayload());
  assert.equal(second.duplicate, true);
});

test('handleOrderPaid transitions to PAID idempotently and never downgrades later states', async () => {
  const store = new MemoryOrderStore();
  const service = new OrderService({ store });
  await service.handleOrderCreated(makeCreatedPayload());

  const paid = await service.handleOrderPaid({
    event: 'order.paid',
    event_id: 'evt_paid_1',
    order_id: 'DC-1042',
    order_token: 'k9X2mP8qR4vL7nB1wZ3y',
    status: 'paid',
    amount: 1250,
    currency: 'UAH',
    payment_id: 'wfp_987654',
    paid_at: '2026-12-15T10:34:12Z',
  });
  assert.equal(paid.duplicate, false);
  assert.equal(paid.newlyPaid, true);
  assert.equal(paid.order.status, ORDER_STATUS.PAID);

  await service.transitionStatus('DC-1042', ORDER_STATUS.AWAITING_DOCS);
  await service.transitionStatus('DC-1042', ORDER_STATUS.DOCS_RECEIVED);

  const replayPaid = await service.handleOrderPaid({
    event: 'order.paid',
    event_id: 'evt_paid_2',
    order_id: 'DC-1042',
    order_token: 'k9X2mP8qR4vL7nB1wZ3y',
    status: 'paid',
    payment_id: 'wfp_987654',
  });
  assert.equal(replayPaid.newlyPaid, false);
  assert.equal(replayPaid.order.status, ORDER_STATUS.DOCS_RECEIVED);
});

test('resolveOrderForPaidEntry polls site GET fallback and blocks forged unpaid links', async () => {
  const store = new MemoryOrderStore();
  let fetchCalls = 0;
  let siteResponseStatus = 'awaiting_payment';

  const siteClient = {
    async fetchOrder(token) {
      fetchCalls += 1;
      if (siteResponseStatus === 'paid') {
        return makeCreatedPayload({
          order_token: token,
          status: 'paid',
          payment_id: 'wfp_fallback_1',
          paid_at: '2026-12-15T10:35:00Z',
        });
      }
      return makeCreatedPayload({ order_token: token, status: 'awaiting_payment' });
    },
  };

  const service = new OrderService({
    store,
    siteClient,
    config: { sitePollAttempts: 2, sitePollDelayMs: 1 },
  });

  await service.handleOrderCreated(makeCreatedPayload());

  // Forged link (still unpaid on site)
  const forged = await service.resolveOrderForPaidEntry('k9X2mP8qR4vL7nB1wZ3y');
  assert.equal(forged.allowed, false);
  assert.equal(forged.status, 'unpaid');
  assert.equal(fetchCalls, 2);

  // Race condition resolved on fallback GET
  fetchCalls = 0;
  siteResponseStatus = 'paid';
  const resolved = await service.resolveOrderForPaidEntry('k9X2mP8qR4vL7nB1wZ3y');
  assert.equal(resolved.allowed, true);
  assert.equal(resolved.status, 'ok');
  assert.equal(resolved.fetchedFromSite, true);
  assert.equal(resolved.order.status, ORDER_STATUS.PAID);
});

test('supports multiple active orders per telegram user and switching active_order_id', async () => {
  const store = new MemoryOrderStore();
  const service = new OrderService({ store });

  await service.handleOrderCreated(
    makeCreatedPayload({
      event_id: 'e1',
      order_id: 'DC-1042',
      order_token: 'tok_order_one_123456',
    })
  );
  await service.handleOrderCreated(
    makeCreatedPayload({
      event_id: 'e2',
      order_id: 'DC-1043',
      order_token: 'tok_order_two_123456',
    })
  );

  await service.bindTelegramUser('DC-1042', { id: 777, username: 'olena' });
  await service.bindTelegramUser('DC-1043', { id: 777, username: 'olena' });

  let active = await service.getActiveOrder(777);
  assert.equal(active.orderId, 'DC-1043');

  await service.setActiveOrder(777, 'DC-1042');
  active = await service.getActiveOrder(777);
  assert.equal(active.orderId, 'DC-1042');
});
