function esc(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function renderLayout(title, bodyHtml) {
  return `<!doctype html>
<html lang="uk">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · DOCU</title>
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
<style>
  :root{--blue:#2445d6;--ink:#111827;--muted:#545c6d;--line:#e4e6eb;--bg:#f6f7fc;--ok:#0f766e;--ok-bg:#ecfdf5}
  *{box-sizing:border-box}
  body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 -apple-system,BlinkMacSystemFont,"Helvetica Neue",Arial,sans-serif;padding:24px 16px}
  .card{max-width:560px;margin:28px auto;background:#fff;border:1px solid var(--line);border-radius:20px;padding:28px;box-shadow:0 12px 36px rgba(17,24,39,.06)}
  .brand{display:inline-flex;align-items:center;gap:8px;font-weight:800;font-size:21px;letter-spacing:.02em;color:var(--ink);text-decoration:none;margin-bottom:18px}
  .brand svg{width:30px;height:30px;flex:none}
  .logo-dot{color:var(--blue)}
  .badge{display:inline-block;font-size:13px;font-weight:600;padding:4px 12px;border-radius:999px;background:#eef1ff;color:var(--blue);margin-bottom:10px}
  .badge.paid{background:var(--ok-bg);color:var(--ok)}
  h1{font-size:26px;line-height:1.2;margin:0 0 8px}
  .muted{color:var(--muted);font-size:14.5px;margin:0 0 18px}
  .items{border-top:1px solid var(--line);border-bottom:1px solid var(--line);padding:12px 0;margin:16px 0}
  .item{display:flex;justify-content:space-between;gap:12px;padding:6px 0;font-size:15px}
  .sum{display:flex;justify-content:space-between;font-weight:700;font-size:18px;margin-top:8px}
  .btn{display:flex;justify-content:center;align-items:center;width:100%;min-height:48px;border-radius:12px;font-weight:600;font-size:15px;text-decoration:none;border:1px solid transparent;cursor:pointer;margin-top:10px;padding:0 16px;font-family:inherit}
  .btn-primary{background:var(--blue);color:#fff}
  .btn-secondary{background:#fff;color:var(--ink);border-color:var(--line)}
  .btn-danger{background:#fef2f2;color:#b91c1c;border-color:#fecaca}
  .note{background:#f3f4f6;border-radius:12px;padding:12px 14px;font-size:14px;color:var(--muted);margin-top:14px}
  .err{color:#b91c1c;font-size:14px;margin-top:10px;display:none}
</style>
</head>
<body>
  <main class="card">
    <a class="brand" href="/"><svg viewBox="0 0 38 38" aria-hidden="true"><path fill="#2445D6" d="M10.5 2H23l9 9v20.5a4.5 4.5 0 0 1-4.5 4.5h-17A4.5 4.5 0 0 1 6 31.5v-25A4.5 4.5 0 0 1 10.5 2Z"/><path fill="#111E5C" d="M23 2v6.5A2.5 2.5 0 0 0 25.5 11H32L23 2Z"/><path fill="#FFFFFF" d="M19 11.8Q19.8 18.7 26.7 19.5Q19.8 20.3 19 27.2Q18.2 20.3 11.3 19.5Q18.2 18.7 19 11.8Z"/></svg><span class="logo-word">DOCU<span class="logo-dot">.</span>ME</span></a>
    ${bodyHtml}
  </main>
</body>
</html>`;
}

function renderItemsHtml(order) {
  const rows = (order.items || [])
    .map((item) => {
      const flags = [];
      if (item.notarization) flags.push('НЗ');
      if (item.bureau_stamp) flags.push('ПБ');
      const flagStr = flags.length ? ` [${flags.join(', ')}]` : '';
      return `<div class="item"><span>${esc(item.title)} (${esc(item.target_lang || '')})${esc(flagStr)}</span><strong>${esc(item.price)} ${esc(order.currency)}</strong></div>`;
    })
    .join('');
  return `<div class="items">${rows}<div class="sum"><span>Разом</span><span>${esc(order.amount)} ${esc(order.currency)}</span></div></div>`;
}

export function renderOrderPage(order, links, { supportEmail = 'support@do-cu.me' } = {}) {
  const isPaid = order.status === 'paid';
  const badge = isPaid
    ? '<span class="badge paid">Оплачено</span>'
    : '<span class="badge">Очікує оплати</span>';

  const actions = isPaid
    ? `<a class="btn btn-primary" href="${esc(links.paidBotUrl)}">📎 Надіслати документи в Telegram</a>
       <a class="btn btn-secondary" href="/">← Повернутися на сайт</a>
       <div class="note">Якщо у вас немає Telegram, надішліть фото або PDF документів на <strong>${esc(supportEmail)}</strong> із номером замовлення <strong>#${esc(order.orderId)}</strong>.</div>`
    : `<a class="btn btn-primary" href="${esc(links.payUrl)}">💳 Оплатити зараз (${esc(order.amount)} ${esc(order.currency)})</a>
       <a class="btn btn-secondary" href="${esc(links.managerBotUrl)}">💬 Зв'язатися з менеджером у Telegram</a>
       <a class="btn btn-secondary" href="/">← Повернутися на сайт</a>`;

  return renderLayout(
    `Замовлення #${order.orderId}`,
    `${badge}
     <h1>Замовлення #${esc(order.orderId)}</h1>
     <p class="muted">Email: ${esc(order.customer?.email || '—')}${order.paymentId ? ` · Оплата: ${esc(order.paymentId)}` : ''}</p>
     ${renderItemsHtml(order)}
     ${actions}`
  );
}

export function renderPayPage(order, links, { enableTestPayment = true } = {}) {
  const notice = enableTestPayment
    ? `<div class="note">Тестовий режим WayForPay: реальні кошти не списуються. Після натискання «Успішна оплата» бот одразу отримає підтвердження оплати, створить гілку в групі менеджерів та картку в Zoho CRM.</div>
       <button id="payBtn" class="btn btn-primary" type="button">✅ Успішна оплата (тест WayForPay)</button>
       <a class="btn btn-danger" href="${esc(links.orderUrl)}">❌ Скасувати / повернутися</a>
       <a class="btn btn-secondary" href="${esc(links.managerBotUrl)}">💬 Спершу поговорю з менеджером</a>
       <div id="payErr" class="err" role="alert"></div>
       <script>
         document.getElementById('payBtn').onclick = async function () {
           const btn = this;
           const errBox = document.getElementById('payErr');
           btn.disabled = true;
           btn.textContent = 'Підтверджуємо оплату...';
           errBox.style.display = 'none';
           try {
             const res = await fetch('/api/orders/${encodeURIComponent(order.orderToken)}/test-pay', { method: 'POST' });
             const data = await res.json();
             if (!res.ok || !data.ok) throw new Error(data.error || 'Помилка оплати');
             window.location.href = data.links.orderUrl;
           } catch (e) {
             errBox.textContent = e.message || 'Не вдалося виконати тестову оплату';
             errBox.style.display = 'block';
             btn.disabled = false;
             btn.textContent = '✅ Успішна оплата (тест WayForPay)';
           }
         };
       </script>`
    : `<div class="note">Онлайн-оплата тимчасово недоступна. Перейдіть до менеджера в Telegram для отримання рахунку.</div>
       <a class="btn btn-primary" href="${esc(links.managerBotUrl)}">💬 Отримати рахунок у менеджера</a>`;

  return renderLayout(
    `Оплата #${order.orderId}`,
    `<span class="badge">WayForPay · тестова оплата</span>
     <h1>Оплата замовлення #${esc(order.orderId)}</h1>
     <p class="muted">Email: ${esc(order.customer?.email || '—')}</p>
     ${renderItemsHtml(order)}
     ${notice}`
  );
}
