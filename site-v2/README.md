# Do-cu.me v2 — Сайт с тестовой оплатой (`site-v2`)

Изолированный Node.js 22+ (ESM, без внешних зависимостей) сервис витрины `DOCU-premium-motion.html` с полноценным бэкендом заказов, тестовой оплатой WayForPay и живой двусторонней интеграцией с `@docu_me_bot` и Zoho CRM (Sandbox).

> **Статус (23.12.2026): НА ПАУЗЕ (ОСТАНОВЛЕН).** Резервный сайт `docume-site-v2` остановлен на VPS (конфигурация Coolify, ключи WayForPay и том данных `/data/docume-site-v2/data` сохранены для повторного запуска). Основной сайт проекта — `https://do-cu.me/`, бот `@docu_me_bot` продолжает работать в штатном режиме.

## Архитектура
```text
site-v2/
├── package.json
├── Dockerfile
├── README.md
├── public/
│   ├── index.html          # Копия DOCU-premium-motion.html (+1 строка подключения bridge.js)
│   └── site-v2-bridge.js   # Перехват manager()/checkout()/paid()/letter() под живое API и бот
├── src/
│   ├── config/
│   │   ├── env.mjs         # PORT, DATA_DIR, BOT_API_BASE_URL, SITE_WEBHOOK_SECRET, SITE_API_KEY
│   │   └── legal-meta.mjs  # Единый конфиг реквизитов и плейсхолдеров (LEGAL_*)
│   ├── storage/order-store.mjs          # Атомарный JSON-store (orders.json) + MemorySiteOrderStore
│   ├── integrations/bot-webhook-client.mjs # Отправка HMAC-SHA256 вебхуков в @docu_me_bot
│   ├── domain/order-service.mjs         # Расчёт цены на сервере, DC-XXXXX, order_token, test-pay
│   ├── http/
│   │   ├── legal/          # Модульные юридические страницы: /offer, /privacy, /terms
│   │   │   ├── index.mjs
│   │   │   ├── layout.mjs
│   │   │   ├── offer-page.mjs
│   │   │   ├── privacy-page.mjs
│   │   │   └── terms-page.mjs
│   │   ├── pages.mjs       # Страницы /order/<token> и /pay/<token>
│   │   └── server.mjs      # HTTP-сервер (gzip, ETag/304, API, healthchecks)
│   └── index.mjs           # Точка входа и graceful shutdown
└── tests/
    ├── server.test.mjs     # Тесты статики, gzip, ETag, healthchecks, 404, hero/CTA
    ├── legal-pages.test.mjs # Тесты /offer, /privacy, /terms, плейсхолдеров и ссылок
    └── order-flow.test.mjs # Тесты POST /api/orders, HMAC, test-pay, 302-защиты, Bearer API
```

## API и маршруты
- `GET /` — витрина `DOCU-premium-motion.html` (gzip + ETag/304).
- `GET /assets/site-v2-bridge.js` — живая связка UI с бэкендом и `@docu_me_bot`.
- `POST /api/orders` — создание заказа `DC-XXXXX` + криптостойкого `order_token` + вебхук `order-created` в бот.
- `POST /api/orders/:token/test-pay` — идемпотентное подтверждение тестовой оплаты + вебхук `order-paid` в бот (управляется `ENABLE_TEST_PAYMENT=true|false`).
- `GET /order/:token` — постоянная страница статуса заказа.
- `GET /pay/:token` — экран тестовой оплаты WayForPay (если уже оплачено → `302` в `t.me/docu_me_bot?start=paid_<token>`).
- `GET /offer` (`.html`) — Публічна оферта (утверждённый юристом текст).
- `GET /privacy` (`.html`) — Політика конфіденційності (утверждённый юристом текст).
- `GET /terms` (`.html`) — Угода користувача (утверждённый юристом текст).
- `GET /api/v1/orders/:token` — резервный API для `@docu_me_bot` (требует `Authorization: Bearer <SITE_API_KEY>`).
- `GET /api/health/live`, `GET /api/health/ready` — healthchecks.

## Переменные окружения для юридических страниц (`LEGAL_*`)
Пока значения не заданы, на страницах отображаются подсвеченные плейсхолдеры из документов юриста. Заполняются централизованно в `src/config/legal-meta.mjs` или через переменные окружения в Coolify:
- `LEGAL_SELLER_NAME` — `[НАЗВА ПРОДАВЦЯ]`
- `LEGAL_EFFECTIVE_DATE` — `[ДАТА]`
- `LEGAL_EMAIL` — `[EMAIL]`
- `LEGAL_PHONE` — `[ТЕЛЕФОН]`
- `LEGAL_DOCS_RETENTION` — `[СТРОК]` (срок хранения копий документов)
- `LEGAL_ACCOUNTING_RETENTION` — `[УТОЧНИТИ]` (срок хранения данных для бухучёта)
- `LEGAL_PRIVACY_RESPONSE_DAYS` — `[N]` (срок ответа по запросу ПДн)
- `LEGAL_TURNAROUND_DAYS` — `[ТЕРМІН]` (срок выполнения перевода в рабочих днях)
- `LEGAL_CORRECTION_DAYS` — `[N]` (срок обращения по ошибкам в переводе)

## Локальный запуск и тесты
```bash
cd site-v2
npm test
npm start
```

## Деплой на VPS Euronodes (Coolify)
- **Проект Coolify:** `Do-cu.me v2`
- **Сервис сайта:** `docume-site-v2` (том `/data/docume-site-v2/data:/app/data`)
- **Сервис бота:** `docume-bot`
- **URL сайта:** https://docu-v2.mk-group.duckdns.org
- **URL бота:** https://docu.mk-group.duckdns.org
- **Актуальный единый прайс (обновлено 23.12.2026):** перевод любого документа — `400 UAH`, НЗ — `+200 UAH`, ПБ — `+100 UAH` (синхронизирован с `telegram-bot/src/config/catalog.json`).
- **Безопасность:** общий боевой `SITE_WEBHOOK_SECRET` (HMAC-SHA256, 64 hex, ротация **22.12.2026**; временный dev-ключ отозван), `SITE_API_KEY` (Bearer, `DOCU_SITE_API_KEY`, обновлён **22.12.2026**) и ключи **WayForPay Purchase** (`WAYFORPAY_MERCHANT_ACCOUNT`, `WAYFORPAY_SECRET_KEY`, `WAYFORPAY_DOMAIN`, подключено **23.12.2026**; `ENABLE_TEST_PAYMENT=false`) хранятся **только** в секретах Coolify (в публичный git не коммитятся).
- **Маршруты оплаты WayForPay:** `GET /pay/:token` (авто-форма `POST https://secure.wayforpay.com/pay`) и `POST /api/v1/webhooks/wayforpay` (`HMAC_MD5`, подписанный ответ `accept`, защита от повторной оплаты).
- **Повторный запуск прототипа (при необходимости):**
  ```bash
  cd /data/coolify/services/<SITE_V2_SERVICE_UUID> && docker compose up -d
  ```
  *(либо кнопка **Start** у сервиса `docume-site-v2` в панели Coolify).*
