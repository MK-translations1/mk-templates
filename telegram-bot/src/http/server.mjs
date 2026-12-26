import http from 'node:http';
import crypto from 'node:crypto';
import { verifySiteWebhook } from '../integrations/webhook-auth.mjs';
import {
  buildCallbackAck,
  extractOrderIdFromReference,
  parseWayForPayBody,
  renderWayForPayCheckoutPage,
  verifyCallbackSignature,
} from '../integrations/wayforpay.mjs';
import { isPaidOrBeyond, ORDER_STATUS } from '../domain/order-states.mjs';

const MAX_JSON_BYTES = 1024 * 1024; // 1 MB

function readRawBody(req, maxBytes = MAX_JSON_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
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

function sendHtml(res, statusCode, html) {
  const body = Buffer.from(String(html || ''), 'utf8');
  res.writeHead(statusCode, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function timingSafeMatch(actual, expected) {
  const bufA = Buffer.from(String(actual || ''), 'utf8');
  const bufB = Buffer.from(String(expected || ''), 'utf8');
  return bufA.length > 0 && bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

function safeDecodeSegment(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw Object.assign(new Error('Invalid URL encoding'), { statusCode: 400 });
  }
}

function sanitizeHeaderFilename(name) {
  return encodeURIComponent(String(name || 'document').replace(/[\r\n"/\\]+/g, '_'));
}

const SITE_WEBHOOK_ROUTES = new Set(['order-created', 'order-paid', 'order-updated', 'order-cancelled']);

/**
 * Creates the HTTP server handling health checks, Do-cu.me v2 site webhooks,
 * Telegram Mini App upload routes, and optional Telegram webhook updates.
 */
export function createHttpServer({ config, store, siteWebhookHandler, botRouter, webappHandler = null, atlasApiHandler = null }) {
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
          wayforpayConfigured: Boolean(config.wayforpay?.enabled),
          ordersInStore: store?.ordersById?.size ?? 0,
        });
        return;
      }

      if (req.method === 'GET' && urlPath.startsWith('/pay/')) {
        const token = safeDecodeSegment(urlPath.slice('/pay/'.length)).replace(/\/+$/, '');
        const order = store?.getByToken ? await store.getByToken(token) : null;
        if (!order) {
          sendHtml(res, 404, '<h1>Замовлення не знайдено</h1>');
          return;
        }
        const botUsername = String(config.telegramBotUsername || 'docu_me_bot').replace(/^@/, '');
        const paidBotUrl = `https://t.me/${botUsername}?start=paid_${order.orderToken}`;
        if (order.status === ORDER_STATUS.CANCELLED || order.status === ORDER_STATUS.REFUNDED) {
          sendHtml(res, 410, '<h1>Замовлення скасовано</h1>');
          return;
        }
        if (isPaidOrBeyond(order.status)) {
          res.writeHead(302, { Location: paidBotUrl });
          res.end();
          return;
        }
        if (!config.wayforpay?.enabled) {
          sendHtml(res, 503, '<h1>Онлайн-оплата тимчасово недоступна</h1>');
          return;
        }
        const publicBase = String(config.webappBaseUrl || '').replace(/\/+$/, '');
        const html = renderWayForPayCheckoutPage(order, {
          merchantAccount: config.wayforpay.merchantAccount,
          secretKey: config.wayforpay.secretKey,
          domain: config.wayforpay.domain || 'do-cu.me',
          serviceUrl: `${publicBase}/api/v1/webhooks/wayforpay`,
          returnUrl: paidBotUrl,
        });
        sendHtml(res, 200, html);
        return;
      }

      if (atlasApiHandler && urlPath.startsWith('/api/v1/atlas/')) {
        const result = await atlasApiHandler.handle(req, urlObj, readRawBody);
        if (result) {
          if (result.json !== undefined) {
            sendJson(res, result.statusCode || 200, result.json);
            return;
          }
          if (result.buffer !== undefined) {
            res.writeHead(result.statusCode || 200, {
              'Content-Type': result.contentType || 'application/octet-stream',
              'Content-Length': result.buffer.length,
              ...(result.fileName ? { 'Content-Disposition': `inline; filename="${sanitizeHeaderFilename(result.fileName)}"` } : {}),
            });
            res.end(result.buffer);
            return;
          }
        }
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

        if (routeName === 'wayforpay') {
          if (!config.wayforpay?.enabled) {
            sendJson(res, 503, { ok: false, error: 'WayForPay is not configured' });
            return;
          }
          const rawBody = await readRawBody(req);
          const payload = parseWayForPayBody(rawBody, req.headers['content-type']);
          if (!verifyCallbackSignature(config.wayforpay.secretKey, payload)) {
            sendJson(res, 401, { ok: false, error: 'Invalid WayForPay signature' });
            return;
          }
          if (payload.transactionStatus === 'Approved') {
            if (payload.merchantAccount && String(payload.merchantAccount) !== String(config.wayforpay.merchantAccount)) {
              sendJson(res, 400, { ok: false, error: 'WayForPay merchantAccount mismatch' });
              return;
            }
            const orderId = extractOrderIdFromReference(payload.orderReference);
            const order =
              (siteWebhookHandler?.orderService?.getOrderById &&
                (await siteWebhookHandler.orderService.getOrderById(orderId))) ||
              (store?.getById ? await store.getById(orderId) : null);
            if (order) {
              const paidAmount = Number(payload.amount);
              const expectedAmount = Number(order.amount);
              const paidCurrency = String(payload.currency || '').trim().toUpperCase();
              const expectedCurrency = String(order.currency || 'UAH').trim().toUpperCase();
              if (!Number.isFinite(paidAmount) || Math.abs(paidAmount - expectedAmount) > 0.01 || (paidCurrency && paidCurrency !== expectedCurrency)) {
                console.error('[wayforpay] amount/currency mismatch', { orderId, paidAmount, expectedAmount, paidCurrency, expectedCurrency });
                sendJson(res, 400, { ok: false, error: 'WayForPay amount or currency mismatch' });
                return;
              }
              const incomingPayId = `wfp_${payload.authCode || payload.orderReference}`;
              if (isPaidOrBeyond(order.status) && order.paymentId && order.paymentId !== incomingPayId) {
                console.warn('[wayforpay] duplicate approved payment with different paymentId', { orderId, existing: order.paymentId, incoming: incomingPayId });
                try {
                  await siteWebhookHandler.topicBridge?.updateTopicStatus(
                    order,
                    `⚠️ <b>Повторна оплата WayForPay!</b>\nНовий платіж: <code>${incomingPayId}</code> (${paidAmount} ${paidCurrency || expectedCurrency}). Попередній: <code>${order.paymentId}</code>.`
                  );
                } catch (err) {
                  console.warn('[wayforpay] duplicate payment alert failed:', err?.message || err);
                }
              } else {
                const paidTs = Number(payload.processingDate) || Math.floor(Date.now() / 1000);
                await siteWebhookHandler.handleEvent('order-paid', {
                  event: 'order.paid',
                  event_id: `wfp_${payload.orderReference}_${payload.authCode || 'ok'}`,
                  order_id: order.orderId,
                  order_token: order.orderToken,
                  status: 'paid',
                  payment_id: incomingPayId,
                  paid_at: new Date(paidTs * 1000).toISOString(),
                  amount: paidAmount,
                  currency: paidCurrency || expectedCurrency,
                });
              }
            }
          } else if (payload.transactionStatus === 'Refunded' || payload.transactionStatus === 'Voided') {
            const orderId = extractOrderIdFromReference(payload.orderReference);
            const order =
              (siteWebhookHandler?.orderService?.getOrderById &&
                (await siteWebhookHandler.orderService.getOrderById(orderId))) ||
              (store?.getById ? await store.getById(orderId) : null);
            if (order) {
              await siteWebhookHandler.handleEvent('order-cancelled', {
                event: 'order.cancelled',
                event_id: `wfp_refund_${payload.orderReference}_${payload.authCode || payload.transactionStatus}`,
                order_id: order.orderId,
                order_token: order.orderToken,
                status: 'refunded',
              });
            }
          } else if (payload.transactionStatus === 'Declined' || payload.transactionStatus === 'Expired') {
            console.info('[wayforpay] non-approved status:', payload.transactionStatus, payload.orderReference);
          }
          sendJson(res, 200, buildCallbackAck(config.wayforpay.secretKey, payload.orderReference));
          return;
        }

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
      if (code === 500) {
        console.error('[http] 500', req.method, urlPath, err?.stack || err);
      }
      sendJson(res, code, { ok: false, error: code === 500 ? 'Internal server error' : err.message });
    }
  });
}
