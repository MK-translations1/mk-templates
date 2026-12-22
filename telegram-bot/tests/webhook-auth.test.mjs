import test from 'node:test';
import assert from 'node:assert/strict';
import { signWebhookPayload, verifySiteWebhook } from '../src/integrations/webhook-auth.mjs';

test('verifySiteWebhook accepts valid HMAC-SHA256 signature within time window', () => {
  const secret = 'super_secret_key_123';
  const rawBody = JSON.stringify({ event: 'order.created', order_id: 'DC-1001' });
  const now = 1_765_000_000;
  const sig = signWebhookPayload(secret, now, rawBody);

  const result = verifySiteWebhook(
    {
      'x-webhook-timestamp': String(now - 30),
      'x-webhook-signature': signWebhookPayload(secret, now - 30, rawBody),
    },
    rawBody,
    { secret, allowBearer: false, maxSkewSeconds: 300, nowSeconds: now }
  );

  assert.equal(result.ok, true);
  assert.equal(result.method, 'hmac');
  assert.equal(sig.length, 64);
});

test('verifySiteWebhook rejects forged HMAC signature', () => {
  const secret = 'super_secret_key_123';
  const rawBody = JSON.stringify({ event: 'order.paid', order_id: 'DC-1001' });
  const now = 1_765_000_000;

  const result = verifySiteWebhook(
    {
      'x-webhook-timestamp': String(now),
      'x-webhook-signature': '0'.repeat(64),
    },
    rawBody,
    { secret, allowBearer: false, maxSkewSeconds: 300, nowSeconds: now }
  );

  assert.equal(result.ok, false);
});

test('verifySiteWebhook rejects expired timestamp (replay protection)', () => {
  const secret = 'super_secret_key_123';
  const rawBody = '{"event":"order.paid"}';
  const now = 1_765_000_000;
  const oldTs = now - 600;
  const sig = signWebhookPayload(secret, oldTs, rawBody);

  const result = verifySiteWebhook(
    {
      'x-webhook-timestamp': String(oldTs),
      'x-webhook-signature': sig,
    },
    rawBody,
    { secret, allowBearer: true, maxSkewSeconds: 300, nowSeconds: now }
  );

  assert.equal(result.ok, false);
  assert.match(result.reason, /timestamp/i);
});

test('verifySiteWebhook handles Bearer fallback strictly according to allowBearer flag', () => {
  const secret = 'super_secret_key_123';
  const rawBody = '{"event":"order.created"}';

  const allowed = verifySiteWebhook(
    { authorization: `Bearer ${secret}` },
    rawBody,
    { secret, allowBearer: true }
  );
  assert.equal(allowed.ok, true);
  assert.equal(allowed.method, 'bearer');

  const denied = verifySiteWebhook(
    { authorization: `Bearer ${secret}` },
    rawBody,
    { secret, allowBearer: false }
  );
  assert.equal(denied.ok, false);
});
