import crypto from 'node:crypto';

/**
 * Signs and delivers order lifecycle webhooks from site-v2 to @docu_me_bot
 * using HMAC-SHA256(`${timestamp}.${rawBody}`).
 */
export class BotWebhookClient {
  constructor({ botApiBaseUrl, secret = '', timeoutMs = 8000 } = {}, { fetchImpl = fetch } = {}) {
    this.botApiBaseUrl = String(botApiBaseUrl || '').replace(/\/+$/, '');
    this.secret = String(secret || '').trim();
    this.timeoutMs = Number(timeoutMs || 8000);
    this.fetch = fetchImpl;
  }

  isConfigured() {
    return Boolean(this.botApiBaseUrl && this.secret);
  }

  async sendEvent(routeName, payload) {
    if (!this.isConfigured()) {
      return { ok: false, skipped: true, reason: 'Bot webhook URL or secret not configured' };
    }
    const rawBody = JSON.stringify(payload);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = crypto
      .createHmac('sha256', this.secret)
      .update(`${timestamp}.${rawBody}`)
      .digest('hex');

    const url = `${this.botApiBaseUrl}/api/v1/webhooks/${routeName}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const res = await this.fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Webhook-Timestamp': timestamp,
          'X-Webhook-Signature': signature,
        },
        body: rawBody,
        signal: controller.signal,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        return { ok: false, status: res.status, error: data.error || `HTTP ${res.status}` };
      }
      return { ok: true, status: res.status, data };
    } catch (err) {
      return { ok: false, error: err?.message || 'Webhook delivery failed' };
    } finally {
      clearTimeout(timer);
    }
  }
}
