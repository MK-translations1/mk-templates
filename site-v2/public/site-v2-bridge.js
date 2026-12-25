/* Do-cu.me v2 live checkout & Telegram bot bridge (non-invasive override) */
(function () {
  const BOT_USERNAME = 'docu_me_bot';
  let currentOrder = null;

  try {
    const saved = JSON.parse(localStorage.getItem('docu-active-order-v2') || 'null');
    if (saved && saved.order && saved.links) currentOrder = saved;
  } catch {}

  function saveCurrentOrder(data) {
    currentOrder = data;
    try {
      localStorage.setItem('docu-active-order-v2', JSON.stringify(data));
    } catch {}
  }

  function clearCurrentOrder() {
    currentOrder = null;
    try {
      localStorage.removeItem('docu-active-order-v2');
    } catch {}
  }

  function buildPayload(mailValue, consentChecked) {
    const items = [...cart.entries()].map(([docIndex, flags]) => ({
      docIndex,
      notarization: Boolean(flags[0]),
      bureauStamp: Boolean(flags[1]),
    }));
    return {
      email: String(mailValue || '').trim(),
      consentAccepted: Boolean(consentChecked),
      targetLang: typeof lang === 'string' && lang.trim() ? lang.trim() : 'Англійська',
      items,
    };
  }

  async function createOrderOnServer(mailValue, consentChecked) {
    const res = await fetch('/api/orders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildPayload(mailValue, consentChecked)),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      throw new Error(data.error || 'Не вдалося створити замовлення');
    }
    order = data.order.order_id;
    email = data.order.customer.email;
    saveCurrentOrder(data);
    return data;
  }

  window.manager = function managerLive() {
    const directUrl = `https://t.me/${BOT_USERNAME}?start=direct`;
    if (!cart.size) {
      show(
        'Звʼязок із менеджером',
        `<div class="note">Відкрийте чат у Telegram-боті <b>@${BOT_USERNAME}</b> — менеджер одразу відповість і допоможе з перекладом.</div>` +
          `<a class="primary" style="display:flex;align-items:center;justify-content:center;width:100%;margin-top:12px" href="${directUrl}" target="_blank" rel="noopener">💬 Відкрити чат з менеджером</a>`
      );
      return;
    }

    if (currentOrder?.links?.managerBotUrl && currentOrder.order?.amount === total()) {
      show(
        'Звʼязок із менеджером',
        `<div class="note">Ваше замовлення <b>#${escapeText(currentOrder.order.order_id)}</b> уже передано в бот.\n${escapeText(lines())}</div>` +
          `<a class="primary" style="display:flex;align-items:center;justify-content:center;width:100%;margin-top:12px" href="${escapeText(currentOrder.links.managerBotUrl)}" target="_blank" rel="noopener">💬 Перейти до менеджера в Telegram</a>` +
          btn('До оплати', 'checkout()', true)
      );
      return;
    }

    show(
      'Звʼязок із менеджером',
      `<div class="note">${escapeText(lines())}</div>` +
        `<form id="mgrForm"><label for="mgrMail">Ваш Email (щоб прикріпити кошик до замовлення)</label>` +
        `<input id="mgrMail" type="email" placeholder="name@example.com" required>` +
        `<label><input type="checkbox" required ${agreed ? 'checked' : ''}><span>Погоджуюся з <a href="/offer" target="_blank" rel="noopener" style="text-decoration:underline">Публічною офертою</a> та <a href="/privacy" target="_blank" rel="noopener" style="text-decoration:underline">Політикою конфіденційності</a>.</span></label>` +
        `<button class="primary" type="submit">💬 Передати кошик і відкрити чат</button></form>` +
        `<div id="mgrErr" role="alert" style="color:#b91c1c;font-size:14px;margin-top:8px"></div>` +
        `<a class="secondary" style="display:flex;align-items:center;justify-content:center;width:100%;margin-top:10px" href="${directUrl}" target="_blank" rel="noopener">Написати без привʼязки кошика</a>`
    );

    const form = content.querySelector('#mgrForm');
    form.elements[0].value = email;
    form.oninput = () => {
      email = form.elements[0].value;
      agreed = form.elements[1].checked;
    };
    form.onsubmit = async (e) => {
      e.preventDefault();
      const submitBtn = form.querySelector('button[type="submit"]');
      const errBox = content.querySelector('#mgrErr');
      submitBtn.disabled = true;
      submitBtn.textContent = 'Передаємо в бот...';
      errBox.textContent = '';
      try {
        const data = await createOrderOnServer(form.elements[0].value, form.elements[1].checked);
        show(
          'Замовлення передано в бот',
          `<div class="note">Замовлення <b>#${escapeText(data.order.order_id)}</b> створено. Натисніть кнопку нижче, щоб відкрити діалог із менеджером.</div>` +
            `<a class="primary" style="display:flex;align-items:center;justify-content:center;width:100%;margin-top:12px" href="${escapeText(data.links.managerBotUrl)}" target="_blank" rel="noopener">💬 Відкрити чат в @${BOT_USERNAME}</a>` +
            btn('Оплатити зараз', 'checkout()', true)
        );
      } catch (err) {
        errBox.textContent = err.message || 'Не вдалося створити замовлення';
        submitBtn.disabled = false;
        submitBtn.textContent = '💬 Передати кошик і відкрити чат';
      }
    };
  };

  function showWayForPayModal(data) {
    const syncNote = data.botSynced
      ? `Замовлення #${data.order.order_id} уже передано в Telegram-бот.`
      : `Замовлення #${data.order.order_id} збережено (повторна синхронізація при оплаті).`;
    show(
      'WayForPay · тестова оплата',
      `<div class="note">Замовлення № ${escapeText(data.order.order_id)} · ${escapeText(money(data.order.amount))}\n${escapeText(syncNote)}\nІмітація оплати: кошти не списуються.</div>` +
        `<button id="wfpOkBtn" class="primary" type="button">✅ Успішна оплата (тест)</button>` +
        `<button class="secondary" type="button" onclick="checkout(true)">❌ Помилка оплати</button>` +
        `<a class="secondary" style="display:flex;align-items:center;justify-content:center;width:100%;margin-top:10px" href="${escapeText(data.links.managerBotUrl)}" target="_blank" rel="noopener">💬 Спершу поговорю з менеджером</a>` +
        `<div id="wfpErr" role="alert" style="color:#b91c1c;font-size:14px;margin-top:8px"></div>`
    );

    const okBtn = content.querySelector('#wfpOkBtn');
    okBtn.onclick = async () => {
      const errBox = content.querySelector('#wfpErr');
      okBtn.disabled = true;
      okBtn.textContent = 'Підтверджуємо оплату в боті...';
      errBox.textContent = '';
      try {
        const res = await fetch(`/api/orders/${encodeURIComponent(data.order.order_token)}/test-pay`, {
          method: 'POST',
        });
        const paidData = await res.json();
        if (!res.ok || !paidData.ok) {
          throw new Error(paidData.error || 'Помилка підтвердження оплати');
        }
        saveCurrentOrder(paidData);
        window.paid();
      } catch (err) {
        errBox.textContent = err.message || 'Не вдалося підтвердити оплату';
        okBtn.disabled = false;
        okBtn.textContent = '✅ Успішна оплата (тест)';
      }
    };
  }

  window.checkout = function checkoutLive(error = false) {
    if (!cart.size) {
      basket();
      return;
    }
    show(
      'Куди надіслати замовлення?',
      `<div class="note">${escapeText(lines())}</div>` +
        (error ? '<b role="alert">Оплата не пройшла. Кошик збережено — спробуй ще раз або напиши менеджеру.</b>' : '') +
        `<form id="chkForm"><label for="mail">Твій email</label><small>Сюди надійде дублікат замовлення.</small>` +
        `<input id="mail" type="email" placeholder="name@example.com" required>` +
        `<label><input type="checkbox" required ${agreed ? 'checked' : ''}><span>Погоджуюся з <a href="/offer" target="_blank" rel="noopener" style="text-decoration:underline">Публічною офертою</a> та <a href="/privacy" target="_blank" rel="noopener" style="text-decoration:underline">Політикою конфіденційності</a>.</span></label>` +
        `<button class="primary" type="submit">Оплатити зараз</button></form>` +
        `<div id="chkErr" role="alert" style="color:#b91c1c;font-size:14px;margin-top:8px"></div>` +
        btn('Спершу поговорю з менеджером', 'manager()', true) +
        btn('Редагувати кошик', 'basket()', true)
    );

    const form = content.querySelector('#chkForm');
    form.elements[0].value = email;
    form.oninput = () => {
      email = form.elements[0].value;
      agreed = form.elements[1].checked;
    };
    form.onsubmit = async (e) => {
      e.preventDefault();
      const submitBtn = form.querySelector('button[type="submit"]');
      const errBox = content.querySelector('#chkErr');
      submitBtn.disabled = true;
      submitBtn.textContent = 'Створюємо замовлення...';
      errBox.textContent = '';
      try {
        const data = await createOrderOnServer(form.elements[0].value, form.elements[1].checked);
        if (data.paymentMode === 'wayforpay' && data.links?.payUrl) {
          window.location.href = data.links.payUrl;
          return;
        }
        showWayForPayModal(data);
      } catch (err) {
        errBox.textContent = err.message || 'Помилка створення замовлення';
        submitBtn.disabled = false;
        submitBtn.textContent = 'Оплатити зараз';
      }
    };
  };

  window.paid = function paidLive() {
    if (!currentOrder?.links?.paidBotUrl) return;
    const o = currentOrder.order;
    const links = currentOrder.links;
    show(
      'Оплачено · тест успішний',
      `<div class="note">Замовлення № ${escapeText(o.order_id)} · ${escapeText(money(o.amount))}\nСтатус уже передано в Telegram-бот @${BOT_USERNAME} та в Zoho CRM (Sandbox).</div>` +
        `<p style="margin:10px 0 4px;font-size:15px">Залишився один крок: натисніть кнопку нижче, щоб надіслати фото або PDF документів у бот:</p>` +
        `<a class="primary" style="display:flex;align-items:center;justify-content:center;width:100%;margin-top:12px" href="${escapeText(links.paidBotUrl)}" target="_blank" rel="noopener">📎 Надіслати документи в @${BOT_USERNAME}</a>` +
        `<a class="secondary" style="display:flex;align-items:center;justify-content:center;width:100%;margin-top:10px" href="${escapeText(links.orderUrl)}" target="_blank" rel="noopener">📄 Сторінка статусу замовлення</a>` +
        btn('Переглянути лист', 'letter()', true) +
        btn('Нове замовлення', 'resetOrder()', true)
    );
  };

  window.letter = function letterLive() {
    if (!currentOrder?.links?.paidBotUrl) return;
    const o = currentOrder.order;
    const links = currentOrder.links;
    show(
      'Дублікат листа (демо)',
      `<span>Кому — ${escapeText(o.customer?.email || email)}</span>` +
        `<div class="note">Оплату за замовлення № ${escapeText(o.order_id)} отримано (${escapeText(money(o.amount))}).\n${escapeText(lines())}</div>` +
        `<a class="primary" style="display:flex;align-items:center;justify-content:center;width:100%;margin-top:12px" href="${escapeText(links.paidBotUrl)}" target="_blank" rel="noopener">📎 Надіслати документи в Telegram</a>` +
        `<a class="secondary" style="display:flex;align-items:center;justify-content:center;width:100%;margin-top:10px" href="${escapeText(links.orderUrl)}" target="_blank" rel="noopener">📄 Відкрити статус замовлення</a>` +
        btn('Назад', 'paid()', true)
    );
  };

  const origReset = window.resetOrder;
  window.resetOrder = function resetOrderLive() {
    clearCurrentOrder();
    if (typeof origReset === 'function') origReset();
  };
})();
