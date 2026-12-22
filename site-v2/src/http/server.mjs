import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import zlib from 'node:zlib';
import { loadLegalMeta } from '../config/legal-meta.mjs';
import { renderLegalPageByPath } from './legal/index.mjs';
import { renderOrderPage, renderPayPage } from './pages.mjs';

const SECURITY_HEADERS = Object.freeze({
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'SAMEORIGIN',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
});

const MAX_JSON_BYTES = 256 * 1024;

function sendJson(res, statusCode, data, method = 'GET') {
  const body = Buffer.from(JSON.stringify(data), 'utf8');
  res.writeHead(statusCode, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  });
  res.end(method === 'HEAD' ? undefined : body);
}

function sendHtml(res, statusCode, html, method = 'GET') {
  const body = Buffer.from(html, 'utf8');
  res.writeHead(statusCode, {
    ...SECURITY_HEADERS,
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  });
  res.end(method === 'HEAD' ? undefined : body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_JSON_BYTES) {
        reject(Object.assign(new Error('Payload too large'), { statusCode: 413 }));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        reject(Object.assign(new Error('Invalid JSON'), { statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function checkBearer(headerValue, expectedKey) {
  if (!expectedKey) return false;
  const raw = String(headerValue || '');
  if (!raw.toLowerCase().startsWith('bearer ')) return false;
  const actual = raw.slice(7).trim();
  const a = Buffer.from(actual, 'utf8');
  const b = Buffer.from(expectedKey, 'utf8');
  return a.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * Creates a zero-dependency HTTP server that serves the pre-gzipped Do-cu.me v2
 * landing page plus live order creation, test WayForPay checkout, /order & /pay
 * pages, and the fallback GET /api/v1/orders/<token> endpoint for @docu_me_bot.
 */
export function createSiteServer({ publicDir, orderService = null, config = {} }) {
  const indexPath = path.join(publicDir, 'index.html');
  const rawHtml = fs.readFileSync(indexPath);
  const gzipHtml = zlib.gzipSync(rawHtml, { level: 6 });
  const etag = `"${crypto.createHash('sha256').update(rawHtml).digest('hex').slice(0, 16)}"`;

  const bridgePath = path.join(publicDir, 'site-v2-bridge.js');
  const bridgeJs = fs.existsSync(bridgePath) ? fs.readFileSync(bridgePath) : null;

  const enableTestPayment = config.enableTestPayment ?? true;
  const siteApiKey = String(config.siteApiKey || '').trim();
  const supportEmail = String(config.supportEmail || 'support@do-cu.me').trim();
  const legalMeta = loadLegalMeta(process.env, config.legalMeta || {});

  const server = http.createServer(async (req, res) => {
    const method = req.method || 'GET';
    const urlObj = new URL(req.url || '/', 'http://localhost');
    const urlPath = urlObj.pathname;

    try {
      if (method === 'GET' || method === 'HEAD') {
        if (urlPath === '/api/health/live') {
          sendJson(res, 200, { ok: true, service: 'docume-v2-site' }, method);
          return;
        }

        if (urlPath === '/api/health/ready') {
          sendJson(
            res,
            200,
            {
              ok: true,
              service: 'docume-v2-site',
              templateBytes: rawHtml.length,
              gzipBytes: gzipHtml.length,
              ordersInStore: orderService?.store?.size?.() ?? 0,
              botWebhookConfigured: Boolean(orderService?.botClient?.isConfigured?.()),
              testPaymentEnabled: Boolean(enableTestPayment),
            },
            method
          );
          return;
        }

        if (urlPath === '/assets/site-v2-bridge.js' && bridgeJs) {
          res.writeHead(200, {
            ...SECURITY_HEADERS,
            'Content-Type': 'application/javascript; charset=utf-8',
            'Content-Length': bridgeJs.length,
            'Cache-Control': 'public, max-age=300',
          });
          res.end(method === 'HEAD' ? undefined : bridgeJs);
          return;
        }

        if (urlPath === '/' || urlPath === '/index.html') {
          const ifNoneMatch = String(req.headers['if-none-match'] || '').trim();
          if (ifNoneMatch === etag) {
            res.writeHead(304, {
              ...SECURITY_HEADERS,
              ETag: etag,
              'Cache-Control': 'public, max-age=300',
            });
            res.end();
            return;
          }

          const acceptEncoding = String(req.headers['accept-encoding'] || '');
          const useGzip = acceptEncoding.includes('gzip');
          const payload = useGzip ? gzipHtml : rawHtml;

          const headers = {
            ...SECURITY_HEADERS,
            'Content-Type': 'text/html; charset=utf-8',
            'Content-Length': payload.length,
            'Cache-Control': 'public, max-age=300',
            ETag: etag,
            Vary: 'Accept-Encoding',
          };
          if (useGzip) headers['Content-Encoding'] = 'gzip';

          res.writeHead(200, headers);
          res.end(method === 'HEAD' ? undefined : payload);
          return;
        }

        const legalHtml = renderLegalPageByPath(urlPath, legalMeta);
        if (legalHtml !== null) {
          const body = Buffer.from(legalHtml, 'utf8');
          res.writeHead(200, {
            ...SECURITY_HEADERS,
            'Content-Type': 'text/html; charset=utf-8',
            'Content-Length': body.length,
            'Cache-Control': 'public, max-age=300',
          });
          res.end(method === 'HEAD' ? undefined : body);
          return;
        }

        if (orderService && urlPath.startsWith('/api/v1/orders/')) {
          if (!checkBearer(req.headers.authorization, siteApiKey)) {
            sendJson(res, 401, { ok: false, error: 'Unauthorized' }, method);
            return;
          }
          const token = decodeURIComponent(urlPath.slice('/api/v1/orders/'.length));
          const order = await orderService.getOrderByToken(token);
          if (!order) {
            sendJson(res, 404, { ok: false, error: 'Order not found' }, method);
            return;
          }
          sendJson(
            res,
            200,
            orderService.toContractJson(order, order.status === 'paid' ? 'order.paid' : 'order.created'),
            method
          );
          return;
        }

        if (orderService && urlPath.startsWith('/order/')) {
          const token = decodeURIComponent(urlPath.slice('/order/'.length));
          const order = await orderService.getOrderByToken(token);
          if (!order) {
            sendHtml(res, 404, '<h1>Замовлення не знайдено</h1><p><a href="/">На головну</a></p>', method);
            return;
          }
          sendHtml(res, 200, renderOrderPage(order, orderService.buildLinks(order), { supportEmail }), method);
          return;
        }

        if (orderService && urlPath.startsWith('/pay/')) {
          const token = decodeURIComponent(urlPath.slice('/pay/'.length));
          const order = await orderService.getOrderByToken(token);
          if (!order) {
            sendHtml(res, 404, '<h1>Замовлення не знайдено</h1><p><a href="/">На головну</a></p>', method);
            return;
          }
          const links = orderService.buildLinks(order);
          if (order.status === 'paid') {
            res.writeHead(302, { ...SECURITY_HEADERS, Location: links.paidBotUrl });
            res.end();
            return;
          }
          sendHtml(res, 200, renderPayPage(order, links, { enableTestPayment }), method);
          return;
        }
      }

      if (method === 'POST' && orderService) {
        if (urlPath === '/api/orders') {
          const body = await readJsonBody(req);
          const result = await orderService.createOrder(body);
          sendJson(res, 201, {
            ok: true,
            order: result.contract,
            links: result.links,
            botSynced: result.botSynced,
            botSyncError: result.botSyncError,
          });
          return;
        }

        const testPayMatch = urlPath.match(/^\/api\/orders\/([^/]+)\/test-pay$/);
        if (testPayMatch) {
          if (!enableTestPayment) {
            sendJson(res, 403, { ok: false, error: 'Test payment is disabled' });
            return;
          }
          const token = decodeURIComponent(testPayMatch[1]);
          const result = await orderService.confirmTestPayment(token);
          sendJson(res, 200, {
            ok: true,
            alreadyPaid: result.alreadyPaid,
            order: result.contract,
            links: result.links,
            botSynced: result.botSynced,
            botSyncError: result.botSyncError,
          });
          return;
        }
      }

      sendJson(res, 404, { ok: false, error: 'Not found' }, method);
    } catch (err) {
      const code = err?.statusCode || 500;
      sendJson(res, code, { ok: false, error: code === 500 ? 'Internal server error' : err.message }, method);
    }
  });

  return { server, etag, templateBytes: rawHtml.length, gzipBytes: gzipHtml.length };
}
