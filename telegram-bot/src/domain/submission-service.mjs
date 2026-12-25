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
    const clientChatId = current.telegramUser?.id || chatIdOverride;

    if (this.zoho) {
      const zohoRes = await this.zoho.upsertOrder(current);
      if (zohoRes?.recordId && (zohoRes.recordId !== current.zohoRecordId || (zohoRes.contactId && !current.zohoContactId))) {
        current = await this.orderService.setZohoRecordId(current.orderId, zohoRes.recordId, zohoRes.contactId || null);
      }
    }

    for (const doc of current.documents || []) {
      let buffer = null;

      if (doc.source === 'webapp' && this.uploadStore && doc.storagePath) {
        buffer = await this.uploadStore.readFile(doc.storagePath);

        if (topicId && this.config.managerGroupId && !doc.topicRelayed && this.telegram?.sendDocumentBuffer) {
          const caption = `📎 Замовлення <b>#${current.orderId}</b> · ${doc.itemTitle || 'Документ'} (${doc.fileName})`;
          await this.telegram.sendDocumentBuffer(
            this.config.managerGroupId,
            buffer,
            doc.fileName,
            doc.mimeType || 'application/octet-stream',
            { messageThreadId: topicId, caption, parseMode: 'HTML' }
          );
          current = await this.orderService.markDocumentTopicRelayed(current.orderId, doc.id || doc.fileUniqueId);
        }
      }

      if (this.zoho && !doc.zohoAttached && current.zohoRecordId) {
        try {
          if (!buffer && doc.fileId && this.telegram?.downloadFile) {
            const downloaded = await this.telegram.downloadFile(doc.fileId);
            buffer = downloaded.buffer;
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
          if (err?.code === 'FILE_TOO_BIG' && clientChatId && this.telegram?.sendMessage) {
            await this.telegram.sendMessage(
              clientChatId,
              formatFileTooBigMessage(this.config.supportEmail || 'support@do-cu.me')
            );
          }
        }
      }
    }

    await this.topicBridge.updateTopicStatus(
      current,
      `📎 <b>Документи отримано (${current.documents.length} файлів).</b>\n\n${formatManagerCard(current)}`
    );

    const webappDocs = (current.documents || []).filter((d) => d.source === 'webapp' && d.storagePath);
    if (webappDocs.length > 0 && this.atlasBridge) {
      await this.atlasBridge.syncWebAppFiles(current, webappDocs);
    }

    if (clientChatId && this.telegram?.sendMessage) {
      const orders = await this.orderService.listUserOrders(clientChatId);
      await this.telegram.sendMessage(clientChatId, formatDocsReceivedClient(current), {
        replyMarkup: inProgressKeyboard(current, orders.length),
      });
    }

    return current;
  }
}
