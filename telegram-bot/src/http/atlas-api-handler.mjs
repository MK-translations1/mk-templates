import crypto from 'node:crypto';
import { buildOrderMeta, extractClientName } from '../integrations/atlas-bridge.mjs';
import { ORDER_STATUS, canTransition } from '../domain/order-states.mjs';

const MAX_DELIVER_JSON_BYTES = 36 * 1024 * 1024; // 36 MB JSON (~27 MB binary base64)
const MAX_TOTAL_DELIVER_BYTES = 25 * 1024 * 1024;

function safeDecode(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw Object.assign(new Error('Invalid URL encoding'), { statusCode: 400 });
  }
}
const TG_FILE_ID_RE = /^[A-Za-z0-9_-]{10,200}$/;
const ALLOWED_ACTIONS = new Set(['mgr_pay', 'mgr_accept', 'mgr_more_docs', 'mgr_complete', 'mgr_cancel']);

function timingSafeMatch(actual, expected) {
  const bufA = Buffer.from(String(actual || ''), 'utf8');
  const bufB = Buffer.from(String(expected || ''), 'utf8');
  return bufA.length > 0 && bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

function escapeHtml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function extractSecret(headers = {}) {
  const auth = String(headers.authorization || headers.Authorization || '');
  if (auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim();
  return String(headers['x-atlas-secret'] || '').trim();
}

/**
 * HTTP API for Atlas LocalChats (`GET/POST /api/v1/atlas/*`).
 * Secured with `ATLAS_BRIDGE_SECRET`.
 */
export class AtlasApiHandler {
  constructor({
    config = {},
    store = null,
    orderService,
    telegram,
    uploadStore = null,
    managerHandlers,
    atlasBridge = null,
  }) {
    this.config = config;
    this.store = store;
    this.orderService = orderService;
    this.telegram = telegram;
    this.uploadStore = uploadStore;
    this.managerHandlers = managerHandlers;
    this.atlasBridge = atlasBridge;
  }

  async handle(req, urlObj, readRawBodyFn) {
    const pathname = urlObj.pathname;
    if (!pathname.startsWith('/api/v1/atlas/')) return null;

    const secret = String(this.config.atlasBridgeSecret || '').trim();
    if (!secret) {
      return { statusCode: 503, json: { ok: false, error: 'ATLAS_BRIDGE_SECRET is not configured' } };
    }
    if (!timingSafeMatch(extractSecret(req.headers), secret)) {
      return { statusCode: 401, json: { ok: false, error: 'Unauthorized' } };
    }

    if (req.method === 'GET' && pathname === '/api/v1/atlas/healthz') {
      return {
        statusCode: 200,
        json: {
          ok: true,
          service: 'docume-bot',
          ordersInStore: this.store?.ordersById?.size ?? 0,
        },
      };
    }

    if (req.method === 'POST' && pathname === '/api/v1/atlas/backfill') {
      if (!this.atlasBridge || !this.atlasBridge.isConfigured?.()) {
        return { statusCode: 503, json: { ok: false, error: 'AtlasBridge not configured' } };
      }
      const orders = this.store?.ordersById ? Array.from(this.store.ordersById.values()) : [];
      const result = await this.atlasBridge.backfillOrders(orders);
      return { statusCode: 200, json: { ok: true, ...result } };
    }

    if (req.method === 'GET' && pathname === '/api/v1/atlas/file') {
      return this._handleFileDownload(urlObj);
    }

    if (req.method === 'GET' && pathname === '/api/v1/atlas/orders') {
      const list = this.store?.ordersById ? Array.from(this.store.ordersById.values()) : [];
      const orders = list.map((order) => {
        const meta = buildOrderMeta(order, this.config.zohoUrlTemplate);
        return {
          orderId: String(order.orderId),
          topicId: order.topicId ? Number(order.topicId) : null,
          contactName: extractClientName(order),
          phone: meta.phone,
          subject: `#${order.orderId} · ${meta.statusLabel}${meta.amount ? ` · ${meta.amount} ${meta.currency}` : ''}`.slice(0, 128),
          documeMeta: meta,
        };
      });
      return {
        statusCode: 200,
        json: {
          ok: true,
          managerGroupId: Number(this.config.managerGroupId || 0),
          orders,
        },
      };
    }

    const orderMatch = pathname.match(/^\/api\/v1\/atlas\/orders\/([^/]+)$/);
    if (req.method === 'GET' && orderMatch) {
      const orderId = safeDecode(orderMatch[1]);
      const order = await this.orderService.getOrderById(orderId);
      if (!order) return { statusCode: 404, json: { ok: false, error: 'Order not found' } };
      return {
        statusCode: 200,
        json: {
          ok: true,
          order: buildOrderMeta(order, this.config.zohoUrlTemplate),
          documents: Array.isArray(order.documents) ? order.documents : [],
        },
      };
    }

    const subMatch = pathname.match(/^\/api\/v1\/atlas\/orders\/([^/]+)\/(reply|action|deliver|send-file)$/);
    if (req.method === 'POST' && subMatch) {
      const orderId = safeDecode(subMatch[1]);
      const sub = subMatch[2];
      const maxBytes = sub === 'deliver' || sub === 'send-file' ? MAX_DELIVER_JSON_BYTES : 1024 * 1024;
      const raw = await readRawBodyFn(req, maxBytes);
      let body = {};
      try {
        body = JSON.parse(raw || '{}');
      } catch {
        return { statusCode: 400, json: { ok: false, error: 'Invalid JSON body' } };
      }

      if (sub === 'reply') return this._handleReply(orderId, body);
      if (sub === 'action') return this._handleAction(orderId, body);
      if (sub === 'deliver') return this._handleDeliver(orderId, body);
      if (sub === 'send-file') return this._handleSendFile(orderId, body);
    }

    return { statusCode: 404, json: { ok: false, error: 'Not found' } };
  }

  async _handleReply(orderId, body) {
    const order = await this.orderService.getOrderById(orderId);
    if (!order) return { statusCode: 404, json: { ok: false, error: 'Order not found' } };

    const text = String(body.text || '').trim();
    if (!text) return { statusCode: 400, json: { ok: false, error: 'Empty message text' } };
    if (!order.telegramUser?.id) {
      return { statusCode: 409, json: { ok: false, error: 'client_not_in_bot' } };
    }

    let sent;
    try {
      sent = await this.telegram.sendMessage(order.telegramUser.id, escapeHtml(text));
    } catch (err) {
      if (err?.telegramErrorCode === 403 || err?.statusCode === 403 || /forbidden|blocked/i.test(String(err?.message || ''))) {
        return { statusCode: 409, json: { ok: false, error: 'client_blocked_bot' } };
      }
      throw err;
    }

    if (this.config.managerGroupId && order.topicId) {
      const author = body.authorName ? String(body.authorName).trim() : 'Atlas';
      try {
        await this.telegram.sendMessage(
          this.config.managerGroupId,
          `💬 <b>[${escapeHtml(author)} · Atlas]:</b> ${escapeHtml(text)}`,
          { messageThreadId: order.topicId }
        );
      } catch {
        // Mirroring to topic is best-effort
      }
    }

    return { statusCode: 200, json: { ok: true, messageId: sent?.message_id ?? null } };
  }

  async _handleAction(orderId, body) {
    const action = String(body.action || '').trim();
    if (!ALLOWED_ACTIONS.has(action)) {
      return { statusCode: 400, json: { ok: false, error: `Unsupported action: ${action}` } };
    }
    const order = await this.orderService.getOrderById(orderId);
    if (!order) return { statusCode: 404, json: { ok: false, error: 'Order not found' } };

    const updated = await this.managerHandlers.executeManagerAction(orderId, action, {
      actorName: body.authorName ? String(body.authorName).trim() : 'Atlas',
      fromAtlas: true,
    });
    return {
      statusCode: 200,
      json: { ok: true, action, order: buildOrderMeta(updated, this.config.zohoUrlTemplate) },
    };
  }

  async _handleSendFile(orderId, body) {
    const order = await this.orderService.getOrderById(orderId);
    if (!order) return { statusCode: 404, json: { ok: false, error: 'Order not found' } };
    if (!order.telegramUser?.id) {
      return { statusCode: 409, json: { ok: false, error: 'client_not_in_bot' } };
    }

    const fileName = String(body.fileName || '').trim();
    const mimeType = String(body.mimeType || 'application/octet-stream').trim();
    const dataBase64 = String(body.dataBase64 || '').trim();
    if (!fileName || !dataBase64) {
      return { statusCode: 400, json: { ok: false, error: 'fileName and dataBase64 are required' } };
    }

    const buffer = Buffer.from(dataBase64, 'base64');
    const maxBytes = Number(this.config.maxTelegramFileBytes || 20 * 1024 * 1024);
    if (buffer.byteLength === 0 || buffer.byteLength > maxBytes) {
      return { statusCode: 413, json: { ok: false, error: 'File size exceeds Telegram 20 MB limit' } };
    }

    const result = await this.managerHandlers.sendManagerFileBuffer(orderId, {
      buffer,
      fileName,
      mimeType,
      caption: body.caption ? String(body.caption).trim() : '',
      authorName: body.authorName ? String(body.authorName).trim() : 'Atlas',
      fromAtlas: true,
    });
    return { statusCode: 200, json: { ok: true, messageId: result?.messageId ?? null } };
  }

  async _handleDeliver(orderId, body) {
    const order = await this.orderService.getOrderById(orderId);
    if (!order) return { statusCode: 404, json: { ok: false, error: 'Order not found' } };
    if (!order.telegramUser?.id) {
      return { statusCode: 409, json: { ok: false, error: 'client_not_in_bot' } };
    }
    if (order.status === ORDER_STATUS.COMPLETED || !canTransition(order.status, ORDER_STATUS.COMPLETED)) {
      return { statusCode: 409, json: { ok: false, error: 'invalid_order_status', status: order.status } };
    }

    const maxBytes = Number(this.config.maxTelegramFileBytes || 20 * 1024 * 1024);
    if (Array.isArray(body.files) && body.files.length > 0) {
      const files = [];
      let totalBytes = 0;
      for (const item of body.files) {
        const fName = String(item?.fileName || '').trim();
        const fMime = String(item?.mimeType || 'application/octet-stream').trim();
        const fData = String(item?.dataBase64 || '').trim();
        if (!fName || !fData) {
          return { statusCode: 400, json: { ok: false, error: 'Each file requires fileName and dataBase64' } };
        }
        const buf = Buffer.from(fData, 'base64');
        if (buf.byteLength === 0 || buf.byteLength > maxBytes) {
          return { statusCode: 413, json: { ok: false, error: 'File size exceeds Telegram 20 MB limit' } };
        }
        totalBytes += buf.byteLength;
        if (totalBytes > MAX_TOTAL_DELIVER_BYTES) {
          return { statusCode: 413, json: { ok: false, error: 'Total delivery size exceeds 25 MB limit' } };
        }
        files.push({ buffer: buf, fileName: fName, mimeType: fMime });
      }

      const completed = await this.managerHandlers.deliverTranslationBuffer(orderId, {
        files,
        caption: body.caption ? String(body.caption).trim() : '',
        authorName: body.authorName ? String(body.authorName).trim() : 'Atlas',
        fromAtlas: true,
      });
      return {
        statusCode: 200,
        json: { ok: true, order: buildOrderMeta(completed, this.config.zohoUrlTemplate) },
      };
    }

    const fileName = String(body.fileName || '').trim();
    const mimeType = String(body.mimeType || 'application/octet-stream').trim();
    const dataBase64 = String(body.dataBase64 || '').trim();
    if (!fileName || !dataBase64) {
      return { statusCode: 400, json: { ok: false, error: 'fileName and dataBase64 are required' } };
    }

    const buffer = Buffer.from(dataBase64, 'base64');
    if (buffer.byteLength === 0 || buffer.byteLength > maxBytes) {
      return { statusCode: 413, json: { ok: false, error: 'File size exceeds Telegram 20 MB limit' } };
    }

    const completed = await this.managerHandlers.deliverTranslationBuffer(orderId, {
      buffer,
      fileName,
      mimeType,
      caption: body.caption ? String(body.caption).trim() : '',
      authorName: body.authorName ? String(body.authorName).trim() : 'Atlas',
      fromAtlas: true,
    });
    return {
      statusCode: 200,
      json: { ok: true, order: buildOrderMeta(completed, this.config.zohoUrlTemplate) },
    };
  }

  async _handleFileDownload(urlObj) {
    const orderId = urlObj.searchParams.get('orderId') || '';
    const fileId = urlObj.searchParams.get('fileId') || '';
    const storagePath = urlObj.searchParams.get('storagePath') || '';

    const order = orderId ? await this.orderService.getOrderById(orderId) : null;

    if (storagePath) {
      if (!order) return { statusCode: 404, json: { ok: false, error: 'Order not found' } };
      const doc = (order.documents || []).find((d) => d.storagePath === storagePath);
      if (!doc) {
        return { statusCode: 403, json: { ok: false, error: 'storagePath not allowed for this order' } };
      }
      if (!this.uploadStore?.readFile) {
        return { statusCode: 503, json: { ok: false, error: 'UploadStore not available' } };
      }
      let buffer;
      try {
        buffer = await this.uploadStore.readFile(storagePath);
      } catch (err) {
        if (err?.code === 'ENOENT' || err?.statusCode === 404) {
          return { statusCode: 404, json: { ok: false, error: 'File not found' } };
        }
        throw err;
      }
      return {
        statusCode: 200,
        buffer,
        contentType: doc.mimeType || 'application/octet-stream',
        fileName: doc.fileName || 'document',
      };
    }

    if (fileId) {
      if (!TG_FILE_ID_RE.test(fileId)) {
        return { statusCode: 400, json: { ok: false, error: 'Invalid fileId format' } };
      }
      const doc = (order?.documents || []).find((d) => d.fileId === fileId);
      let fileRes;
      try {
        fileRes = await this.telegram.downloadFile(fileId);
      } catch (err) {
        if (err?.code === 'FILE_TOO_BIG') {
          return { statusCode: 413, json: { ok: false, error: 'File exceeds Telegram 20 MB limit' } };
        }
        if (err?.code === 'ENOENT' || err?.statusCode === 404) {
          return { statusCode: 404, json: { ok: false, error: 'File not found' } };
        }
        throw err;
      }
      return {
        statusCode: 200,
        buffer: fileRes.buffer,
        contentType: doc?.mimeType || 'application/octet-stream',
        fileName: doc?.fileName || 'document',
      };
    }

    return { statusCode: 400, json: { ok: false, error: 'fileId or storagePath required' } };
  }
}
