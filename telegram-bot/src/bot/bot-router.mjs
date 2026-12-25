import { ClientHandlers } from './client-handlers.mjs';
import { ManagerHandlers } from './manager-handlers.mjs';

/**
 * Top-level Telegram Update router separating private client chats
 * from manager supergroup Forum Topics and routing callback queries.
 */
export class BotRouter {
  constructor({ telegram, orderService, topicBridge, zoho, submissionService = null, catalogService = null, atlasBridge = null, config = {} }) {
    this.managerGroupId = Number(config.managerGroupId || 0);
    this.clientHandlers = new ClientHandlers({
      telegram,
      orderService,
      topicBridge,
      zoho,
      submissionService,
      catalogService,
      config,
    });
    this.managerHandlers = new ManagerHandlers({ telegram, orderService, topicBridge, zoho, atlasBridge, config });
  }

  async handleUpdate(update) {
    if (!update) return;

    if (update.callback_query) {
      const chatId = Number(update.callback_query.message?.chat?.id || 0);
      if (this.managerGroupId && chatId === this.managerGroupId) {
        await this.managerHandlers.handleCallbackQuery(update.callback_query);
      } else {
        await this.clientHandlers.handleCallbackQuery(update.callback_query);
      }
      return;
    }

    if (update.message) {
      const chat = update.message.chat;
      if (chat?.type === 'private') {
        await this.clientHandlers.handleMessage(update.message);
      } else if (this.managerGroupId && Number(chat?.id) === this.managerGroupId) {
        await this.managerHandlers.handleGroupMessage(update.message);
      }
    }
  }
}
