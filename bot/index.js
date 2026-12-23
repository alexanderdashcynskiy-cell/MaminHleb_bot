'use strict';
require('dotenv').config();

const express   = require('express');
const path      = require('path');
const { Pool }  = require('pg');
const helmet    = require('helmet');
const rateLimit = require('express-rate-limit');
const crypto    = require('crypto');
const { config, validateConfig } = require('./config');

const app = express();
// Railway always puts a trusted reverse proxy in front; trust proxy: 1 lets
// express-rate-limit key on real client IPs from X-Forwarded-For.
// Do NOT expose this service directly to the internet without a proxy — an
// attacker could forge X-Forwarded-For and bypass rate limiting.
app.set('trust proxy', 1);
app.use(helmet({
  contentSecurityPolicy:    false, // задаём через мета-тег в HTML
  frameguard:               false, // Mini App встраивается в Telegram WebView
  crossOriginEmbedderPolicy: false, // нужно для Telegram WebApp embedding
}));
app.use(express.json({ limit: '100kb' }));
app.use(express.text({ type: 'text/plain', limit: '100kb' }));
app.use('/images',     express.static(path.join(__dirname, 'public/images')));
app.use('/fonts',      express.static(path.join(__dirname, 'public/fonts')));
app.use('/vendor',     express.static(path.join(__dirname, 'public/vendor'), { maxAge: '30d' }));
// BOT-M2: статический CSS вместо Tailwind CDN
app.use('/styles.css', express.static(path.join(__dirname, 'public/styles.css')));

const ALLOWED_ORIGINS = config.ALLOWED_ORIGINS;

app.use((req, res, next) => {
  const origin = req.headers.origin || '';
  // Разрешаем любой поддомен telegram.org (web.telegram.org, k.telegram.org и др.)
  const isTelegram = origin.endsWith('.telegram.org') || origin === 'https://telegram.org';
  const allowed = ALLOWED_ORIGINS.length
    ? ALLOWED_ORIGINS.includes(origin)
    : isTelegram || !origin;
  if (allowed) {
    if (origin) res.header('Access-Control-Allow-Origin', origin);
    res.header('Access-Control-Allow-Methods',  'GET, POST, OPTIONS');
    res.header('Access-Control-Allow-Headers',  'Content-Type');
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

const orderLimiter = rateLimit({ windowMs: 60 * 1000, max: 10,  standardHeaders: true, legacyHeaders: false });
const stockLimiter = rateLimit({ windowMs: 60 * 1000, max: 30,  standardHeaders: true, legacyHeaders: false });
const hhLimiter    = rateLimit({ windowMs: 60 * 1000, max: 60,  standardHeaders: true, legacyHeaders: false });

const { BOT_TOKEN, DELIVERY_CHAT_ID, WEBHOOK_SECRET, PORT } = config;

// ─── Состояние (память + PostgreSQL) ─────────────────────────────────────────
const cbSeen = new Map(); // id → timestamp; pruned hourly
const CB_SEEN_MAX = 50_000;
setInterval(() => {
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  cbSeen.forEach((ts, id) => { if (ts < cutoff) cbSeen.delete(id); });
  if (cbSeen.size > CB_SEEN_MAX) {
    // Keep only the most recent half on burst traffic
    const sorted = [...cbSeen.entries()].sort((a, b) => b[1] - a[1]);
    cbSeen.clear();
    sorted.slice(0, CB_SEEN_MAX / 2).forEach(([k, v]) => cbSeen.set(k, v));
  }
}, 60 * 60 * 1000);

const pgSsl = config.DATABASE_URL
  ? (config.DATABASE_SSL === 'no-verify' ? { rejectUnauthorized: false } : true)
  : false;
if (config.DATABASE_URL && config.DATABASE_SSL === 'no-verify') {
  console.warn('[db] TLS certificate verification DISABLED (DATABASE_SSL=no-verify). Vulnerable to MITM on untrusted networks. Set DATABASE_SSL=verify for production with a trusted CA.');
}
// max: 20 — Railway Starter PostgreSQL допускает до 25 соединений;
// 5 исчерпывались уже при ~15 одновременных запросах к /api/stock
const pgPool = config.DATABASE_URL
  ? new Pool({ connectionString: config.DATABASE_URL, ssl: pgSsl, max: 20, idleTimeoutMillis: 120000, connectionTimeoutMillis: 5000, keepAlive: true })
  : null;

// Bot Арх #3: storage adapter — pluggable key-value store; swap backend by replacing this object
const storageAdapter = (() => {
  const _store = new Map();
  return {
    get(key)        { return _store.get(key) || null; },
    size()          { return _store.size; },
    set(key, value) {
      _store.set(key, value);
      if (pgPool) {
        return pgPool.query(
          'INSERT INTO bot_state (key, value, updated_at) VALUES ($1, $2, NOW()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()',
          [key, String(value)]
        ).catch(e => console.error('[storage] set failed:', e.message));
      }
    },
    del(key) {
      _store.delete(key);
      if (pgPool) {
        pgPool.query('DELETE FROM bot_state WHERE key = $1', [key])
          .catch(e => console.error('[storage] del failed:', e.message));
      }
    },
    // Перечитать ключ из БД: bot_state общий с CRM, она тоже может его менять
    async reload(key) {
      if (!pgPool) return;
      const { rows } = await pgPool.query('SELECT value FROM bot_state WHERE key = $1', [key]);
      if (rows.length) _store.set(key, rows[0].value); else _store.delete(key);
    },
    // Эфемерные служебные ключи (дедуп заказов/сообщений, разовые receipt/done_msg)
    // только пишутся и больше не читаются — без очистки bot_state растёт бесконечно
    // (деградация БД + утечка памяти в _store). Чистим всё старше 7 дней.
    async prune() {
      if (!pgPool) return;
      try {
        const { rows } = await pgPool.query(
          `DELETE FROM bot_state
             WHERE updated_at < NOW() - INTERVAL '7 days'
               AND (key LIKE 'dup_%' OR key LIKE 'msg_%' OR key LIKE 'receipt_%' OR key LIKE 'done_msg_%')
           RETURNING key`
        );
        rows.forEach(r => _store.delete(r.key));
        if (rows.length) console.log(`[storage] pruned ${rows.length} stale ephemeral keys`);
      } catch(e) { console.error('[storage] prune failed:', e.message); }
    },
    async init() {
      if (!pgPool) {
        console.warn('[storage] PostgreSQL not configured — state in memory only (lost on restart)');
        return;
      }
      try {
        await pgPool.query(`
          CREATE TABLE IF NOT EXISTS bot_state (
            key        VARCHAR(512) PRIMARY KEY,
            value      TEXT NOT NULL,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
          )
        `);
        await pgPool.query(`ALTER TABLE bot_state ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`);
      } catch(e) { console.error('[storage] CREATE bot_state:', e.message); }
      try {
        const res = await pgPool.query('SELECT key, value FROM bot_state');
        res.rows.forEach(row => _store.set(row.key, row.value));
        console.log(`[storage] loaded ${_store.size} keys from PostgreSQL`);
      } catch(e) { console.error('[storage] load:', e.message); }
    }
  };
})();

// Периодическая очистка устаревших эфемерных ключей bot_state (раз в 6 часов).
setInterval(() => { storageAdapter.prune(); }, 6 * 60 * 60 * 1000);

async function initDB() {
  await storageAdapter.init();
  storageAdapter.prune();
  if (!pgPool) return;
  try {
    await pgPool.query(`
      CREATE TABLE IF NOT EXISTS "Product" (
        id       SERIAL PRIMARY KEY,
        name     VARCHAR(256) NOT NULL UNIQUE,
        stock    INTEGER NOT NULL DEFAULT 0,
        price    NUMERIC(10,2) NOT NULL DEFAULT 0,
        category VARCHAR(64)
      )
    `);
  } catch(e) { console.error('CREATE Product:', e.message); }
  // Журнал согласий: только дописываем, старые записи не меняем — это доказательство,
  // кто, когда, на какую редакцию документа и откуда согласился или отозвал согласие.
  try {
    await pgPool.query(`
      CREATE TABLE IF NOT EXISTS bot_consent (
        id           BIGSERIAL PRIMARY KEY,
        client_id    VARCHAR(32),
        order_number VARCHAR(32),
        kind         VARCHAR(16) NOT NULL,
        granted      BOOLEAN NOT NULL,
        doc_version  VARCHAR(16),
        source       VARCHAR(16) NOT NULL,
        created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await pgPool.query('CREATE INDEX IF NOT EXISTS bot_consent_client_idx ON bot_consent (client_id, kind, id DESC)');
  } catch(e) { console.error('CREATE bot_consent:', e.message); }
  // Дамп схемы БД в логи убран: Railway-логи доступны через dashboard/API,
  // полный список таблиц и колонок — подарок атакующему
}

// BOT-M3: единый источник расписания «счастливого часа» и скидки.
// Используется и в isHappyHourNow(), и в /api/happyhour, и в /api/config —
// чтобы расписание не расходилось между бэкендом и Mini App.
const HAPPY_HOUR = {
  weekday: { start: 19, end: 20 }, // Пн–Пт
  weekend: { start: 17, end: 18 }, // Сб–Вс
  discount: 0.30,                  // 30% скидка
};
// На что действует скидка счастливого часа: хлеб, пироги, пирожки, пицца и пончик.
// Торты, остальные десерты и кофе — без скидки. Должно совпадать с happyPrice() в Mini App.
const HH_CATEGORIES = new Set(['Хлеб', 'Пироги', 'Пирожки', 'Пицца']);
const HH_EXTRA_NAMES = new Set(['пончик глазированный']);
function hhEligible(name, category) { return HH_CATEGORIES.has(category) || HH_EXTRA_NAMES.has(String(name).toLowerCase()); }

// Bot Арх #5: shared catalog schema with frontend — server is the canonical source
const CATALOG = [
  { name: 'Круассан Французский',    price: 3.50,  category: 'Пирожки',  emoji: '🥐', desc: 'Классический французский круассан с хрустящей слоёной корочкой' },
  { name: 'Пончик Глазированный',    price: 2.20,  category: 'Десерты',  emoji: '🍩', desc: 'Воздушный пончик с сахарной глазурью' },
  { name: 'Макарон Малина',          price: 4.50,  category: 'Десерты',  emoji: '🎨', desc: 'Нежный французский макарон с малиновой начинкой' },
  { name: 'Багет Французский',       price: 2.95,  category: 'Хлеб',     emoji: '🥖', desc: 'Традиционный французский багет с хрустящей корочкой' },
  { name: 'Хлеб Чёрный',            price: 2.10,  category: 'Хлеб',     emoji: '🍞', desc: 'Ароматный ржаной хлеб на закваске' },
  { name: 'Хлеб Пшеничный',         price: 1.80,  category: 'Хлеб',     emoji: '🍞', desc: 'Мягкий пшеничный хлеб для всей семьи' },
  { name: 'Хлеб Цельнозерновой',    price: 3.20,  category: 'Хлеб',     emoji: '🌾', desc: 'Полезный цельнозерновой хлеб с семенами' },
  { name: 'Пирог с Ягодами',        price: 9.50,  category: 'Пироги',   emoji: '🫐', desc: 'Сочный пирог с микс ягодной начинкой' },
  { name: 'Пирог с Курицей',        price: 19.20, category: 'Пироги',   emoji: '🥧', desc: 'Сытный закрытый пирог с курицей и грибами' },
  { name: 'Пирог Яблочный',         price: 8.30,  category: 'Пироги',   emoji: '🍎', desc: 'Классический яблочный пирог с корицей' },
  { name: 'Пирог Рыбный',           price: 16.50, category: 'Пироги',   emoji: '🐟', desc: 'Традиционный рыбный пирог с сёмгой' },
  { name: 'Торт Орео',              price: 73.00, category: 'Торты',    emoji: '🎂', desc: 'Шоколадный торт с кремом из печенья Орео' },
  { name: 'Торт Молочный',          price: 35.00, category: 'Торты',    emoji: '🍰', desc: 'Нежный молочный торт с ванильным кремом' },
  { name: 'Торт Шоколадный',        price: 52.00, category: 'Торты',    emoji: '🍫', desc: 'Насыщенный шоколадный торт с ганашем' },
  { name: 'Торт Ягодный',           price: 58.00, category: 'Торты',    emoji: '🍓', desc: 'Лёгкий бисквитный торт с ягодами и кремом' },
  { name: 'Перепечи с Сыром',       price: 2.50,  category: 'Пирожки',    emoji: '🧀', desc: 'Удмуртские открытые пирожки с сырной начинкой' },
  { name: 'Сосиска в Тесте',        price: 1.85,  category: 'Пирожки',    emoji: '🌭', desc: 'Сочная сосиска в мягком тесте' },
  { name: 'Хачапури',               price: 2.10,  category: 'Пирожки',    emoji: '🫓', desc: 'Грузинская лепёшка с сыром' },
  { name: 'Пирожок с Мясом',        price: 1.75,  category: 'Пирожки',    emoji: '🥟', desc: 'Сочный пирожок с мясной начинкой' },
  { name: 'Эчпочмак',               price: 2.10,  category: 'Пирожки',    emoji: '🥟', desc: 'Татарский треугольный пирожок с мясом и картофелем' },
  { name: 'Слойка с Грибами',       price: 3.20,  category: 'Пирожки',    emoji: '🍄', desc: 'Хрустящая слойка с грибной начинкой' },
  { name: 'Пицца Ветчина',          price: 3.90,  category: 'Пицца',    emoji: '🍕', desc: 'Классическая пицца с ветчиной и сыром' },
  { name: 'Кальцоне',               price: 2.90,  category: 'Пицца',    emoji: '🫓', desc: 'Закрытая пицца с начинкой из сыра и ветчины' },
  { name: 'Пицца Пепперони',        price: 4.20,  category: 'Пицца',    emoji: '🍕', desc: 'Острая пицца с пепперони и моцареллой' },
  { name: 'Пицца Овощная',          price: 3.50,  category: 'Пицца',    emoji: '🥦', desc: 'Лёгкая пицца с сезонными овощами' },
  { name: 'Капучино',               price: 3.00,  category: 'Кофе',  emoji: '☕', desc: 'Классический капучино с нежной молочной пенкой' },
  { name: 'Латте',                  price: 3.20,  category: 'Кофе',  emoji: '🥛', desc: 'Мягкий кофе латте с бархатистым молоком' },
  { name: 'Американо',              price: 2.50,  category: 'Кофе',  emoji: '☕', desc: 'Классический американо — насыщенный и ароматный' },
  { name: 'Макиято',                price: 3.30,  category: 'Кофе',  emoji: '☕', desc: 'Эспрессо с небольшим количеством вспененного молока' },
  { name: 'Кейк-попсы',            price: 4.50,  category: 'Десерты',  emoji: '🍭', desc: 'Шоколадные кейк-попсы на палочке' },
  { name: 'Эклер шоколадный',      price: 3.50,  category: 'Десерты',  emoji: '🍫', desc: 'Классический эклер с шоколадным кремом' },
  { name: 'Творожное кольцо',      price: 2.80,  category: 'Десерты',  emoji: '🍩', desc: 'Нежное творожное кольцо с сахарной пудрой' },
  { name: 'Медовик',               price: 3.90,  category: 'Десерты',  emoji: '🍯', desc: 'Традиционный медовый торт с нежным кремом' },
  { name: 'Молочный десерт',       price: 3.20,  category: 'Десерты',  emoji: '🍮', desc: 'Нежный молочный десерт с карамелью' },
  { name: 'Красный Бархат',        price: 4.80,  category: 'Десерты',  emoji: '❤️', desc: 'Классический красный бархат с сырным кремом' },
  { name: 'Капкейк Клубника',      price: 3.50,  category: 'Десерты',  emoji: '🍓', desc: 'Воздушный капкейк с клубничным кремом' },
  { name: 'Эклер клубничный',      price: 3.50,  category: 'Десерты',  emoji: '🍓', desc: 'Нежный эклер с клубничной начинкой' },
  { name: 'Тарт лимонный',         price: 4.20,  category: 'Десерты',  emoji: '🍋', desc: 'Французский тарт с лимонным курдом' },
  { name: 'Тарт карамель с орехами',price: 4.50, category: 'Десерты',  emoji: '🥜', desc: 'Тарт с карамелью и хрустящими орехами' },
  { name: 'Тарт малина-фисташка',  price: 4.80,  category: 'Десерты',  emoji: '🍃', desc: 'Изысканный тарт с малиной и фисташковым кремом' },
  { name: 'Трубочки со сгущёнкой', price: 2.50,  category: 'Десерты',  emoji: '🥮', desc: 'Хрустящие трубочки с нежной начинкой из сгущёнки' },
];

// Категории, у которых нет складского учёта — всегда в наличии.
const UNTRACKED_CATEGORIES = new Set(['Кофе']);
const untrackedNames = new Set(
  CATALOG.filter(p => UNTRACKED_CATEGORIES.has(p.category)).map(p => p.name.toLowerCase())
);

async function syncCatalogToWarehouse() {
  if (!pgPool) return;
  try {
    // Колонки могут отсутствовать в схеме (таблицу могла создать CRM) — добавляем безопасно.
    await pgPool.query(`ALTER TABLE "Product" ADD COLUMN IF NOT EXISTS category VARCHAR(64)`);
    await pgPool.query(`ALTER TABLE "Product" ADD COLUMN IF NOT EXISTS "isNew" BOOLEAN NOT NULL DEFAULT false`);
    await pgPool.query(`ALTER TABLE "Product" ADD COLUMN IF NOT EXISTS "isBestSeller" BOOLEAN NOT NULL DEFAULT false`);
    // Способ оплаты заказа — CRM показывает его курьеру и в «живом» сообщении.
    try { await pgPool.query(`ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "paymentMethod" TEXT`); }
    catch (e) { console.error('Order.paymentMethod column:', e.message); }

    // Batch: раньше здесь было 2 запроса × 41 позиция = 82 round-trip при каждом
    // холодном старте (2-5 сек блокировки readiness). Теперь 2 запроса на весь каталог.
    const names      = CATALOG.map(p => p.name);
    const prices     = CATALOG.map(p => p.price);
    const categories = CATALOG.map(p => p.category);

    await pgPool.query(
      `INSERT INTO "Product" (name, stock, price, category)
       SELECT t.n, 0, t.p, t.c
       FROM unnest($1::text[], $2::float8[], $3::text[]) AS t(n, p, c)
       WHERE NOT EXISTS (SELECT 1 FROM "Product" pr WHERE pr.name = t.n)`,
      [names, prices, categories]
    );
    await pgPool.query(
      `UPDATE "Product" pr SET category = t.c
       FROM unnest($1::text[], $2::text[]) AS t(n, c)
       WHERE pr.name = t.n AND pr.category IS DISTINCT FROM t.c`,
      [names, categories]
    );
    console.log(`Product synced: ${CATALOG.length} items (с категориями)`);
  } catch(e) {
    console.error('syncCatalogToWarehouse:', e.message);
  }
}

// P2 #16: возвращает true/false — вызывающий код подтверждает запись перед выдачей чека
async function saveOrderToDB(body, isPreorder, total, orderNum, clientId, itemsText) {
  if (!pgPool) return true; // БД не настроена (dev): не блокируем заказ, считаем «нечего терять»
  try {
    const content = itemsText || (typeof body.items === 'string' ? body.items : JSON.stringify(body.items || []));
    console.log('saveOrderToDB → Order', { orderNum, total, isPreorder });
    await pgPool.query(
      `INSERT INTO "Order" ("orderNumber","customerName","phone","content","amount","status","address","isPreorder","telegramId","paymentMethod")
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [
        String(orderNum),
        body.name    || 'Гость',
        body.phone   || null,
        content,
        parseFloat(total) || 0,
        'Новый',
        // P2 #6: встраиваем время самовывоза в поле address чтобы CRM мог показать pickupTime
        (() => {
          const addr = body.address || 'Самовывоз';
          const t = (body.time || '').trim();
          if (!isPreorder && addr === 'Самовывоз' && t) return `Самовывоз (${t})`;
          // Предзаказ: дата и время тоже в address — CRM показывает их кассиру и в «живом» сообщении
          const pt = isPreorder && /^(\d{4})-(\d{2})-(\d{2}) в (\d{1,2}:\d{2})$/.exec(t);
          if (pt) return `Самовывоз (${pt[3]}.${pt[2]} в ${pt[4]})`;
          return addr;
        })(),
        isPreorder,
        clientId || '0',
        // Формат как в CRM: «Картой» / «Наличными» / «При получении»
        isDeliveryOrder(body, isPreorder)
          ? (body.payment === 'card' ? 'Картой' : body.payment === 'cash' ? 'Наличными' : 'При получении')
          : 'При получении'
      ]
    );
    console.log('saveOrderToDB ✓ saved to Order');
    return true;
  } catch(e) {
    console.error('saveOrderToDB FAILED:', e.message);
    console.error('  code:', e.code, '| detail:', e.detail);
    return false;
  }
}

function getProp(key)        { return storageAdapter.get(key); }
function setProp(key, value) { return storageAdapter.set(key, value); }
function delProp(key)        { storageAdapter.del(key); }

// Счётчик заказов. С pgPool — атомарный INSERT … ON CONFLICT … RETURNING,
// корректный и при нескольких инстансах (каждый со своим in-memory кэшем).
// Без БД — синхронный fallback на кэш (гонок в одном event loop нет).
async function getNextOrderNum() {
  if (pgPool) {
    try {
      const { rows } = await pgPool.query(
        `INSERT INTO bot_state (key, value, updated_at) VALUES ('order_counter', '1', NOW())
         ON CONFLICT (key) DO UPDATE
           SET value = (COALESCE(NULLIF(bot_state.value, ''), '0')::bigint + 1)::text,
               updated_at = NOW()
         RETURNING value`
      );
      // НЕ вызываем setProp: повторная неатомарная запись вернула бы гонку.
      // order_counter читается только здесь, причём из БД, так что кэш не нужен.
      return parseInt(rows[0].value, 10);
    } catch (e) {
      console.error('getNextOrderNum DB error, fallback to cache:', e.message);
    }
  }
  const n = parseInt(getProp('order_counter') || '0') + 1;
  setProp('order_counter', String(n));
  return n;
}

// P2 #15: разбор времени предзаказа "YYYY-MM-DD в HH:MM" с явной валидацией формата.
// Возвращает { valid, niceDate, rawTime }; при некорректном формате пишет warning,
// а не молча кладёт битый блок в сообщение.
function parsePreorderTime(timeStr) {
  const str = String(timeStr || '').trim();
  const m = str.match(/^(\d{4})-(\d{2})-(\d{2})\s+в\s+(\d{2}:\d{2})$/);
  if (!m) {
    console.warn(`parsePreorderTime: неожиданный формат времени предзаказа: ${JSON.stringify(str)}`);
    const parts = str.split(' в ');
    return { valid: false, niceDate: parts[0] || '—', rawTime: parts[1] || '—' };
  }
  return { valid: true, niceDate: `${m[3]}.${m[2]}.${m[1]}`, rawTime: m[4] };
}

// BOT-M3: экранирование пользовательского текста для Telegram parse_mode:HTML.
function escHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// ─── Telegram API ─────────────────────────────────────────────────────────────
const TG_BASE = `https://api.telegram.org/bot${BOT_TOKEN}`;

// P1 #10: AbortController с 10-секундным таймаутом — зависание Telegram API
// не держит весь async flow сервера бесконечно.
async function tg(method, payload, timeoutMs = 10_000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`${TG_BASE}/${method}`, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify(payload),
      signal:  ctrl.signal
    });
    return res.json();
  } catch(e) {
    if (e.name === 'AbortError') {
      console.error(`tg(${method}): timeout after ${timeoutMs}ms`);
    } else {
      console.error(`tg(${method}):`, e.message);
    }
    return { ok: false };
  } finally {
    clearTimeout(timer);
  }
}

async function tgAll(calls) {
  return Promise.all(calls.map(([method, payload]) => tg(method, payload)));
}

// BOT-L1: constant-time сравнение строк-секретов — предотвращает timing-атаку.
function safeEquals(a, b) {
  if (!a || !b) return false;
  const aBuf = Buffer.from(String(a));
  const bBuf = Buffer.from(String(b));
  if (aBuf.length !== bBuf.length) return false;
  return crypto.timingSafeEqual(aBuf, bBuf);
}

// ─── Верификация Telegram initData ────────────────────────────────────────────
// BOT-M5: проверяем auth_date — initData не старше 1 часа.
// Без этого перехваченный или утёкший initData остаётся валидным бесконечно.
const INIT_DATA_MAX_AGE_SEC = 3600;
const ORDER_STATUS_INIT_DATA_MAX_AGE_SEC = 24 * 3600;

function verifyTgInitData(initData, botToken, maxAgeSec = INIT_DATA_MAX_AGE_SEC) {
  if (!initData || !botToken) return null;
  try {
    const params = new URLSearchParams(initData);
    const hash = params.get('hash');
    if (!hash) return null;
    params.delete('hash');
    const dataCheckStr = [...params.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}=${v}`)
      .join('\n');
    const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
    const expected  = crypto.createHmac('sha256', secretKey).update(dataCheckStr).digest();
    const hashBuf   = Buffer.from(hash, 'hex');
    if (hashBuf.length !== expected.length || !crypto.timingSafeEqual(hashBuf, expected)) return null;
    // Проверка свежести: auth_date обязан присутствовать и быть не старее MAX_AGE.
    const authDate = parseInt(params.get('auth_date') || '0', 10);
    if (!authDate || Math.floor(Date.now() / 1000) - authDate > maxAgeSec) return null;
    const userStr = params.get('user');
    return userStr ? JSON.parse(userStr) : {};
  } catch(e) { return null; }
}

function isDuplicateOrder(body) {
  const raw = String(body.items || '').replace(/\s+/g, '').slice(0, 80);
  const key = `dup_${body.phone}_${String(body.total)}_${raw}`;
  const now = Date.now();
  const last = parseInt(getProp(key) || '0');
  if (last && now - last < 20000) return true;
  setProp(key, String(now));
  return false;
}

function isHappyHourNow() {
  const now = new Date();
  const msk = new Date(now.getTime() + 3 * 3600_000);
  const day = msk.getUTCDay();
  const h   = msk.getUTCHours();
  const isWeekend = day === 0 || day === 6;
  const win = isWeekend ? HAPPY_HOUR.weekend : HAPPY_HOUR.weekday;
  return h >= win.start && h < win.end;
}

// ─── Обработка заказа ─────────────────────────────────────────────────────────
// Bot Арх #4: чистые помощники вынесены из handleOrder().
// handleOrder() теперь только оркестрирует БД/состояние/Telegram, а
// идентификация / ценообразование / формат доставки — отдельные функции без side-effects.

// BOT-M1: telegramId принимается только из верифицированного Telegram initData.
// Fallback на body.telegramId удалён — при провале верификации возвращаем '0'
// (анонимный заказ). Это предотвращает spoofing чужого Telegram ID.
function resolveClientId(body) {
  const rawInitData = body.tgInitData || body.initData;
  if (rawInitData && BOT_TOKEN) {
    const tgUser = verifyTgInitData(rawInitData, BOT_TOKEN);
    if (tgUser && tgUser.id) return String(tgUser.id);
    console.warn('resolveClientId: initData verification failed (hash mismatch or missing user)');
  }
  return '0';
}

// Цена за выбранный размер (клиент присылает selected_size). Должно совпадать с sizes в bot/index.html.
const SIZE_PRICES = {
  'багет французский': { '180g': 2.95, '360g': 5.50 },
  'пирог с курицей':   { '500g': 10.60, '1 кг': 19.20 },
  'торт орео':         { '0,6 кг': 35.00, '1,2 кг': 73.00 },
  'торт молочный':     { '0,6 кг': 35.00 },
  'торт шоколадный':   { '0,8 кг': 52.00 },
  'торт ягодный':      { '0,7 кг': 58.00 },
};
// Добавки к кофе: [группа, доплата]. Из каждой группы берётся одна добавка, всё остальное отбрасывается.
// Должно совпадать с окном кофе в bot/index.html.
const COFFEE_ADDONS = {
  '200 мл': ['vol', 0], '300 мл': ['vol', 0.5], '400 мл': ['vol', 1],
  '1 ч.л. сахара': ['sugar', 0], '2 ч.л. сахара': ['sugar', 0],
  'сироп ваниль': ['syrup', 0.5], 'сироп карамель': ['syrup', 0.5], 'сироп лесной орех': ['syrup', 0.5], 'сироп кокос': ['syrup', 0.5],
  'корица': ['cin', 0.3],
};
function _hasOwn(o, k) { return Object.prototype.hasOwnProperty.call(o, k); }
// Цена позиции и пометки для сотрудников (размер, объём, добавки) — только из белых списков выше
function priceItem(name, basePrice, category, item) {
  let price = basePrice;
  const notes = [];
  const sizes = SIZE_PRICES[name.toLowerCase()];
  const size = String(item.selected_size || '').trim();
  if (sizes && size && _hasOwn(sizes, size)) {
    price = sizes[size];
    notes.push(size.replace(/^(\d+)g$/, '$1 г'));
  }
  if (category === 'Кофе' && item.addons) {
    const used = new Set();
    String(item.addons).slice(0, 200).split(',').forEach(t => {
      const key = t.trim();
      if (!_hasOwn(COFFEE_ADDONS, key)) return;
      const [group, extra] = COFFEE_ADDONS[key];
      if (used.has(group)) return;
      used.add(group);
      price += extra;
      notes.push(key);
    });
  }
  return { price: Math.round(price * 100) / 100, notes };
}

// Доставка: та же цена, что DELIVERY_COST в Mini App; скидка счастливого часа на неё не действует.
const DELIVERY_COST = 3.50;
function isDeliveryOrder(body, isPreorder) {
  const addr = String(body.address || '').trim();
  return !isPreorder && addr !== '' && addr !== 'Самовывоз';
}

// P0 #5: серверные цены из CATALOG; P3 #14: скидка happy hour на стороне сервера.
// Возвращает { itemsText, total, totalStr, hhActive } без побочных эффектов; total включает доставку.
function priceOrder(body, isPreorder) {
  const catalogPriceMap = {}, catalogCatMap = {};
  CATALOG.forEach(p => { catalogPriceMap[p.name.toLowerCase()] = p.price; catalogCatMap[p.name.toLowerCase()] = p.category; });

  // Скидка счастливого часа — по hhEligible(), как happyPrice() в Mini App.
  // Цена со скидкой округляется за штуку — так же, как в приложении.
  const hhActive = !isPreorder && isHappyHourNow();
  const hhFactor = 1 - HAPPY_HOUR.discount;
  let itemsText = '';
  let total = 0, fullTotal = 0;
  try {
    const parsed = typeof body.items === 'string' ? JSON.parse(body.items) : body.items;
    if (Array.isArray(parsed)) {
      // DoS-защита: без лимита атакующий может прислать 100 000 позиций —
      // O(N) цикл здесь + O(N) SQL в decrementStock
      if (parsed.length > 50) throw new Error(`too many items: ${parsed.length}`);
      itemsText = parsed.flatMap(i => {
        const name = (i.product_name || '').trim();
        const qty  = Math.floor(Number(i.quantity));
        if (!name || !Number.isFinite(qty) || qty <= 0 || qty > 500) return [];
        const serverPrice = catalogPriceMap[name.toLowerCase()];
        if (serverPrice === undefined) {
          console.warn(`priceOrder: unknown product "${name.replace(/[\r\n\t]/g, ' ')}" — rejected (not in CATALOG)`);
          return [];
        }
        const category = catalogCatMap[name.toLowerCase()];
        const { price, notes } = priceItem(name, serverPrice, category, i);
        const unit = (hhActive && hhEligible(name, category)) ? Math.round(price * hhFactor * 100) / 100 : price;
        fullTotal += price * qty;
        total += unit * qty;
        return [`◆ ${name}${notes.length ? ` (${notes.join(', ')})` : ''} x${qty} — ${(price * qty).toFixed(2)} Br`];
      }).join('\n');
    } else {
      itemsText = String(body.items || '');
    }
  } catch(e) {
    itemsText = String(body.items || '');
  }

  if (isDeliveryOrder(body, isPreorder)) {
    fullTotal += DELIVERY_COST;
    total += DELIVERY_COST;
  }
  total = Math.round(total * 100) / 100;
  fullTotal = Math.round(fullTotal * 100) / 100;
  const hhPct = Math.round(HAPPY_HOUR.discount * 100);
  const hhSaved = hhActive && total < fullTotal;
  const totalStr = (hhSaved ? `~~${fullTotal.toFixed(2)}~~ ` : '') + total.toFixed(2) + ' Br' + (hhSaved ? ` 🎉 -${hhPct}% Счастливый час` : '');

  return { itemsText, total, totalStr, hhActive };
}

// Формат блока доставки/самовывоза/предзаказа. P2 #15: валидируем формат "YYYY-MM-DD в HH:MM".
function buildDeliveryBlock(body, isPreorder) {
  if (isPreorder && body.time && body.time !== 'undefined') {
    const pt = parsePreorderTime(body.time);
    return `*ПРЕДЗАКАЗ:*\n📅 Дата: ${pt.niceDate}\n🕐 Время: ${pt.rawTime}`;
  }
  if (body.address && body.address !== 'undefined' && body.address !== 'Самовывоз') {
    const payLabel = body.payment === 'card' ? '💳 Картой' : body.payment === 'cash' ? '💵 Наличными' : '';
    return `*АДРЕС ДОСТАВКИ:*\n🚕 ${body.address}${payLabel ? `\n${payLabel}` : ''}`;
  }
  if (body.time && body.time !== 'undefined') {
    return `*САМОВЫВОЗ:*\n📍 г. Витебск, ул. Ленина 74\n🕐 Время: ${body.time}`;
  }
  return `*САМОВЫВОЗ:*\n📍 г. Витебск, ул. Ленина 74`;
}

async function decrementStock(body) {
  if (!pgPool) return;
  try {
    const parsed = typeof body.items === 'string' ? JSON.parse(body.items) : body.items;
    if (!Array.isArray(parsed)) return;
    const names = [], qtys = [];
    for (const i of parsed) {
      const name = (i.product_name || '').trim();
      const qty  = Math.floor(Number(i.quantity));
      if (!name || !Number.isFinite(qty) || qty <= 0) continue;
      if (untrackedNames.has(name.toLowerCase())) continue;
      names.push(name);
      qtys.push(qty);
    }
    if (names.length === 0) return;
    // Один batch-UPDATE вместо N последовательных round-trip к PG
    await pgPool.query(
      `UPDATE "Product" pr SET stock = GREATEST(0, pr.stock - t.q)
       FROM unnest($1::text[], $2::int[]) AS t(n, q)
       WHERE pr.name = t.n`,
      [names, qtys]
    );
    console.log(`decrementStock: stock updated for ${names.length} items`);
    invalidateStockCache();
  } catch(e) {
    console.error('decrementStock:', e.message);
  }
}

// Первое «живое» сообщение заказа (статус «Оформлен»). Дальше его текст и кнопки
// обновляет CRM (buildLiveOrder в server.ts) — формат держим одинаковым.
function buildLiveOrderMessage(body, isPreorder, total, orderNum) {
  const n = escHtml(String(orderNum));
  const addr = String(body.address || 'Самовывоз');
  const isDelivery = isDeliveryOrder(body, isPreorder);
  const kind = isPreorder ? 'предзаказ' : (isDelivery ? 'доставка' : 'самовывоз');
  const steps = isDelivery ? ['Оформлен', 'Готовится', 'Готов', 'В пути'] : ['Оформлен', 'Готовится', 'Готов'];
  const prog = steps.map((t, i) => i === 0 ? `<b>● ${t}</b>` : `○ ${t}`).join(isDelivery ? ' ─ ' : ' ── ');
  const hhmm = (ms) => new Date(ms).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Minsk' });
  let when;
  if (isPreorder) {
    const pt = /^(\d{4})-(\d{2})-(\d{2}) в (\d{1,2}:\d{2})$/.exec(String(body.time || ''));
    when = pt ? `Предзаказ на <b>${pt[3]}.${pt[2]} в ${pt[4]}</b> · ул. Ленина, 74` : 'Предзаказ · ул. Ленина, 74';
  } else if (isDelivery) {
    // Как в чеке Mini App: «через 30–40 минут»
    when = `Доставим к <b>${hhmm(Date.now() + 30 * 60000)}–${hhmm(Date.now() + 40 * 60000)}</b> · ${escHtml(addr)}`;
  } else {
    const mins = parseInt(body.time, 10) || 20;
    when = `Заберите к <b>${hhmm(Date.now() + mins * 60000)}</b> · ул. Ленина, 74`;
  }
  const pay = isDelivery
    ? (body.payment === 'card' ? 'картой курьеру' : body.payment === 'cash' ? 'наличными курьеру' : 'оплата курьеру')
    : 'оплата при получении';
  const base = appBaseUrl();
  const row = [];
  if (base) row.push({ text: 'Открыть заказ ↗', web_app: { url: `${base}/?order=${encodeURIComponent(String(orderNum))}` } });
  row.push({ text: 'Отменить', callback_data: `cancel_${orderNum}` });
  return {
    text: `🧾 <b>Заказ №${n}</b> · ${kind}\n${prog}\n${when}\nИтого <b>${(Number(total) || 0).toFixed(2)} р.</b> · ${pay}`,
    reply_markup: { inline_keyboard: [row] },
  };
}

// ─── Согласия клиентов ────────────────────────────────────────────────────────
// kind: offer — условия оферты, pd — персональные данные профиля, promo — рассылка акций.
// Действует последняя запись клиента по каждому виду. Без БД — только в памяти (для разработки).
const _consentMem = [];
function docVersion(v) { return /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : null; }
// rows: [{ kind, granted, version }]. Ошибка записи пробрасывается: согласие без записи не считаем полученным.
async function logConsent({ clientId = null, orderNumber = null, source }, rows) {
  if (!pgPool) { rows.forEach(r => _consentMem.push({ clientId, orderNumber, source, ...r, at: new Date() })); return; }
  const vals = [], args = [];
  rows.forEach(r => {
    const n = args.length;
    vals.push(`($${n + 1},$${n + 2},$${n + 3},$${n + 4},$${n + 5},$${n + 6})`);
    args.push(clientId, orderNumber, r.kind, r.granted, r.version || null, source);
  });
  await pgPool.query(`INSERT INTO bot_consent (client_id, order_number, kind, granted, doc_version, source) VALUES ${vals.join(',')}`, args);
}
// Действующие согласия клиента: { pd: { granted, version, at }, … }
async function getConsents(clientId) {
  const out = {};
  if (!pgPool) {
    _consentMem.filter(r => r.clientId === clientId).forEach(r => { out[r.kind] = { granted: r.granted, version: r.version || null, at: r.at }; });
    return out;
  }
  const { rows } = await pgPool.query(
    'SELECT DISTINCT ON (kind) kind, granted, doc_version, created_at FROM bot_consent WHERE client_id = $1 ORDER BY kind, id DESC', [clientId]);
  rows.forEach(r => { out[r.kind] = { granted: r.granted, version: r.doc_version, at: r.created_at }; });
  return out;
}
// Кому можно слать акции: согласие дано и не отозвано (в приложении или кнопкой под рассылкой)
async function promoRecipients() {
  let ids;
  if (pgPool) {
    const { rows } = await pgPool.query(
      `SELECT client_id FROM (
         SELECT DISTINCT ON (client_id) client_id, granted FROM bot_consent
         WHERE kind = 'promo' AND client_id IS NOT NULL ORDER BY client_id, id DESC
       ) t WHERE granted`);
    ids = rows.map(r => r.client_id);
  } else {
    const last = new Map();
    _consentMem.filter(r => r.kind === 'promo' && r.clientId).forEach(r => last.set(r.clientId, r.granted));
    ids = [...last].filter(([, g]) => g).map(([id]) => id);
  }
  await storageAdapter.reload('hh_optout');
  const optout = hhOptout();
  return ids.filter(id => !optout.has(id));
}
// Включить / выключить акции клиенту. По очереди: список отписок читается и пишется целиком.
let _promoQueue = Promise.resolve();
function setPromo(id, on, source, version) {
  const run = _promoQueue.then(async () => {
    await logConsent({ clientId: id, source }, [{ kind: 'promo', granted: on, version }]);
    await storageAdapter.reload('hh_optout');
    const set = hhOptout();
    if (on) set.delete(id); else set.add(id);
    await setProp('hh_optout', JSON.stringify([...set].slice(-10000)));
  });
  _promoQueue = run.catch(() => {});
  return run;
}

async function handleOrder(body) {
  if (isDuplicateOrder(body)) { console.log('Duplicate order ignored'); return { ok: true, duplicate: true }; }
  const isPreorder = body.type === 'Предзаказ';

  const clientId = resolveClientId(body);
  const { total } = priceOrder(body, isPreorder);
  const orderNum  = await getNextOrderNum();

  const saved = await saveOrderToDB(body, isPreorder, total, orderNum, clientId);
  if (!saved) {
    console.error(`handleOrder: order #${orderNum} NOT persisted — aborting`);
    return { ok: false, error: 'save_failed' };
  }

  await decrementStock(body);

  // Принятие оферты при оформлении — запись рядом с номером заказа. Приложение без отметки
  // заказ не отправит; старая открытая версия поля не пришлёт — заказ принимаем, записи не будет.
  const offerVersion = docVersion(body.offerVersion);
  if (offerVersion) {
    try {
      await logConsent({ clientId: clientId !== '0' ? clientId : null, orderNumber: String(orderNum), source: 'order' },
        [{ kind: 'offer', granted: true, version: offerVersion }]);
    } catch (e) { console.error(`offer consent for order #${orderNum}:`, e.message); }
  }

  if (clientId !== '0') {
    // Сохраняем clientId для /api/order/done (рейтинг при выдаче заказа)
    setProp(`client_id_${orderNum}`, clientId);

    // «Живое» сообщение заказа: бот создаёт его, CRM дальше редактирует на месте
    // при каждом статусе (id сохраняем в "Order"."crmMessageId").
    const live = buildLiveOrderMessage(body, isPreorder, total, orderNum);
    const r = await tg('sendMessage', { chat_id: clientId, text: live.text, parse_mode: 'HTML', reply_markup: live.reply_markup });
    if (r?.ok) {
      setProp(`receipt_${orderNum}`, JSON.stringify({ chatId: clientId, msgId: r.result.message_id }));
      if (pgPool) {
        try {
          await pgPool.query(`UPDATE "Order" SET "crmMessageId"=$1 WHERE "orderNumber"=$2`, [r.result.message_id, String(orderNum)]);
        } catch (e) { console.error('live message id save:', e.message); }
      }
    }
  }

  return { ok: true, orderNum };
}

const RATING_KEYBOARD = [[
  { text: '1⭐', callback_data: 'rate_1_ROW' },
  { text: '2⭐', callback_data: 'rate_2_ROW' },
  { text: '3⭐', callback_data: 'rate_3_ROW' },
  { text: '4⭐', callback_data: 'rate_4_ROW' },
  { text: '5⭐', callback_data: 'rate_5_ROW' }
]];
function ratingKeyboard(rowNum) {
  return [RATING_KEYBOARD[0].map(b => ({ ...b, callback_data: b.callback_data.replace('ROW', rowNum) }))];
}

// ─── Обработка кнопок ─────────────────────────────────────────────────────────
// ─── Обработка кнопок (доставка + оценка) ────────────────────────────────────
// Управление заказами и имя администратора смены — в CRM-дашборде, не в Telegram.
async function handleCallback(cb) {
  if (cbSeen.has(cb.id)) {
    await tg('answerCallbackQuery', { callback_query_id: String(cb.id), text: '', show_alert: false });
    return;
  }
  cbSeen.set(cb.id, Date.now());

  const parts  = cb.data.split('_');
  const action = parts[0];

  if (action !== 'rate' && action !== 'hhoff' && action !== 'hhon') {
    await tg('answerCallbackQuery', { callback_query_id: String(cb.id), text: '', show_alert: false });
  }

  // ── Отписка / подписка на рассылку счастливого часа ───────────────────────
  if (action === 'hhoff' || action === 'hhon') {
    const id = String(cb.from && cb.from.id || '');
    if (/^\d{5,}$/.test(id)) await setPromo(id, action === 'hhon', 'bot');
    await tg('answerCallbackQuery', {
      callback_query_id: String(cb.id), show_alert: false,
      text: action === 'hhoff' ? 'Готово, акции больше не пришлём. Уведомления о заказах приходят как обычно.' : 'Снова будем присылать акции'
    });
    if (cb.message) await tg('editMessageReplyMarkup', { chat_id: cb.message.chat.id, message_id: cb.message.message_id, reply_markup: hhKeyboard(action === 'hhon') });
    return;
  }

  // ── Курьер подтверждает доставку ("✅ Доставлен" в чате доставки) ─────────
  if (action === 'delivered') {
    // Only accept from the configured delivery chat to prevent unauthorized status changes
    if (DELIVERY_CHAT_ID && String(cb.message?.chat?.id) !== String(DELIVERY_CHAT_ID)) {
      await tg('answerCallbackQuery', { callback_query_id: String(cb.id), text: '', show_alert: false });
      return;
    }
    const dbId = parseInt(parts[1]);
    await tg('answerCallbackQuery', { callback_query_id: String(cb.id), text: '✅ Статус обновлён', show_alert: false });
    // Убираем кнопку чтобы не нажимали повторно
    await tg('editMessageReplyMarkup', { chat_id: cb.message.chat.id, message_id: cb.message.message_id, reply_markup: { inline_keyboard: [] } });

    if (!pgPool || !dbId) return;
    try {
      const { rows } = await pgPool.query(
        `UPDATE "Order" SET status=$1 WHERE id=$2 RETURNING "orderNumber","telegramId"`,
        ['Доставлен', dbId]
      );
      if (!rows.length) { console.warn(`delivered: order id=${dbId} not found`); return; }
      const { orderNumber, telegramId } = rows[0];
      console.log(`delivered: order #${orderNumber} → Доставлен, clientId=…${String(telegramId).slice(-4)}`);
      if (telegramId && telegramId !== '0') {
        await tg('sendMessage', {
          chat_id:      String(telegramId),
          text:         `🎉 Ваш заказ №${orderNumber} доставлен!\n\nСпасибо, что выбрали нас! 🙏\n\nОцените качество обслуживания:`,
          reply_markup: { inline_keyboard: ratingKeyboard(orderNumber) }
        });
      }
    } catch(e) { console.error('delivered callback DB error:', e.message); }
    return;
  }

  // ── Оценка звёздами (rate_N_rowNum — от бота, star_N_orderNum — от CRM) ────
  if (action === 'rate' || action === 'star') {
    const stars    = parseInt(parts[1], 10);
    // Диапазон 1–5 обязателен: иначе stars=999 запишется в БД и '⭐'.repeat(999)
    // построит огромную строку (порча данных / мелкий DoS).
    if (!Number.isInteger(stars) || stars < 1 || stars > 5) {
      await tg('answerCallbackQuery', { callback_query_id: String(cb.id), text: '', show_alert: false });
      return;
    }
    const refValue = parts[2]; // rowNum (rate) или orderNumber (star)
    const starStr  = '⭐'.repeat(stars) + ` (${stars}/5)`;

    await tg('answerCallbackQuery', { callback_query_id: String(cb.id), text: starStr, show_alert: false });

    const existingRaw = getProp(`pending_${cb.from.id}`);
    if (existingRaw) {
      try {
        const ep = JSON.parse(existingRaw);
        if (ep.reviewReqMsgId) {
          const update = action === 'star'
            ? { stars, orderNumber: refValue, reviewReqMsgId: ep.reviewReqMsgId }
            : { stars, rowNum: parseInt(refValue), reviewReqMsgId: ep.reviewReqMsgId };
          setProp(`pending_${cb.from.id}`, JSON.stringify(update));
          return;
        }
      } catch(e) {}
    }

    const [, reviewRes] = await tgAll([
      ['deleteMessage', { chat_id: String(cb.from.id), message_id: cb.message.message_id }],
      ['sendMessage', {
        chat_id:    String(cb.from.id),
        text:       `💬 *Оставьте ваш отзыв*\n\nВы оценили: ${starStr}\n\n_Напишите комментарий или_ /skip`,
        parse_mode: 'Markdown'
      }]
    ]);

    const pendingData = action === 'star'
      ? { stars, orderNumber: refValue, reviewReqMsgId: reviewRes?.ok ? reviewRes.result.message_id : null }
      : { stars, rowNum: parseInt(refValue), reviewReqMsgId: reviewRes?.ok ? reviewRes.result.message_id : null };
    setProp(`pending_${cb.from.id}`, JSON.stringify(pendingData));
    return;
  }
}


// ─── Обработка текстовых сообщений (отзыв) ───────────────────────────────────
async function handleTextMessage(message) {
  const senderId = String(message.from.id);
  const msgText  = message.text.trim();

  const msgKey = `msg_${message.chat.id}_${message.message_id}`;
  if (getProp(msgKey)) return;
  setProp(msgKey, '1');

  // ── Отзыв после оценки ────────────────────────────────────────────────────
  const pendingRaw = getProp(`pending_${senderId}`);
  if (!pendingRaw) return;

  let data = {};
  try { data = JSON.parse(pendingRaw) || {}; } catch { delProp(`pending_${senderId}`); return; }
  const isSkip = msgText === '/skip';

  if (!isSkip && pgPool) {
    try {
      const orderNum = data.orderNumber || data.rowNum;
      await pgPool.query(
        `UPDATE "Order" SET review=$1, rating=$2 WHERE "orderNumber"=$3`,
        [msgText.slice(0, 2000), data.stars || null, String(orderNum)]
      );
      console.log(`Review saved for order ${orderNum}`);
    } catch(e) {
      console.error('review DB save:', e.message);
    }
  }

  const calls = [];
  if (data.reviewReqMsgId) calls.push(['deleteMessage',
    { chat_id: senderId, message_id: data.reviewReqMsgId }]);
  calls.push(['sendMessage', {
    chat_id:    senderId,
    text:       isSkip ? '🙏 *Спасибо за оценку!* Рады видеть вас снова 🍞' : '🙏 *Спасибо за отзыв!*',
    parse_mode: 'Markdown'
  }]);

  await tgAll(calls);
  delProp(`pending_${senderId}`);
}

// ─── Маршруты ─────────────────────────────────────────────────────────────────

app.post('/webhook', (req, res) => {
  if (!WEBHOOK_SECRET) {
    console.error('[webhook] WEBHOOK_SECRET не задан — все запросы отклоняются. Задайте WEBHOOK_SECRET в .env');
    return res.sendStatus(403);
  }
  const token = req.headers['x-telegram-bot-api-secret-token'];
  if (!safeEquals(token, WEBHOOK_SECRET)) return res.sendStatus(403);
  res.sendStatus(200);
  const body = req.body;
  if (!body) return;
  if (body.callback_query) {
    handleCallback(body.callback_query).catch(e => console.error('callback err:', e));
  } else if (body.message?.text) {
    handleTextMessage(body.message).catch(e => console.error('message err:', e));
  }
});

const VALID_ORDER_TYPES = new Set(['Заказ', 'Предзаказ', 'Доставка', 'Самовывоз', '']);
const PHONE_RE = /^\+?[\d\s\-()]{7,20}$/;

app.post('/order', orderLimiter, async (req, res) => {
  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch(e) {
      console.error('/order JSON parse failed:', e.message);
      return res.status(400).json({ ok: false, error: 'invalid_json' });
    }
  }
  if (!body) return res.status(400).json({ ok: false, error: 'empty_body' });

  const phone = String(body.phone || '').trim().slice(0, 30);
  const name  = String(body.name  || '').trim().slice(0, 100);
  const type  = String(body.type  || '').trim();
  body.address = String(body.address || '').trim().slice(0, 300);
  body.note    = String(body.note    || '').trim().slice(0, 500);

  if (!phone || !PHONE_RE.test(phone)) {
    console.warn('/order rejected: missing or invalid phone (****' + String(phone).slice(-4) + ')');
    return res.status(400).json({ ok: false, error: 'invalid_phone' });
  }
  if (!name) {
    console.warn('/order rejected: missing name');
    return res.status(400).json({ ok: false, error: 'missing_name' });
  }
  if (!VALID_ORDER_TYPES.has(type)) {
    console.warn('/order rejected: invalid type', JSON.stringify(type));
    return res.status(400).json({ ok: false, error: 'invalid_type' });
  }
  if (type === 'Предзаказ') {
    // Full preorder datetime format: "YYYY-MM-DD в HH:MM"
    const fullTimeStr = String(body.time || '').trim();
    const fullM = fullTimeStr.match(/^(\d{4})-(\d{2})-(\d{2})\s+в\s+(\d{1,2}):(\d{2})$/);
    if (!fullM) return res.status(400).json({ ok: false, error: 'invalid_preorder_time_format' });
    const totalMin = parseInt(fullM[4], 10) * 60 + parseInt(fullM[5], 10);
    if (totalMin < 7 * 60 || totalMin > 11 * 60) {
      return res.status(400).json({ ok: false, error: 'preorder_time_out_of_range', message: 'Время предзаказа должно быть в диапазоне 07:00–11:00' });
    }
    const orderDate = new Date(`${fullM[1]}-${fullM[2]}-${fullM[3]}T00:00:00`);
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const maxDate = new Date(today); maxDate.setDate(today.getDate() + 30);
    if (orderDate < today) {
      return res.status(400).json({ ok: false, error: 'preorder_date_in_past', message: 'Дата предзаказа не может быть в прошлом' });
    }
    if (orderDate > maxDate) {
      return res.status(400).json({ ok: false, error: 'preorder_date_too_far', message: 'Дата предзаказа не может быть позже чем через 30 дней' });
    }
  }

  // P2 #12 (сервер): дожидаемся подтверждения записи заказа и отдаём клиенту реальный
  // результат, чтобы фронт не очищал корзину и не показывал чек при сбое.
  console.log('/order accepted, type:', type, 'name:', (name ? name[0]+'***' : '?'), 'phone: ****'+String(phone).slice(-4));
  try {
    const result = await handleOrder(body);
    if (result && result.ok) {
      return res.json({ ok: true, orderNum: result.orderNum });
    }
    return res.status(502).json({ ok: false, error: (result && result.error) || 'order_failed' });
  } catch(e) {
    console.error('order err:', e);
    return res.status(500).json({ ok: false, error: 'internal' });
  }
});


// Вызывается дашбордом когда заказ выдан/доставлен — отправляет клиенту запрос оценки
app.post('/api/order/done', async (req, res) => {
  const secret = config.ADMIN_SECRET;
  if (!secret) {
    console.error('[order/done] ADMIN_SECRET не задан — все запросы отклоняются. Задайте ADMIN_SECRET в .env');
    return res.status(403).json({ ok: false, error: 'unauthorized' });
  }
  const provided = req.headers['x-admin-secret'] || (req.body || {}).adminSecret;
  if (!safeEquals(provided, secret)) {
    console.warn('/api/order/done: 403 — неверный ADMIN_SECRET');
    return res.status(403).json({ ok: false, error: 'unauthorized' });
  }

  const orderNum = String((req.body || {}).orderNumber || '');
  if (!orderNum) return res.status(400).json({ ok: false, error: 'orderNumber required' });

  // clientId ищем сначала в props, потом в БД (на случай рестарта сервера)
  let clientId = getProp(`client_id_${orderNum}`);
  if ((!clientId || clientId === '0') && pgPool) {
    try {
      const { rows } = await pgPool.query(
        `SELECT "telegramId" FROM "Order" WHERE "orderNumber" = $1 LIMIT 1`,
        [orderNum]
      );
      if (rows.length) clientId = rows[0].telegramId;
    } catch(e) {
      console.error('/api/order/done DB lookup:', e.message);
    }
  }

  res.json({ ok: true });

  if (!clientId || clientId === '0') {
    console.log(`/api/order/done: orderNumber=${orderNum} — clientId не найден, рейтинг пропущен`);
    return;
  }

  console.log(`/api/order/done: clientId=…${String(clientId).slice(-4)} orderNum=${orderNum}`);
  const ratingResult = await tg('sendMessage', {
    chat_id:      String(clientId),
    text:         `🎉 Ваш заказ №${orderNum} уже у вас!\n\nСпасибо, что выбрали нас! 🙏\n\nОцените качество обслуживания:`,
    reply_markup: { inline_keyboard: ratingKeyboard(orderNum) }
  });
  console.log(`/api/order/done: rating send →`, JSON.stringify(ratingResult).slice(0, 200));
  if (ratingResult?.ok) {
    setProp(`done_msg_${orderNum}`, JSON.stringify({ chatId: String(clientId), msgId: ratingResult.result.message_id }));
  }
});

// BOT-H1/DS-01: история доступна только по верифицированному initData.
// telegramId берётся из подписанного payload'а Telegram, не из query-параметра.
app.post('/api/orders/history', stockLimiter, async (req, res) => {
  const rawInitData = req.body?.tgInitData || '';
  if (!rawInitData) return res.json({ ok: true, orders: [] });

  // Статус своих заказов: Telegram не обновляет initData, пока Mini App открыт в фоне,
  // поэтому здесь принимаем initData до 24 ч — столько плашка заказа живёт в приложении.
  const tgUser = verifyTgInitData(rawInitData, BOT_TOKEN, ORDER_STATUS_INIT_DATA_MAX_AGE_SEC);
  if (!tgUser || !tgUser.id) {
    return res.status(401).json({ ok: false, error: 'initData verification failed' });
  }

  const telegramId = String(tgUser.id);
  if (!pgPool) return res.json({ ok: true, orders: [], source: 'no_db' });
  try {
    const { rows } = await pgPool.query(
      `SELECT "orderNumber","customerName","phone","content","amount","status","address","isPreorder","telegramId","createdAt"
       FROM "Order"
       WHERE "telegramId" = $1
       ORDER BY "id" DESC
       LIMIT 10`,
      [telegramId]
    );
    res.json({ ok: true, orders: rows });
  } catch(e) {
    console.error('/api/orders/history error:', e.message);
    res.json({ ok: true, orders: [] });
  }
});

// Клиент из подписанного initData для /api/notify и /api/profile; null — ответ с ошибкой уже отправлен
function consentClient(req, res) {
  const tgUser = verifyTgInitData(req.body?.tgInitData || '', BOT_TOKEN, ORDER_STATUS_INIT_DATA_MAX_AGE_SEC);
  if (!tgUser || !tgUser.id) { res.status(401).json({ ok: false, error: 'initData verification failed' }); return null; }
  const id = String(tgUser.id);
  if (!/^\d{5,}$/.test(id)) { res.status(400).json({ ok: false, error: 'bad id' }); return null; }
  return id;
}
async function profileState(id) {
  const c = await getConsents(id);
  await storageAdapter.reload('hh_optout');
  return {
    ok: true,
    registered: !!(c.pd && c.pd.granted),
    withdrawn: !!(c.pd && !c.pd.granted),
    since: c.pd && c.pd.granted ? c.pd.at : null,
    promo: !!(c.promo && c.promo.granted) && !hhOptout().has(id),
  };
}

// Кабинет → «Уведомления»: акции приходят только тем, кто сам согласился.
// Без поля on — просто вернуть состояние.
app.post('/api/notify', hhLimiter, async (req, res) => {
  const id = consentClient(req, res);
  if (!id) return;
  try {
    const on = req.body.on;
    if (on === true || on === false) await setPromo(id, on, 'app', docVersion(req.body.version));
    res.json({ ok: true, on: (await profileState(id)).promo });
  } catch (e) {
    console.error('/api/notify:', e.message);
    res.status(500).json({ ok: false, error: 'internal' });
  }
});

// Регистрация в кабинете. Имя, телефон и адрес сюда не приходят — они остаются на телефоне клиента;
// сервер хранит только Telegram ID и согласия. action: register | withdraw, без него — состояние.
app.post('/api/profile', hhLimiter, async (req, res) => {
  const id = consentClient(req, res);
  if (!id) return;
  const { action, offer, pd, promo } = req.body;
  try {
    if (action === 'register') {
      const version = docVersion(req.body.version);
      if (offer !== true || pd !== true || !version) return res.status(400).json({ ok: false, error: 'consent_required' });
      await logConsent({ clientId: id, source: 'register' }, [
        { kind: 'offer', granted: true, version }, { kind: 'pd', granted: true, version }]);
      if (promo === true) await setPromo(id, true, 'register', version);
    } else if (action === 'withdraw') {
      await logConsent({ clientId: id, source: 'app' }, [{ kind: 'pd', granted: false, version: docVersion(req.body.version) }]);
      await setPromo(id, false, 'app');
    } else if (action !== undefined) return res.status(400).json({ ok: false, error: 'bad action' });
    res.json(await profileState(id));
  } catch (e) {
    console.error('/api/profile:', e.message);
    res.status(500).json({ ok: false, error: 'internal' });
  }
});

// BOT-M3: приём отзыва из Mini App. Текст экранируется и пересылается админу.
// telegramId считается недоверенным (клиент шлёт его напрямую, без initData),
// поэтому используется только как информационная метка, не как идентификатор.
app.post('/review', orderLimiter, async (req, res) => {
  const body = req.body || {};
  const name = String(body.name || '').trim().slice(0, 100);
  const text = String(body.text || '').trim().slice(0, 2000);
  const items = String(body.items || '').trim().slice(0, 1000);
  const tgId = String(body.telegramId || '0').replace(/[^0-9]/g, '').slice(0, 20) || '0';
  const ratingRaw = parseInt(body.rating, 10);
  const rating = Number.isInteger(ratingRaw) && ratingRaw >= 1 && ratingRaw <= 5 ? ratingRaw : null;

  if (!name || !text) {
    return res.status(400).json({ ok: false, error: 'name and text required' });
  }

  // Админу в Telegram ничего не отправляем — отзывы смотрят в CRM-дашборде
  // (список строится по непустому "Order".review). Пишем текст и оценку
  // в последний заказ клиента без отзыва.
  if (pgPool && tgId !== '0') {
    try {
      const { rowCount } = await pgPool.query(
        `UPDATE "Order" SET review=$1, rating=COALESCE($2, rating) WHERE id = (
           SELECT id FROM "Order" WHERE "telegramId"=$3 AND review IS NULL
           ORDER BY "createdAt" DESC LIMIT 1
         )`,
        [`${name}: ${text}`.slice(0, 2000), rating, tgId]
      );
      if (!rowCount) console.warn('/review: у клиента нет заказа без отзыва — отзыв не сохранён');
    } catch(e) { console.error('/review save:', e.message); }
  } else {
    console.warn('/review: нет БД или telegramId — отзыв не сохранён');
  }

  res.json({ ok: true });
});

// Кэш /api/stock: каждое открытие Mini App дёргает этот endpoint, без кэша
// 50 одновременных пользователей = 50 SELECT и исчерпание пула соединений.
// TTL 30 с; при заказе кэш сбрасывается (см. decrementStock).
const _stockCache = { payload: null, ts: 0 };
const STOCK_CACHE_TTL = 30_000;
function invalidateStockCache() { _stockCache.payload = null; _stockCache.ts = 0; }

app.get('/api/stock', stockLimiter, async (req, res) => {
  if (!pgPool) {
    return res.json({ ok: false, error: 'db_unavailable', stock: {}, catalog: [], flags: {} });
  }
  if (_stockCache.payload && Date.now() - _stockCache.ts < STOCK_CACHE_TTL) {
    return res.json(_stockCache.payload);
  }
  try {
    const result = await pgPool.query('SELECT name, stock, "isNew", "isBestSeller" FROM "Product"');
    const stock = {};
    const flags = {};
    result.rows.forEach(r => {
      if (!untrackedNames.has(r.name.toLowerCase())) stock[r.name.toLowerCase()] = r.stock;
      if (r.isNew || r.isBestSeller) {
        flags[r.name.toLowerCase()] = { isNew: !!r.isNew, bestseller: !!r.isBestSeller };
      }
    });
    const payload = { ok: true, stock, catalog: CATALOG, flags };
    _stockCache.payload = payload;
    _stockCache.ts = Date.now();
    res.json(payload);
  } catch(e) {
    console.error('/api/stock DB error:', e.message);
    res.json({ ok: false, error: 'db_error', stock: {}, catalog: [], flags: {} });
  }
});

// Bot Арх #5: canonical catalog endpoint — server is the single source of truth
app.get('/api/catalog', stockLimiter, (req, res) => {
  res.json({ ok: true, catalog: CATALOG });
});

// P2 #13: happy hour статус по серверному времени (UTC+3, Минск)
app.get('/api/happyhour', hhLimiter, (req, res) => {
  const now = new Date();
  const msk = new Date(now.getTime() + 3 * 3600_000);
  const day = msk.getUTCDay();
  const h   = msk.getUTCHours();
  const m   = msk.getUTCMinutes();
  const isWeekend = day === 0 || day === 6;
  const win     = isWeekend ? HAPPY_HOUR.weekend : HAPPY_HOUR.weekday;
  const active  = h >= win.start && h < win.end;
  const minLeft = active ? (win.end * 60) - (h * 60 + m) : 0;
  res.json({ ok: true, active, minLeft });
});

// BOT-M3: конфиг для Mini App (fetchConfig) — расписание happy hour и скидка.
// Single source of truth — const HAPPY_HOUR выше.
app.get('/api/config', hhLimiter, (req, res) => {
  res.json({
    ok: true,
    happyHour: {
      weekday:  HAPPY_HOUR.weekday,
      weekend:  HAPPY_HOUR.weekend,
      discount: HAPPY_HOUR.discount,
    },
    // База ссылки для QR в чеке; только https, иначе не отдаём
    crmOrderUrl: /^https:\/\//.test(config.CRM_PUBLIC_URL) ? config.CRM_PUBLIC_URL + '/o/' : null,
  });
});

app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));
app.get('/health', async (req, res) => {
  const isAdmin = config.ADMIN_SECRET && safeEquals(req.headers['x-admin-secret'] || '', config.ADMIN_SECRET);
  if (!isAdmin) return res.json({ status: 'ok' });
  // Реальный пинг БД: !!pgPool всегда true даже когда база недоступна —
  // для дашборда мониторинга это давало ложное «БД ок».
  let database = false;
  if (pgPool) {
    try { await pgPool.query('SELECT 1'); database = true; } catch { database = false; }
  }
  res.json({
    status: 'ok',
    uptime: Math.floor(process.uptime()),
    database,
    telegram: !!BOT_TOKEN,
    ts: new Date().toISOString(),
  });
});

// ─── Установка вебхука ────────────────────────────────────────────────────────
// Вебхук Telegram у бота и CRM общий (один TELEGRAM_BOT_TOKEN), а Telegram
// хранит только ОДИН вебхук на токен: кто регистрируется последним, тот и
// получает нажатия звёзд, отзывы и кнопку курьера. Владелец — CRM-дашборд
// (/api/telegram/webhook): он ведёт заказы и сам шлёт запрос оценки при
// статусе «Выдан»/«Доставлен». Бот регистрирует вебхук только по явному
// BOT_WEBHOOK=on (например, если у бота свой отдельный токен).
async function setWebhook() {
  if (process.env.BOT_WEBHOOK !== 'on') {
    console.log('setWebhook: пропущено — вебхуком владеет CRM (BOT_WEBHOOK=on, чтобы включить)');
    return;
  }
  const RAILWAY_URL = config.WEBHOOK_BASE_URL;

  if (!RAILWAY_URL) {
    console.log('WEBHOOK_BASE_URL not set, skipping webhook setup');
    return;
  }

  const webhookPayload = {
    url:                  `${RAILWAY_URL}/webhook`,
    drop_pending_updates: false,
    max_connections:      40,
    allowed_updates:      ['message', 'edited_message', 'callback_query']
  };
  if (WEBHOOK_SECRET) webhookPayload.secret_token = WEBHOOK_SECRET;
  const res = await tg('setWebhook', webhookPayload);
  console.log('setWebhook:', JSON.stringify(res));
}

function mskDateKey() {
  const msk = new Date(Date.now() + 3 * 3600 * 1000);
  return `${msk.getUTCFullYear()}-${String(msk.getUTCMonth()+1).padStart(2,'0')}-${String(msk.getUTCDate()).padStart(2,'0')}`;
}

// ─── Happy Hour уведомления ───────────────────────────────────────────────────
// Рассылка в начале счастливого часа: баннер, короткий текст и кнопки
// «Открыть меню» / «Не присылать акции». Отписавшиеся — в bot_state.hh_optout.
// Баннеры hh-weekday.jpg / hh-weekend.jpg с нарисованным временем: при смене
// расписания HAPPY_HOUR их нужно перерисовать и поменять HH_PHOTO_VER.
const HH_PHOTO_VER = 1;
function appBaseUrl() {
  return /^https:\/\//.test(config.WEBHOOK_BASE_URL) ? config.WEBHOOK_BASE_URL.replace(/\/+$/, '') : null;
}
function hhKeyboard(subscribed) {
  const base = appBaseUrl(), rows = [];
  if (base) rows.push([{ text: 'Открыть меню', web_app: { url: `${base}/` } }]);
  rows.push([subscribed
    ? { text: 'Не присылать акции', callback_data: 'hhoff' }
    : { text: 'Снова присылать акции', callback_data: 'hhon' }]);
  return { inline_keyboard: rows };
}
function hhOptout() {
  try { const a = JSON.parse(getProp('hh_optout') || '[]'); return new Set(Array.isArray(a) ? a.map(String) : []); } catch(e) { return new Set(); }
}
async function sendHappyHourNotifications() {
  // Только те, кто дал согласие на рассылку (журнал bot_consent) и не отписался
  const targets = await promoRecipients();
  if (!targets.length) { console.log('happyHour: no consented clients'); return; }
  console.log(`happyHour: sending to ${targets.length} consented clients`);

  const msk = new Date(Date.now() + 3 * 3600 * 1000);
  const isWeekend = msk.getUTCDay() === 0 || msk.getUTCDay() === 6;
  const win = isWeekend ? HAPPY_HOUR.weekend : HAPPY_HOUR.weekday;
  const pct = Math.round(HAPPY_HOUR.discount * 100);
  const caption =
    `<b>−${pct}% на хлеб, пироги, пиццу и пончики до ${String(win.end).padStart(2, '0')}:00</b> ⏰\n\n` +
    `Счастливый час уже начался: заходите на ул. Ленина, 74 или закажите в приложении.`;
  const reply_markup = hhKeyboard(true);
  // Фото: первый раз — по ссылке, дальше — по file_id из Telegram (не качает картинку заново)
  const kind = isWeekend ? 'weekend' : 'weekday';
  const photoKey = `hh_photo_v${HH_PHOTO_VER}_${kind}`;
  const base = appBaseUrl();
  let photo = getProp(photoKey) || (base ? `${base}/images/hh-${kind}.jpg` : null);

  const sendOne = async (cid) => {
    if (photo) {
      const r = await tg('sendPhoto', { chat_id: String(cid), photo, caption, parse_mode: 'HTML', reply_markup });
      if (r.ok) {
        const ph = r.result && r.result.photo;
        if (ph && ph.length && !getProp(photoKey)) { photo = ph[ph.length - 1].file_id; setProp(photoKey, photo); }
        return r;
      }
      // картинка не загрузилась — шлём текстом, а не считаем получателя «мёртвым»
      if (r.error_code === 400 && /photo|file|url|image|wrong type/i.test(r.description || '')) {
        console.warn('happyHour: photo failed, sending text only:', r.description);
        photo = null; setProp(photoKey, '');
      } else return r;
    }
    return tg('sendMessage', { chat_id: String(cid), text: caption, parse_mode: 'HTML', reply_markup });
  };

  const deadIds = new Set(); // 403 = bot blocked, 400 = chat not found (другие 400 — ошибка нашего запроса, а не клиента)
  const handle = (cid, r) => { if (r && !r.ok && (r.error_code === 403 || (r.error_code === 400 && /chat not found|deactivated/i.test(r.description || '')))) deadIds.add(cid); return r; };
  // первому — отдельно: проверяем фото и получаем file_id до массовой отправки
  handle(targets[0], await sendOne(targets[0]).catch(e => { console.error('happyHour first:', e.message); return { ok: false }; }));
  const rest = targets.slice(1);
  const BATCH = 25;
  for (let i = 0; i < rest.length; i += BATCH) {
    const batch = rest.slice(i, i + BATCH);
    const results = await Promise.all(batch.map(cid =>
      sendOne(cid).then(r => handle(cid, r)).catch(e => { console.error(`happyHour ${cid}:`, e.message); return { ok: false }; })
    ));
    // Flood limit Telegram: при 429 ждём retry_after, иначе бот блокируется
    // на N секунд, а мы продолжаем слать запросы впустую
    const flood = results.find(r => r && r.error_code === 429 && r.parameters && r.parameters.retry_after);
    if (flood) {
      const waitSec = Math.min(flood.parameters.retry_after, 60);
      console.warn(`happyHour: flood limit, waiting ${waitSec}s`);
      await new Promise(r => setTimeout(r, waitSec * 1000));
    }
    if (i + BATCH < rest.length) await new Promise(r => setTimeout(r, 1100));
  }
  if (deadIds.size > 0) {
    for (const cid of deadIds) await setPromo(cid, false, 'blocked');
    console.log(`happyHour: unsubscribed ${deadIds.size} clients who blocked the bot`);
  }
}

// ─── Запуск ───────────────────────────────────────────────────────────────────
validateConfig();

app.listen(PORT, async () => {
  console.log(`Bot listening on port ${PORT}`);
  await initDB();             // состояние загружено из PostgreSQL
  await syncCatalogToWarehouse();
  await setWebhook();

  // Таймеры запускаются ПОСЛЕ initDB(), чтобы happy_hour_sent_date
  // был уже загружен — рестарт в нужный час
  // не вызовет повторную отправку.

  // ─── Happy Hour уведомления ──────────────────────────────────────
  setInterval(() => {
    const msk = new Date(Date.now() + 3 * 3600 * 1000);
    const day = msk.getUTCDay();
    const h   = msk.getUTCHours();
    const dateKey   = mskDateKey();
    const isWeekend = day === 0 || day === 6;
    const startH    = isWeekend ? HAPPY_HOUR.weekend.start : HAPPY_HOUR.weekday.start;
    if (h === startH && getProp('happy_hour_sent_date') !== dateKey) {
      setProp('happy_hour_sent_date', dateKey);
      sendHappyHourNotifications().catch(e => console.error('happyHour err:', e));
    }
  }, 60000);
});
