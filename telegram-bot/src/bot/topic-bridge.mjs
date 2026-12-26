import { formatManagerCard, formatTopicTitle } from './messages.mjs';
import { managerTopicKeyboard } from './keyboards.mjs';

function stripHtmlTags(text) {
  return String(text || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .trim();
}

/**
 * Bridges private client conversations with dedicated Forum Topics
 * inside the manager supergroup.
 */
export class TopicBridge {
  constructor({ telegram, orderService, atlasBridge = null, config = {} }) {
    this.telegram = telegram;
    this.orderService = orderService;
    this.atlasBridge = atlasBridge;
    this.managerGroupId = Number(config.managerGroupId || 0);
    this.zohoUrlTemplate = config.zohoUrlTemplate || '';
  }

  isGroupConfigured() {
    return Boolean(this.managerGroupId);
  }

  async ensureOrderTopic(order, { forceRefresh = false } = {}) {
    if (!order) return null;
    if (!this.isGroupConfigured()) {
      await this.atlasBridge?.syncOrderCard(order, { eventType: 'ensure' });
      return null;
    }

    if (order.topicId) {
      if (forceRefresh) {
        await this.updateTopicStatus(order);
      }
      return order.topicId;
    }

    const topic = await this.telegram.createForumTopic(this.managerGroupId, formatTopicTitle(order));
    const topicId = topic.message_thread_id;
    const updated = await this.orderService.setTopicId(order.orderId, topicId);

    await this.telegram.sendMessage(
      this.managerGroupId,
      formatManagerCard(updated),
      {
        messageThreadId: topicId,
        replyMarkup: managerTopicKeyboard(updated, this.zohoUrlTemplate),
      }
    );
    await this.atlasBridge?.syncOrderCard(updated, { eventType: 'topic_created' });
    return topicId;
  }

  async updateTopicStatus(order, noteText = null, { skipAtlasSync = false } = {}) {
    if (!order) return;
    if (this.isGroupConfigured() && order.topicId) {
      try {
        await this.telegram.editForumTopic(this.managerGroupId, order.topicId, formatTopicTitle(order));
      } catch {
        // Ignore Telegram "TOPIC_NOT_MODIFIED" or harmless rename errors
      }
      if (noteText) {
        await this.telegram.sendMessage(this.managerGroupId, noteText, {
          messageThreadId: order.topicId,
          replyMarkup: managerTopicKeyboard(order, this.zohoUrlTemplate),
        });
      }
    }
    if (!skipAtlasSync && this.atlasBridge?.isConfigured?.()) {
      const cleanNote = noteText ? stripHtmlTags(noteText) : '';
      await this.atlasBridge.syncOrderCard(order, {
        eventType: 'status_updated',
        ...(cleanNote ? { text: cleanNote } : {}),
      });
    }
  }

  async closeTopic(order, { skipAtlasSync = false } = {}) {
    if (!order) return;
    if (!this.isGroupConfigured() || !order.topicId) {
      if (!skipAtlasSync && this.atlasBridge?.isConfigured?.()) {
        await this.atlasBridge.syncOrderCard(order, { eventType: 'status_updated' });
      }
      return;
    }
    try {
      await this.updateTopicStatus(order, null, { skipAtlasSync });
      await this.telegram.closeForumTopic(this.managerGroupId, order.topicId);
    } catch {
      // Ignore if already closed
    }
  }

  async relayClientToManager(order, message) {
    if (!order || !message) return null;
    if (!this.isGroupConfigured()) {
      await this.atlasBridge?.syncClientMessage(order, message);
      return null;
    }
    const topicId = await this.ensureOrderTopic(order);
    const isClosedState = order.status === 'COMPLETED' || order.status === 'CANCELLED' || order.status === 'REFUNDED';
    if (isClosedState && this.telegram.reopenForumTopic) {
      try {
        await this.telegram.reopenForumTopic(this.managerGroupId, topicId);
      } catch {
        // Ignore if topic is already open
      }
    }
    let copied;
    try {
      copied = await this.telegram.copyMessage(this.managerGroupId, message.chat.id, message.message_id, {
        message_thread_id: topicId,
      });
    } catch (err) {
      if (/TOPIC_CLOSED/i.test(String(err?.message || '')) && this.telegram.reopenForumTopic) {
        await this.telegram.reopenForumTopic(this.managerGroupId, topicId).catch(() => {});
        copied = await this.telegram.copyMessage(this.managerGroupId, message.chat.id, message.message_id, {
          message_thread_id: topicId,
        });
      } else {
        throw err;
      }
    }
    await this.atlasBridge?.syncClientMessage(order, message);
    return copied;
  }

  async relayManagerToClient(order, message) {
    if (!order?.telegramUser?.id || !message) return null;
    const res = await this.telegram.copyMessage(order.telegramUser.id, message.chat.id, message.message_id);
    await this.atlasBridge?.syncManagerMessage(order, message);
    return res;
  }
}
