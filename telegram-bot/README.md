# Telegram-бот Do-cu.me v2 (MVP)

Модульный Node.js 22+ (ESM) сервис для **Do-cu.me v2**, который связывает сайт, WayForPay-оплаты, клиентов, менеджеров (сейлов) и **Zoho CRM**:

- Принимает подписанные вебхуки от сайта (`order-created`, `order-paid`, `order-updated`, `order-cancelled`).
- Проверяет реальный статус оплаты через локальное хранилище и резервный `GET /api/v1/orders/<order_token>` (защита от подмены ссылок `paid_` и задержки вебхуков).
- Ветка **«Связаться с менеджером»** (`?start=mgr_<token>` или кнопка `ask_mgr` на заказе): переводит `AWAITING_PAYMENT` в `MANAGER_CONSULT`, создаёт отдельный топик заказа в рабочей супергруппе менеджмента, пересылает диалог (включая фото и документы `≤ 20 МБ` без показа чек-листа оплаченного заказа) в топик и Atlas, и показывает кнопку оплаты прямо в чате.
- Ветка **«После оплаты»** (`?start=paid_<token>` или оплата из ветки менеджера): **гибридный сбор документов** — нативное окно **Telegram Mini App** (`📤 Відкрити вікно завантаження`, до 50 МБ, мультизагрузка страниц по каждому документу корзины, превью, удаление, поле комментария переводчику) + **живая карточка-чек-лист в чате** (переключение слотов, `🗑 Видалити останній`, без спама сообщениями). При наличии **НЗ** (и опционально **ПБ** через `DELIVERY_REQUIRE_FOR_PB=true`) запрашивает данные доставки (Новая Почта / самовывоз) и отправляет карточку + переименованные вложения в **Zoho CRM**.
- Прямой вход с шапки/подвала сайта (`?start=direct`): сразу открывает консультационный топик с менеджером (`MANAGER_CONSULT`) без требования email; клиент может сразу писать вопросы и присылать фото/PDF (`≤ 20 МБ`) на предварительную оценку. В статусе `AWAITING_PAYMENT` до нажатия «Поставити питання менеджеру» вложения по-прежнему блокируются с кнопкой оплаты.
- **Полноценное оформление заказа прямо в боте (`/start` → «🛒 Оформити замовлення в боті» или `/new`):** выбор языка → мультивыбор документов → НЗ (`200 ₴`) / ПБ (`100 ₴`) → Email и согласие → создание сделки в Zoho CRM и ветки в группе `Docu` (+ опциональная кнопка тестовой оплаты при `ENABLE_TEST_PAYMENT_BUTTON=true`). Все цены и услуги меняются централизованно в одном файле [src/config/catalog.json](src/config/catalog.json).
- Поддерживает цветные нативные кнопки **Telegram Bot API 9.4+** (`style`: `success` / `primary` / `danger`) и готов к встраиванию в корпоративный контур **Managed Bots (Bot API 9.6+)**.

---

## 1. Архитектура и модули (`src/`)

```text
telegram-bot/
├── package.json
├── Dockerfile
├── .env.example
├── README.md
├── src/
│   ├── index.mjs                      # Точка входа: HTTP, Telegram polling/webhook, graceful shutdown
│   ├── config/
│   │   ├── env.mjs                    # Загрузка .env и валидация конфигурации
│   │   └── catalog.json               # Единый конструктор прайса (документ=400, НЗ=200, ПБ=100)
│   ├── domain/
│   │   ├── order-states.mjs           # Статусы FSM и матрица допустимых переходов + фича-флаги НЗ/ПБ
│   │   ├── catalog-service.mjs        # Расчёт цен корзины и позиций заказа из catalog.json
│   │   ├── order-service.mjs          # Бизнес-логика заказов, слоты документов, комментарий, fallback GET
│   │   └── submission-service.mjs     # Единый пайплайн финализации (Zoho CRM + топик + уведомление)
│   ├── storage/
│   │   ├── memory-store.mjs           # Хранилище в памяти (для тестов)
│   │   ├── file-store.mjs             # Атомарное персистентное хранение state.json (tmp + rename)
│   │   └── upload-store.mjs           # Безопасное хранение файлов, загруженных через Mini App
│   ├── webapp/
│   │   ├── init-data-auth.mjs         # Проверка HMAC-SHA256 подписи Telegram.WebApp.initData
│   │   ├── upload-page.mjs            # UI окна загрузки в стиле DOCU (единая кнопка отправки без tg.MainButton)
│   │   └── webapp-handler.mjs         # API /webapp/upload, /api/v1/webapp/order|upload|files|submit
│   ├── integrations/
│   │   ├── webhook-auth.mjs           # Проверка HMAC-SHA256 подписи и/или Bearer-токена
│   │   ├── site-client.mjs            # Запросы к резервному GET /api/v1/orders/<order_token> сайта
│   │   ├── telegram-client.mjs        # Нативный клиент Telegram Bot API (Topics, файлы, кнопки)
│   │   └── zoho-crm.mjs               # Клиент Zoho CRM v6 (OAuth refresh, upsert, Attachments, dry-run)
│   ├── bot/
│   │   ├── keyboards.mjs              # Фабрики inline-кнопок клиента и менеджера (Bot API 9.4 style)
│   │   ├── messages.mjs               # Шаблоны сообщений на украинском языке и карточки топиков
│   │   ├── order-wizard.mjs           # Мастер оформления заказа внутри бота (/new)
│   │   ├── topic-bridge.mjs           # Мост «Клиент ↔ Топик заказа в группе менеджеров»
│   │   ├── client-handlers.mjs        # Входы paid_/mgr_/plain /start, файлы, доставка, Zoho sync
│   │   ├── manager-handlers.mjs       # Ответы менеджера из топика и inline-кнопки управления
│   │   └── bot-router.mjs             # Маршрутизатор Telegram Update
│   ├── http/
│   │   ├── atlas-api-handler.mjs      # API для Atlas (/api/v1/atlas/*: orders, reply, action, send-file, deliver, file)
│   │   ├── site-webhook-handler.mjs   # Логика обработки order-created/paid/updated/cancelled
│   │   └── server.mjs                 # HTTP-сервер (health, вебхуки сайта, Telegram webhook)
│   └── jobs/
│       └── stale-order-monitor.mjs    # Контроль оплаченных заказов без загруженных документов
└── tests/                             # Полный TDD-набор на node:test
```

---

## 2. Быстрый старт и тесты

Требуется **Node.js >= 22** (внешние `npm install` не нужны — используются только встроенные модули Node.js).

```bash
cd telegram-bot
cp .env.example .env
npm test
npm start
```

### Проверка через Docker / Coolify (VPS)

```bash
docker build -t docume-v2-bot .
docker run -d --name docume-v2-bot -p 3000:3000 --env-file .env -v $(pwd)/data:/app/data docume-v2-bot
```

Health-эндпоинты для Coolify:
- `GET /api/health/live` — проверка активности процесса (`200 {"ok": true}`).
- `GET /api/health/ready` — показывает готовность Telegram, группы менеджеров, вебхука сайта и Zoho CRM.

---

## 3. Чек-лист подключения после готовности сайта и Zoho CRM

### Блок А: Данные для Telegram (актуальная связка)
- **Username бота:** `@docu_me_bot`
- **Рабочая группа менеджеров (`TELEGRAM_MANAGER_GROUP_ID`):** задаётся в секретах Coolify / `.env` (закрытая супергруппа `Docu`, режим `Темы (Topics)` включён; боту выданы права администратора **Управление темами**).
- **Готовые deep-link ссылки для сайта и писем:**
  - Прямой вход из шапки/подвала («Замовити в Telegram»): `https://t.me/docu_me_bot?start=direct`
  - Связь с менеджером по заказу: `https://t.me/docu_me_bot?start=mgr_<order_token>`
  - Загрузка документов после оплаты: `https://t.me/docu_me_bot?start=paid_<order_token>`
- **Безопасность:** `TELEGRAM_BOT_TOKEN` и приватная инвайт-ссылка в рабочую группу **не публикуются** в документации и репозитории — токен хранится только в локальном `.env` (исключён в `.gitignore`) и в секретах Coolify.
- Для production на VPS переключите `TELEGRAM_MODE=webhook`, укажите `TELEGRAM_WEBHOOK_URL=https://<bot-domain>/api/v1/webhooks/telegram` и `TELEGRAM_WEBHOOK_SECRET`.

### Блок Б: Данные для связки с сайтом Do-cu.me v2
- **Что передать администратору сайта:**
  - `https://<bot-domain>/api/v1/webhooks/order-created`
  - `https://<bot-domain>/api/v1/webhooks/order-paid`
  - Секретный ключ `SITE_WEBHOOK_SECRET` (и правило заголовка `X-Webhook-Signature: HMAC-SHA256(timestamp + "." + raw_body)` или `Authorization: Bearer <secret>`).
  - Ссылки: `https://t.me/<BOT_USERNAME>?start=mgr_<order_token>` и `https://t.me/<BOT_USERNAME>?start=paid_<order_token>`.
- **Что прописать у нас в `.env` от администратора:**
  - `SITE_BASE_URL`
  - `SITE_API_BASE_URL`
  - `SITE_API_KEY` (для резервного `GET /api/v1/orders/<order_token>`)
  - `SITE_WEBHOOK_SECRET`

### Блок В: Подключение Zoho CRM (актуальный статус на 25.12.2026)
- **Статус подключения:** OAuth2 **Self Client** (`ZOHO_REGION=eu`) настроен как для боевой `MK Translations`, так и для изолированной песочницы **`Sandbox (Test AI)`**. С **25.12.2026** на продакшен-сервере VPS включён боевой режим **`ZOHO_ENABLED=true` и `ZOHO_ENV=production`** (`MK Translations`, `https://www.zohoapis.eu`, источник **`Бот DOCU`** в `Deals.field` и `Contacts.field8`, ссылки ведут на `https://crm.zoho.eu/crm/tab/Potentials/{id}`). Локальный `telegram-bot/.env` по-прежнему оставлен на `sandbox` для безопасной локальной разработки.
- **Переключатель режимов (`ZOHO_ENABLED` + `ZOHO_ENV` в `telegram-bot/.env`):**
  - `ZOHO_ENABLED=false` — локальный `dry-run` (ни одного запроса в Zoho);
  - `ZOHO_ENABLED=true` + `ZOHO_ENV=sandbox` — живая запись только в **`Sandbox (Test AI)`** (`https://crmsandbox.zoho.eu`);
  - `ZOHO_ENABLED=true` + `ZOHO_ENV=production` — боевой режим **`MK Translations`** (`https://www.zohoapis.eu`).
- **Защита кнопок менеджера от дублей в группе `Docu`:** при нажатии **`✅ Прийняти в роботу (ПМ)`** бот сразу редактирует клавиатуру нажатого сообщения (`editMessageReplyMarkup`) и меняет кнопку на **`⏳ Замовлення прийнято в роботу (ПМ)`** + добавляет кнопку **`🔗 Відкрити в Zoho CRM`**, блокируя повторный клик и дублирование в CRM.
- **Результаты аудита реальной структуры `mk_translations` (`Contacts` → `Deals` → `Attachments`) — заложено в [src/integrations/zoho-mapper.mjs](src/integrations/zoho-mapper.mjs):**
  1. **Обязательное связывание `Contacts` → `Deals`:** так как в макете `Deals` поле `Contact_Name` обязательное, бот сначала находит или создаёт контакт в `Contacts`, а затем привязывает к нему сделку.
  2. **Умная автоподстановка без доставки:** если клиент не заказывает доставку (нет ФИО Новой Почты) и в Telegram не указана фамилия, бот записывает `First_Name = <имя в TG или "Клієнт">` и **`Last_Name = "DOCU #<orderId>"`** — менеджер сразу находит нужную ветку в группе `Docu` по номеру заказа.
  3. **Точный маппинг `Deals` и `Contacts`:** передаются обязательные `Deal_Name`, `Contact_Name`, `Pipeline` (`Воронка продажів`), украинские `Stage` (`Новий лід`, `Лід в роботі`, `Замовлення в роботі`, `Успішна угода`, `Програна угода`), ожидаемая сумма в `Expected_Amount` («Очікувана сума замовлення»; системное поле `Deals.Amount` намеренно не заполняется по правилам CRM-отчётности, где факт продаж считается по `Sales_Orders.Grand_Total`), номер заказа в `field87` («Номер замовлення»; снятое с `Standard` поле `Order_Number` не передаётся), детали заказа и строка `Статус оплати` в `Order_Info`, условия/статус оплаты в `field80` («Умови оплати»), теги (`Оплачено` / `Очікує оплати` / `Скасовано` / `Повернення`) в `Tag`, комментарий переводчику в `field52`, `Product_Type = "Переклад"`, `Service_Subtype = "Нотаріальне засвідчення" / "Особисті документи"`, **`field = "Бот DOCU"` («Джерело» в Deals) и `field8 = "Бот DOCU"` («Джерело» в Contacts)**, `field1 = "Telegram bot"`, `Contact_Type = "B2C"`. Кастомное поле `Order_ID` опционально (если `ZOHO_ORDER_ID_FIELD=` пусто, дедупликация идёт по `Deal_Name` префиксу `DOCU #<orderId>`).
  4. **Защита от `RECORD_IN_BLUEPRINT`:** при `PUT`-обновлении существующей сделки, если Zoho Blueprint «Угоди» блокирует изменение `Stage` (`HTTP 400 RECORD_IN_BLUEPRINT`), клиент автоматически повторяет `PUT` без `Stage`, сохраняя обновлённый статус оплаты, тег, состав заказа и вложения.
  5. **Изоляция Sandbox:** отдельный токен для портала Sandbox `Test AI` хранится в `ZOHO_SANDBOX_REFRESH_TOKEN`, не перезаписывая продакшен-ключи `MK Translations`.

---

## 4. Масштабирование под корпоративный Админ-бот (Telegram Bot API 9.6+)

Проект сразу изолирован по модулям так, чтобы его легко подключить под единый **Админ-бот компании**:
- Бизнес-логика и конфиг бота отделены от транспортного слоя (`src/index.mjs`, `src/config/env.mjs`).
- Дочерний бот Do-cu.me может создаваться через **Managed Bots (Bot API 9.6+)**: в `@BotFather` Mini App для главного Админ-бота включается режим управления ботами (`can_manage_bots`), дочерние боты создаются через `request_managed_bot` / `t.me/newbot/<manager_bot>/...`, а их токены получаются и ротируются программно через `getManagedBotToken` / `replaceManagedBotToken`.
- Для визуала в `src/bot/keyboards.mjs` уже используются нативные цветные стили кнопок **Bot API 9.4+** (`style: 'success' | 'primary' | 'danger'`); при желании можно подключить `icon_custom_emoji_id` и экран статуса/загрузки документов в формате **Telegram Mini App**.

---

## 5. Модульный прайс-конструктор (`src/config/catalog.json`) и мастер заказа (`/new`)

### 5.1. Как менять цены и услуги без правки кода
Все услуги, языки и доплаты вынесены в единый конфиг [src/config/catalog.json](src/config/catalog.json) (путь можно переопределить переменной `CATALOG_PATH`):
- **Актуальные тарифы (обновлено 23.12.2026):**
  - Базовый перевод каждого из 5 документов MVP (*Паспорт (книжечка)*, *Свідоцтво про народження*, *Свідоцтво про шлюб*, *Диплом*, *Резерв+*): `400 UAH` (`documents[].basePrice`, опционально `langPrices` для отдельных языков).
  - Нотаріальне засвідчення (**НЗ**): `+200 UAH` (`addons.notarization.price`).
  - Печатка бюро (**ПБ**): `+100 UAH` (`addons.bureau_stamp.price`).
  - Языки: *Англійська*, *Німецька*, *Польська* (`languages[]`).
- Расчётный сервис [src/domain/catalog-service.mjs](src/domain/catalog-service.mjs) подставляет эти значения во все экраны мастера заказа, итоговую сумму, топики менеджеров и сделки Zoho CRM.

### 5.2. Пошаговый сценарий оформления заказа прямо в `@docu_me_bot`
Реализован в [src/bot/order-wizard.mjs](src/bot/order-wizard.mjs) и запускается через `/start` → **«🛒 Оформити замовлення в боті»** или команду **`/new`**:
1. **Крок 1/4 — Мова перекладу:** выбор языка (`Англійська`, `Німецька`, `Польська`) или кнопка `Інша мова` (сразу создаёт консультационный топик с менеджером).
2. **Крок 2/4 — Вибір документів:** мультивыбор нужных документов из `catalog.json` с пересчётом суммы на лету.
3. **Крок 3/4 — Засвідчення НЗ / ПБ:** включение тумблеров **НЗ (`+200 ₴`)** и **ПБ (`+100 ₴`)** по каждому выбранному документу.
4. **Крок 4/4 — Email і підтвердження:** ввод и валидация Email → экран сводки → кнопка **«✅ Погоджуюсь з умовами та оформлюю»**.
5. **Результат:** создаётся заказ `#TG-XXXX` (в статусе `AWAITING_PAYMENT`), открывается ветка в закрытой группе `Docu`, выполняется upsert в Zoho CRM. Клиент получает кнопку оплаты на сайте `💳 Оплатити зараз` и `💬 Поставити питання менеджеру` *(в dev-контуре при `ENABLE_TEST_PAYMENT_BUTTON=true` также видна кнопка `🧪 Тестова оплата (симуляція)`, которая переводит заказ в `PAID` и сразу открывает загрузку документов)*.

---

## 6. Продакшн-деплой на VPS Euronodes (Coolify)

- **Сервер:** VPS Euronodes (`<VPS_HOST>`), оркестрация через **Coolify**.
- **Проект Coolify:** `Do-cu.me v2`
- **Сервис / контейнер:** `docume-bot` (`read_only: true`, `512m` RAM).
- **Персистентные данные:** том `/data/docume-bot/data:/app/data` (хранит `state.json` и загрузки Mini App).
- **Публичный HTTPS-домен:** `https://docu.mk-group.duckdns.org` (SSL Let's Encrypt через Traefik).
- **Интеграция с боевым сайтом (переключено 22.12.2026):**
  - `SITE_BASE_URL=https://do-cu.me`
  - `SITE_API_BASE_URL=https://do-cu.me/api/v1` (WordPress REST namespace `docu/v1`, маршрут `/api/v1/orders/{token}`)
  - **Хостинг и стек `do-cu.me` (проверено 22.12.2026):** перенесён с GitHub Pages на **Hosting Ukraine (`ukraine.com.ua`, UA, `AS200000`)**, DNS `ns13.inhostedns.com` / `ns23.inhostedns.net` / `ns33.inhostedns.org`, веб-сервер `nginx` + **WordPress** (`wp-json`).
  - `SITE_API_KEY` и `SITE_WEBHOOK_SECRET` синхронизированы с `https://do-cu.me` через секреты Coolify.
- **Параллельная витрина `site-v2`:** резервная витрина `docume-site-v2` (`https://docu-v2.mk-group.duckdns.org`) **поставлена на паузу 23.12.2026** (конфигурация и данные сохранены на VPS для быстрого повторного запуска). Основной сайт проекта — `https://do-cu.me/`. Подробнее — в [site-v2/README.md](../site-v2/README.md).
- **Готовые публичные URL:**
  - Healthcheck: `https://docu.mk-group.duckdns.org/api/health/live` и `/api/health/ready`
  - Telegram Webhook (`TELEGRAM_MODE=webhook`, `TELEGRAM_WEBHOOK_SECRET`, обновлено 26.12.2026): `https://docu.mk-group.duckdns.org/api/v1/webhooks/telegram`
  - Mini App загрузки документов: `https://docu.mk-group.duckdns.org/webapp/upload`
  - Вебхуки сайта (`X-Webhook-Timestamp` в секундах, окно `±300` с + `X-Webhook-Signature = HMAC_SHA256(secret, "{timestamp}.{rawBody}")` hex или `sha256=<hex>`):
    - `https://docu.mk-group.duckdns.org/api/v1/webhooks/order-created`
    - `https://docu.mk-group.duckdns.org/api/v1/webhooks/order-paid`
    - `https://docu.mk-group.duckdns.org/api/v1/webhooks/order-updated`
    - `https://docu.mk-group.duckdns.org/api/v1/webhooks/order-cancelled`
  - **Боевой `SITE_WEBHOOK_SECRET`:** ротация выполнена **22.12.2026** (256-bit / 64 hex; временный dev-ключ отозван). Значение хранится **только** в секретах Coolify и локальном `telegram-bot/.env` (под `.gitignore`) — в публичный git не коммитится.
- **Безопасность и надёжность P0 (усилено 26.12.2026):** отложенная фиксация `event_id` вебхуков после всех побочных эффектов с изоляцией сбоев Zoho/Telegram; per-`orderId` async lock против гонок; защита от захвата чужих заказов (`ORDER_OWNED_BY_ANOTHER_USER`); сверка `amount`/`currency`/`merchantAccount` в callback WayForPay; строгий state-guard на `/deliver`, `/webapp/submit` и устаревших кнопках чек-листа; контроль `StaleOrderMonitor` по `PAID` и пустым `AWAITING_DOCS`; создание новой консультации на повторном `/start direct` после закрытия/отмены.
- **Усиление Stage 2 P1 High (26.12.2026):** в `ZohoCrmClient` добавлены per-`orderId` lock, single-flight OAuth, retry на `401`, таймауты `AbortSignal`, Blueprint-retry на `POST`, поиск контакта по `Phone`/`tg_id` и защита реальных ФИО при `PUT`; в `AtlasBridge` — таймауты, уникальные `externalMsgId`, приоритет пересылки в Telegram перед Atlas и синхронизация отмен/апдейтов даже без `topicId`; в `TopicBridge`/`ManagerHandlers` — автопереоткрытие закрытых топиков (`reopenForumTopic`), фильтрация сервисных сообщений, state-guards на кнопках, изоляция `403` при уведомлении клиента; в `OrderWizard`/`ClientHandlers`/`WebApp`/FSM — сброс черновиков `/new`, защита от двойного клика `wiz:confirm`, без битых `/order/` ссылок для `TG-*`, команды `/help`/`/orders`/`/status`, блокировка `voice`/`video`/`sticker` до оплаты, живой счётчик альбомов, сохранение `customer.phone`, валидация доставки в чате, XSS-безопасный рендер и prefill в Mini App, FSM-защита от отмены `COMPLETED` и изменения оплаченных заказов, `HTTP 410` на `/pay/:token` и обработка `Refunded`/`Voided`/`Declined`/дублей `Approved` в WayForPay.
- **Усиление Stage 3 Medium & Low (26.12.2026):** восстановление очередей записи `FileOrderStore`/`FileSiteOrderStore` после сбоя диска; HTML-экранирование `actorName` и защита `mgr_complete` из Atlas; сохранение `checklistMessageId` в `_onOrderPaid` и обработка оплаченного `order-created`; корректный UX для `DIRECT-*` (`0 UAH`) и `forceRefresh` на `/start mgr_`; экранирование Zoho criteria, точный префикс `DOCU #<id> `, перенос доставки выше корзины в `Order_Info`, sandbox-валидация в `env.mjs`; фильтрация `dryrun_` ID в Atlas, лимит `/deliver` 36 МБ, `503` на ненастроенном `/backfill`; изоляция `test_pay` + `DiskUploadStore.cleanupOldFiles`; безопасный `decodeURIComponent` (`400`), точные HTTP-коды `409`/`413`/`404` и санитизация `Content-Disposition` в `AtlasApiHandler`; лимиты `processedEvents` (5000), `ackedMediaGroups` (1000) и очистка старых черновиков `/new`; проверка `TOKEN_RE` до polling сайта; формат `id:<id>` без `@`; поддержка `message_thread_id`/`replyMarkup` в `sendPhoto`; актуализированы цены `04_catalog_reference.json` (`400/200/100`).
  - **Боевой `SITE_API_KEY` (`DOCU_SITE_API_KEY` от админа сайта):** обновлён **22.12.2026**. Используется ботом в `Authorization: Bearer <SITE_API_KEY>` для резервного `GET {SITE_API_BASE_URL}/orders/{order_token}`. Хранится **только** в секретах Coolify и локальном `telegram-bot/.env` — в публичный git не коммитится.
  - **Реальная оплата WayForPay Purchase (подключено 23.12.2026):** `GET /pay/:token` формирует авто-отправляемую форму `POST https://secure.wayforpay.com/pay` (`HMAC_MD5`), callback `POST /api/v1/webhooks/wayforpay` проверяет подпись, отвечает подписанным `{"status":"accept",...}`, переводит заказ в `AWAITING_DOCS`, обновляет Zoho CRM и присылает кнопку Mini App. Переменные `WAYFORPAY_MERCHANT_ACCOUNT`, `WAYFORPAY_SECRET_KEY`, `WAYFORPAY_DOMAIN` хранятся **только** в секретах Coolify и локальном `telegram-bot/.env` (`ENABLE_TEST_PAYMENT_BUTTON=false`).

### Обновление кода на VPS
```bash
COPYFILE_DISABLE=1 tar -C telegram-bot --exclude='._*' --exclude='.DS_Store' -cf - package.json Dockerfile .env.example README.md src \
  | ssh root@<VPS_HOST> 'tar -xf - -C /opt/docume-v2-bot && cd /opt/docume-v2-bot && docker build -t docume-v2-bot:latest . && cd /data/coolify/services/<BOT_SERVICE_UUID> && docker compose up -d --force-recreate'
```

---

## 7. Прямой мост с Atlas LocalChats CRM (25.12.2026)

- **Исходящий поток (`src/integrations/atlas-bridge.mjs`):** бот отправляет заказы, сообщения клиента/менеджера, файлы Mini App и статусы на `ATLAS_INGEST_URL` (`POST /ingest/docume`) с заголовком `Authorization: Bearer <ATLAS_INGEST_SECRET>`.
- **Входящий API для Atlas (`src/http/atlas-api-handler.mjs`):** защищён `ATLAS_BRIDGE_SECRET`:
  - `GET /api/v1/atlas/healthz`
  - `GET /api/v1/atlas/orders` (список заказов с `topicId`, `contactName`, `phone`, `documeMeta` и `managerGroupId` для импорта истории топиков)
  - `GET /api/v1/atlas/orders/:orderId`
  - `POST /api/v1/atlas/orders/:orderId/reply`
  - `POST /api/v1/atlas/orders/:orderId/action` (`mgr_pay`, `mgr_accept`, `mgr_more_docs`, `mgr_complete`, `mgr_cancel`)
  - `POST /api/v1/atlas/orders/:orderId/send-file` (промежуточный файл без закрытия заказа, до 20 МБ binary)
  - `POST /api/v1/atlas/orders/:orderId/deliver` (один или несколько файлов + подпись, ≤ 20 МБ на файл / ≤ 25 МБ суммарно / 32 МБ JSON base64)
  - `GET /api/v1/atlas/file?orderId=...&fileId=...&storagePath=...`
  - `POST /api/v1/atlas/backfill` (разовый запуск также выполняется через 10 с после старта; прикрепляет файлы из `order.documents` и телефон из `customer.phone` / доставки Новой Почты)
- **Zoho CRM:** `order-service.setZohoRecordId(orderId, zohoRecordId, zohoContactId)` сохраняет и `Contact ID`, чтобы Atlas напрямую подтягивал карточку клиента и историю сделок без дублей. В мастере `/new` (`order-wizard.mjs`) `zoho.upsertOrder` выполняется **до** создания топика и синка в Atlas.
