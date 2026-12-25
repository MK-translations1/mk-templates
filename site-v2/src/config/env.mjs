import path from 'node:path';
import { loadLegalMeta } from './legal-meta.mjs';

function toInt(val, fallback) {
  const num = Number.parseInt(String(val ?? ''), 10);
  return Number.isFinite(num) ? num : fallback;
}

function toBool(val, fallback) {
  if (val === undefined || val === null || val === '') return fallback;
  return String(val).trim().toLowerCase() === 'true';
}

/**
 * Loads HTTP server, storage, and bot integration settings for Do-cu.me v2 site.
 */
export function loadConfig(env = process.env) {
  const siteBaseUrl = String(env.SITE_BASE_URL || 'https://docu-v2.mk-group.duckdns.org').replace(/\/+$/, '');
  return {
    port: toInt(env.PORT, 3000),
    publicDir: env.PUBLIC_DIR ? path.resolve(env.PUBLIC_DIR) : path.resolve(process.cwd(), 'public'),
    dataDir: env.DATA_DIR ? path.resolve(env.DATA_DIR) : path.resolve(process.cwd(), 'data'),
    siteBaseUrl,
    botApiBaseUrl: String(env.BOT_API_BASE_URL || 'https://docu.mk-group.duckdns.org').replace(/\/+$/, ''),
    botUsername: String(env.BOT_USERNAME || 'docu_me_bot').trim().replace(/^@/, ''),
    siteWebhookSecret: String(env.SITE_WEBHOOK_SECRET || '').trim(),
    siteApiKey: String(env.SITE_API_KEY || '').trim(),
    enableTestPayment: toBool(env.ENABLE_TEST_PAYMENT, true),
    supportEmail: String(env.SUPPORT_EMAIL || 'support@do-cu.me').trim(),
    wayforpay: {
      merchantAccount: String(env.WAYFORPAY_MERCHANT_ACCOUNT || '').trim(),
      secretKey: String(env.WAYFORPAY_SECRET_KEY || '').trim(),
      domain: String(env.WAYFORPAY_DOMAIN || 'do-cu.me').trim(),
      enabled: Boolean(String(env.WAYFORPAY_MERCHANT_ACCOUNT || '').trim() && String(env.WAYFORPAY_SECRET_KEY || '').trim()),
    },
    legalMeta: loadLegalMeta(env),
  };
}
