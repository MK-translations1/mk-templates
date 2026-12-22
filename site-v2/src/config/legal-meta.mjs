export const DEFAULT_LEGAL_META = Object.freeze({
  sellerName: '[НАЗВА ПРОДАВЦЯ]',
  effectiveDate: '[ДАТА]',
  email: '[EMAIL]',
  phone: '[ТЕЛЕФОН]',
  docsRetention: '[СТРОК]',
  accountingRetentionNote: '[УТОЧНИТИ]',
  privacyResponseDays: '[N]',
  turnaroundDays: '[ТЕРМІН]',
  correctionDays: '[N]',
  botUsername: 'docu_me_bot',
});

function nonEmpty(value) {
  if (value === undefined || value === null) return undefined;
  const trimmed = String(value).trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Loads single-source-of-truth legal document metadata from env variables
 * and optional overrides, keeping approved lawyer placeholders intact until filled.
 */
export function loadLegalMeta(env = process.env, overrides = {}) {
  const fromEnv = {
    sellerName: nonEmpty(env.LEGAL_SELLER_NAME),
    effectiveDate: nonEmpty(env.LEGAL_EFFECTIVE_DATE),
    email: nonEmpty(env.LEGAL_EMAIL),
    phone: nonEmpty(env.LEGAL_PHONE),
    docsRetention: nonEmpty(env.LEGAL_DOCS_RETENTION),
    accountingRetentionNote: nonEmpty(env.LEGAL_ACCOUNTING_RETENTION),
    privacyResponseDays: nonEmpty(env.LEGAL_PRIVACY_RESPONSE_DAYS),
    turnaroundDays: nonEmpty(env.LEGAL_TURNAROUND_DAYS),
    correctionDays: nonEmpty(env.LEGAL_CORRECTION_DAYS),
    botUsername: nonEmpty(env.BOT_USERNAME)?.replace(/^@/, ''),
  };

  const result = { ...DEFAULT_LEGAL_META };
  for (const [key, val] of Object.entries(fromEnv)) {
    if (val !== undefined) result[key] = val;
  }
  for (const [key, val] of Object.entries(overrides || {})) {
    const cleaned = nonEmpty(val);
    if (cleaned !== undefined) {
      result[key] = key === 'botUsername' ? cleaned.replace(/^@/, '') : cleaned;
    }
  }
  return result;
}
