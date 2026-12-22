#!/usr/bin/env bash
set -euo pipefail

BOT_URL="${BOT_URL:-https://docu.mk-group.duckdns.org}"
SECRET="${SITE_WEBHOOK_SECRET:-}"
SEND_MODE="${1:-}"

echo "=== 1. Checking Bot Health ==="
curl -fsS "${BOT_URL}/api/health/ready"
echo ""

if [ -z "${SECRET}" ]; then
  echo "INFO: SITE_WEBHOOK_SECRET is not set in environment."
  echo "Usage for dry-run signature preview:"
  echo "  SITE_WEBHOOK_SECRET='your_secret' ./03_test_webhook.sh"
  echo "Usage to actually send test order-created + order-paid webhooks:"
  echo "  SITE_WEBHOOK_SECRET='your_secret' ./03_test_webhook.sh --send"
  exit 0
fi

TS="$(date +%s)"
TOKEN="test_tok_$(date +%s)_abc"
ORDER_ID="DC-TEST-$(date +%H%M)"

BODY_CREATED="$(cat <<JSON
{"event":"order.created","event_id":"evt_${TS}_1","order_id":"${ORDER_ID}","order_token":"${TOKEN}","status":"awaiting_payment","customer":{"email":"test.admin@example.com","consent_accepted":true,"consent_at":"2026-12-16T10:00:00Z"},"amount":1300,"currency":"UAH","order_url":"https://do-cu.me/order/${TOKEN}","payment_url":"https://do-cu.me/pay/${TOKEN}","zoho_record_id":null,"items":[{"title":"Паспорт (книжечка)","document_type":"passport","source_lang":"UK","target_lang":"Англійська","notarization":true,"bureau_stamp":false,"qty":1,"price":1300}]}
JSON
)"

SIG_CREATED="$(printf '%s.%s' "${TS}" "${BODY_CREATED}" | openssl dgst -sha256 -hmac "${SECRET}" | awk '{print $NF}')"

echo "=== 2. Computed HMAC-SHA256 for order-created ==="
echo "X-Webhook-Timestamp: ${TS}"
echo "X-Webhook-Signature: ${SIG_CREATED}"

if [ "${SEND_MODE}" != "--send" ]; then
  echo "Dry-run mode (pass --send to POST to ${BOT_URL})."
  exit 0
fi

echo "=== 3. Sending order-created ==="
curl -fsS -X POST "${BOT_URL}/api/v1/webhooks/order-created" \
  -H "Content-Type: application/json" \
  -H "X-Webhook-Timestamp: ${TS}" \
  -H "X-Webhook-Signature: ${SIG_CREATED}" \
  -d "${BODY_CREATED}"
echo ""
