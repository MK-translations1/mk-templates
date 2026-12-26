import {
  buildContactPayload,
  buildDealPayload,
  extractClientIdentity,
  validateZohoPayloads,
} from './zoho-mapper.mjs';

function cleanRealZohoId(id) {
  if (!id) return null;
  const s = String(id).trim();
  return s && !s.startsWith('dryrun_') ? s : null;
}

function escapeCriteriaValue(value) {
  return String(value || '').replace(/([\\(),])/g, '\\$1');
}

const REGION_URLS = {
  eu: { accounts: 'https://accounts.zoho.eu', api: 'https://www.zohoapis.eu' },
  com: { accounts: 'https://accounts.zoho.com', api: 'https://www.zohoapis.com' },
};

/**
 * Zoho CRM v6 client with OAuth2 token caching, Contacts + Deals upsert,
 * schema validation before send, attachment uploads, and dry-run mode (ZOHO_ENABLED=false).
 */
export class ZohoCrmClient {
  constructor(config = {}, { fetchImpl = fetch } = {}) {
    this.enabled = Boolean(config.enabled);
    this.env = (config.env || 'production').toLowerCase();
    const region = REGION_URLS[config.region] ? config.region : 'eu';
    this.accountsUrl = REGION_URLS[region].accounts;
    const isSandbox = this.env === 'sandbox';
    const defaultApi = isSandbox
      ? (config.sandboxApiDomain && config.sandboxApiDomain !== REGION_URLS[region].api
          ? config.sandboxApiDomain
          : 'https://crmsandbox.zoho.eu')
      : REGION_URLS[region].api;
    this.apiBaseUrl = String(config.apiDomainOverride || defaultApi).replace(/\/+$/, '');
    this.clientId = config.clientId || '';
    this.clientSecret = config.clientSecret || '';
    this.refreshToken = isSandbox
      ? (config.sandboxRefreshToken || config.refreshToken || '')
      : (config.refreshToken || '');
    this.module = config.module || 'Deals';
    this.pipeline = config.pipeline || 'Воронка продажів';
    this.orderIdField = config.orderIdField || '';
    this.stages = config.stages || {};
    this.fetch = fetchImpl;
    this.timeoutMs = Number(config.timeoutMs ?? 15000);

    this._accessToken = null;
    this._tokenExpiresAt = 0;
    this._tokenPromise = null;
    this._orderLocks = new Map();
  }

  async _withOrderLock(orderId, fn) {
    const key = String(orderId || '__global__');
    const prev = this._orderLocks.get(key) || Promise.resolve();
    let release;
    const next = new Promise((resolve) => {
      release = resolve;
    });
    const queued = prev.then(() => next);
    this._orderLocks.set(key, queued);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this._orderLocks.get(key) === queued) {
        this._orderLocks.delete(key);
      }
    }
  }

  _fetchWithTimeout(url, options = {}) {
    if (options.signal || !(this.timeoutMs > 0) || typeof AbortSignal?.timeout !== 'function') {
      return this.fetch(url, options);
    }
    return this.fetch(url, { ...options, signal: AbortSignal.timeout(this.timeoutMs) });
  }

  async _apiFetch(url, options = {}, token = null) {
    const activeToken = token || (await this.getAccessToken());
    const makeHeaders = (t) => ({ ...(options.headers || {}), Authorization: `Zoho-oauthtoken ${t}` });
    const res = await this._fetchWithTimeout(url, { ...options, headers: makeHeaders(activeToken) });
    if (res.status === 401) {
      this._accessToken = null;
      this._tokenExpiresAt = 0;
      const freshToken = await this.getAccessToken();
      return this._fetchWithTimeout(url, { ...options, headers: makeHeaders(freshToken) });
    }
    return res;
  }

  buildContactPayload(order) {
    return buildContactPayload(order);
  }

  buildDealPayload(order, contactId = null) {
    return buildDealPayload(order, {
      stages: this.stages,
      pipeline: this.pipeline,
      orderIdField: this.orderIdField,
      contactId,
    });
  }

  async getAccessToken() {
    if (this._accessToken && Date.now() < this._tokenExpiresAt - 60_000) {
      return this._accessToken;
    }
    if (this._tokenPromise) {
      return this._tokenPromise;
    }
    this._tokenPromise = (async () => {
      const body = new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: this.clientId,
        client_secret: this.clientSecret,
        refresh_token: this.refreshToken,
      });
      const res = await this._fetchWithTimeout(`${this.accountsUrl}/oauth/v2/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body,
      });
      if (!res.ok) {
        throw new Error(`Zoho OAuth failed: HTTP ${res.status}`);
      }
      const data = await res.json();
      if (!data.access_token) {
        throw new Error(`Zoho OAuth missing access_token: ${JSON.stringify(data)}`);
      }
      this._accessToken = data.access_token;
      this._tokenExpiresAt = Date.now() + Number(data.expires_in || 3600) * 1000;
      return this._accessToken;
    })();
    try {
      return await this._tokenPromise;
    } finally {
      this._tokenPromise = null;
    }
  }

  async _searchRecord(moduleName, criteriaString, token) {
    const criteria = encodeURIComponent(criteriaString);
    const url = `${this.apiBaseUrl}/crm/v6/${moduleName}/search?criteria=${criteria}`;
    const res = await this._apiFetch(url, { method: 'GET' }, token);
    if (res.status === 204) return null;
    if (!res.ok) {
      throw new Error(`Zoho search ${moduleName} failed: HTTP ${res.status}`);
    }
    const json = await res.json();
    return json.data?.[0]?.id || null;
  }

  async findContactId(order, token) {
    const email = String(order?.customer?.email || '').trim();
    if (email && email.includes('@')) {
      const byEmail = await this._searchRecord('Contacts', `(Email:equals:${escapeCriteriaValue(email)})`, token);
      if (byEmail) return byEmail;
    }
    const identity = extractClientIdentity(order);
    if (identity.phone) {
      const byPhone = await this._searchRecord('Contacts', `(Phone:equals:${escapeCriteriaValue(identity.phone)})`, token);
      if (byPhone) return byPhone;
    }
    const username = String(order?.telegramUser?.username || '').trim().replace(/^@/, '');
    if (username) {
      const byTg = await this._searchRecord('Contacts', `(Telegram:equals:https://t.me/${escapeCriteriaValue(username)})`, token);
      if (byTg) return byTg;
    } else if (order?.telegramUser?.id) {
      const byTgId = await this._searchRecord('Contacts', `(Telegram:equals:tg_id:${escapeCriteriaValue(order.telegramUser.id)})`, token);
      if (byTgId) return byTgId;
    }
    return null;
  }

  async upsertContact(order, token) {
    const contactPayload = this.buildContactPayload(order);
    const identity = extractClientIdentity(order);
    const existingId = cleanRealZohoId(order.zohoContactId) || (await this.findContactId(order, token));
    if (existingId) {
      const updatePayload = { ...contactPayload };
      if (identity.isFallbackFirstName) delete updatePayload.First_Name;
      if (identity.isFallbackLastName) delete updatePayload.Last_Name;
      const res = await this._apiFetch(`${this.apiBaseUrl}/crm/v6/Contacts/${existingId}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ data: [updatePayload] }),
      }, token);
      if (!res.ok) {
        const errTxt = await res.text().catch(() => '');
        throw new Error(`Zoho Contacts update failed: HTTP ${res.status} ${errTxt}`);
      }
      return existingId;
    }

    const res = await this._apiFetch(`${this.apiBaseUrl}/crm/v6/Contacts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: [contactPayload] }),
    }, token);
    if (!res.ok) {
      const errTxt = await res.text().catch(() => '');
      throw new Error(`Zoho Contacts create failed: HTTP ${res.status} ${errTxt}`);
    }
    const json = await res.json();
    const id = json.data?.[0]?.details?.id || null;
    if (!id) {
      throw new Error(`Zoho Contacts create returned no id: ${JSON.stringify(json)}`);
    }
    return id;
  }

  async findRecordIdByOrderId(orderId, token) {
    const safeId = escapeCriteriaValue(orderId);
    if (this.orderIdField) {
      return this._searchRecord(this.module, `(${this.orderIdField}:equals:${safeId})`, token);
    }
    return this._searchRecord(this.module, `(Deal_Name:starts_with:DOCU #${safeId} )`, token);
  }

  async upsertOrder(order) {
    const contactPayload = this.buildContactPayload(order);
    const dealPayload = this.buildDealPayload(order, cleanRealZohoId(order.zohoContactId) || 'dryrun_contact');
    const validation = validateZohoPayloads(contactPayload, dealPayload);
    if (!validation.valid) {
      throw new Error(`Помилка мапінгу Zoho: ${validation.errors.join('; ')}`);
    }

    if (!this.enabled) {
      return {
        recordId: order.zohoRecordId || `dryrun_${order.orderId}`,
        contactId: order.zohoContactId || `dryrun_contact_${order.orderId}`,
        action: 'dry_run',
        dryRun: true,
        contactPayload,
        dealPayload,
      };
    }

    return this._withOrderLock(order.orderId, async () => {
      const token = await this.getAccessToken();
      const contactId = await this.upsertContact(order, token);
      const finalDealPayload = this.buildDealPayload(order, contactId);
      let recordId = cleanRealZohoId(order.zohoRecordId) || (await this.findRecordIdByOrderId(order.orderId, token));

      const isBlueprintStageErr = (status, errTxt) =>
        status === 400 &&
        (errTxt.includes('RECORD_IN_BLUEPRINT') || errTxt.includes('MANDATORY_NOT_FOUND') || errTxt.includes('INVALID_DATA')) &&
        'Stage' in finalDealPayload;

      if (recordId) {
        const putUrl = `${this.apiBaseUrl}/crm/v6/${this.module}/${recordId}`;
        const putHeaders = { 'Content-Type': 'application/json' };
        const res = await this._apiFetch(putUrl, {
          method: 'PUT',
          headers: putHeaders,
          body: JSON.stringify({ data: [finalDealPayload] }),
        }, token);
        if (!res.ok) {
          const errTxt = await res.text().catch(() => '');
          if (isBlueprintStageErr(res.status, errTxt)) {
            const { Stage: _omitStage, ...payloadWithoutStage } = finalDealPayload;
            const retryRes = await this._apiFetch(putUrl, {
              method: 'PUT',
              headers: putHeaders,
              body: JSON.stringify({ data: [payloadWithoutStage] }),
            }, token);
            if (!retryRes.ok) {
              const retryErr = await retryRes.text().catch(() => '');
              throw new Error(`Zoho update failed (after blueprint Stage strip): HTTP ${retryRes.status} ${retryErr}`);
            }
            return {
              recordId,
              contactId,
              action: 'updated',
              dryRun: false,
              stageLockedByBlueprint: true,
              contactPayload,
              dealPayload: payloadWithoutStage,
            };
          }
          throw new Error(`Zoho update failed: HTTP ${res.status} ${errTxt}`);
        }
        return { recordId, contactId, action: 'updated', dryRun: false, contactPayload, dealPayload: finalDealPayload };
      }

      const postUrl = `${this.apiBaseUrl}/crm/v6/${this.module}`;
      const postHeaders = { 'Content-Type': 'application/json' };
      const res = await this._apiFetch(postUrl, {
        method: 'POST',
        headers: postHeaders,
        body: JSON.stringify({ data: [finalDealPayload] }),
      }, token);
      if (!res.ok) {
        const errTxt = await res.text().catch(() => '');
        if (isBlueprintStageErr(res.status, errTxt)) {
          const { Stage: _omitStage, ...payloadWithoutStage } = finalDealPayload;
          const retryRes = await this._apiFetch(postUrl, {
            method: 'POST',
            headers: postHeaders,
            body: JSON.stringify({ data: [payloadWithoutStage] }),
          }, token);
          if (!retryRes.ok) {
            const retryErr = await retryRes.text().catch(() => '');
            throw new Error(`Zoho create failed (after blueprint Stage strip): HTTP ${retryRes.status} ${retryErr}`);
          }
          const retryJson = await retryRes.json();
          recordId = retryJson.data?.[0]?.details?.id || null;
          if (!recordId) {
            throw new Error(`Zoho create returned no record id: ${JSON.stringify(retryJson)}`);
          }
          return {
            recordId,
            contactId,
            action: 'created',
            dryRun: false,
            stageLockedByBlueprint: true,
            contactPayload,
            dealPayload: payloadWithoutStage,
          };
        }
        throw new Error(`Zoho create failed: HTTP ${res.status} ${errTxt}`);
      }
      const json = await res.json();
      recordId = json.data?.[0]?.details?.id || null;
      if (!recordId) {
        throw new Error(`Zoho create returned no record id: ${JSON.stringify(json)}`);
      }
      return { recordId, contactId, action: 'created', dryRun: false, contactPayload, dealPayload: finalDealPayload };
    });
  }

  async uploadAttachment(recordId, filename, buffer, mimeType = 'application/octet-stream') {
    if (!this.enabled) {
      return { attachmentId: `dryrun_att_${filename}`, dryRun: true };
    }

    const token = await this.getAccessToken();
    const form = new FormData();
    form.append('file', new Blob([buffer], { type: mimeType }), filename);

    const res = await this._apiFetch(`${this.apiBaseUrl}/crm/v6/${this.module}/${recordId}/Attachments`, {
      method: 'POST',
      body: form,
    }, token);
    if (!res.ok) {
      throw new Error(`Zoho uploadAttachment failed: HTTP ${res.status}`);
    }
    const json = await res.json();
    const attachmentId = json.data?.[0]?.details?.id || null;
    return { attachmentId, dryRun: false };
  }
}
