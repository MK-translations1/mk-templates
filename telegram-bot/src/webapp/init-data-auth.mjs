import crypto from 'node:crypto';

function buildDataCheckString(params) {
  const entries = [];
  for (const [k, v] of params.entries()) {
    if (k === 'hash') continue;
    entries.push([k, v]);
  }
  entries.sort((a, b) => a[0].localeCompare(b[0]));
  return entries.map(([k, v]) => `${k}=${v}`).join('\n');
}

function deriveSecretKey(botToken) {
  return crypto.createHmac('sha256', 'WebAppData').update(String(botToken || '')).digest();
}

/**
 * Signs Telegram WebApp initData (primarily for automated tests).
 */
export function signTelegramInitData(fields, botToken) {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(fields || {})) {
    if (v === undefined || v === null) continue;
    params.set(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
  }
  const dataCheckString = buildDataCheckString(params);
  const secretKey = deriveSecretKey(botToken);
  const hash = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');
  params.set('hash', hash);
  return params.toString();
}

/**
 * Verifies Telegram.WebApp.initData per official Telegram Mini Apps spec.
 */
export function verifyTelegramInitData(initDataRaw, botToken, options = {}) {
  if (!initDataRaw || !botToken) {
    return { ok: false, reason: 'Відсутній підпис Telegram WebApp або токен бота' };
  }

  const params = new URLSearchParams(String(initDataRaw));
  const hash = params.get('hash');
  if (!hash) {
    return { ok: false, reason: 'У initData відсутній параметр hash' };
  }

  const dataCheckString = buildDataCheckString(params);
  const secretKey = deriveSecretKey(botToken);
  const expectedHex = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');

  const actualBuf = Buffer.from(hash, 'utf8');
  const expectedBuf = Buffer.from(expectedHex, 'utf8');
  if (actualBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(actualBuf, expectedBuf)) {
    return { ok: false, reason: 'Невірний підпис Telegram initData' };
  }

  const authDate = Number.parseInt(params.get('auth_date') || '0', 10);
  const maxAge = Number(options.maxAgeSeconds ?? 86400);
  const nowSec = Number(options.nowSec ?? Math.floor(Date.now() / 1000));
  if (!authDate || (maxAge > 0 && nowSec - authDate > maxAge)) {
    return { ok: false, reason: 'Сесія Telegram WebApp застаріла, відкрийте вікно повторно' };
  }

  let user = null;
  const userRaw = params.get('user');
  if (userRaw) {
    try {
      user = JSON.parse(userRaw);
    } catch {
      return { ok: false, reason: 'Некоректний JSON користувача в initData' };
    }
  }

  return { ok: true, user, authDate };
}
