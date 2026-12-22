import crypto from 'node:crypto';

function normalizeHeaders(headers = {}) {
  const out = {};
  for (const [k, v] of Object.entries(headers)) {
    out[String(k).toLowerCase()] = Array.isArray(v) ? v[0] : v;
  }
  return out;
}

function timingSafeStringEqual(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length === 0 || bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Computes HMAC-SHA256 signature for `${timestampSeconds}.${rawBody}`.
 */
export function signWebhookPayload(secret, timestampSeconds, rawBody) {
  return crypto
    .createHmac('sha256', String(secret || ''))
    .update(`${timestampSeconds}.${rawBody}`)
    .digest('hex');
}

/**
 * Verifies incoming site webhook via HMAC-SHA256 (preferred) or Bearer token (optional fallback).
 */
export function verifySiteWebhook(headers, rawBody, options = {}) {
  const {
    secret,
    allowBearer = true,
    maxSkewSeconds = 300,
    nowSeconds = Math.floor(Date.now() / 1000),
  } = options;

  if (!secret) {
    return { ok: false, reason: 'Webhook secret is not configured' };
  }

  const h = normalizeHeaders(headers);
  const sigHeader = h['x-webhook-signature'];
  const tsHeader = h['x-webhook-timestamp'];

  if (sigHeader) {
    const ts = Number.parseInt(String(tsHeader || ''), 10);
    if (!Number.isFinite(ts)) {
      return { ok: false, reason: 'Missing or invalid X-Webhook-Timestamp' };
    }
    if (Math.abs(nowSeconds - ts) > maxSkewSeconds) {
      return { ok: false, reason: 'Webhook timestamp outside allowed skew window' };
    }

    const cleanedSig = String(sigHeader).trim().replace(/^sha256=/i, '').toLowerCase();
    const expected = signWebhookPayload(secret, ts, rawBody);
    if (!timingSafeStringEqual(cleanedSig, expected)) {
      return { ok: false, reason: 'Invalid HMAC signature' };
    }
    return { ok: true, method: 'hmac' };
  }

  const authHeader = String(h.authorization || '');
  if (allowBearer && authHeader.toLowerCase().startsWith('bearer ')) {
    const token = authHeader.slice(7).trim();
    if (timingSafeStringEqual(token, secret)) {
      return { ok: true, method: 'bearer' };
    }
    return { ok: false, reason: 'Invalid Bearer token' };
  }

  return { ok: false, reason: 'Missing authentication headers' };
}
