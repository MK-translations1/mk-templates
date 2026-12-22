import http from 'node:http';
import crypto from 'node:crypto';
import { verifySiteWebhook } from '../integrations/webhook-auth.mjs';

const MAX_JSON_BYTES = 1024 * 1024; // 1 MB

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_JSON_BYTES) {
        reject(Object.assign(new Error('Payload too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, data) {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function timingSafeMatch(actual, expected) {
  const bufA = Buffer.from(String(actual || ''), 'utf8');
  const bufB = Buffer.from(String(expected || ''), 'utf8');
  return bufA.length > 0 && bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

const SITE_WEBHOOK_ROUTES = new Set(['order-created', 'order-paid', 'order-updated', 'order-cancelled']);

/**
 * Creates the HTTP server handling health checks, Do-cu.me v2 site webhooks,
 * Telegram Mini App upload routes, and optional Telegram webhook updates.
 */
export function createHttpServer({ config, store, siteWebhookHandler, botRouter, webappHandler = null }) {
  return http.createServer(async (req, res) => {
    const urlObj = new URL(req.url || '/', 'http://localhost');
    const urlPath = urlObj.pathname;

    try {
      if (req.method === 'GET' && urlPath === '/api/health/live') {
        sendJson(res, 200, { ok: true, service: 'docume-v2-telegram-bot' });
        return;
      }

      if (req.method === 'GET' && urlPath === '/api/health/ready') {
        sendJson(res, 200, {
          ok: true,
          telegramConfigured: Boolean(config.telegramBotToken),
          managerGroupConfigured: Boolean(config.managerGroupId),
          siteWebhookConfigured: Boolean(config.siteWebhookSecret),
          zohoEnabled: Boolean(config.zoho?.enabled),
          zohoEnv: config.zoho?.enabled ? (config.zoho?.env || 'production') : 'dry-run',
          webappConfigured: Boolean(config.webappBaseUrl),
          ordersInStore: store?.ordersById?.size ?? 0,
        });
        return;
      }

      if (webappHandler && (urlPath === '/webapp/upload' || urlPath.startsWith('/api/v1/webapp/'))) {
        const result = await webappHandler.handle(req, urlObj);
        if (result) {
          if (result.json !== undefined) {
            sendJson(res, result.statusCode || 200, result.json);
            return;
          }
          const bodyStr = String(result.body || '');
          res.writeHead(result.statusCode || 200, {
            'Content-Type': result.contentType || 'text/plain; charset=utf-8',
            'Content-Length': Buffer.byteLength(bodyStr),
          });
          res.end(bodyStr);
          return;
        }
      }

      if (req.method === 'POST' && urlPath.startsWith('/api/v1/webhooks/')) {
        const routeName = urlPath.slice('/api/v1/webhooks/'.length);

        if (routeName === 'telegram') {
          if (config.telegramWebhookSecret) {
            const tgSecret = req.headers['x-telegram-bot-api-secret-token'];
            if (!timingSafeMatch(tgSecret, config.telegramWebhookSecret)) {
              sendJson(res, 401, { ok: false, error: 'Unauthorized Telegram webhook' });
              return;
            }
          }
          const rawBody = await readRawBody(req);
          const update = JSON.parse(rawBody || '{}');
          if (botRouter) {
            await botRouter.handleUpdate(update);
          }
          sendJson(res, 200, { ok: true });
          return;
        }

        if (SITE_WEBHOOK_ROUTES.has(routeName)) {
          const rawBody = await readRawBody(req);
          const auth = verifySiteWebhook(req.headers, rawBody, {
            secret: config.siteWebhookSecret,
            allowBearer: config.siteWebhookAllowBearer,
            maxSkewSeconds: config.siteWebhookMaxSkewSeconds,
          });
          if (!auth.ok) {
            sendJson(res, 401, { ok: false, error: auth.reason });
            return;
          }

          let payload;
          try {
            payload = JSON.parse(rawBody || '{}');
          } catch {
            sendJson(res, 400, { ok: false, error: 'Invalid JSON payload' });
            return;
          }

          const result = await siteWebhookHandler.handleEvent(routeName, payload);
          sendJson(res, 200, result);
          return;
        }
      }

      sendJson(res, 404, { ok: false, error: 'Not found' });
    } catch (err) {
      const code = err?.statusCode || 500;
      sendJson(res, code, { ok: false, error: code === 500 ? 'Internal server error' : err.message });
    }
  });
}
