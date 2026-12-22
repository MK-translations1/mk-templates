import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createSiteServer } from '../src/http/server.mjs';

const PUBLIC_DIR = path.resolve(process.cwd(), 'public');

async function startTestServer(config = {}) {
  const { server } = createSiteServer({ publicDir: PUBLIC_DIR, config });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    server,
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('GET /terms and /terms.html serve User Agreement with all 8 sections and default placeholders', async () => {
  const app = await startTestServer();
  try {
    for (const route of ['/terms', '/terms.html']) {
      const res = await fetch(`${app.baseUrl}${route}`);
      assert.equal(res.status, 200, `Expected 200 for ${route}`);
      assert.equal(res.headers.get('content-type'), 'text/html; charset=utf-8');
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(res.headers.get('x-frame-options'), 'SAMEORIGIN');
      const html = await res.text();
      assert.ok(html.includes('Угода користувача'));
      for (const heading of [
        '1. Про Сайт',
        '2. Замовлення та оплата',
        '3. Авторські права',
        '4. Інформація на Сайті',
        '5. Сторонні сервіси',
        '6. Персональні дані',
        '7. Зміни Угоди',
        '8. Контакти',
      ]) {
        assert.ok(html.includes(heading), `Missing section: ${heading}`);
      }
      assert.ok(html.includes('[НАЗВА ПРОДАВЦЯ]'));
      assert.ok(html.includes('[ДАТА]'));
      assert.ok(html.includes('[EMAIL]'));
      assert.ok(html.includes('[ТЕЛЕФОН]'));
      assert.ok(html.includes('href="/offer"'));
      assert.ok(html.includes('href="/privacy"'));
      assert.ok(html.includes('https://t.me/docu_me_bot'));
    }
  } finally {
    await app.close();
  }
});

test('GET /privacy and /privacy.html serve Privacy Policy with all 9 sections and default placeholders', async () => {
  const app = await startTestServer();
  try {
    for (const route of ['/privacy', '/privacy.html']) {
      const res = await fetch(`${app.baseUrl}${route}`);
      assert.equal(res.status, 200, `Expected 200 for ${route}`);
      const html = await res.text();
      assert.ok(html.includes('Політика конфіденційності'));
      for (const heading of [
        '1. Хто обробляє дані',
        '2. Які дані ми збираємо',
        '3. Для чого',
        '4. Підстава обробки',
        '5. Кому ми передаємо дані',
        '6. Скільки зберігаємо',
        '7. Ваші права',
        '8. Захист даних',
        '9. Зміни політики',
      ]) {
        assert.ok(html.includes(heading), `Missing section: ${heading}`);
      }
      assert.ok(html.includes('Передача даних за кордон'));
      assert.ok(html.includes('[НАЗВА ПРОДАВЦЯ]'));
      assert.ok(html.includes('[СТРОК]'));
      assert.ok(html.includes('[УТОЧНИТИ]'));
      assert.ok(html.includes('[EMAIL]'));
      assert.ok(html.includes('[N]'));
    }
  } finally {
    await app.close();
  }
});

test('GET /offer and /offer.html serve Public Offer with all 8 sections and default placeholders', async () => {
  const app = await startTestServer();
  try {
    for (const route of ['/offer', '/offer.html']) {
      const res = await fetch(`${app.baseUrl}${route}`);
      assert.equal(res.status, 200, `Expected 200 for ${route}`);
      const html = await res.text();
      assert.ok(html.includes('Публічна оферта'));
      assert.ok(html.includes('Договір про надання послуг письмового перекладу документів'));
      for (const heading of [
        '1. Загальні положення',
        '2. Предмет договору',
        '3. Оформлення та оплата замовлення',
        '4. Порядок надання послуг',
        '5. Права та обов’язки сторін',
        '6. Відповідальність',
        '7. Повернення коштів і персональні дані',
        '8. Інші умови',
      ]) {
        assert.ok(html.includes(heading), `Missing section: ${heading}`);
      }
      assert.ok(html.includes('[НАЗВА ПРОДАВЦЯ]'));
      assert.ok(html.includes('[ДАТА]'));
      assert.ok(html.includes('[ТЕРМІН]'));
      assert.ok(html.includes('[N]'));
    }
  } finally {
    await app.close();
  }
});

test('Legal pages substitute and HTML-escape custom legalMeta values', async () => {
  const app = await startTestServer({
    legalMeta: {
      sellerName: 'ФОП "Тест" <script>',
      effectiveDate: '22.12.2026',
      email: 'legal@do-cu.me',
      phone: '+380501112233',
      docsRetention: '30 днів',
      accountingRetentionNote: '3 роки',
      privacyResponseDays: '10',
      turnaroundDays: '1–2',
      correctionDays: '14',
    },
  });
  try {
    for (const route of ['/terms', '/privacy', '/offer']) {
      const res = await fetch(`${app.baseUrl}${route}`);
      assert.equal(res.status, 200);
      const html = await res.text();
      assert.ok(!html.includes('[НАЗВА ПРОДАВЦЯ]'), `Placeholder should be replaced on ${route}`);
      assert.ok(!html.includes('[ДАТА]'), `Date placeholder should be replaced on ${route}`);
      assert.ok(html.includes('ФОП &quot;Тест&quot; &lt;script&gt;'), `Seller name must be escaped on ${route}`);
      assert.ok(!html.includes('<script>'), `Raw script tag must never appear on ${route}`);
    }
    const termsHtml = await (await fetch(`${app.baseUrl}/terms`)).text();
    assert.ok(termsHtml.includes('mailto:legal@do-cu.me'));
    assert.ok(termsHtml.includes('tel:+380501112233'));

    const privacyHtml = await (await fetch(`${app.baseUrl}/privacy`)).text();
    assert.ok(privacyHtml.includes('30 днів'));
    assert.ok(privacyHtml.includes('3 роки'));
    assert.ok(privacyHtml.includes('протягом 10 днів'));

    const offerHtml = await (await fetch(`${app.baseUrl}/offer`)).text();
    assert.ok(offerHtml.includes('1–2 робочих днів'));
    assert.ok(offerHtml.includes('протягом 14 днів'));
  } finally {
    await app.close();
  }
});

test('Landing footer and checkout bridge link to /offer, /privacy, and /terms', async () => {
  const app = await startTestServer();
  try {
    const indexHtml = await (
      await fetch(`${app.baseUrl}/`, { headers: { 'Accept-Encoding': 'identity' } })
    ).text();
    assert.ok(indexHtml.includes('href="/offer"'), 'Footer must link to /offer');
    assert.ok(indexHtml.includes('href="/privacy"'), 'Footer must link to /privacy');
    assert.ok(indexHtml.includes('href="/terms"'), 'Footer must link to /terms');

    const bridgeJs = await (await fetch(`${app.baseUrl}/assets/site-v2-bridge.js`)).text();
    assert.ok(bridgeJs.includes('href="/offer"'), 'Bridge consent must link to /offer');
    assert.ok(bridgeJs.includes('href="/privacy"'), 'Bridge consent must link to /privacy');
  } finally {
    await app.close();
  }
});
