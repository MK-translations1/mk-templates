/**
 * Renders the standalone Telegram Mini App HTML page for multi-page document upload
 * styled to match the DOCU v2 design system (Main.dc.html).
 */
export function renderUploadPage() {
  return `<!doctype html>
<html lang="uk">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no">
  <title>DOCU — Завантаження документів</title>
  <script src="https://telegram.org/js/telegram-web-app.js"></script>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link href="https://fonts.googleapis.com/css2?family=Manrope:wght@400;500;600;700&family=Unbounded:wght@600;700&display=swap" rel="stylesheet">
  <style>
    :root {
      --bg: #F6F4EF;
      --surface: #FFFFFF;
      --ink: #111827;
      --muted: #586070;
      --border: #E5E1D8;
      --primary: #2445D6;
      --tg: #1C6FA3;
      --green: #1F7A4D;
      --gold: #F2B84B;
      --danger: #B91C1C;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: 'Manrope', system-ui, -apple-system, sans-serif;
      background: var(--bg);
      color: var(--ink);
      padding-bottom: calc(96px + env(safe-area-inset-bottom, 0px));
    }
    .wrap { max-width: 560px; margin: 0 auto; padding: 16px; display: flex; flex-direction: column; gap: 14px; }
    .header {
      background: var(--surface);
      border-radius: 20px;
      padding: 16px 18px;
      border: 1px solid var(--border);
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 12px;
    }
    .brand { font-family: 'Unbounded', sans-serif; font-size: 16px; font-weight: 700; }
    .badge {
      padding: 6px 10px;
      border-radius: 999px;
      background: #E8F5EE;
      color: var(--green);
      font-size: 12px;
      font-weight: 700;
      white-space: nowrap;
    }
    .sub { font-size: 13px; color: var(--muted); margin-top: 4px; line-height: 1.45; }
    .card {
      background: var(--surface);
      border-radius: 20px;
      padding: 16px;
      border: 1px solid var(--border);
      display: flex;
      flex-direction: column;
      gap: 12px;
    }
    .card-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 8px; }
    .card-title { font-weight: 700; font-size: 15px; }
    .card-meta { font-size: 12px; color: var(--muted); margin-top: 2px; }
    .count-pill {
      font-size: 12px; font-weight: 700; padding: 4px 10px; border-radius: 999px;
      background: #F3F1EB; color: var(--ink); white-space: nowrap;
    }
    .count-pill.ok { background: #E8F5EE; color: var(--green); }
    .files-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(96px, 1fr)); gap: 10px; }
    .file-tile {
      position: relative;
      border-radius: 14px;
      background: #F6F4EF;
      border: 1px solid var(--border);
      padding: 8px;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      min-height: 92px;
      text-align: center;
      overflow: hidden;
    }
    .file-tile img { width: 100%; height: 64px; object-fit: cover; border-radius: 8px; }
    .file-name { font-size: 11px; font-weight: 600; color: var(--ink); margin-top: 4px; word-break: break-all; line-height: 1.25; }
    .del-btn {
      position: absolute; top: 4px; right: 4px;
      width: 24px; height: 24px; border-radius: 999px; border: none;
      background: rgba(17,24,39,0.8); color: #fff; font-weight: 700; cursor: pointer;
      display: flex; align-items: center; justify-content: center;
    }
    .upload-label {
      display: flex; align-items: center; justify-content: center; gap: 8px;
      min-height: 46px; border-radius: 14px; border: 2px dashed #B9B2A2;
      background: #FBFAF7; color: var(--primary); font-weight: 700; font-size: 14px; cursor: pointer;
      padding: 8px 12px;
    }
    .upload-label input { display: none; }
    .field-label { font-size: 13px; font-weight: 700; display: block; margin-bottom: 6px; }
    .input, .textarea {
      width: 100%; border-radius: 12px; border: 1px solid #D6D1C4;
      padding: 10px 12px; font-family: inherit; font-size: 14px; background: #fff;
    }
    .textarea { min-height: 74px; resize: vertical; }
    .seg { display: flex; gap: 8px; }
    .seg button {
      flex: 1; min-height: 42px; border-radius: 12px; border: 1px solid #D6D1C4;
      background: #fff; font-weight: 600; font-size: 13px; cursor: pointer; color: var(--ink);
    }
    .seg button.active { background: var(--ink); color: #fff; border-color: var(--ink); }
    .alert { padding: 12px 14px; border-radius: 14px; font-size: 13px; line-height: 1.45; font-weight: 600; }
    .alert.err { background: #FDE8E6; color: #8A1C12; }
    .alert.warn { background: #FDF1D8; color: #6B4300; }
    .alert.ok { background: #E8F5EE; color: var(--green); }
    .footer-bar {
      position: fixed; left: 0; right: 0; bottom: 0;
      background: rgba(246,244,239,0.95); backdrop-filter: blur(8px);
      border-top: 1px solid var(--border); padding: 12px 16px calc(12px + env(safe-area-inset-bottom, 0px));
    }
    .submit-btn {
      width: 100%; max-width: 528px; margin: 0 auto; display: block;
      min-height: 52px; border-radius: 16px; border: none;
      background: var(--green); color: #fff; font-weight: 700; font-size: 15px; cursor: pointer;
    }
    .submit-btn:disabled { opacity: 0.55; cursor: not-allowed; }
  </style>
</head>
<body>
  <div class="wrap" id="app">
    <div class="header">
      <div>
        <div class="brand">DOCU · Завантаження</div>
        <div class="sub" id="orderMeta">Завантажуємо дані замовлення…</div>
      </div>
      <div class="badge" id="orderBadge">Оплачено</div>
    </div>

    <div id="statusBox"></div>
    <div id="itemsContainer"></div>

    <div class="card" id="deliveryCard" style="display:none">
      <div class="card-head">
        <div>
          <div class="card-title">📦 Доставка паперового оригіналу</div>
          <div class="card-meta" id="deliveryHint">Потрібно для замовлення з НЗ</div>
        </div>
      </div>
      <div class="seg">
        <button type="button" id="modeNpBtn" class="active">Нова Пошта</button>
        <button type="button" id="modePickupBtn">Самовивіз із офісу</button>
      </div>
      <div id="npFields" style="display:flex; flex-direction:column; gap:10px">
        <input class="input" id="npFullName" placeholder="ПІБ отримувача">
        <input class="input" id="npPhone" type="tel" placeholder="Телефон (+380...)">
        <input class="input" id="npBranch" placeholder="Місто та № відділення / поштомату">
      </div>
    </div>

    <div class="card" id="commentCard" style="display:none">
      <label class="field-label" for="translatorComment">💬 Коментар перекладачу (необов'язково)</label>
      <textarea class="textarea" id="translatorComment" placeholder="Наприклад: написання ПІБ латиницею як у закордонному паспорті…"></textarea>
    </div>
  </div>

  <div class="footer-bar">
    <button class="submit-btn" id="submitBtn" type="button" disabled>✅ Надіслати документи на переклад</button>
  </div>

  <script>
    (function () {
      const tg = window.Telegram && window.Telegram.WebApp;
      if (tg) {
        tg.ready();
        tg.expand();
        if (tg.MainButton) tg.MainButton.hide();
      }

      const qs = new URLSearchParams(window.location.search);
      const token = qs.get('token') || '';
      const initData = (tg && tg.initData) ? tg.initData : (qs.get('initData') || '');

      let order = null;
      let deliveryMode = 'nova_poshta';
      let isBusy = false;
      let didPrefill = false;
      const previewUrls = new Map();

      const el = (id) => document.getElementById(id);
      const showAlert = (msg, type) => {
        const box = el('statusBox');
        box.textContent = '';
        if (!msg) return;
        const div = document.createElement('div');
        div.className = 'alert ' + (type || '');
        div.textContent = String(msg);
        box.appendChild(div);
      };

      const api = async (path, opts) => {
        const headers = Object.assign({ 'X-Telegram-Init-Data': initData }, (opts && opts.headers) || {});
        const res = await fetch(path, Object.assign({}, opts, { headers }));
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
        return data;
      };

      const updateSubmitLabel = () => {
        const total = order ? order.documents.length : 0;
        const label = '✅ Надіслати документи на переклад (' + total + ')';
        el('submitBtn').textContent = label;
        el('submitBtn').disabled = isBusy || !order || total === 0;
      };

      const render = () => {
        if (!order) return;
        el('orderMeta').textContent = 'Замовлення #' + order.orderId + ' · ' + order.amount + ' ' + order.currency;
        el('commentCard').style.display = 'flex';
        el('deliveryCard').style.display = order.requiresDelivery ? 'flex' : 'none';
        if (order.deliveryCertificationLabels && order.deliveryCertificationLabels.length) {
          el('deliveryHint').textContent = 'У замовленні є: ' + order.deliveryCertificationLabels.join(', ');
        }

        if (!didPrefill) {
          didPrefill = true;
          if (order.translatorComment) {
            el('translatorComment').value = order.translatorComment;
          }
          if (order.delivery && /^Самовивіз/i.test(order.delivery)) {
            deliveryMode = 'pickup';
            el('modePickupBtn').classList.add('active');
            el('modeNpBtn').classList.remove('active');
            el('npFields').style.display = 'none';
          } else if (order.delivery && /^Нова Пошта:/i.test(order.delivery)) {
            const parts = order.delivery.replace(/^Нова Пошта:\s*/i, '').split(',').map((s) => s.trim());
            if (parts[0]) el('npFullName').value = parts[0];
            if (parts[1]) el('npPhone').value = parts[1];
            if (parts.length > 2) el('npBranch').value = parts.slice(2).join(', ');
          }
        }

        const container = el('itemsContainer');
        container.textContent = '';
        const itemsList = (order.items && order.items.length > 0)
          ? order.items
          : [{ title: 'Документ на переклад', notarization: false, bureau_stamp: false }];

        itemsList.forEach((item, idx) => {
          const docsForItem = (order.documents || []).filter((d) => Number(d.itemIndex || 0) === idx);
          const card = document.createElement('div');
          card.className = 'card';

          const flags = [];
          if (item.notarization) flags.push('НЗ');
          if (item.bureau_stamp) flags.push('ПБ');
          const meta = [item.target_lang, flags.join(' + ')].filter(Boolean).join(' · ');

          const head = document.createElement('div');
          head.className = 'card-head';
          const info = document.createElement('div');
          const titleDiv = document.createElement('div');
          titleDiv.className = 'card-title';
          titleDiv.textContent = (idx + 1) + '. ' + (item.title || 'Документ на переклад');
          info.appendChild(titleDiv);
          if (meta) {
            const metaDiv = document.createElement('div');
            metaDiv.className = 'card-meta';
            metaDiv.textContent = meta;
            info.appendChild(metaDiv);
          }
          const pill = document.createElement('span');
          pill.className = 'count-pill ' + (docsForItem.length ? 'ok' : '');
          pill.textContent = docsForItem.length + ' файл(ів)';
          head.appendChild(info);
          head.appendChild(pill);
          card.appendChild(head);

          if (docsForItem.length > 0) {
            const grid = document.createElement('div');
            grid.className = 'files-grid';
            docsForItem.forEach((doc) => {
              const tile = document.createElement('div');
              tile.className = 'file-tile';
              const localPreview = previewUrls.get(doc.id);
              if (localPreview) {
                const img = document.createElement('img');
                img.src = localPreview;
                tile.appendChild(img);
              }
              const nameDiv = document.createElement('div');
              nameDiv.className = 'file-name';
              nameDiv.textContent = doc.fileName;
              tile.appendChild(nameDiv);

              const del = document.createElement('button');
              del.type = 'button';
              del.className = 'del-btn';
              del.textContent = '×';
              del.onclick = async () => {
                try {
                  isBusy = true; updateSubmitLabel();
                  const r = await api('/api/v1/webapp/files/' + encodeURIComponent(doc.id) + '?token=' + encodeURIComponent(token), { method: 'DELETE' });
                  order = r.order;
                  render();
                } catch (e) { showAlert(e.message, 'err'); }
                finally { isBusy = false; updateSubmitLabel(); }
              };
              tile.appendChild(del);
              grid.appendChild(tile);
            });
            card.appendChild(grid);
          }

          const lbl = document.createElement('label');
          lbl.className = 'upload-label';
          lbl.innerHTML = '+ Додати фото або PDF (можна кілька сторінок)';
          const inp = document.createElement('input');
          inp.type = 'file';
          inp.multiple = true;
          inp.accept = 'image/*,.pdf,.doc,.docx';
          inp.onchange = async () => {
            const files = Array.from(inp.files || []);
            if (!files.length) return;
            isBusy = true; updateSubmitLabel();
            showAlert('Завантажуємо файли…', 'warn');
            try {
              for (const file of files) {
                const r = await api('/api/v1/webapp/upload?token=' + encodeURIComponent(token) + '&itemIndex=' + idx, {
                  method: 'POST',
                  headers: {
                    'Content-Type': file.type || 'application/octet-stream',
                    'X-File-Name': encodeURIComponent(file.name),
                  },
                  body: file,
                });
                if (file.type && file.type.startsWith('image/') && r.document && r.document.id) {
                  previewUrls.set(r.document.id, URL.createObjectURL(file));
                }
                order = r.order;
              }
              showAlert('', '');
              render();
            } catch (e) {
              showAlert(e.message, 'err');
            } finally {
              inp.value = '';
              isBusy = false;
              updateSubmitLabel();
            }
          };
          lbl.appendChild(inp);
          card.appendChild(lbl);
          container.appendChild(card);
        });

        updateSubmitLabel();
      };

      el('modeNpBtn').onclick = () => {
        deliveryMode = 'nova_poshta';
        el('modeNpBtn').classList.add('active');
        el('modePickupBtn').classList.remove('active');
        el('npFields').style.display = 'flex';
      };
      el('modePickupBtn').onclick = () => {
        deliveryMode = 'pickup';
        el('modePickupBtn').classList.add('active');
        el('modeNpBtn').classList.remove('active');
        el('npFields').style.display = 'none';
      };

      const submitAll = async () => {
        if (isBusy || !order) return;
        const missingItems = (order.items || []).filter((_, i) => !(order.documents || []).some((d) => Number(d.itemIndex || 0) === i));
        if (missingItems.length > 0 && !window.confirm('Ви ще не додали файли для: ' + missingItems.map((x) => x.title).join(', ') + '. Все одно надіслати?')) {
          return;
        }
        isBusy = true; updateSubmitLabel();
        showAlert('Надсилаємо документи менеджеру та в CRM…', 'warn');
        try {
          await api('/api/v1/webapp/submit', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              token,
              translatorComment: el('translatorComment').value,
              deliveryMode,
              delivery: {
                fullName: el('npFullName').value,
                phone: el('npPhone').value,
                branch: el('npBranch').value,
              },
            }),
          });
          showAlert('✅ Готово! Усі документи передано менеджеру.', 'ok');
          setTimeout(() => { if (tg) tg.close(); }, 900);
        } catch (e) {
          showAlert(e.message, 'err');
          isBusy = false;
          updateSubmitLabel();
        }
      };

      el('submitBtn').onclick = submitAll;

      api('/api/v1/webapp/order?token=' + encodeURIComponent(token))
        .then((res) => { order = res.order; render(); })
        .catch((e) => { showAlert(e.message, 'err'); });
    })();
  </script>
</body>
</html>`;
}
