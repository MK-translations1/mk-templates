import crypto from 'node:crypto';

function escHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function timingSafeHexEqual(a, b) {
  const bufA = Buffer.from(String(a || '').trim().toLowerCase(), 'utf8');
  const bufB = Buffer.from(String(b || '').trim().toLowerCase(), 'utf8');
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Formats a numeric amount consistently with 2 decimal places (`950.00`).
 */
export function formatAmount(value) {
  return Number(value || 0).toFixed(2);
}

/**
 * Computes WayForPay Purchase HMAC_MD5 signature per https://wiki.wayforpay.com/view/852102.
 */
export function signPurchase(secretKey, params) {
  const parts = [
    params.merchantAccount,
    params.merchantDomainName,
    params.orderReference,
    params.orderDate,
    params.amount,
    params.currency,
    ...(params.productName || []),
    ...(params.productCount || []),
    ...(params.productPrice || []),
  ];
  return crypto
    .createHmac('md5', String(secretKey || ''))
    .update(parts.join(';'), 'utf8')
    .digest('hex');
}

/**
 * Verifies WayForPay serviceUrl callback signature using HMAC_MD5 and constant-time compare.
 */
export function verifyCallbackSignature(secretKey, payload = {}) {
  if (!secretKey || !payload.merchantSignature) return false;
  const parts = [
    payload.merchantAccount ?? '',
    payload.orderReference ?? '',
    payload.amount ?? '',
    payload.currency ?? '',
    payload.authCode ?? '',
    payload.cardPan ?? '',
    payload.transactionStatus ?? '',
    payload.reasonCode ?? '',
  ];
  const expected = crypto
    .createHmac('md5', String(secretKey))
    .update(parts.join(';'), 'utf8')
    .digest('hex');
  return timingSafeHexEqual(payload.merchantSignature, expected);
}

/**
 * Builds the mandatory signed acknowledgment JSON returned to WayForPay serviceUrl.
 */
export function buildCallbackAck(secretKey, orderReference, timeSec = Math.floor(Date.now() / 1000)) {
  const time = Number(timeSec);
  const status = 'accept';
  const signature = crypto
    .createHmac('md5', String(secretKey || ''))
    .update([orderReference, status, time].join(';'), 'utf8')
    .digest('hex');
  return { orderReference, status, time, signature };
}

/**
 * Extracts internal orderId from a unique WayForPay orderReference (`TG-7541__1798032717` -> `TG-7541`).
 */
export function extractOrderIdFromReference(orderReference) {
  return String(orderReference || '').split('__')[0].trim();
}

/**
 * Parses WayForPay callback body (supports raw JSON and form-encoded JSON-as-key quirk).
 */
export function parseWayForPayBody(rawBody, contentType = '') {
  const text = String(rawBody || '').trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    if (String(contentType || '').toLowerCase().includes('application/x-www-form-urlencoded') || text.includes('=')) {
      const params = new URLSearchParams(text);
      for (const [key] of params.entries()) {
        if (key.trim().startsWith('{')) {
          try {
            return JSON.parse(key);
          } catch {
            // continue
          }
        }
      }
      const obj = {};
      for (const [k, v] of params.entries()) {
        obj[k] = v;
      }
      return obj;
    }
    throw Object.assign(new Error('Invalid WayForPay callback body'), { statusCode: 400 });
  }
}

/**
 * Renders a minimal auto-submitting HTML POST form for WayForPay Purchase checkout.
 */
export function renderWayForPayCheckoutPage(
  order,
  {
    merchantAccount,
    secretKey,
    domain = 'do-cu.me',
    serviceUrl,
    returnUrl,
    nowSeconds = Math.floor(Date.now() / 1000),
  }
) {
  const orderDate = Number(nowSeconds);
  const orderReference = `${order.orderId}__${orderDate}`;
  const currency = order.currency || 'UAH';
  const amount = formatAmount(order.amount);

  const rawItems = Array.isArray(order.items) && order.items.length > 0 ? order.items : [];
  let productName = [];
  let productCount = [];
  let productPrice = [];

  if (rawItems.length > 0) {
    let itemsSumCents = 0;
    for (const item of rawItems) {
      const qty = Math.max(1, Number(item.qty || 1));
      const unitPrice = Number(item.price || 0);
      const flags = [];
      if (item.notarization) flags.push('НЗ');
      if (item.bureau_stamp) flags.push('ПБ');
      const label = [item.title || 'Переклад', item.target_lang].filter(Boolean).join(' · ') +
        (flags.length ? ` + ${flags.join(' + ')}` : '');
      productName.push(label);
      productCount.push(qty);
      productPrice.push(formatAmount(unitPrice));
      itemsSumCents += Math.round(unitPrice * 100) * qty;
    }
    if (itemsSumCents !== Math.round(Number(order.amount || 0) * 100)) {
      productName = [`Переклад документів #${order.orderId}`];
      productCount = [1];
      productPrice = [amount];
    }
  } else {
    productName = [`Переклад документів #${order.orderId}`];
    productCount = [1];
    productPrice = [amount];
  }

  const signature = signPurchase(secretKey, {
    merchantAccount,
    merchantDomainName: domain,
    orderReference,
    orderDate,
    amount,
    currency,
    productName,
    productCount,
    productPrice,
  });

  const fields = [
    ['merchantAccount', merchantAccount],
    ['merchantDomainName', domain],
    ['merchantTransactionType', 'SALE'],
    ['merchantTransactionSecureType', 'AUTO'],
    ['orderReference', orderReference],
    ['orderDate', String(orderDate)],
    ['amount', amount],
    ['currency', currency],
    ['language', 'UA'],
    ['serviceUrl', serviceUrl],
    ['returnUrl', returnUrl],
    ...(order.customer?.email ? [['clientEmail', order.customer.email]] : []),
    ['merchantSignature', signature],
  ];

  const hiddenInputs = [
    ...fields.map(([k, v]) => `<input type="hidden" name="${escHtml(k)}" value="${escHtml(v)}">`),
    ...productName.map((v) => `<input type="hidden" name="productName[]" value="${escHtml(v)}">`),
    ...productCount.map((v) => `<input type="hidden" name="productCount[]" value="${escHtml(v)}">`),
    ...productPrice.map((v) => `<input type="hidden" name="productPrice[]" value="${escHtml(v)}">`),
  ].join('');

  return `<!doctype html>
<html lang="uk">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Перехід до оплати #${escHtml(order.orderId)} · DOCU.ME</title>
<style>
  body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f6f7fc;color:#111827;font:16px/1.5 -apple-system,BlinkMacSystemFont,"Helvetica Neue",Arial,sans-serif;padding:24px}
  .box{max-width:420px;width:100%;background:#fff;border:1px solid #e4e6eb;border-radius:18px;padding:28px;text-align:center;box-shadow:0 12px 36px rgba(17,24,39,.06)}
  h1{font-size:21px;margin:0 0 8px}
  p{color:#545c6d;margin:0 0 18px;font-size:15px}
  button{background:#2445d6;color:#fff;border:0;border-radius:12px;padding:13px 22px;font:600 15px inherit;cursor:pointer;width:100%}
</style>
</head>
<body>
  <div class="box">
    <h1>Переходимо до оплати WayForPay…</h1>
    <p>Замовлення #${escHtml(order.orderId)} · ${escHtml(amount)} ${escHtml(currency)}</p>
    <form id="wfp" method="post" accept-charset="utf-8" action="https://secure.wayforpay.com/pay">${hiddenInputs}<button type="submit">Перейти до оплати</button></form>
  </div>
  <script>document.getElementById('wfp').submit();</script>
</body>
</html>`;
}
