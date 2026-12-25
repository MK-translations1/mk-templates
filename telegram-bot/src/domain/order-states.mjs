/**
 * Order lifecycle statuses and transition guards for Do-cu.me v2.
 */
export const ORDER_STATUS = Object.freeze({
  AWAITING_PAYMENT: 'AWAITING_PAYMENT',
  MANAGER_CONSULT: 'MANAGER_CONSULT',
  PAID: 'PAID',
  AWAITING_DOCS: 'AWAITING_DOCS',
  DOCS_RECEIVED: 'DOCS_RECEIVED',
  IN_PROGRESS: 'IN_PROGRESS',
  COMPLETED: 'COMPLETED',
  CANCELLED: 'CANCELLED',
  REFUNDED: 'REFUNDED',
});

const PAID_AND_BEYOND = new Set([
  ORDER_STATUS.PAID,
  ORDER_STATUS.AWAITING_DOCS,
  ORDER_STATUS.DOCS_RECEIVED,
  ORDER_STATUS.IN_PROGRESS,
  ORDER_STATUS.COMPLETED,
]);

const ALLOWED_TRANSITIONS = Object.freeze({
  [ORDER_STATUS.AWAITING_PAYMENT]: new Set([
    ORDER_STATUS.MANAGER_CONSULT,
    ORDER_STATUS.PAID,
    ORDER_STATUS.CANCELLED,
  ]),
  [ORDER_STATUS.MANAGER_CONSULT]: new Set([
    ORDER_STATUS.PAID,
    ORDER_STATUS.CANCELLED,
  ]),
  [ORDER_STATUS.PAID]: new Set([
    ORDER_STATUS.AWAITING_DOCS,
    ORDER_STATUS.DOCS_RECEIVED,
    ORDER_STATUS.IN_PROGRESS,
    ORDER_STATUS.COMPLETED,
    ORDER_STATUS.CANCELLED,
    ORDER_STATUS.REFUNDED,
  ]),
  [ORDER_STATUS.AWAITING_DOCS]: new Set([
    ORDER_STATUS.DOCS_RECEIVED,
    ORDER_STATUS.IN_PROGRESS,
    ORDER_STATUS.COMPLETED,
    ORDER_STATUS.CANCELLED,
    ORDER_STATUS.REFUNDED,
  ]),
  [ORDER_STATUS.DOCS_RECEIVED]: new Set([
    ORDER_STATUS.IN_PROGRESS,
    ORDER_STATUS.AWAITING_DOCS,
    ORDER_STATUS.COMPLETED,
    ORDER_STATUS.CANCELLED,
    ORDER_STATUS.REFUNDED,
  ]),
  [ORDER_STATUS.IN_PROGRESS]: new Set([
    ORDER_STATUS.COMPLETED,
    ORDER_STATUS.AWAITING_DOCS,
    ORDER_STATUS.CANCELLED,
    ORDER_STATUS.REFUNDED,
  ]),
  [ORDER_STATUS.COMPLETED]: new Set([
    ORDER_STATUS.REFUNDED,
  ]),
  [ORDER_STATUS.CANCELLED]: new Set([]),
  [ORDER_STATUS.REFUNDED]: new Set([]),
});

export function isPaidOrBeyond(status) {
  return PAID_AND_BEYOND.has(status);
}

export function canTransition(fromStatus, toStatus) {
  if (fromStatus === toStatus) return true;
  const allowed = ALLOWED_TRANSITIONS[fromStatus];
  return allowed ? allowed.has(toStatus) : false;
}

/**
 * Returns true when any cart item requires physical paper original delivery,
 * controlled by feature flags (NZ enabled by default, PB can be toggled via config).
 */
export function hasPhysicalCertification(order, options = {}) {
  if (!order || !Array.isArray(order.items)) return false;
  const includeNz = options.includeNotarization ?? true;
  const includePb = options.includeBureauStamp ?? false;
  return order.items.some(
    (item) => (includeNz && Boolean(item?.notarization)) || (includePb && Boolean(item?.bureau_stamp))
  );
}

export const requiresPhysicalDelivery = hasPhysicalCertification;

/**
 * Returns human-readable Ukrainian certification labels requiring physical delivery (e.g. ['НЗ'] or ['НЗ', 'ПБ']).
 */
export function getDeliveryCertificationLabels(order, options = {}) {
  if (!order || !Array.isArray(order.items)) return [];
  const includeNz = options.includeNotarization ?? true;
  const includePb = options.includeBureauStamp ?? false;
  const labels = [];
  if (includeNz && order.items.some((item) => Boolean(item?.notarization))) {
    labels.push('НЗ');
  }
  if (includePb && order.items.some((item) => Boolean(item?.bureau_stamp))) {
    labels.push('ПБ');
  }
  return labels;
}
