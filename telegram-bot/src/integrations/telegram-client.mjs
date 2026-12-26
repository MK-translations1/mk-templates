/**
 * Thin native-fetch wrapper over Telegram Bot API (including Forum Topics and file download).
 */
export class TelegramClient {
  constructor({ botToken, maxFileBytes = 20 * 1024 * 1024, fetchImpl = fetch } = {}) {
    this.botToken = botToken || '';
    this.maxFileBytes = maxFileBytes;
    this.fetch = fetchImpl;
    this.baseUrl = this.botToken ? `https://api.telegram.org/bot${this.botToken}` : '';
    this.fileBaseUrl = this.botToken ? `https://api.telegram.org/file/bot${this.botToken}` : '';
  }

  isConfigured() {
    return Boolean(this.botToken);
  }

  async callApi(method, payload = {}) {
    if (!this.baseUrl) {
      throw new Error('TELEGRAM_BOT_TOKEN не задан');
    }
    const res = await this.fetch(`${this.baseUrl}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      const err = new Error(`Telegram ${method} failed: ${data.description || res.status}`);
      err.telegramErrorCode = data.error_code;
      throw err;
    }
    return data.result;
  }

  sendMessage(chatId, text, options = {}) {
    const threadId = options.message_thread_id ?? options.messageThreadId;
    return this.callApi('sendMessage', {
      chat_id: chatId,
      text,
      parse_mode: options.parseMode || 'HTML',
      disable_web_page_preview: options.disablePreview ?? true,
      ...(threadId ? { message_thread_id: threadId } : {}),
      ...(options.replyMarkup ? { reply_markup: options.replyMarkup } : {}),
    });
  }

  editMessageText(chatId, messageId, text, options = {}) {
    return this.callApi('editMessageText', {
      chat_id: chatId,
      message_id: messageId,
      text,
      parse_mode: options.parseMode || 'HTML',
      disable_web_page_preview: options.disablePreview ?? true,
      ...(options.replyMarkup ? { reply_markup: options.replyMarkup } : {}),
    });
  }

  editMessageReplyMarkup(chatId, messageId, replyMarkup) {
    return this.callApi('editMessageReplyMarkup', {
      chat_id: chatId,
      message_id: messageId,
      reply_markup: replyMarkup || { inline_keyboard: [] },
    });
  }

  copyMessage(chatId, fromChatId, messageId, options = {}) {
    const threadId = options.message_thread_id ?? options.messageThreadId;
    return this.callApi('copyMessage', {
      chat_id: chatId,
      from_chat_id: fromChatId,
      message_id: messageId,
      ...(threadId ? { message_thread_id: threadId } : {}),
      ...(options.replyMarkup ? { reply_markup: options.replyMarkup } : {}),
    });
  }

  sendDocument(chatId, fileIdOrUrl, options = {}) {
    const threadId = options.message_thread_id ?? options.messageThreadId;
    return this.callApi('sendDocument', {
      chat_id: chatId,
      document: fileIdOrUrl,
      ...(options.caption ? { caption: options.caption } : {}),
      ...(options.parseMode ? { parse_mode: options.parseMode } : {}),
      ...(threadId ? { message_thread_id: threadId } : {}),
      ...(options.replyMarkup ? { reply_markup: options.replyMarkup } : {}),
    });
  }

  async sendDocumentBuffer(chatId, buffer, filename, mimeType = 'application/octet-stream', options = {}) {
    if (!this.baseUrl) {
      throw new Error('TELEGRAM_BOT_TOKEN не задан');
    }
    const threadId = options.message_thread_id ?? options.messageThreadId;
    const form = new FormData();
    form.append('chat_id', String(chatId));
    form.append('document', new Blob([buffer], { type: mimeType }), filename);
    if (options.caption) form.append('caption', options.caption);
    if (options.parseMode) form.append('parse_mode', options.parseMode);
    if (threadId) form.append('message_thread_id', String(threadId));
    if (options.replyMarkup) form.append('reply_markup', JSON.stringify(options.replyMarkup));

    const res = await this.fetch(`${this.baseUrl}/sendDocument`, {
      method: 'POST',
      body: form,
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      const err = new Error(`Telegram sendDocument failed: ${data.description || res.status}`);
      err.telegramErrorCode = data.error_code;
      throw err;
    }
    return data.result;
  }

  sendPhoto(chatId, fileIdOrUrl, options = {}) {
    const threadId = options.message_thread_id ?? options.messageThreadId;
    return this.callApi('sendPhoto', {
      chat_id: chatId,
      photo: fileIdOrUrl,
      ...(options.caption ? { caption: options.caption } : {}),
      ...(options.parseMode ? { parse_mode: options.parseMode } : {}),
      ...(threadId ? { message_thread_id: threadId } : {}),
      ...(options.replyMarkup ? { reply_markup: options.replyMarkup } : {}),
    });
  }

  answerCallbackQuery(callbackQueryId, text = '', showAlert = false) {
    return this.callApi('answerCallbackQuery', {
      callback_query_id: callbackQueryId,
      ...(text ? { text } : {}),
      show_alert: showAlert,
    });
  }

  createForumTopic(chatId, name) {
    return this.callApi('createForumTopic', {
      chat_id: chatId,
      name: String(name).slice(0, 128),
    });
  }

  editForumTopic(chatId, messageThreadId, name) {
    return this.callApi('editForumTopic', {
      chat_id: chatId,
      message_thread_id: messageThreadId,
      name: String(name).slice(0, 128),
    });
  }

  closeForumTopic(chatId, messageThreadId) {
    return this.callApi('closeForumTopic', {
      chat_id: chatId,
      message_thread_id: messageThreadId,
    });
  }

  reopenForumTopic(chatId, messageThreadId) {
    return this.callApi('reopenForumTopic', {
      chat_id: chatId,
      message_thread_id: messageThreadId,
    });
  }

  getFile(fileId) {
    return this.callApi('getFile', { file_id: fileId });
  }

  async downloadFile(fileId) {
    const fileInfo = await this.getFile(fileId);
    if (fileInfo.file_size && fileInfo.file_size > this.maxFileBytes) {
      const err = new Error('Файл перевищує ліміт Telegram (20 МБ)');
      err.code = 'FILE_TOO_BIG';
      throw err;
    }
    const res = await this.fetch(`${this.fileBaseUrl}/${fileInfo.file_path}`);
    if (!res.ok) {
      throw new Error(`Telegram file download failed: HTTP ${res.status}`);
    }
    const arrayBuffer = await res.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);
    if (buffer.byteLength > this.maxFileBytes) {
      const err = new Error('Файл перевищує ліміт Telegram (20 МБ)');
      err.code = 'FILE_TOO_BIG';
      throw err;
    }
    return {
      buffer,
      filePath: fileInfo.file_path,
      fileSize: buffer.byteLength,
    };
  }

  getUpdates(offset = 0, timeout = 25) {
    return this.callApi('getUpdates', {
      offset,
      timeout,
      allowed_updates: ['message', 'callback_query'],
    });
  }

  setWebhook(url, secretToken) {
    return this.callApi('setWebhook', {
      url,
      ...(secretToken ? { secret_token: secretToken } : {}),
      allowed_updates: ['message', 'callback_query'],
    });
  }
}
