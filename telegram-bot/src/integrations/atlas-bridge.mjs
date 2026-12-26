import { ORDER_STATUS } from '../domain/order-states.mjs';

const STATUS_LABELS_UA = {
  [ORDER_STATUS.AWAITING_PAYMENT]: 'Очікує оплати',
  [ORDER_STATUS.MANAGER_CONSULT]: 'Питання менеджеру',
  [ORDER_STATUS.PAID]: 'Оплачено · чекаємо документи',
  [ORDER_STATUS.AWAITING_DOCS]: 'Очікуємо файли клієнта',
  [ORDER_STATUS.DOCS_RECEIVED]: 'Документи отримано',
  [ORDER_STATUS.IN_PROGRESS]: 'У роботі (ПМ)',
  [ORDER_STATUS.COMPLETED]: 'Виконано',
  [ORDER_STATUS.CANCELLED]: 'Скасовано',
  [ORDER_STATUS.REFUNDED]: 'Повернення коштів',
};

export function mapOrderStatusToAtlasStage(status) {
  switch (status) {
    case ORDER_STATUS.COMPLETED:
      return 'won';
    case ORDER_STATUS.CANCELLED:
    case ORDER_STATUS.REFUNDED:
      return 'lost';
    case ORDER_STATUS.IN_PROGRESS:
      return 'order_in_work';
    case ORDER_STATUS.PAID:
    case ORDER_STATUS.AWAITING_DOCS:
    case ORDER_STATUS.DOCS_RECEIVED:
      return 'in_work';
    case ORDER_STATUS.AWAITING_PAYMENT:
    case ORDER_STATUS.MANAGER_CONSULT:
    default:
      return 'new_lead';
  }
}

export function extractClientName(order) {
  const tg = order?.telegramUser;
  if (tg) {
    const full = [tg.firstName || tg.first_name, tg.lastName || tg.last_name]
      .filter(Boolean)
      .join(' ')
      .trim();
    if (full) return full;
    if (tg.username) return `@${String(tg.username).replace(/^@/, '')}`;
  }
  const email = String(order?.customer?.email || '').trim();
  if (email && email.includes('@')) {
    return email.split('@')[0];
  }
  return 'Клієнт Do-cu.me';
}

function normalizePhoneCandidate(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  const digits = s.replace(/\D/g, '');
  if (digits.length < 9 || digits.length > 15) return null;
  if (digits.length === 10 && digits.startsWith('0')) return `+38${digits}`;
  if (digits.length === 9 && /^[5679]\d{8}$/.test(digits)) return `+380${digits}`;
  if (digits.startsWith('0')) return null;
  return `+${digits}`;
}

export function extractClientPhone(order) {
  const direct = normalizePhoneCandidate(order?.customer?.phone);
  if (direct) return direct;
  const deliveryStr = String(order?.delivery || '').trim();
  if (!deliveryStr) return null;
  const match = deliveryStr.match(/(\+?\d[\d\s()-]{8,17}\d)/);
  return match ? normalizePhoneCandidate(match[1]) : null;
}

export function buildOrderMeta(order, zohoUrlTemplate = '') {
  const tpl = String(zohoUrlTemplate || '').trim();
  const cleanRecordId =
    order?.zohoRecordId && !String(order.zohoRecordId).startsWith('dryrun_') ? String(order.zohoRecordId) : null;
  const cleanContactId =
    order?.zohoContactId && !String(order.zohoContactId).startsWith('dryrun_') ? String(order.zohoContactId) : null;
  const zohoUrl = cleanRecordId && tpl ? tpl.replace('{id}', cleanRecordId) : null;
  const email = String(order?.customer?.email || '').trim() || null;
  const phone = extractClientPhone(order);
  return {
    orderId: String(order?.orderId || ''),
    status: order?.status || ORDER_STATUS.AWAITING_PAYMENT,
    statusLabel: STATUS_LABELS_UA[order?.status] || order?.status || '',
    amount: Number(order?.amount || 0),
    currency: order?.currency || 'UAH',
    email,
    phone,
    crmContactId: cleanContactId,
    crmRecordId: cleanRecordId,
    zohoUrl,
    delivery: order?.delivery || null,
    translatorComment: order?.translatorComment || null,
    documentsCount: Array.isArray(order?.documents) ? order.documents.length : 0,
    telegramUsername: order?.telegramUser?.username ? String(order.telegramUser.username).replace(/^@/, '') : null,
    clientConnected: Boolean(order?.telegramUser?.id),
    items: Array.isArray(order?.items)
      ? order.items.map((it) => ({
          title: it.title || 'Документ',
          target_lang: it.target_lang || null,
          notarization: Boolean(it.notarization),
          bureau_stamp: Boolean(it.bureau_stamp),
          qty: Number(it.qty || 1),
          price: Number(it.price || 0),
        }))
      : [],
  };
}

function formatSubject(order) {
  const statusLabel = STATUS_LABELS_UA[order?.status] || order?.status || '';
  const amount = Number(order?.amount || 0);
  const currency = order?.currency || 'UAH';
  return `#${order.orderId} · ${statusLabel}${amount ? ` · ${amount} ${currency}` : ''}`.slice(0, 128);
}

function guessAttachmentType(mime, fileName = '') {
  const m = String(mime || '').toLowerCase();
  const n = String(fileName || '').toLowerCase();
  if (m.startsWith('image/') || /\.(jpg|jpeg|png|webp|gif)$/.test(n)) return 'image';
  if (m.startsWith('video/') || /\.(mp4|mov|webm)$/.test(n)) return 'video';
  if (m.startsWith('audio/') || /\.(ogg|mp3|wav|m4a|opus)$/.test(n)) return 'audio';
  return 'document';
}

export function extractTelegramAttachments(message, orderId, instance = 'docu_me_bot') {
  if (!message || !orderId) return [];
  const out = [];
  if (message.document) {
    const doc = message.document;
    const mimeType = doc.mime_type || 'application/octet-stream';
    const uniq = doc.file_unique_id || doc.file_id;
    const name = doc.file_name || `doc_${uniq}`;
    out.push({
      id: `docu:${orderId}:${uniq}`,
      name,
      type: guessAttachmentType(mimeType, name),
      mimeType,
      size: Number(doc.file_size || 0),
      ref: { kind: 'docume', instance, orderId: String(orderId), fileId: doc.file_id },
    });
  } else if (Array.isArray(message.photo) && message.photo.length > 0) {
    const largest = message.photo[message.photo.length - 1];
    const uniq = largest.file_unique_id || largest.file_id;
    const name = `photo_${uniq}.jpg`;
    out.push({
      id: `docu:${orderId}:${uniq}`,
      name,
      type: 'image',
      mimeType: 'image/jpeg',
      size: Number(largest.file_size || 0),
      ref: { kind: 'docume', instance, orderId: String(orderId), fileId: largest.file_id },
    });
  } else if (message.voice) {
    const uniq = message.voice.file_unique_id || message.voice.file_id;
    out.push({
      id: `docu:${orderId}:${uniq}`,
      name: `voice_${uniq}.ogg`,
      type: 'audio',
      mimeType: message.voice.mime_type || 'audio/ogg',
      size: Number(message.voice.file_size || 0),
      ref: { kind: 'docume', instance, orderId: String(orderId), fileId: message.voice.file_id },
    });
  } else if (message.audio) {
    const uniq = message.audio.file_unique_id || message.audio.file_id;
    const mimeType = message.audio.mime_type || 'audio/mpeg';
    const name = message.audio.file_name || `audio_${uniq}.mp3`;
    out.push({
      id: `docu:${orderId}:${uniq}`,
      name,
      type: 'audio',
      mimeType,
      size: Number(message.audio.file_size || 0),
      ref: { kind: 'docume', instance, orderId: String(orderId), fileId: message.audio.file_id },
    });
  } else if (message.video) {
    const uniq = message.video.file_unique_id || message.video.file_id;
    const mimeType = message.video.mime_type || 'video/mp4';
    const name = message.video.file_name || `video_${uniq}.mp4`;
    out.push({
      id: `docu:${orderId}:${uniq}`,
      name,
      type: 'video',
      mimeType,
      size: Number(message.video.file_size || 0),
      ref: { kind: 'docume', instance, orderId: String(orderId), fileId: message.video.file_id },
    });
  }
  return out;
}

export function extractWebAppAttachments(docs, orderId, instance = 'docu_me_bot') {
  if (!Array.isArray(docs) || !orderId) return [];
  return docs
    .filter((d) => d && d.source === 'webapp' && d.storagePath)
    .map((d) => {
      const mimeType = d.mimeType || 'application/octet-stream';
      const name = d.fileName || 'document';
      const key = d.id || d.storagePath;
      return {
        id: `docu:${orderId}:${key}`,
        name,
        type: guessAttachmentType(mimeType, name),
        mimeType,
        size: Number(d.fileSize || 0),
        ref: { kind: 'docume', instance, orderId: String(orderId), storagePath: d.storagePath },
      };
    });
}

export function extractOrderDocumentAttachments(order, instance = 'docu_me_bot') {
  const orderId = order?.orderId;
  const docs = order?.documents;
  if (!orderId || !Array.isArray(docs) || docs.length === 0) return [];
  const out = [];
  for (const d of docs) {
    if (!d) continue;
    const mimeType = d.mimeType || 'application/octet-stream';
    const name = d.fileName || 'document';
    if (d.source === 'webapp' && d.storagePath) {
      const key = d.id || d.storagePath;
      out.push({
        id: `docu:${orderId}:${key}`,
        name,
        type: guessAttachmentType(mimeType, name),
        mimeType,
        size: Number(d.fileSize || 0),
        ref: { kind: 'docume', instance, orderId: String(orderId), storagePath: d.storagePath },
      });
    } else if (d.fileId) {
      const key = d.fileUniqueId || d.id || d.fileId;
      out.push({
        id: `docu:${orderId}:${key}`,
        name,
        type: guessAttachmentType(mimeType, name),
        mimeType,
        size: Number(d.fileSize || 0),
        ref: { kind: 'docume', instance, orderId: String(orderId), fileId: d.fileId },
      });
    }
  }
  return out;
}

function summarizeItemsText(order) {
  const lines = [`Замовлення #${order.orderId} · ${STATUS_LABELS_UA[order.status] || order.status}`];
  if (order.amount) lines.push(`Сума: ${order.amount} ${order.currency || 'UAH'}`);
  if (order.customer?.email) lines.push(`Email: ${order.customer.email}`);
  if (Array.isArray(order.items) && order.items.length > 0) {
    for (const it of order.items) {
      const flags = [];
      if (it.notarization) flags.push('НЗ');
      if (it.bureau_stamp) flags.push('ПБ');
      const flagStr = flags.length ? ` [${flags.join(' + ')}]` : '';
      const langStr = it.target_lang ? ` (${it.target_lang})` : '';
      lines.push(`• ${it.title}${langStr}${flagStr} — ${it.price} ${order.currency || 'UAH'}`);
    }
  }
  if (order.translatorComment) lines.push(`Коментар перекладачу: ${order.translatorComment}`);
  if (order.delivery) lines.push(`Доставка: ${order.delivery}`);
  return lines.join('\n');
}

/**
 * Best-effort HTTP bridge pushing Docume bot orders, messages, and status updates
 * to Atlas LocalChats ingest endpoint (`POST /ingest/docume`).
 */
export class AtlasBridge {
  constructor({
    ingestUrl = '',
    ingestSecret = '',
    instance = 'docu_me_bot',
    zohoUrlTemplate = '',
    fetchImpl = fetch,
    logger = console,
    timeoutMs = 8000,
  } = {}) {
    const trimmed = String(ingestUrl || '').trim().replace(/\/+$/, '');
    this.ingestUrl = trimmed ? (trimmed.endsWith('/ingest/docume') ? trimmed : `${trimmed}/ingest/docume`) : '';
    this.ingestSecret = String(ingestSecret || '').trim();
    this.instance = String(instance || 'docu_me_bot').trim();
    this.zohoUrlTemplate = String(zohoUrlTemplate || '').trim();
    this.fetch = fetchImpl;
    this.logger = logger;
    this.timeoutMs = Number(timeoutMs ?? 8000);
    this._eventSeq = 0;
  }

  isConfigured() {
    return Boolean(this.ingestUrl && this.ingestSecret);
  }

  _basePayload(order) {
    const meta = buildOrderMeta(order, this.zohoUrlTemplate);
    return {
      instance: this.instance,
      externalChatId: `docu:${order.orderId}`,
      contactName: extractClientName(order),
      phone: meta.phone || undefined,
      subject: formatSubject(order),
      documeMeta: meta,
    };
  }

  async syncEvent(payload) {
    if (!this.isConfigured()) return { ok: false, skipped: true };
    try {
      const res = await this.fetch(this.ingestUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.ingestSecret}`,
        },
        body: JSON.stringify(payload),
        ...(this.timeoutMs > 0 && typeof AbortSignal?.timeout === 'function'
          ? { signal: AbortSignal.timeout(this.timeoutMs) }
          : {}),
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        this.logger.warn?.(`[atlas] ingest returned HTTP ${res.status}: ${text.slice(0, 200)}`);
        return { ok: false, status: res.status, error: text };
      }
      return { ok: true, data: await res.json().catch(() => ({})) };
    } catch (err) {
      this.logger.warn?.(`[atlas] sync failed: ${err?.message || err}`);
      return { ok: false, error: err?.message || String(err) };
    }
  }

  async syncOrderCard(order, { eventType = 'order_updated', text = null, direction = 'in', author = 'Do-cu.me' } = {}) {
    if (!order?.orderId) return { ok: false, skipped: true };
    const ts = order.updatedAt || order.createdAt || new Date().toISOString();
    const externalMsgId =
      eventType === 'backfill'
        ? `docu:${order.orderId}:card`
        : `docu:${order.orderId}:event:${eventType}:${Date.now()}:${++this._eventSeq}`;
    return this.syncEvent({
      ...this._basePayload(order),
      externalMsgId,
      direction: direction === 'out' ? 'out' : 'in',
      text: text || summarizeItemsText(order),
      author: author || 'Do-cu.me',
      sentAt: ts,
      attachments: eventType === 'backfill' ? extractOrderDocumentAttachments(order, this.instance) : [],
    });
  }

  async syncClientMessage(order, message) {
    if (!order?.orderId || !message) return { ok: false, skipped: true };
    const attachments = extractTelegramAttachments(message, order.orderId, this.instance);
    const text = String(message.text || message.caption || (attachments.length ? '' : '[Повідомлення]'));
    const sentAt = message.date ? new Date(message.date * 1000).toISOString() : new Date().toISOString();
    return this.syncEvent({
      ...this._basePayload(order),
      externalMsgId: `docu:${order.orderId}:tg:${message.message_id}`,
      direction: 'in',
      text,
      author: extractClientName(order),
      sentAt,
      attachments,
    });
  }

  async syncManagerMessage(order, message, { authorName = null, fromAtlas = false } = {}) {
    if (!order?.orderId || !message || fromAtlas) return { ok: false, skipped: true };
    const attachments = extractTelegramAttachments(message, order.orderId, this.instance);
    const text = String(message.text || message.caption || (attachments.length ? '' : '[Повідомлення]'));
    const sentAt = message.date ? new Date(message.date * 1000).toISOString() : new Date().toISOString();
    const fromName =
      authorName ||
      [message.from?.first_name, message.from?.last_name].filter(Boolean).join(' ').trim() ||
      message.from?.username ||
      'Менеджер (Telegram)';
    return this.syncEvent({
      ...this._basePayload(order),
      externalMsgId: `docu:${order.orderId}:mgr:${message.message_id}`,
      direction: 'out',
      text,
      author: fromName,
      sentAt,
      attachments,
    });
  }

  async syncWebAppFiles(order, docs = []) {
    if (!order?.orderId) return { ok: false, skipped: true };
    const attachments = extractWebAppAttachments(docs, order.orderId, this.instance);
    if (!attachments.length) return { ok: false, skipped: true };
    return this.syncEvent({
      ...this._basePayload(order),
      externalMsgId: `docu:${order.orderId}:webapp:${attachments.length}:${order.updatedAt || Date.now()}`,
      direction: 'in',
      text: `Клієнт завантажив файли через Mini App (${attachments.length})`,
      author: extractClientName(order),
      sentAt: new Date().toISOString(),
      attachments,
    });
  }

  async syncAtlasFile(
    order,
    { fileName, mimeType, fileSize, caption = '', authorName = null, fileId = null, fileUniqueId = null } = {}
  ) {
    if (!order?.orderId) return { ok: false, skipped: true };
    const safeMime = mimeType || 'application/octet-stream';
    const attachments = fileId
      ? [
          {
            id: `docu:${order.orderId}:${fileUniqueId || fileId}`,
            name: fileName || 'document',
            type: guessAttachmentType(safeMime, fileName || ''),
            mimeType: safeMime,
            size: Number(fileSize || 0),
            ref: { kind: 'docume', instance: this.instance, orderId: String(order.orderId), fileId },
          },
        ]
      : [];
    const text = caption ? String(caption).trim() : `Файл: ${fileName || 'document'}`;
    return this.syncEvent({
      ...this._basePayload(order),
      externalMsgId: `docu:${order.orderId}:file:${Date.now()}`,
      direction: 'out',
      text,
      author: authorName || 'Менеджер (Atlas)',
      sentAt: new Date().toISOString(),
      attachments,
      meta: { fileName, mimeType: safeMime, fileSize },
    });
  }

  async syncAtlasDelivery(
    order,
    { fileName, mimeType, fileSize, caption, authorName, fileId = null, fileUniqueId = null, files = null } = {}
  ) {
    if (!order?.orderId) return { ok: false, skipped: true };
    const items =
      Array.isArray(files) && files.length > 0
        ? files
        : fileName || fileId
          ? [{ fileName, mimeType, fileSize, fileId, fileUniqueId }]
          : [];
    const attachments = [];
    for (const f of items) {
      if (!f?.fileId) continue;
      const safeMime = f.mimeType || 'application/octet-stream';
      const safeName = f.fileName || 'document';
      attachments.push({
        id: `docu:${order.orderId}:${f.fileUniqueId || f.fileId}`,
        name: safeName,
        type: guessAttachmentType(safeMime, safeName),
        mimeType: safeMime,
        size: Number(f.fileSize || 0),
        ref: { kind: 'docume', instance: this.instance, orderId: String(order.orderId), fileId: f.fileId },
      });
    }
    const fileNames = items.map((f) => f?.fileName).filter(Boolean).join(', ');
    const baseLabel = fileNames || fileName || 'document';
    return this.syncEvent({
      ...this._basePayload(order),
      externalMsgId: `docu:${order.orderId}:deliver:${Date.now()}`,
      direction: 'out',
      text: caption ? `Готовий переклад (${baseLabel}): ${caption}` : `Готовий переклад: ${baseLabel}`,
      author: authorName || 'Менеджер (Atlas)',
      sentAt: new Date().toISOString(),
      attachments,
      meta: {
        fileName: items[0]?.fileName || fileName,
        mimeType: items[0]?.mimeType || mimeType || 'application/octet-stream',
        fileSize: items.reduce((acc, f) => acc + Number(f?.fileSize || 0), 0) || fileSize,
        filesCount: items.length,
      },
    });
  }

  async backfillOrders(orders = []) {
    const list = Array.isArray(orders) ? orders : Array.from(orders || []);
    let synced = 0;
    let failed = 0;
    for (const order of list) {
      if (!order?.orderId) continue;
      const res = await this.syncOrderCard(order, { eventType: 'backfill' });
      if (res.ok) synced += 1;
      else failed += 1;
    }
    return { total: list.length, synced, failed };
  }
}
