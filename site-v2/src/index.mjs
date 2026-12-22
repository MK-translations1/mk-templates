import path from 'node:path';
import { loadConfig } from './config/env.mjs';
import { FileSiteOrderStore } from './storage/order-store.mjs';
import { BotWebhookClient } from './integrations/bot-webhook-client.mjs';
import { SiteOrderService } from './domain/order-service.mjs';
import { createSiteServer } from './http/server.mjs';

async function main() {
  const config = loadConfig();
  const store = new FileSiteOrderStore(path.join(config.dataDir, 'orders.json'));
  await store.init();

  const botClient = new BotWebhookClient({
    botApiBaseUrl: config.botApiBaseUrl,
    secret: config.siteWebhookSecret,
  });
  const orderService = new SiteOrderService({ store, botClient, config });
  const { server, templateBytes, gzipBytes } = createSiteServer({
    publicDir: config.publicDir,
    orderService,
    config,
  });

  server.listen(config.port, '0.0.0.0', () => {
    console.log(
      `[http] Do-cu.me v2 site listening on :${config.port} (template=${templateBytes}B, gzip=${gzipBytes}B, botWebhook=${botClient.isConfigured()}, testPay=${config.enableTestPayment})`
    );
  });

  const shutdown = () => {
    console.log('[app] Shutting down gracefully...');
    server.close(() => process.exit(0));
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('[fatal]', err);
  process.exit(1);
});
