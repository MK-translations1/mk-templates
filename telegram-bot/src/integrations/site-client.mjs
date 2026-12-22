/**
 * HTTP client for querying Do-cu.me v2 site fallback order API
 * (`GET {apiBaseUrl}/orders/{orderToken}`).
 */
export class SiteClient {
  constructor(config = {}, { fetchImpl = fetch } = {}) {
    this.apiBaseUrl = String(config.siteApiBaseUrl || 'https://do-cu.me/api/v1').replace(/\/+$/, '');
    this.apiKey = config.siteApiKey || '';
    this.timeoutMs = Number(config.timeoutMs || 5000);
    this.fetch = fetchImpl;
  }

  isConfigured() {
    return Boolean(this.apiBaseUrl && this.apiKey);
  }

  async fetchOrder(orderToken) {
    if (!this.apiBaseUrl || !orderToken) return null;
    const url = `${this.apiBaseUrl}/orders/${encodeURIComponent(orderToken)}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const headers = { Accept: 'application/json' };
      if (this.apiKey) {
        headers.Authorization = `Bearer ${this.apiKey}`;
      }
      const res = await this.fetch(url, { method: 'GET', headers, signal: controller.signal });
      if (res.status === 404) return null;
      if (!res.ok) {
        throw new Error(`Site API returned HTTP ${res.status}`);
      }
      return await res.json();
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
}
