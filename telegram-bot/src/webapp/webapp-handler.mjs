import { getDeliveryCertificationLabels, hasPhysicalCertification, isPaidOrBeyond, ORDER_STATUS } from '../domain/order-states.mjs';
import { buildCleanUploadFileName, resolveAllowedExtension } from '../storage/upload-store.mjs';
import { verifyTelegramInitData } from './init-data-auth.mjs';
import { renderUploadPage } from './upload-page.mjs';

function getDeliveryOptions(config = {}) {
  return {
    includeNotarization: config.deliveryRequireForNz ?? true,
    includeBureauStamp: config.deliveryRequireForPb ?? false,
  };
}

function readBinaryStream(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        req.resume();
        reject(Object.assign(new Error(`Файл перевищує ліміт ${Math.round(maxBytes / (1024 * 1024))} МБ`), { statusCode: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!settled) resolve(Buffer.concat(chunks));
    });
    req.on('error', (err) => {
      if (!settled) reject(err);
    });
  });
}

function readJsonStream(req, maxBytes = 1024 * 1024) {
  return readBinaryStream(req, maxBytes).then((buf) => {
    try {
      return JSON.parse(buf.toString('utf8') || '{}');
    } catch {
      throw Object.assign(new Error('Некоректний JSON'), { statusCode: 400 });
    }
  });
}

/**
 * HTTP API and HTML page handler for the Telegram Mini App document upload window.
 */
export class WebAppHandler {
  constructor({ orderService, uploadStore, submissionService, config = {} }) {
    this.orderService = orderService;
    this.uploadStore = uploadStore;
    this.submissionService = submissionService;
    this.config = config;
  }

  _authenticateRequest(req) {
    const initData = req.headers['x-telegram-init-data'];
    const auth = verifyTelegramInitData(initData, this.config.telegramBotToken, {
      maxAgeSeconds: this.config.webappInitDataMaxAgeSeconds ?? 86400,
    });
    if (!auth.ok || !auth.user?.id) {
      throw Object.assign(new Error(auth.reason || 'Потрібна авторизація Telegram WebApp'), { statusCode: 401 });
    }
    return auth.user;
  }

  async _authorizeOrder(token, tgUser) {
    if (!token) {
      throw Object.assign(new Error('Не передано токен замовлення'), { statusCode: 400 });
    }
    const order = await this.orderService.getOrderByToken(token);
    if (!order) {
      throw Object.assign(new Error('Замовлення не знайдено'), { statusCode: 404 });
    }
    if (!isPaidOrBeyond(order.status)) {
      throw Object.assign(new Error('Замовлення ще не оплачене'), { statusCode: 403 });
    }
    if (order.telegramUser?.id && Number(order.telegramUser.id) !== Number(tgUser.id)) {
      throw Object.assign(new Error('Немає доступу до чужого замовлення'), { statusCode: 403 });
    }
    return order;
  }

  _serializeOrder(order) {
    const deliveryOpts = getDeliveryOptions(this.config);
    return {
      orderId: order.orderId,
      status: order.status,
      amount: order.amount,
      currency: order.currency,
      items: order.items || [],
      documents: (order.documents || []).map((d) => ({
        id: d.id,
        fileName: d.fileName,
        mimeType: d.mimeType,
        fileSize: d.fileSize,
        itemIndex: d.itemIndex ?? 0,
        itemTitle: d.itemTitle || null,
      })),
      translatorComment: order.translatorComment || '',
      delivery: order.delivery || null,
      requiresDelivery: hasPhysicalCertification(order, deliveryOpts),
      deliveryCertificationLabels: getDeliveryCertificationLabels(order, deliveryOpts),
    };
  }

  async handle(req, urlObj) {
    const pathname = urlObj.pathname;

    if (req.method === 'GET' && pathname === '/webapp/upload') {
      return {
        statusCode: 200,
        contentType: 'text/html; charset=utf-8',
        body: renderUploadPage(),
      };
    }

    if (req.method === 'GET' && pathname === '/api/v1/webapp/order') {
      const user = this._authenticateRequest(req);
      const token = urlObj.searchParams.get('token') || '';
      const order = await this._authorizeOrder(token, user);
      return { statusCode: 200, json: { ok: true, order: this._serializeOrder(order) } };
    }

    if (req.method === 'POST' && pathname === '/api/v1/webapp/upload') {
      const user = this._authenticateRequest(req);
      const token = urlObj.searchParams.get('token') || '';
      const order = await this._authorizeOrder(token, user);
      if (order.status !== ORDER_STATUS.PAID && order.status !== ORDER_STATUS.AWAITING_DOCS) {
        throw Object.assign(new Error('Документи за цим замовленням вже надіслано в роботу'), { statusCode: 409 });
      }

      const rawHeaderName = req.headers['x-file-name'] || '';
      let decodedName = 'document';
      try {
        decodedName = decodeURIComponent(String(rawHeaderName));
      } catch {
        decodedName = String(rawHeaderName);
      }

      const contentType = String(req.headers['content-type'] || 'application/octet-stream');
      const ext = resolveAllowedExtension(decodedName, contentType);
      if (!ext) {
        throw Object.assign(new Error('Непідтримуваний формат файлу. Дозволено: JPG, PNG, PDF, DOC, DOCX'), { statusCode: 415 });
      }

      const maxBytes = Number(this.config.maxWebappFileBytes || 50 * 1024 * 1024);
      const buffer = await readBinaryStream(req, maxBytes);

      const itemsCount = Math.max(1, order.items?.length || 1);
      const rawIdx = Number.parseInt(urlObj.searchParams.get('itemIndex') || '0', 10);
      const itemIndex = Number.isFinite(rawIdx) ? Math.max(0, Math.min(itemsCount - 1, rawIdx)) : 0;
      const item = order.items?.[itemIndex] || {};

      const existingCountForItem = (order.documents || []).filter((d) => Number(d.itemIndex ?? 0) === itemIndex).length;
      const cleanName = buildCleanUploadFileName({
        orderId: order.orderId,
        docType: item.document_type || `doc${itemIndex + 1}`,
        sequenceNumber: existingCountForItem + 1,
        extension: ext,
      });

      const storagePath = await this.uploadStore.saveFile({
        orderId: order.orderId,
        fileName: cleanName,
        buffer,
      });

      const updated = await this.orderService.addDocument(order.orderId, {
        source: 'webapp',
        fileName: cleanName,
        mimeType: contentType.split(';')[0].trim(),
        fileSize: buffer.byteLength,
        itemIndex,
        itemTitle: item.title || null,
        storagePath,
      });

      const savedDoc = updated.documents[updated.documents.length - 1];
      return {
        statusCode: 200,
        json: {
          ok: true,
          document: savedDoc,
          order: this._serializeOrder(updated),
        },
      };
    }

    if (req.method === 'DELETE' && pathname.startsWith('/api/v1/webapp/files/')) {
      let docId;
      try {
        docId = decodeURIComponent(pathname.slice('/api/v1/webapp/files/'.length));
      } catch {
        throw Object.assign(new Error('Некоректне кодування URL'), { statusCode: 400 });
      }
      const user = this._authenticateRequest(req);
      const token = urlObj.searchParams.get('token') || '';
      const order = await this._authorizeOrder(token, user);
      if (order.status !== ORDER_STATUS.PAID && order.status !== ORDER_STATUS.AWAITING_DOCS) {
        throw Object.assign(new Error('Неможливо видалити файл після передачі в роботу'), { statusCode: 409 });
      }
      const { order: updated, removed } = await this.orderService.removeDocument(order.orderId, docId);
      if (!removed) {
        throw Object.assign(new Error('Файл не знайдено'), { statusCode: 404 });
      }
      if (removed.storagePath && this.uploadStore) {
        await this.uploadStore.deleteFile(removed.storagePath);
      }
      return { statusCode: 200, json: { ok: true, order: this._serializeOrder(updated) } };
    }

    if (req.method === 'POST' && pathname === '/api/v1/webapp/submit') {
      const user = this._authenticateRequest(req);
      const body = await readJsonStream(req);
      const order = await this._authorizeOrder(body.token || '', user);

      if (order.status !== ORDER_STATUS.PAID && order.status !== ORDER_STATUS.AWAITING_DOCS) {
        throw Object.assign(new Error('Документи за цим замовленням вже надіслано в роботу'), { statusCode: 409 });
      }

      if (!order.documents || order.documents.length === 0) {
        throw Object.assign(new Error('Додайте хоча б один файл перед відправкою'), { statusCode: 400 });
      }

      if (body.translatorComment !== undefined) {
        await this.orderService.setTranslatorComment(order.orderId, body.translatorComment);
      }

      const deliveryOpts = getDeliveryOptions(this.config);
      if (hasPhysicalCertification(order, deliveryOpts)) {
        if (body.deliveryMode === 'pickup') {
          await this.orderService.setDeliveryInfo(order.orderId, 'Самовивіз із офісу бюро');
        } else {
          const fullName = String(body.delivery?.fullName || '').trim();
          const phone = String(body.delivery?.phone || '').trim();
          const branch = String(body.delivery?.branch || '').trim();
          if (!fullName || !phone || !branch) {
            throw Object.assign(new Error('Вкажіть ПІБ, телефон та відділення Нової Пошти або оберіть самовивіз'), { statusCode: 400 });
          }
          await this.orderService.setDeliveryInfo(order.orderId, `Нова Пошта: ${fullName}, ${phone}, ${branch}`);
        }
      }

      const finalized = await this.submissionService.finalize(order.orderId, { chatIdOverride: user.id });
      return { statusCode: 200, json: { ok: true, order: this._serializeOrder(finalized) } };
    }

    return null;
  }
}
