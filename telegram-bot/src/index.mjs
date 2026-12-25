import path from 'node:path';
import { loadConfig, validateConfig } from './config/env.mjs';
import { FileOrderStore } from './storage/file-store.mjs';
import { DiskUploadStore } from './storage/upload-store.mjs';
import { SiteClient } from './integrations/site-client.mjs';
import { TelegramClient } from './integrations/telegram-client.mjs';
import { ZohoCrmClient } from './integrations/zoho-crm.mjs';
import { AtlasBridge } from './integrations/atlas-bridge.mjs';
import { OrderService } from './domain/order-service.mjs';
import { SubmissionService } from './domain/submission-service.mjs';
import { TopicBridge } from './bot/topic-bridge.mjs';
import { BotRouter } from './bot/bot-router.mjs';
import { SiteWebhookHandler } from './http/site-webhook-handler.mjs';
import { WebAppHandler } from './webapp/webapp-handler.mjs';
import { AtlasApiHandler } from './http/atlas-api-handler.mjs';
import { createHttpServer } from './http/server.mjs';
import { StaleOrderMonitor } from './jobs/stale-order-monitor.mjs';

async function startPollingLoop({ telegram, botRouter, signal }) {
  let offset = 0;
  console.log('[telegram] Polling started');
  while (!signal.aborted) {
    try {
      const updates = await telegram.getUpdates(offset, 25);
      for (const upd of updates) {
        offset = Math.max(offset, upd.update_id + 1);
        await botRouter.handleUpdate(upd);
      }
    } catch (err) {
      if (signal.aborted) break;
      console.error('[telegram] Polling error:', err.message);
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}

async function main() {
  const config = loadConfig();
  const validation = validateConfig(config);
  for (const w of validation.warnings) {
    console.warn('[config] WARN:', w);
  }
  if (!validation.valid) {
    for (const e of validation.errors) {
      console.error('[config] ERROR:', e);
    }
    process.exit(1);
  }

  const stateFile = path.resolve(config.dataDir, 'state.json');
  const store = new FileOrderStore(stateFile);
  await store.init();
  const uploadStore = new DiskUploadStore(path.resolve(config.dataDir, 'uploads'), {
    maxFileBytes: config.maxWebappFileBytes,
  });

  const siteClient = new SiteClient(config);
  const telegram = new TelegramClient({
    botToken: config.telegramBotToken,
    maxFileBytes: config.maxTelegramFileBytes,
  });
  const zoho = new ZohoCrmClient(config.zoho);
  const atlasBridge = new AtlasBridge({
    ingestUrl: config.atlasIngestUrl,
    ingestSecret: config.atlasIngestSecret,
    instance: config.atlasInstance,
    zohoUrlTemplate: config.zohoUrlTemplate,
  });
  const orderService = new OrderService({ store, siteClient, config });
  const topicBridge = new TopicBridge({ telegram, orderService, atlasBridge, config });
  const submissionService = new SubmissionService({ orderService, telegram, topicBridge, zoho, uploadStore, atlasBridge, config });
  const botRouter = new BotRouter({ telegram, orderService, topicBridge, zoho, submissionService, atlasBridge, config });
  const siteWebhookHandler = new SiteWebhookHandler({ orderService, topicBridge, telegram, zoho, config });
  const webappHandler = new WebAppHandler({ orderService, uploadStore, submissionService, config });
  const atlasApiHandler = new AtlasApiHandler({
    config,
    store,
    orderService,
    telegram,
    uploadStore,
    managerHandlers: botRouter.managerHandlers,
    atlasBridge,
  });
  const staleMonitor = new StaleOrderMonitor({ store, orderService, topicBridge, telegram, config });

  const server = createHttpServer({ config, store, siteWebhookHandler, botRouter, webappHandler, atlasApiHandler });
  await new Promise((resolve) => server.listen(config.port, '0.0.0.0', resolve));
  console.log(`[http] Do-cu.me v2 bot server listening on :${config.port}`);

  if (atlasBridge.isConfigured()) {
    setTimeout(async () => {
      try {
        const orders = store.ordersById ? Array.from(store.ordersById.values()) : [];
        const res = await atlasBridge.backfillOrders(orders);
        console.log(`[atlas] startup backfill done: ${res.synced}/${res.total} synced, ${res.failed} failed`);
      } catch (err) {
        console.warn('[atlas] startup backfill error:', err?.message || err);
      }
    }, 10000).unref?.();
  }

  staleMonitor.start();

  const abortController = new AbortController();
  if (telegram.isConfigured()) {
    if (config.telegramMode === 'webhook' && config.telegramWebhookUrl) {
      await telegram.setWebhook(config.telegramWebhookUrl, config.telegramWebhookSecret);
      console.log(`[telegram] Webhook registered: ${config.telegramWebhookUrl}`);
    } else {
      startPollingLoop({ telegram, botRouter, signal: abortController.signal });
    }
  } else {
    console.log('[telegram] Bot token not set — running HTTP/webhook server only (dry-run ready)');
  }

  const shutdown = async () => {
    console.log('[app] Shutting down gracefully...');
    abortController.abort();
    staleMonitor.stop();
    await new Promise((resolve) => server.close(resolve));
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('[fatal]', err);
  process.exit(1);
});
