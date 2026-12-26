import fs from 'node:fs';
import path from 'node:path';

/**
 * Minimal .env file parser (no external dependencies).
 * Existing process.env variables take precedence over .env file values.
 */
export function parseEnvContent(content) {
  const result = {};
  for (const rawLine of String(content || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim();
    let value = line.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    result[key] = value;
  }
  return result;
}

function toBool(val, fallback) {
  if (val === undefined || val === null || val === '') return fallback;
  return String(val).trim().toLowerCase() === 'true';
}

function toInt(val, fallback) {
  const num = Number.parseInt(String(val ?? ''), 10);
  return Number.isFinite(num) ? num : fallback;
}

/**
 * Load application configuration from .env (if present) and process.env.
 */
export function loadConfig(envFilePath = path.resolve(process.cwd(), '.env')) {
  let fileEnv = {};
  if (envFilePath && fs.existsSync(envFilePath)) {
    fileEnv = parseEnvContent(fs.readFileSync(envFilePath, 'utf8'));
  }
  const merged = { ...fileEnv, ...process.env };

  return {
    port: toInt(merged.PORT, 3000),
    nodeEnv: merged.NODE_ENV || 'development',
    dataDir: merged.DATA_DIR || './data',

    telegramBotToken: (merged.TELEGRAM_BOT_TOKEN || '').trim(),
    telegramBotUsername: (merged.TELEGRAM_BOT_USERNAME || '').trim().replace(/^@/, ''),
    telegramMode: (merged.TELEGRAM_MODE || 'polling').trim().toLowerCase(),
    telegramWebhookUrl: (merged.TELEGRAM_WEBHOOK_URL || '').trim(),
    telegramWebhookSecret: (merged.TELEGRAM_WEBHOOK_SECRET || '').trim(),
    managerGroupId: merged.TELEGRAM_MANAGER_GROUP_ID ? toInt(merged.TELEGRAM_MANAGER_GROUP_ID, 0) : 0,

    siteBaseUrl: (merged.SITE_BASE_URL || 'https://do-cu.me').replace(/\/+$/, ''),
    siteApiBaseUrl: (merged.SITE_API_BASE_URL || 'https://do-cu.me/api/v1').replace(/\/+$/, ''),
    siteApiKey: (merged.SITE_API_KEY || '').trim(),
    siteWebhookSecret: (merged.SITE_WEBHOOK_SECRET || '').trim(),
    siteWebhookAllowBearer: toBool(merged.SITE_WEBHOOK_ALLOW_BEARER, true),
    siteWebhookMaxSkewSeconds: toInt(merged.SITE_WEBHOOK_MAX_SKEW_SECONDS, 300),
    sitePollAttempts: toInt(merged.SITE_POLL_ATTEMPTS, 3),
    sitePollDelayMs: toInt(merged.SITE_POLL_DELAY_MS, 1500),

    zoho: {
      enabled: toBool(merged.ZOHO_ENABLED, false),
      env: (merged.ZOHO_ENV || 'production').trim().toLowerCase(),
      region: (merged.ZOHO_REGION || 'eu').trim().toLowerCase(),
      clientId: (merged.ZOHO_CLIENT_ID || '').trim(),
      clientSecret: (merged.ZOHO_CLIENT_SECRET || '').trim(),
      refreshToken: (merged.ZOHO_REFRESH_TOKEN || '').trim(),
      module: (merged.ZOHO_MODULE || 'Deals').trim(),
      pipeline: (merged.ZOHO_PIPELINE || 'Воронка продажів').trim(),
      orderIdField: (merged.ZOHO_ORDER_ID_FIELD || '').trim(),
      stages: {
        AWAITING_PAYMENT: merged.ZOHO_STAGE_AWAITING || 'Новий лід',
        MANAGER_CONSULT: merged.ZOHO_STAGE_AWAITING || 'Новий лід',
        PAID: merged.ZOHO_STAGE_PAID || 'Лід в роботі',
        AWAITING_DOCS: merged.ZOHO_STAGE_PAID || 'Лід в роботі',
        DOCS_RECEIVED: merged.ZOHO_STAGE_DOCS || 'Лід в роботі',
        IN_PROGRESS: merged.ZOHO_STAGE_IN_PROGRESS || 'Замовлення в роботі',
        COMPLETED: merged.ZOHO_STAGE_COMPLETED || 'Успішна угода',
        CANCELLED: merged.ZOHO_STAGE_CANCELLED || 'Програна угода',
        REFUNDED: merged.ZOHO_STAGE_CANCELLED || 'Програна угода',
      },
      sandboxRefreshToken: (merged.ZOHO_SANDBOX_REFRESH_TOKEN || '').trim(),
      sandboxApiDomain: (merged.ZOHO_SANDBOX_API_DOMAIN || 'https://crmsandbox.zoho.eu').trim().replace(/\/+$/, ''),
    },
    zohoUrlTemplate: (
      merged.ZOHO_URL_TEMPLATE ||
      ((merged.ZOHO_ENV || 'production').trim().toLowerCase() === 'sandbox'
        ? 'https://crmsandbox.zoho.eu/crm/tab/Potentials/{id}'
        : 'https://crm.zoho.eu/crm/tab/Potentials/{id}')
    ).trim(),

    supportEmail: (merged.SUPPORT_EMAIL || 'support@do-cu.me').trim(),
    stalePaidMinutes: toInt(merged.STALE_PAID_MINUTES, 30),
    staleCheckIntervalMs: toInt(merged.STALE_CHECK_INTERVAL_MS, 60000),
    maxTelegramFileBytes: toInt(merged.MAX_TELEGRAM_FILE_BYTES, 20 * 1024 * 1024),

    // Feature flags for physical paper delivery address collection (NZ enabled, PB disabled by default)
    deliveryRequireForNz: toBool(merged.DELIVERY_REQUIRE_FOR_NZ, true),
    deliveryRequireForPb: toBool(merged.DELIVERY_REQUIRE_FOR_PB, false),

    // Modular service catalog & in-bot test payment simulation toggle
    catalogPath: (merged.CATALOG_PATH || '').trim(),
    enableTestPaymentButton: toBool(merged.ENABLE_TEST_PAYMENT_BUTTON, (merged.NODE_ENV || 'development') !== 'production'),

    // Telegram Mini App (WebApp) document upload window
    webappBaseUrl: (merged.WEBAPP_BASE_URL || '').trim().replace(/\/+$/, ''),
    webappInitDataMaxAgeSeconds: toInt(merged.WEBAPP_INIT_DATA_MAX_AGE_SECONDS, 86400),
    maxWebappFileBytes: toInt(merged.MAX_WEBAPP_FILE_BYTES, 50 * 1024 * 1024),

    // WayForPay Purchase checkout for in-bot orders (TG-XXXX)
    wayforpay: {
      merchantAccount: (merged.WAYFORPAY_MERCHANT_ACCOUNT || '').trim(),
      secretKey: (merged.WAYFORPAY_SECRET_KEY || '').trim(),
      domain: (merged.WAYFORPAY_DOMAIN || 'do-cu.me').trim(),
      enabled: Boolean((merged.WAYFORPAY_MERCHANT_ACCOUNT || '').trim() && (merged.WAYFORPAY_SECRET_KEY || '').trim()),
    },

    // Bidirectional bridge with Atlas LocalChats CRM
    atlasIngestUrl: (merged.ATLAS_INGEST_URL || '').trim().replace(/\/+$/, ''),
    atlasIngestSecret: (merged.ATLAS_INGEST_SECRET || '').trim(),
    atlasBridgeSecret: (merged.ATLAS_BRIDGE_SECRET || '').trim(),
    atlasInstance: (merged.ATLAS_INSTANCE || 'docu_me_bot').trim(),
  };
}

/**
 * Validate critical settings and return { valid, warnings, errors }.
 */
export function validateConfig(config) {
  const warnings = [];
  const errors = [];

  if (!config.telegramBotToken) warnings.push('TELEGRAM_BOT_TOKEN не задан (работает только HTTP/dry-run контур)');
  if (!config.managerGroupId) warnings.push('TELEGRAM_MANAGER_GROUP_ID не задан (топики менеджеров отключены)');
  if (!config.siteWebhookSecret) warnings.push('SITE_WEBHOOK_SECRET не задан (вебхуки сайта будут отклоняться)');
  if (!config.zoho.enabled) warnings.push('ZOHO_ENABLED=false (интеграция Zoho CRM работает в dry-run режиме)');

  if (config.nodeEnv === 'production') {
    if (!config.siteWebhookSecret) errors.push('SITE_WEBHOOK_SECRET обязателен в production');
    if (config.telegramMode === 'webhook' && !config.telegramWebhookSecret) {
      errors.push('TELEGRAM_WEBHOOK_SECRET обязателен в режиме webhook');
    }
    const activeRefresh =
      config.zoho.env === 'sandbox'
        ? config.zoho.sandboxRefreshToken || config.zoho.refreshToken
        : config.zoho.refreshToken;
    if (config.zoho.enabled && (!config.zoho.clientId || !config.zoho.clientSecret || !activeRefresh)) {
      errors.push('Учётные данные ZOHO_CLIENT_ID / ZOHO_CLIENT_SECRET / refresh token обязательны при ZOHO_ENABLED=true');
    }
  }

  return { valid: errors.length === 0, warnings, errors };
}
