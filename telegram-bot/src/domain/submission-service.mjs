import { ORDER_STATUS } from './order-states.mjs';
import { inProgressKeyboard } from '../bot/keyboards.mjs';
import { formatDocsReceivedClient, formatFileTooBigMessage, formatManagerCard } from '../bot/messages.mjs';

/**
 * Shared finalization pipeline for both Telegram chat uploads and Mini App (WebApp) uploads:
 * transitions status -> upserts Zoho CRM -> relays WebApp files to Manager Topic ->
 * attaches all files to Zoho -> updates topic card -> notifies client.
 */
export class SubmissionService {
  constructor({ orderService, telegram, topicBridge, zoho, uploadStore = null, atlasBridge = null, config = {} }) {
    this.orderService = orderService;
    this.telegram = telegram;
    this.topicBridge = topicBridge;
    this.zoho = zoho;
    this.uploadStore = uploadStore;
    this.atlasBridge = atlasBridge;
    this.config = config;
  }

  async finalize(orderId, { chatIdOverride = null } = {}) {
    let current = await this.orderService.getOrderById(orderId);
    if (!current) {
      throw new Error(`Заказ не найден: ${orderId}`);
    }

    if (current.status === ORDER_STATUS.PAID) {
      current = await this.orderService.transitionStatus(current.orderId, ORDER_STATUS.AWAITING_DOCS);
    }
    if (current.status === ORDER_STATUS.AWAITING_DOCS) {
      current = await this.orderService.markDocsSubmitted(current.orderId);
    }

    const topicId = await this.topicBridge.ensureOrderTopic(current);
    current = (await this.orderService.getOrderById(current.orderId)) || current;
    const clientChatId = current.telegramUser?.id || chatIdOverride;

    if (this.zoho) {
      try {
        const zohoRes = await this.zoho.upsertOrder(current);
        if (zohoRes?.recordId && (zohoRes.recordId !== current.zohoRecordId || (zohoRes.contactId && !current.zohoContactId))) {
          current = await this.orderService.setZohoRecordId(current.orderId, zohoRes.recordId, zohoRes.contactId || null);
        }
      } catch (err) {
        console.warn(`[submission][zoho] upsertOrder failed for ${current.orderId}:`, err?.message || err);
      }
    }

    const MAX_ZOHO_ATTACHMENT_BYTES = 20 * 1024 * 1024;
    const zohoFailedFiles = [];

    for (const doc of current.documents || []) {
      let buffer = null;

      if (doc.source === 'webapp' && this.uploadStore && doc.storagePath) {
        try {
          buffer = await this.uploadStore.readFile(doc.storagePath);
        } catch (err) {
          console.warn(`[submission][uploadStore] readFile failed for ${current.orderId}/${doc.fileName}:`, err?.message || err);
        }

        if (buffer && topicId && this.config.managerGroupId && !doc.topicRelayed && this.telegram?.sendDocumentBuffer) {
          try {
            const caption = `📎 Замовлення <b>#${current.orderId}</b> · ${doc.itemTitle || 'Документ'} (${doc.fileName})`;
            await this.telegram.sendDocumentBuffer(
              this.config.managerGroupId,
              buffer,
              doc.fileName,
              doc.mimeType || 'application/octet-stream',
              { messageThreadId: topicId, caption, parseMode: 'HTML' }
            );
            current = await this.orderService.markDocumentTopicRelayed(current.orderId, doc.id || doc.fileUniqueId);
          } catch (err) {
            console.warn(`[submission][telegram] topic relay failed for ${current.orderId}/${doc.fileName}:`, err?.message || err);
          }
        }
      }

      if (this.zoho && !doc.zohoAttached && current.zohoRecordId) {
        try {
          if (!buffer && doc.fileId && this.telegram?.downloadFile) {
            const downloaded = await this.telegram.downloadFile(doc.fileId);
            buffer = downloaded.buffer;
          }
          if (buffer && buffer.byteLength > MAX_ZOHO_ATTACHMENT_BYTES) {
            zohoFailedFiles.push(`${doc.fileName} (>20 МБ)`);
            continue;
          }
          if (buffer) {
            await this.zoho.uploadAttachment(
              current.zohoRecordId,
              doc.fileName,
              buffer,
              doc.mimeType || 'application/octet-stream'
            );
            current = await this.orderService.markDocumentAttached(current.orderId, doc.fileUniqueId || doc.id);
          }
        } catch (err) {
          console.warn(`[submission][zoho] uploadAttachment failed for ${current.orderId}/${doc.fileName}:`, err?.message || err);
          zohoFailedFiles.push(doc.fileName);
          if (err?.code === 'FILE_TOO_BIG' && clientChatId && this.telegram?.sendMessage) {
            try {
              await this.telegram.sendMessage(
                clientChatId,
                formatFileTooBigMessage(this.config.supportEmail || 'support@do-cu.me')
              );
            } catch (sendErr) {
              console.warn(`[submission][telegram] fileTooBig notice failed for ${current.orderId}:`, sendErr?.message || sendErr);
            }
          }
        }
      }
    }

    const zohoWarningNote = zohoFailedFiles.length
      ? `\n\n⚠️ Не вдалося прикріпити до Zoho CRM: ${zohoFailedFiles.join(', ')} (завантажте з цієї теми або Atlas).`
      : '';

    await this.topicBridge.updateTopicStatus(
      current,
      `📎 <b>Документи отримано (${current.documents.length} файлів).</b>\n\n${formatManagerCard(current)}${zohoWarningNote}`
    );

    const webappDocs = (current.documents || []).filter((d) => d.source === 'webapp' && d.storagePath);
    if (webappDocs.length > 0 && this.atlasBridge) {
      try {
        await this.atlasBridge.syncWebAppFiles(current, webappDocs);
      } catch (err) {
        console.warn(`[submission][atlas] syncWebAppFiles failed for ${current.orderId}:`, err?.message || err);
      }
    }

    if (clientChatId && this.telegram?.sendMessage) {
      try {
        const orders = await this.orderService.listUserOrders(clientChatId);
        await this.telegram.sendMessage(clientChatId, formatDocsReceivedClient(current), {
          replyMarkup: inProgressKeyboard(current, orders.length),
        });
      } catch (err) {
        console.warn(`[submission][telegram] client confirmation failed for ${current.orderId}:`, err?.message || err);
      }
    }

    return current;
  }
}
