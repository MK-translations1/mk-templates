import { formatManagerCard, formatTopicTitle } from './messages.mjs';
import { managerTopicKeyboard } from './keyboards.mjs';

/**
 * Bridges private client conversations with dedicated Forum Topics
 * inside the manager supergroup.
 */
export class TopicBridge {
  constructor({ telegram, orderService, config = {} }) {
    this.telegram = telegram;
    this.orderService = orderService;
    this.managerGroupId = Number(config.managerGroupId || 0);
    this.zohoUrlTemplate = config.zohoUrlTemplate || '';
  }

  isGroupConfigured() {
    return Boolean(this.managerGroupId);
  }

  async ensureOrderTopic(order, { forceRefresh = false } = {}) {
    if (!this.isGroupConfigured() || !order) return null;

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
    return topicId;
  }

  async updateTopicStatus(order, noteText = null) {
    if (!this.isGroupConfigured() || !order?.topicId) return;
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

  async closeTopic(order) {
    if (!this.isGroupConfigured() || !order?.topicId) return;
    try {
      await this.updateTopicStatus(order);
      await this.telegram.closeForumTopic(this.managerGroupId, order.topicId);
    } catch {
      // Ignore if already closed
    }
  }

  async relayClientToManager(order, message) {
    if (!this.isGroupConfigured() || !order || !message) return null;
    const topicId = await this.ensureOrderTopic(order);
    return this.telegram.copyMessage(this.managerGroupId, message.chat.id, message.message_id, {
      message_thread_id: topicId,
    });
  }

  async relayManagerToClient(order, message) {
    if (!order?.telegramUser?.id || !message) return null;
    return this.telegram.copyMessage(order.telegramUser.id, message.chat.id, message.message_id);
  }
}
