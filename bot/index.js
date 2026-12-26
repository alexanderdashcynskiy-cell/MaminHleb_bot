'use strict';
require('dotenv').config();

const express   = require('express');
const path      = require('path');
const { Pool }  = require('pg');
const helmet    = require('helmet');
const { rateLimit, ipKeyGenerator } = require('express-rate-limit');
const crypto    = require('crypto');
const { config, validateConfig } = require('./config');
const { PerkError, promoCode, previewPerks, friendInfo, takePerks, spendBonus } = require('./perks');
const { SHOP, loadShop, minsk, daySpan, isOpen, nextOpen, deliveryDue, happySpan, isHappy, happyItem, preorderCounts, fullDays, preorderLimits, preorderTaken, preorderLeft, firstPreorderDay, dm, hhmm } = require('./shop');
const { startWatch } = require('./watch');
const { ChatError, unread, readChat, sendChat } = require('./chat');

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

// У мобильного оператора один адрес на многих клиентов. Поэтому тех, кого подтвердил Telegram, считаем каждого отдельно,
// и только остальных — по адресу. Неподтверждённому id верить нельзя: его меняли бы, обходя лимит.
const byClient = (req) => { const id = perkUser(req.body); return id ? `tg:${id}` : ipKeyGenerator(req.ip); };
const limiter = (max, keyGenerator) => rateLimit({ windowMs: 60 * 1000, max, standardHeaders: true, legacyHeaders: false, ...(keyGenerator && { keyGenerator }) });
const orderLimiter   = limiter(10, byClient);
const historyLimiter = limiter(30, byClient);
const perkLimiter    = limiter(60, byClient);
const chatLimiter    = limiter(60, byClient); // открытая переписка обновляется каждые 8 с
const notifyLimiter  = limiter(60, byClient);
// Кто спрашивает, здесь не известно, а ответ одинаковый для всех и берётся из памяти
const screenLimiter  = limiter(600);
const photoLimiter   = limiter(1200);

// Express 4 сам не передаёт ошибку из async-обработчика в общий обработчик ошибок
const safe = (handler) => (req, res, next) => handler(req, res, next).catch(next);
process.on('unhandledRejection', (e) => console.error('unhandledRejection:', e));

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

// Обрыв связи с базой не должен ронять сервер: пул сам откроет новое соединение
if (pgPool) {
  pgPool.on('error', e => console.error('[db] соединение прервано:', e.message));
  pgPool.on('connect', c => c.on('error', () => {}));
}

// Bot Арх #3: storage adapter — pluggable key-value store; swap backend by replacing this object
const storageAdapter = (() => {
  const _store = new Map();
  return {
    get(key)        { return _store.get(key) || null; },
    size()          { return _store.size; },
    set(key, value) {
      _store.set(key, value);
      if (pgPool) {
        pgPool.query(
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
        return true;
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
        return true;
      } catch(e) { console.error('[storage] load:', e.message); return false; }
    }
  };
})();

// Периодическая очистка устаревших эфемерных ключей bot_state (раз в 6 часов).
setInterval(() => { storageAdapter.prune(); }, 6 * 60 * 60 * 1000);

// Пока состояние не загружено, заказы не принимаем: сервер ещё не знает ни прошлых заказов, ни номеров клиентов
let stateReady = false;
async function initDB() {
  while (!await storageAdapter.init()) {
    console.error('[storage] база недоступна, повтор через 3 с');
    await new Promise(r => setTimeout(r, 3000));
  }
  stateReady = true;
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
  // Дамп схемы БД в логи убран: Railway-логи доступны через dashboard/API,
  // полный список таблиц и колонок — подарок атакующему
}

// Стартовый набор товаров. Название, цену, категорию и наличие дальше ведёт дашборд (таблица "Product"),
// а здесь — с чем сравнивать, чтобы узнать «свой» товар и подставить ему описание и фото из приложения.
const CATALOG = [
  // desc и ing — первые тексты карточек, такие же, как в bot/index.html. Дальше их меняют в дашборде
  { name: 'Круассан Французский',    price: 3.50,  category: 'Пирожки',  desc: 'Нежный французский круассан с масляными слоями.', ing: 'Мука, масло сливочное, молоко, дрожжи, соль' },
  { name: 'Пончик Глазированный',    price: 2.20,  category: 'Десерты',  desc: 'Мягкий пончик в сахарной глазури.', ing: 'Мука, яйцо, молоко, сахар, какао' },
  { name: 'Макарон Малина',          price: 4.50,  category: 'Десерты',  desc: 'Нежный французский макарон с малиновым вкусом.', ing: 'Миндальная мука, сахар, какао, малина' },
  { name: 'Багет Французский',       price: 2.95,  category: 'Хлеб',     desc: 'Хрустящий французский хлеб с золотистой корочкой.', ing: 'Мука высшего сорта, вода, дрожжи, соль' },
  { name: 'Хлеб Чёрный',            price: 2.10,  category: 'Хлеб',     desc: 'Ржаной хлеб с тмином и семечками.', ing: 'Ржаная мука, пшеничная мука, тмин, семечки' },
  { name: 'Хлеб Пшеничный',         price: 1.80,  category: 'Хлеб',     desc: 'Мягкий белый пшеничный хлеб.', ing: 'Пшеничная мука, молоко, дрожжи, сахар' },
  { name: 'Хлеб Цельнозерновой',    price: 3.20,  category: 'Хлеб',     desc: 'Полезный хлеб из цельного зерна.', ing: 'Смесь цельного зерна, мука, вода, дрожжи' },
  { name: 'Пирог с Ягодами',        price: 9.50,  category: 'Пироги',   desc: 'Ароматный домашний пирог с ягодной начинкой.', ing: 'Мука, яйцо, молоко, ягоды, сахар, масло' },
  { name: 'Пирог с Курицей',        price: 19.20, category: 'Пироги',   desc: 'Сочный пирог с нежной куриной начинкой.', ing: 'Мука, курица, картофель, сметана, специи' },
  { name: 'Пирог Яблочный',         price: 8.30,  category: 'Пироги',   desc: 'Классический яблочный пирог с корицей.', ing: 'Мука, яблоки, сахар, масло, корица' },
  { name: 'Пирог Рыбный',           price: 16.50, category: 'Пироги',   desc: 'Пирог с нежной рыбной начинкой и сливочным соусом.', ing: 'Мука, лосось, картофель, сливки, укроп' },
  { name: 'Торт Орео',              price: 73.00, category: 'Торты',    desc: 'Торт с печеньем Орео и сливочным кремом.', ing: 'Печенье Орео, масло, сливочный сыр, сахар' },
  { name: 'Торт Молочный',          price: 35.00, category: 'Торты',    desc: 'Нежный молочный торт с воздушным кремом.', ing: 'Молоко, яйцо, мука, сахар, ваниль' },
  { name: 'Торт Шоколадный',        price: 52.00, category: 'Торты',    desc: 'Роскошный шоколадный торт для любителей какао.', ing: 'Какао высокого качества, масло, яйцо, мука' },
  { name: 'Торт Ягодный',           price: 58.00, category: 'Торты',    desc: 'Свежий торт с ягодами и сливочным кремом.', ing: 'Ягоды, сливочный сыр, мука, сахар, желатин' },
  { name: 'Перепечи с Сыром',       price: 2.50,  category: 'Пирожки',    desc: 'Традиционная открытая выпечка, которая быстро становится хитом. Тонкое бездрожжевое тесто отлично держит форму, а внутри — море горячего расплавленного сыра и нежных сливок. Идеально для быстрого и сытного перекуса от пекарни «Alexandroff bakery»!', ing: 'Основа: мука пшеничная в/с, мука ржаная обдирная, вода питьевая, масло сливочное 82.5%, яйцо куриное, соль. Начинка: сыр полутвердый (или сулугуни), свежие сливки 20%, яйцо куриное, соль.' },
  { name: 'Сосиска в Тесте',        price: 1.85,  category: 'Пирожки',    desc: 'Классическая сосиска, завёрнутая в хрустящее тесто.', ing: 'Сосиска, мука, дрожжи, молоко' },
  { name: 'Хачапури',               price: 2.10,  category: 'Пирожки',    desc: 'Грузинская лепешка с расплавленным сыром.', ing: 'Мука, сыр сулугуни, творог, масло' },
  { name: 'Пирожок с Мясом',        price: 1.75,  category: 'Пирожки',    desc: 'Пирожок с сочной мясной начинкой.', ing: 'Мука, говядина, картофель, лук' },
  { name: 'Эчпочмак',               price: 2.10,  category: 'Пирожки',    desc: 'Татарский треугольный пирожок с картошкой.', ing: 'Мука, картофель, мясо, лук' },
  { name: 'Слойка с Грибами',       price: 3.20,  category: 'Пирожки',    desc: 'Слойка с лесными грибами и сливочным соусом.', ing: 'Слоёное тесто, грибы, сметана, лук' },
  { name: 'Пицца Ветчина',          price: 3.90,  category: 'Пицца',    desc: 'Хрустящая пицца с ветчиной и сыром.', ing: 'Тесто, ветчина, сыр, помидоры' },
  { name: 'Кальцоне',               price: 2.90,  category: 'Пицца',    desc: 'Пицца-складка с закрытой начинкой.', ing: 'Тесто, сыр, ветчина, помидоры' },
  { name: 'Пицца Пепперони',        price: 4.20,  category: 'Пицца',    desc: 'Острая пицца с пепперони и перцем чили.', ing: 'Тесто, пепперони, перец, сыр' },
  { name: 'Пицца Овощная',          price: 3.50,  category: 'Пицца',    desc: 'Здоровая пицца с овощами и оливками.', ing: 'Тесто, овощи, оливки, сыр' },
  { name: 'Капучино',               price: 3.00,  category: 'Кофе',  desc: 'Кофе с молочной пеной и какао.', ing: 'Кофе эспрессо, молоко, какао' },
  { name: 'Латте',                  price: 3.20,  category: 'Кофе',  desc: 'Кофе с молоком и небольшой пеной.', ing: 'Кофе эспрессо, молоко' },
  { name: 'Американо',              price: 2.50,  category: 'Кофе',  desc: 'Классический чёрный кофе с водой.', ing: 'Кофе эспрессо, горячая вода' },
  { name: 'Макиято',                price: 3.30,  category: 'Кофе',  desc: 'Эспрессо с небольшим количеством молока.', ing: 'Кофе эспрессо, молоко' },
  { name: 'Кейк-попсы',            price: 4.50,  category: 'Десерты',  desc: 'Нежные кейк-попсы в шоколадной глазури.', ing: 'Бисквит, сливочный крем, шоколадная глазурь' },
  { name: 'Эклер шоколадный',      price: 3.50,  category: 'Десерты',  desc: 'Классический эклер с шоколадным кремом и глазурью.', ing: 'Заварное тесто, шоколадный крем, шоколадная глазурь' },
  { name: 'Творожное кольцо',      price: 2.80,  category: 'Десерты',  desc: 'Нежное творожное пирожное в форме кольца.', ing: 'Творог, яйцо, мука, сахар, ваниль' },
  { name: 'Медовик',               price: 3.90,  category: 'Десерты',  desc: 'Многослойный медовый торт со сметанным кремом.', ing: 'Мука, мёд, яйцо, сметана, масло, сода' },
  { name: 'Молочный десерт',       price: 3.20,  category: 'Десерты',  desc: 'Нежный молочный десерт с ванилью.', ing: 'Молоко, сливки, сахар, ваниль, желатин' },
  { name: 'Красный Бархат',        price: 4.80,  category: 'Десерты',  desc: 'Пирожное Красный Бархат с сырным кремом.', ing: 'Мука, какао, краситель, сливочный сыр, сахар' },
  { name: 'Капкейк Клубника',      price: 3.50,  category: 'Десерты',  desc: 'Воздушный капкейк с клубничным кремом.', ing: 'Мука, масло, яйцо, клубника, сливочный крем' },
  { name: 'Эклер клубничный',      price: 3.50,  category: 'Десерты',  desc: 'Эклер с нежным клубничным кремом.', ing: 'Заварное тесто, клубничный крем, сахарная пудра' },
  { name: 'Тарт лимонный',         price: 4.20,  category: 'Десерты',  desc: 'Тарт с лимонным курдом и меренгой.', ing: 'Песочное тесто, лимон, яйцо, масло, сахар' },
  { name: 'Тарт карамель с орехами',price: 4.50, category: 'Десерты',  desc: 'Тарт с солёной карамелью и грецкими орехами.', ing: 'Песочное тесто, карамель, грецкий орех, сливки, соль' },
  { name: 'Тарт малина-фисташка',  price: 4.80,  category: 'Десерты',  desc: 'Тарт с малиновым конфи и фисташковым кремом.', ing: 'Песочное тесто, малина, фисташковый крем, зеркальная глазурь' },
  { name: 'Трубочки со сгущёнкой', price: 2.50,  category: 'Десерты',  desc: 'Хрустящие трубочки с варёной сгущёнкой.', ing: 'Слоёное тесто, варёная сгущёнка, масло' },
];

// Кофе готовят под заказ: остатка у него нет (так же считает CRM).
const UNTRACKED_CATEGORY = 'Кофе';
// Как сравнивает названия CRM: без регистра, лишних пробелов и разницы «ё/е».
const nameKey = (s) => String(s || '').trim().toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ');
const CATALOG_BY_KEY = new Map(CATALOG.map(p => [nameKey(p.name), p]));
// Разделы меню приложения. Товар без раздела или из незнакомого в приложение не попадает.
const APP_CATEGORIES = new Map([...CATALOG.map(p => p.category), 'Напитки', 'Другое'].map(c => [nameKey(c), c]));

async function syncCatalogToWarehouse() {
  if (!pgPool) return;
  try {
    // Колонки могут отсутствовать в схеме (таблицу могла создать CRM) — добавляем безопасно.
    // appKey — исходное название товара: по нему приложение узнаёт его и после переименования.
    await pgPool.query(`ALTER TABLE "Product"
      ADD COLUMN IF NOT EXISTS category VARCHAR(64),
      ADD COLUMN IF NOT EXISTS image TEXT NOT NULL DEFAULT '📦',
      ADD COLUMN IF NOT EXISTS weight TEXT NOT NULL DEFAULT '',
      ADD COLUMN IF NOT EXISTS "isNew" BOOLEAN NOT NULL DEFAULT false,
      ADD COLUMN IF NOT EXISTS "isBestSeller" BOOLEAN NOT NULL DEFAULT false,
      ADD COLUMN IF NOT EXISTS "appKey" TEXT,
      ADD COLUMN IF NOT EXISTS "sizeOf" INT,
      ADD COLUMN IF NOT EXISTS paused BOOLEAN NOT NULL DEFAULT false,
      ADD COLUMN IF NOT EXISTS description TEXT,
      ADD COLUMN IF NOT EXISTS ingredients TEXT,
      ADD COLUMN IF NOT EXISTS allergens TEXT,
      ADD COLUMN IF NOT EXISTS "preorderLimit" INT,
      ADD COLUMN IF NOT EXISTS kcal DOUBLE PRECISION,
      ADD COLUMN IF NOT EXISTS protein DOUBLE PRECISION,
      ADD COLUMN IF NOT EXISTS fat DOUBLE PRECISION,
      ADD COLUMN IF NOT EXISTS carbs DOUBLE PRECISION`);
    // Способ оплаты заказа — CRM показывает его курьеру и в «живом» сообщении.
    try { await pgPool.query(`ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "paymentMethod" TEXT`); }
    catch (e) { console.error('Order.paymentMethod column:', e.message); }
    // Комментарий клиента к заказу — CRM показывает его в карточке заказа и курьеру.
    try { await pgPool.query(`ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "comment" TEXT`); }
    catch (e) { console.error('Order.comment column:', e.message); }
    await pgPool.query('CREATE SEQUENCE IF NOT EXISTS order_number_seq');

    // Набор кладём только в пустую базу: удалённое в дашборде не должно возвращаться после перезапуска.
    await pgPool.query(
      `INSERT INTO "Product" (name, stock, price, category)
       SELECT t.n, 0, t.p, t.c
       FROM unnest($1::text[], $2::float8[], $3::text[]) AS t(n, p, c)
       WHERE NOT EXISTS (SELECT 1 FROM "Product")`,
      [CATALOG.map(p => p.name), CATALOG.map(p => p.price), CATALOG.map(p => p.category)]
    );
    // Узнаём свои товары, пока название ещё прежнее
    const { rows } = await pgPool.query('SELECT id, name, category, "appKey" FROM "Product" ORDER BY id');
    const known = new Set(rows.map(r => r.appKey).filter(Boolean));
    for (const r of rows) {
      const key = nameKey(r.name), base = CATALOG_BY_KEY.get(key);
      if (!base || r.appKey || known.has(key)) continue;
      known.add(key);
      await pgPool.query(`UPDATE "Product" SET "appKey" = $2, category = COALESCE(NULLIF(category, ''), $3) WHERE id = $1`, [r.id, key, base.category]);
    }
    // Тексты приложения показываем и в дашборде. Что там уже изменили или стёрли, не трогаем
    await pgPool.query(
      `UPDATE "Product" p SET description = COALESCE(p.description, t.d), ingredients = COALESCE(p.ingredients, t.i)
       FROM unnest($1::text[], $2::text[], $3::text[]) AS t(k, d, i)
       WHERE p."appKey" = t.k AND p."sizeOf" IS NULL AND (p.description IS NULL OR p.ingredients IS NULL)`,
      [CATALOG.map(p => nameKey(p.name)), CATALOG.map(p => p.desc), CATALOG.map(p => p.ing)]
    );
    console.log(`Product: ${rows.length} товаров, из них с описанием в приложении ${known.size}`);
  } catch(e) {
    console.error('syncCatalogToWarehouse:', e.message);
  }
}

// «360g», «360 г» и «0.6 кг» с «0,6 кг» — один и тот же размер. Так же сравнивают CRM и приложение.
const sizeKey = (s) => String(s || '').toLowerCase().replace(/\s+/g, '').replace(/\./g, ',').replace(/kg$/, 'кг').replace(/g$/, 'г');

// own — размеры, заведённые в дашборде: у каждого своя карточка склада. Пока их нет, размеры берём из SIZE_PRICES, остаток общий.
function toProduct(r, key, own) {
  const base = CATALOG_BY_KEY.get(key);
  if (own && own.length) {
    // «Временно не продаём» стоит у каждой карточки своё: остальные размеры продаются дальше
    const sizes = [r, ...own].filter(o => !o.paused).map(o => ({ size: o.weight, price: o.price, id: o.id, stock: o.stock, ...(o === r && { main: true }) }))
      .sort((a, b) => a.price - b.price);
    return { ...r, price: r.paused && sizes.length ? sizes[0].price : r.price, paused: !sizes.length, key: base ? key : null, category: APP_CATEGORIES.get(nameKey(r.category)), sizes };
  }
  // Цена из дашборда относится к размеру, который раньше стоил столько же, сколько сам товар
  const sizes = base && SIZE_PRICES[key]
    ? Object.entries(SIZE_PRICES[key]).map(([size, price], _i, all) => ({ size: (all.length === 1 && r.weight) || size, price: price === base.price ? r.price : price })) : null;
  return { ...r, key: base ? key : null, category: APP_CATEGORIES.get(nameKey(r.category)), sizes };
}

// Товар под сегодняшние предзаказы: лежит на складе, но продавать его нельзя. Правило считает CRM (server/held.ts).
// Нет функции — CRM старой версии: продаём всё, что есть.
async function heldStock(db) {
  if (!(await db.query(`SELECT to_regprocedure('held_stock()') IS NOT NULL AS ok`)).rows[0].ok) return new Map();
  return new Map((await db.query('SELECT "productId" AS id, "qty" FROM held_stock()')).rows.map(r => [r.id, r.qty]));
}

// Что сейчас продаётся: товары из дашборда с ценой и разделом, который есть в приложении.
async function loadProducts() {
  if (!pgPool) return Object.assign(CATALOG.map(p => toProduct({ ...p, id: null, stock: 0, weight: '', image: '' }, nameKey(p.name))), { coffee: DEFAULT_COFFEE });
  // Загруженное фото — мегабайты base64: здесь только его отпечаток, само фото отдаёт /api/product-photo
  const { rows } = await pgPool.query(
    `SELECT id, name, stock, price::float8 AS price, category, weight, "isNew", "isBestSeller", "appKey", "sizeOf", paused, description, ingredients, allergens, kcal, protein, fat, carbs,
            CASE WHEN image LIKE 'data:%' THEN 'data:' || CASE WHEN "appKey" IS NULL THEN md5(image) ELSE '' END ELSE image END AS image
     FROM "Product" ORDER BY id`);
  const held = await heldStock(pgPool);
  for (const r of rows) r.stock = Math.max(0, r.stock - (held.get(r.id) || 0));
  const taken = new Set(rows.map(r => r.appKey).filter(Boolean)), names = new Set();
  const out = [], own = new Map();
  for (const r of rows) if (r.sizeOf && r.weight && r.price > 0) own.set(r.sizeOf, [...(own.get(r.sizeOf) || []), r]);
  for (const { appKey, sizeOf, ...r } of rows) {
    if (sizeOf) continue; // размер показываем внутри его товара
    const name = nameKey(r.name);
    let key = appKey;
    if (!key && CATALOG_BY_KEY.has(name) && !taken.has(name)) { key = name; taken.add(name); }
    const p = toProduct(r, key, own.get(r.id));
    if (p.paused || !p.category || !(p.price > 0) || !name || names.has(name)) continue;
    names.add(name);
    out.push(p);
  }
  return Object.assign(out, { coffee: await loadCoffee() }); // добавки читаем вместе с ценами: заказ считается по одному снимку
}

// Причина отказа, которую можно показать клиенту: разобрали, сняли с продажи, сменилась цена.
class OrderRefused extends Error {}

// Списывает товар внутри транзакции заказа. Не хватает хотя бы одного — отказ, ничего не списано.
// soft — предзаказ при CRM старой версии: списываем сколько есть, без отказа.
async function takeStock(db, lines, soft) {
  const need = new Map();
  for (const { product, qty, stockId } of lines) {
    if (product.category !== UNTRACKED_CATEGORY) need.set(stockId, (need.get(stockId) || 0) + qty);
  }
  if (!need.size) return;
  const ids = [...need.keys()];
  // По возрастанию id, как в CRM: два заказа с одними товарами не заблокируют друг друга
  const { rows } = await db.query('SELECT id, name, stock FROM "Product" WHERE id = ANY($1::int[]) ORDER BY id FOR UPDATE', [ids]);
  if (rows.length < ids.length) throw new OrderRefused('Один из товаров сняли с продажи. Проверьте корзину');
  const held = await heldStock(db);
  for (const r of rows) r.stock = Math.max(0, r.stock - (held.get(r.id) || 0));
  if (soft) rows.forEach(r => need.set(r.id, Math.min(r.stock, need.get(r.id))));
  const short = rows.find(r => r.stock < need.get(r.id));
  if (short) {
    throw new OrderRefused(short.stock > 0
      ? `«${short.name}»: осталось ${short.stock} шт. Уменьшите количество`
      : `«${short.name}» уже разобрали. Уберите из корзины`);
  }
  await db.query('UPDATE "Product" p SET stock = p.stock - t.q FROM unnest($1::int[], $2::int[]) AS t(id, q) WHERE p.id = t.id', [ids, ids.map(id => need.get(id))]);
}

// P2 #16: возвращает true/false — вызывающий код подтверждает запись перед выдачей чека
// Заказ, списание товара, промокод и бонусы записываются одной транзакцией.
// 'taken' — номер занят: нужен следующий.
async function saveOrderToDB(body, isPreorder, priced, orderNum, clientId, perks, limit, due) {
  if (!pgPool) return true; // БД не настроена (dev): не блокируем заказ, считаем «нечего терять»
  let db, broken, total = priced.total;
  try {
    db = await pgPool.connect();
    await db.query('BEGIN');
    const need = new Map();
    if (isPreorder) for (const l of priced.lines) need.set(l.stockId, (need.get(l.stockId) || 0) + l.qty);
    const limited = isPreorder ? (await preorderLimits(db)).filter(l => need.has(l.id)) : [];
    if (isPreorder && (limit || limited.length)) {
      // Последнее место на день: предзаказы записываем по одному, иначе двое займут его сразу
      await db.query(`SELECT pg_advisory_xact_lock(hashtext('preorder_limit'))`);
      const day = dm(body.time);
      if (limit && ((await preorderCounts(db))[day] || 0) >= limit) throw new OrderRefused(`На ${day} предзаказов уже достаточно. Выберите другой день`);
      const taken = limited.length ? (await preorderTaken(db, limited.map(l => l.id)))[day] || {} : {};
      for (const l of limited) {
        const left = Math.max(0, l.max - (taken[l.id] || 0)), name = l.size ? `${l.name} (${l.size})` : l.name;
        if (need.get(l.id) > left) throw new OrderRefused(left ? `«${name}» на ${day}: осталось ${left} шт. Уменьшите количество или выберите другой день` : `«${name}» на ${day} уже разобрали. Выберите другой день`);
      }
    }
    // К утру пекут отдельно: предзаказ сегодняшний товар не трогает, его спишет CRM, когда заказ соберут.
    // Нет колонки — CRM старой версии: она ждёт, что бот списал сам.
    const cols = new Set((await db.query(
      `SELECT column_name AS c FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'Order' AND column_name IN ('stockLater', 'dueTo')`)).rows.map(r => r.c));
    const later = isPreorder && cols.has('stockLater');
    let taken = { customerId: null, promoId: null, promoCents: 0, bonusCents: 0 };
    if (perks) {
      taken = await takePerks(db, perks);
      total = Math.round(total * 100 - taken.promoCents - taken.bonusCents) / 100;
    }
    if (!later) await takeStock(db, priced.lines, isPreorder);
    console.log('saveOrderToDB → Order', { orderNum, total, isPreorder });
    const { rows: [row] } = await db.query(
      `INSERT INTO "Order" ("orderNumber","customerName","phone","content","amount","status","address","isPreorder","telegramId","paymentMethod","comment"${perks ? ',"customerId","promoId","promoCents","bonusCents"' : ''}${later ? ',"stockLater"' : ''})
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11${perks ? ',$12,$13,$14,$15' : ''}${later ? ',true' : ''}) RETURNING id`,
      [
        String(orderNum),
        body.name    || 'Гость',
        body.phone   || null,
        JSON.stringify(priced.items),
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
          : 'При получении',
        body.note    || null,
        ...(perks ? [taken.customerId, taken.promoId, taken.promoCents, taken.bonusCents] : [])
      ]
    );
    if (due && cols.has('dueTo')) await db.query(`UPDATE "Order" SET "dueFrom" = $1::timestamp, "dueTo" = $2::timestamp WHERE id = $3`, [due.from.toISOString(), due.to.toISOString(), row.id]);
    if (taken.bonusCents) await spendBonus(db, taken.customerId, row.id, taken.bonusCents);
    await db.query('COMMIT');
    invalidateStockCache();
    console.log('saveOrderToDB ✓ saved to Order');
    return { total };
  } catch(e) {
    if (db) await db.query('ROLLBACK').catch(err => { broken = err; });
    if (e instanceof PerkError || e instanceof OrderRefused) throw e;
    if (e.code === '23505' && /orderNumber/.test(e.constraint)) return 'taken';
    console.error('saveOrderToDB FAILED:', e.message);
    console.error('  code:', e.code, '| detail:', e.detail);
    return false;
  } finally {
    if (db) db.release(broken);
  }
}

function getProp(key)        { return storageAdapter.get(key); }
function setProp(key, value) { storageAdapter.set(key, value); }
function delProp(key)        { storageAdapter.del(key); }

// Номер заказа. Счётчик order_number_seq общий с кассой CRM: у каждого свой номер, одинаковых нет.
// Отстал (заказы записала старая версия) — догоняем самый большой номер в базе.
async function getNextOrderNum() {
  if (pgPool) {
    try {
      const { rows: [r] } = await pgPool.query(
        `SELECT nextval('order_number_seq')::int AS n, GREATEST(
           (SELECT MAX("orderNumber"::int) FROM "Order" WHERE "orderNumber" ~ '^[0-9]{1,9}$'),
           (SELECT NULLIF(value, '')::int FROM bot_state WHERE key = 'order_counter')) AS top`);
      if (r.n <= r.top) {
        r.n = r.top + 1;
        await pgPool.query(`SELECT setval('order_number_seq', $1)`, [r.n]);
      }
      setProp('order_counter', String(r.n));
      return r.n;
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
// BOT-M5: проверяем auth_date — initData не старше суток, номер телефона из requestContact — не старше часа.
// Без этого перехваченный или утёкший initData остаётся валидным бесконечно.
const INIT_DATA_MAX_AGE_SEC = 3600;
const ORDER_STATUS_INIT_DATA_MAX_AGE_SEC = 24 * 3600;

// field: 'user' — сам initData, 'contact' — номер из requestContact (Telegram подписывает его так же).
function verifyTgInitData(initData, botToken, maxAgeSec = INIT_DATA_MAX_AGE_SEC, field = 'user') {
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
    const userStr = params.get(field);
    return userStr ? JSON.parse(userStr) : {};
  } catch(e) { return null; }
}

// ─── Подтверждённый номер ─────────────────────────────────────────────────────
// Бонусы в CRM привязаны к телефону, а в форме заказа можно вписать чужой. Поэтому баланс
// виден и списывается только с номера, который Telegram подтвердил за этим человеком.
const perkUser = (body) => {
  const u = verifyTgInitData(body?.tgInitData || '', BOT_TOKEN, ORDER_STATUS_INIT_DATA_MAX_AGE_SEC);
  return u && u.id ? String(u.id) : '';
};
const verifiedPhone = (userId) => (userId && getProp(`phone_${userId}`)) || '';

// Повтор того же заказа: ответ сервера потерялся, и клиент нажал ещё раз. requestId один на все попытки;
// приложение, открытое до обновления, его не присылает — там сверяем состав, и только 20 секунд.
function orderDupKey(body) {
  if (/^[\w-]{16,64}$/.test(String(body.requestId || ''))) return `dup_${body.requestId}`;
  const raw = String(body.items || '').replace(/\s+/g, '').slice(0, 80);
  return `dup_${body.phone}_${String(body.total)}_${raw}`;
}
function savedOrderNum(key, body) {
  const [ts, num] = String(getProp(key) || '').split(':');
  return num && Date.now() - Number(ts) < (body.requestId ? 24 * 3600_000 : 20_000) ? num : null;
}
const _ordersInWork = new Map();

const minskNow = () => new Date(Date.now() + 3 * 3600_000); // читать только через getUTC*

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
    // Как и в истории заказов: Telegram не обновляет initData, пока приложение открыто
    const tgUser = verifyTgInitData(rawInitData, BOT_TOKEN, ORDER_STATUS_INIT_DATA_MAX_AGE_SEC);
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
// Добавки к кофе ведёт дашборд (настройка coffee_addons, цена в копейках). Пока её нет — этот список,
// такой же, как DEFAULT_COFFEE в CRM (src/utils/coffee.ts) и в bot/index.html.
const DEFAULT_COFFEE = [
  { name: '200 мл', group: 'volume', cents: 0 }, { name: '300 мл', group: 'volume', cents: 50 }, { name: '400 мл', group: 'volume', cents: 100 },
  { name: 'сироп ваниль', group: 'syrup', cents: 50 }, { name: 'сироп карамель', group: 'syrup', cents: 50 }, { name: 'сироп лесной орех', group: 'syrup', cents: 50 },
  { name: 'сироп кокос', group: 'syrup', cents: 50 }, { name: 'сироп мята', group: 'syrup', cents: 50 },
  { name: 'корица', group: 'extra', cents: 30 },
];
const SUGAR_RE = /^[1-4] ч\.л\. сахара$/;
function readCoffee(value) {
  try {
    const list = JSON.parse(value).filter(a => a && !a.off && typeof a.name === 'string' && a.name && ['volume', 'syrup', 'extra'].includes(a.group) && Number.isInteger(a.cents) && a.cents >= 0)
      .map(a => ({ name: a.name.slice(0, 60), group: a.group, cents: a.cents }));
    if (list.some(a => a.group === 'volume')) return list;
  } catch { /* не настроено */ }
  return DEFAULT_COFFEE;
}
async function loadCoffee() {
  try { return readCoffee((await pgPool.query('SELECT value FROM "Setting" WHERE key = $1', ['coffee_addons'])).rows[0]?.value); }
  catch (e) { if (e.code === '42P01') return DEFAULT_COFFEE; throw e; } // таблицы ещё нет: дашборд не запускали
}
// Доплата за добавки, в копейках. Строка — чего сейчас нет: молча выбрасывать добавку из оплаченного заказа нельзя.
// Объём, сахар и сироп — по одному, остальных добавок сколько угодно разных.
function coffeeExtra(text, list) {
  const used = new Set();
  let cents = 0;
  for (const name of String(text).slice(0, 400).split(',').map(t => t.trim()).filter(Boolean)) {
    const sugar = SUGAR_RE.test(name), a = sugar ? { group: 'sugar', cents: 0 } : list.find(x => x.name === name);
    const slot = a && (a.group === 'extra' ? name : a.group);
    if (!a || used.has(slot)) return name.slice(0, 60);
    used.add(slot);
    cents += a.cents;
  }
  return cents;
}
const mainSize = (product) => (product.sizes.find(s => s.main) || product.sizes.find(s => s.price === product.price) || product.sizes[0]).size;
const findSize = (product, size) => product.sizes && product.sizes.find(s => sizeKey(s.size) === sizeKey(size));
// Цена позиции: размер и добавки — только из списков дашборда. extra — доплата из coffeeExtra
function priceItem(product, item, extra) {
  const option = findSize(product, item.selected_size);
  const price = (option ? option.price : product.price) + extra / 100;
  return Math.round(price * 100) / 100;
}

// Скидка счастливого часа на доставку не действует, цена доставки — из настроек.
function isDeliveryOrder(body, isPreorder) {
  const addr = String(body.address || '').trim();
  return !isPreorder && addr !== '' && addr !== 'Самовывоз';
}
// Есть ли в адресе номер дома, как _hasHouse() в Mini App: цифры в подъезде, квартире и в названии микрорайона не считаются.
function hasHouse(address) {
  const street = String(address || '').trim().toLowerCase().split(/, (?:подъезд|этаж|кв\.|домофон) /)[0];
  return /\d/.test(street.replace(/^мкр\. (?:билево-[123]|юг-7)/, ''));
}

// Цена заказа по товарам из дашборда; скидку счастливого часа тоже считает сервер, как happyPrice() в Mini App:
// с округлением за штуку. items — состав для базы: названия и цены серверные, а не присланные клиентом.
// missing — чего уже нет в продаже; total включает доставку, goods и full — товары без неё, в копейках.
function priceOrder(body, isPreorder, products, shop) {
  let parsed = null;
  try { parsed = typeof body.items === 'string' ? JSON.parse(body.items) : body.items; } catch { /* не JSON */ }
  // DoS-защита: без лимита атакующий может прислать 100 000 позиций
  if (!Array.isArray(parsed) || parsed.length > 50) parsed = [];

  const byName = new Map(products.filter(p => p.key).map(p => [p.key, p])); // прежнее название: корзина и «Повторить заказ»
  products.forEach(p => byName.set(nameKey(p.name), p));
  const hhActive = !isPreorder && isHappy(shop);
  const hhFactor = 1 - shop.happy.pct / 100;
  const lines = [], items = [], missing = [];
  let goods = 0, full = 0;
  for (const i of parsed) {
    const name = String(i?.product_name || '').trim();
    const qty = Math.floor(Number(i?.quantity));
    if (!name || !Number.isFinite(qty) || qty <= 0 || qty > 500) continue;
    const product = byName.get(nameKey(name));
    if (!product) { missing.push(name.slice(0, 100)); continue; }
    // Выбранный размер сняли с продажи: молча подменять его другим нельзя
    if (i.selected_size && product.sizes && product.sizes.some(s => s.id) && !findSize(product, i.selected_size)) { missing.push(`${product.name} (${String(i.selected_size).slice(0, 30)})`); continue; }
    let extra = 0;
    if (product.category === UNTRACKED_CATEGORY && i.addons) {
      extra = coffeeExtra(i.addons, products.coffee);
      if (typeof extra === 'string') { missing.push(`${product.name}: ${extra}`); continue; }
    }
    const price = priceItem(product, i, extra);
    const unit = hhActive && happyItem(shop.happy, product) ? Math.round(price * hhFactor * 100) / 100 : price;
    goods += Math.round(unit * 100) * qty;
    full += Math.round(price * 100) * qty;
    const item = { ...i, product_name: product.name, price: unit, quantity: qty };
    // Без размера пекарня не знает, какой делать: берём тот, чья цена стоит на карточке
    const size = product.sizes && (findSize(product, i.selected_size) || findSize(product, mainSize(product)));
    if (size) item.selected_size = size.size;
    // По stockId считаем лимит предзаказов на товар, пока CRM не разобрала заказ
    item.stockId = (size && size.id) || product.id;
    lines.push({ product, qty, stockId: item.stockId });
    items.push(item);
  }
  const delivery = isDeliveryOrder(body, isPreorder) ? shop.delivery.cents : 0;
  return { lines, items, missing, total: (goods + delivery) / 100, goods, full };
}

// Формат блока доставки/самовывоза/предзаказа. P2 #15: валидируем формат "YYYY-MM-DD в HH:MM".
function buildDeliveryBlock(body, isPreorder) {
  if (isPreorder && body.time && body.time !== 'undefined') {
    const pt = parsePreorderTime(body.time);
    return `*ПРЕДЗАКАЗ:*\nДата: ${pt.niceDate}\nВремя: ${pt.rawTime}`;
  }
  if (body.address && body.address !== 'undefined' && body.address !== 'Самовывоз') {
    const payLabel = body.payment === 'card' ? 'Картой' : body.payment === 'cash' ? 'Наличными' : '';
    return `*АДРЕС ДОСТАВКИ:*\n${body.address}${payLabel ? `\n${payLabel}` : ''}`;
  }
  if (body.time && body.time !== 'undefined') {
    return `*САМОВЫВОЗ:*\nг. Витебск, ул. Ленина 74\nВремя: ${body.time}`;
  }
  return `*САМОВЫВОЗ:*\nг. Витебск, ул. Ленина 74`;
}

// Первое «живое» сообщение заказа (статус «Оформлен»). Дальше его текст и кнопки
// обновляет CRM (buildLiveOrder в server.ts) — формат держим одинаковым.
function buildLiveOrderMessage(body, isPreorder, total, orderNum, { contact }, due) {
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
    when = pt ? `Предзаказ на <b>${pt[3]}.${pt[2]} в ${pt[4]}</b> · ${escHtml(contact.street)}` : `Предзаказ · ${escHtml(contact.street)}`;
  } else if (isDelivery) {
    // Как в чеке Mini App
    when = `Доставим <b>${hhmm(due.from)}–${hhmm(due.to)}</b> · ${escHtml(addr)}`;
  } else {
    const mins = parseInt(body.time, 10) || 20;
    when = `Заберите к <b>${hhmm(Date.now() + mins * 60000)}</b> · ${escHtml(contact.street)}`;
  }
  const pay = isDelivery
    ? (body.payment === 'card' ? 'картой курьеру' : body.payment === 'cash' ? 'наличными курьеру' : 'оплата курьеру')
    : 'оплата при получении';
  const base = appBaseUrl();
  const row = [];
  if (base) row.push({ text: 'Открыть заказ ↗', web_app: { url: `${base}/?order=${encodeURIComponent(String(orderNum))}` } });
  row.push({ text: 'Отменить', callback_data: `cancel_${orderNum}` });
  return {
    text: `<b>Заказ №${n}</b> · ${kind}\n${prog}\n${when}\nИтого <b>${(Number(total) || 0).toFixed(2)} р.</b> · ${pay}`,
    reply_markup: { inline_keyboard: base ? [row, [{ text: 'Вопрос по заказу', web_app: { url: `${base}/?ask=${encodeURIComponent(String(orderNum))}` } }]] : [row] },
  };
}

async function handleOrder(body) {
  const key = orderDupKey(body);
  // Первое нажатие ещё обрабатывается: ждём его ответа, а не заводим второй заказ
  if (_ordersInWork.has(key)) return _ordersInWork.get(key);
  const orderNum = savedOrderNum(key, body);
  if (orderNum) { console.log('Duplicate order ignored'); return { ok: true, duplicate: true, orderNum }; }
  const job = runOrder(body, key);
  _ordersInWork.set(key, job);
  try { return await job; } finally { _ordersInWork.delete(key); }
}

async function runOrder(body, key) {
  try {
    const result = await placeOrder(body);
    // Помним только записанный заказ: после отказа повторная попытка — не дубль
    if (result.ok) setProp(key, `${Date.now()}:${result.orderNum}`);
    return result;
  } catch (e) {
    if (e instanceof PerkError) return { ok: false, error: 'perks', message: e.message };
    if (!(e instanceof OrderRefused)) throw e;
    invalidateStockCache(); // приложение сразу перечитает остатки и цены
    return { ok: false, error: 'cart', message: e.message };
  }
}

async function placeOrder(body) {
  const isPreorder = body.type === 'Предзаказ';
  const shop = await loadShop(pgPool);
  if (!isPreorder && !isOpen(shop)) throw new OrderRefused(`Пекарня закрыта, откроемся ${nextOpen(shop)}. К утру можно оформить предзаказ`);
  if (isDeliveryOrder(body, isPreorder) && !hasHouse(body.address)) throw new OrderRefused('Укажите номер дома в адресе доставки');

  const due = isDeliveryOrder(body, isPreorder) ? deliveryDue(shop, body.slot) : undefined;
  if (due === null) throw new OrderRefused(body.slot ? 'К этому времени уже не успеем. Выберите другое' : 'До закрытия уже не успеем привезти. Можно забрать заказ самому');

  const clientId = resolveClientId(body);
  const priced = priceOrder(body, isPreorder, await loadProducts(), shop);
  if (priced.missing.length) throw new OrderRefused(`«${priced.missing[0]}» сейчас не продаём. Уберите из корзины`);
  if (!priced.lines.length) return { ok: false, error: 'empty_order' };
  // goodsCents — сумма товаров на экране клиента. Приложение, открытое до обновления, присылает только итог
  // и новых цен само не получит — просим открыть его заново.
  if (body.goodsCents !== undefined) {
    if (body.goodsCents !== priced.goods) throw new OrderRefused('Цены обновились. Проверьте сумму и подтвердите ещё раз');
    // Пока клиент оформлял, в настройках сменилась цена доставки
    if (Math.round(Number(body.total) * 100) + (Number(body.perkOff) || 0) !== Math.round(priced.total * 100)) throw new OrderRefused('Цена доставки изменилась. Проверьте сумму и подтвердите ещё раз');
  } else if (Math.round(Number(body.total) * 100) + (Number(body.perkOff) || 0) !== Math.round(priced.total * 100)) {
    throw new OrderRefused('Цены обновились. Закройте приложение и откройте его заново');
  }
  const perks = body.promo || body.bonusCents ? {
    phone: verifiedPhone(perkUser(body)), orderPhone: body.phone, name: body.name, telegramId: clientId,
    promo: body.promo, bonusCents: body.bonusCents, expected: body.perkOff, goods: priced.goods, full: priced.full,
  } : null;

  let orderNum, saved;
  for (let attempt = 0; attempt < 5; attempt++) {
    orderNum = await getNextOrderNum();
    saved = await saveOrderToDB(body, isPreorder, priced, orderNum, clientId, perks, shop.preorder.limit, due);
    if (saved !== 'taken') break;
  }
  if (!saved || saved === 'taken') {
    console.error(`placeOrder: order #${orderNum} NOT persisted — aborting`);
    return { ok: false, error: 'save_failed' };
  }
  const total = saved.total ?? priced.total;

  if (clientId !== '0') {
    // Сохраняем clientId для /api/order/done (рейтинг при выдаче заказа)
    setProp(`client_id_${orderNum}`, clientId);

    // Запомнить для happy hour уведомлений.
    rememberClient(clientId).catch(e => console.error('known_clients:', e.message));

    // «Живое» сообщение заказа: бот создаёт его, CRM дальше редактирует на месте
    // при каждом статусе (id сохраняем в "Order"."crmMessageId").
    const live = buildLiveOrderMessage(body, isPreorder, total, orderNum, shop, due);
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
  { text: '1 ★', callback_data: 'rate_1_ROW' },
  { text: '2 ★', callback_data: 'rate_2_ROW' },
  { text: '3 ★', callback_data: 'rate_3_ROW' },
  { text: '4 ★', callback_data: 'rate_4_ROW' },
  { text: '5 ★', callback_data: 'rate_5_ROW' }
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
    if (id) await setOptout(id, action === 'hhoff');
    await tg('answerCallbackQuery', {
      callback_query_id: String(cb.id), show_alert: false,
      text: action === 'hhoff' ? 'Готово, акции больше не пришлём. Уведомления о заказах приходят как обычно.' : 'Снова будем присылать акции'
    });
    if (cb.message) await tg('editMessageReplyMarkup', { chat_id: cb.message.chat.id, message_id: cb.message.message_id, reply_markup: hhKeyboard(action === 'hhon') });
    return;
  }

  // ── Курьер подтверждает доставку ("Доставлен" в чате доставки) ─────────
  if (action === 'delivered') {
    // Команду кнопки можно подделать: верим только чату доставки, а если он не задан — никому
    if (!DELIVERY_CHAT_ID || String(cb.message?.chat?.id) !== String(DELIVERY_CHAT_ID)) {
      await tg('answerCallbackQuery', { callback_query_id: String(cb.id), text: '', show_alert: false });
      return;
    }
    const dbId = parseInt(parts[1]);
    await tg('answerCallbackQuery', { callback_query_id: String(cb.id), text: 'Статус обновлён', show_alert: false });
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
          text:         `Ваш заказ №${orderNumber} доставлен!\n\nСпасибо, что выбрали нас!\n\nОцените качество обслуживания:`,
          reply_markup: { inline_keyboard: ratingKeyboard(orderNumber) }
        });
      }
    } catch(e) { console.error('delivered callback DB error:', e.message); }
    return;
  }

  // ── Оценка звёздами (rate_N_rowNum — от бота, star_N_orderNum — от CRM) ────
  if (action === 'rate' || action === 'star') {
    const stars    = parseInt(parts[1], 10);
    // Диапазон 1–5 обязателен: иначе stars=999 запишется в БД и '★'.repeat(999)
    // построит огромную строку (порча данных / мелкий DoS).
    if (!Number.isInteger(stars) || stars < 1 || stars > 5) {
      await tg('answerCallbackQuery', { callback_query_id: String(cb.id), text: '', show_alert: false });
      return;
    }
    const refValue = parts[2]; // rowNum (rate) или orderNumber (star)
    const starStr  = '★'.repeat(stars) + ` (${stars}/5)`;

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
        text:       `*Оставьте ваш отзыв*\n\nВы оценили: ${starStr}\n\n_Напишите комментарий или_ /skip`,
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
    text:       isSkip ? '*Спасибо за оценку!* Рады видеть вас снова!' : '*Спасибо за отзыв!*',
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

app.post('/order', orderLimiter, safe(async (req, res) => {
  if (!stateReady) return res.status(503).json({ ok: false, error: 'starting', message: 'Заказы сейчас не принимаются. Повторите через минуту' });
  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch(e) {
      console.error('/order JSON parse failed:', e.message);
      return res.status(400).json({ ok: false, error: 'invalid_json' });
    }
  }
  if (!body || typeof body !== 'object') return res.status(400).json({ ok: false, error: 'empty_body' });

  const phone = String(body.phone || '').trim().slice(0, 30);
  const name  = String(body.name  || '').trim().slice(0, 100);
  const type  = String(body.type  || '').trim();
  body.address = String(body.address || '').trim().slice(0, 300);
  body.note    = String(body.note    || '').trim().slice(0, 500);
  body.time    = String(body.time    || '').trim().slice(0, 60);
  body.slot    = String(body.slot    || '').trim().slice(0, 5);
  body.phone   = phone;
  body.name    = name;

  body.promo = promoCode(body.promo);
  for (const k of ['bonusCents', 'perkOff']) {
    body[k] = body[k] ?? 0;
    if (!Number.isInteger(body[k]) || body[k] < 0 || body[k] > 100_000_000) return res.status(400).json({ ok: false, error: 'invalid_perks' });
  }

  if (!phone || !PHONE_RE.test(phone)) {
    console.warn('/order rejected: missing or invalid phone (****' + String(phone).slice(-4) + ')');
    return res.status(400).json({ ok: false, error: 'invalid_phone', message: 'Проверьте номер телефона' });
  }
  if (!name) {
    console.warn('/order rejected: missing name');
    return res.status(400).json({ ok: false, error: 'missing_name', message: 'Укажите имя' });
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
    const day = fullM[0].slice(0, 10), real = new Date(`${day}T00:00:00Z`);
    // «32.12» и «08:99» по шаблону проходят, но такого дня и времени нет
    if (Number.isNaN(real.getTime()) || real.toISOString().slice(0, 10) !== day || +fullM[5] > 59) return res.status(400).json({ ok: false, error: 'preorder_bad_date', message: 'Такой даты нет. Выберите другую' });
    const totalMin = parseInt(fullM[4], 10) * 60 + parseInt(fullM[5], 10);
    const { hours, preorder: { span, till } } = await loadShop(pgPool);
    if (totalMin < span[0] || totalMin > span[1]) {
      return res.status(400).json({ ok: false, error: 'preorder_time_out_of_range', message: `Предзаказы выдаём ${hhmm(span[0])}–${hhmm(span[1])}. Выберите другое время` });
    }
    // Всё по минскому времени: сервер живёт по UTC
    const orderAt = Date.UTC(+fullM[1], +fullM[2] - 1, +fullM[3]) + totalMin * 60_000;
    if (!(orderAt > minskNow().getTime())) {
      return res.status(400).json({ ok: false, error: 'preorder_date_in_past', message: 'Это время уже прошло. Выберите другое' });
    }
    if (fullM[0].slice(0, 10) < firstPreorderDay(till)) {
      return res.status(400).json({ ok: false, error: 'preorder_too_late', message: `Предзаказ принимаем накануне до ${hhmm(till)}. Выберите другой день` });
    }
    if (!daySpan(hours, fullM[0].slice(0, 10))) {
      return res.status(400).json({ ok: false, error: 'preorder_day_closed', message: 'В этот день пекарня закрыта. Выберите другую дату' });
    }
    // Предел — по календарным дням: 30-й день ещё можно, 31-й уже нет
    if (Math.floor(orderAt / 86400_000) - Math.floor(minskNow().getTime() / 86400_000) > 30) {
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
    if (result && (result.error === 'perks' || result.error === 'cart')) return res.status(409).json(result);
    return res.status(502).json({ ok: false, error: (result && result.error) || 'order_failed' });
  } catch(e) {
    console.error('order err:', e);
    return res.status(500).json({ ok: false, error: 'internal' });
  }
}));


// Вызывается дашбордом когда заказ выдан/доставлен — отправляет клиенту запрос оценки
app.post('/api/order/done', safe(async (req, res) => {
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
    text:         `Ваш заказ №${orderNum} уже у вас!\n\nСпасибо, что выбрали нас!\n\nОцените качество обслуживания:`,
    reply_markup: { inline_keyboard: ratingKeyboard(orderNum) }
  });
  console.log(`/api/order/done: rating send →`, JSON.stringify(ratingResult).slice(0, 200));
  if (ratingResult?.ok) {
    setProp(`done_msg_${orderNum}`, JSON.stringify({ chatId: String(clientId), msgId: ratingResult.result.message_id }));
  }
}));

// BOT-H1/DS-01: история доступна только по верифицированному initData.
// telegramId берётся из подписанного payload'а Telegram, не из query-параметра.
app.post('/api/orders/history', historyLimiter, safe(async (req, res) => {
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
}));

// Кабинет → «Уведомления»: подписка на рассылку счастливого часа.
// Клиент — только из верифицированного initData. Без поля on — просто вернуть состояние.
// Включение добавляет клиента в known_clients: рассылка идёт только по этому списку.
// Отписка — тот же список bot_state.hh_optout, что и у кнопки «Не присылать акции» в рассылке.
app.post('/api/notify', notifyLimiter, safe(async (req, res) => {
  const tgUser = verifyTgInitData(req.body?.tgInitData || '', BOT_TOKEN, ORDER_STATUS_INIT_DATA_MAX_AGE_SEC);
  if (!tgUser || !tgUser.id) return res.status(401).json({ ok: false, error: 'initData verification failed' });
  const id = String(tgUser.id);
  if (!/^\d{5,}$/.test(id)) return res.status(400).json({ ok: false, error: 'bad id' });
  const on = req.body?.on;
  try {
    if (on === true) await rememberClient(id);
    if (on === true || on === false) await setOptout(id, !on);
    // Рассылка идёт только тем, кто есть в known_clients (делал заказ или включил здесь)
    const [known, off] = [await readList('known_clients'), await readList('hh_optout')];
    res.json({ ok: true, on: known.includes(id) && !off.includes(id) });
  } catch(e) {
    console.error('/api/notify:', e.message);
    res.status(503).json({ ok: false, error: 'db_unavailable' });
  }
}));

// Клиент поделился номером: запоминаем его, если подпись верна и номер принадлежит ему самому.
app.post('/api/phone', perkLimiter, (req, res) => {
  const id = perkUser(req.body);
  if (!id) return res.status(401).json({ ok: false, error: 'initData verification failed' });
  const contact = verifyTgInitData(String(req.body?.contact || ''), BOT_TOKEN, INIT_DATA_MAX_AGE_SEC, 'contact');
  if (!contact || String(contact.user_id) !== id) return res.status(403).json({ ok: false, message: 'Telegram не подтвердил номер. Попробуйте ещё раз' });
  const digits = String(contact.phone_number || '').replace(/\D/g, '');
  if (!/^375\d{9}$/.test(digits)) return res.status(400).json({ ok: false, message: 'Бонусы работают только с белорусским номером' });
  setProp(`phone_${id}`, `+${digits}`);
  res.json({ ok: true });
});

// «Приведи друга»: личный код и кто по нему пришёл.
let _botUrl = '';
app.post('/api/friend', perkLimiter, safe(async (req, res) => {
  const id = perkUser(req.body);
  if (!id) return res.status(401).json({ ok: false, error: 'initData verification failed' });
  if (!pgPool) return res.status(503).json({ ok: false });
  try {
    // Ссылка для письма: сразу открывает приложение, если оно у бота главное
    if (!_botUrl) {
      const bot = (await tg('getMe', {}).catch(() => null))?.result;
      if (bot?.username) _botUrl = `https://t.me/${bot.username}${bot.has_main_web_app ? '?startapp' : ''}`;
    }
    res.json({ ok: true, url: _botUrl, ...await friendInfo(pgPool, { phone: verifiedPhone(id), name: String(req.body.name || '').trim().slice(0, 100), telegramId: id }) });
  } catch(e) {
    console.error('/api/friend:', e.message);
    res.status(500).json({ ok: false });
  }
}));

// Бонусы и промокод для открытой корзины. Ничего не записывает.
app.post('/api/perks', perkLimiter, safe(async (req, res) => {
  const id = perkUser(req.body);
  if (!id) return res.status(401).json({ ok: false, error: 'initData verification failed' });
  if (!pgPool) return res.json({ ok: true, on: false, codes: false });
  try {
    const { goods, full } = priceOrder({ items: req.body.items }, req.body.type === 'Предзаказ', await loadProducts(), await loadShop(pgPool));
    res.json({ ok: true, goods, ...await previewPerks(pgPool, { phone: verifiedPhone(id), telegramId: id, promo: req.body.promo, goods, full }) });
  } catch(e) {
    console.error('/api/perks:', e.message);
    res.status(500).json({ ok: false });
  }
}));

// Экран «Написать нам». peek — только число непрочитанных ответов; text — отправить сообщение; иначе вся переписка.
app.post('/api/chat', chatLimiter, safe(async (req, res) => {
  const user = verifyTgInitData(String(req.body?.tgInitData || ''), BOT_TOKEN, ORDER_STATUS_INIT_DATA_MAX_AGE_SEC);
  if (!user || !user.id) return res.status(401).json({ ok: false, message: 'Закройте приложение и откройте его из бота ещё раз' });
  if (!pgPool) return res.status(503).json({ ok: false });
  const id = String(user.id);
  try {
    if (req.body.peek === true) return res.json({ ok: true, unread: await unread(pgPool, id) });
    if (req.body.text !== undefined) await sendChat(pgPool, user, req.body);
    res.json({ ok: true, messages: await readChat(pgPool, id) });
  } catch(e) {
    if (e instanceof ChatError) return res.status(400).json({ ok: false, message: e.message });
    console.error('/api/chat:', e.message);
    res.status(500).json({ ok: false });
  }
}));

// Отзыв из Mini App. Чей он — только из подписанного initData: иначе можно писать в чужие заказы.
app.post('/review', orderLimiter, safe(async (req, res) => {
  const body = req.body || {};
  const name = String(body.name || '').trim().slice(0, 100);
  const text = String(body.text || '').trim().slice(0, 2000);
  const tgId = perkUser(body);
  const ratingRaw = parseInt(body.rating, 10);
  const rating = Number.isInteger(ratingRaw) && ratingRaw >= 1 && ratingRaw <= 5 ? ratingRaw : null;

  if (!name || !text) {
    return res.status(400).json({ ok: false, error: 'name and text required' });
  }

  if (!tgId) return res.status(401).json({ ok: false, error: 'initData verification failed' });
  if (!pgPool) return res.status(503).json({ ok: false, error: 'db_unavailable' });

  // Админу в Telegram ничего не отправляем — отзывы смотрят в CRM-дашборде
  // (список строится по непустому "Order".review). Пишем текст и оценку в последний заказ клиента без отзыва;
  // «Без комментария» ставит CRM, когда клиент нажал звёзды и ничего не написал.
  try {
    const { rowCount } = await pgPool.query(
      `UPDATE "Order" SET review=$1, rating=COALESCE($2, rating) WHERE id = (
         SELECT id FROM "Order" WHERE "telegramId"=$3 AND (review IS NULL OR review='Без комментария') AND replace(lower(trim(status)), 'ё', 'е') NOT IN ('отменен', 'отклонен')
         ORDER BY "createdAt" DESC LIMIT 1
       )`,
      [`${name}: ${text}`.slice(0, 2000), rating, tgId]
    );
    if (!rowCount) return res.status(409).json({ ok: false, error: 'no_order', message: 'Отзыв можно оставить после заказа' });
  } catch(e) {
    console.error('/review save:', e.message);
    return res.status(500).json({ ok: false, error: 'internal' });
  }

  res.json({ ok: true });
}));

// Кэш /api/stock: каждое открытие Mini App дёргает этот endpoint, без кэша
// 50 одновременных пользователей = 50 SELECT и исчерпание пула соединений.
// TTL 30 с: за это время в приложение доходят и правки из дашборда. При заказе кэш сбрасывается.
// Как товар видит приложение. Фото из дашборда нужно только новым товарам: у остальных в приложении своё.
function publicProduct(p, happy) {
  // hh — действует ли на товар счастливый час
  const out = { id: p.id, key: p.key, name: p.name.trim(), price: p.price, category: p.category, hh: happyItem(happy, p) };
  if (p.sizes) out.sizes = p.sizes.map(({ id, ...s }) => s);
  // Нет текста в базе: приложение оставит свой
  if (p.description != null) out.description = String(p.description).slice(0, 300);
  if (p.ingredients != null) out.ingredients = String(p.ingredients).slice(0, 600);
  if (p.allergens != null) out.allergens = String(p.allergens).split(',').map(a => a.trim()).filter(Boolean).slice(0, 20);
  if (p.weight) out.weight = String(p.weight).slice(0, 30);
  // На 100 г. Заполнено не всё: приложение покажет свои примерные цифры
  const kbju = [p.kcal, p.protein, p.fat, p.carbs];
  if (kbju.every(Number.isFinite)) out.nutrition = { calories: kbju[0], protein: kbju[1], fat: kbju[2], carbs: kbju[3] };
  if (p.key) return out;
  const img = String(p.image || '').trim();
  if (img.startsWith('data:')) out.photo = `/api/product-photo/${p.id}?v=${img.slice(5)}`;
  else if (img.startsWith('/products/')) { if (/^https:\/\//.test(config.CRM_PUBLIC_URL)) out.photo = config.CRM_PUBLIC_URL + encodeURI(img); }
  return out;
}
const _stockCache = { payload: null, ts: 0 };
const STOCK_CACHE_TTL = 30_000;
function invalidateStockCache() { _stockCache.payload = null; _stockCache.ts = 0; _shopCache.ts = 0; }
// Настройки для экрана: пять секунд из памяти, чтобы каждое открытие приложения не ходило в базу. Заказ всегда читает базу.
const _shopCache = { shop: SHOP, full: [], left: [], ts: 0 };
async function shopForScreen() {
  if (Date.now() - _shopCache.ts > 5000) {
    try { const shop = await loadShop(pgPool); _shopCache.full = await fullDays(pgPool, shop.preorder.limit); _shopCache.left = await preorderLeft(pgPool); _shopCache.shop = shop; _shopCache.ts = Date.now(); } catch(e) { console.error('настройки:', e.message); }
  }
  return _shopCache.shop;
}

app.get('/api/stock', screenLimiter, safe(async (req, res) => {
  if (!pgPool) {
    return res.json({ ok: false, error: 'db_unavailable', stock: {}, catalog: [], flags: {} });
  }
  if (_stockCache.payload && Date.now() - _stockCache.ts < STOCK_CACHE_TTL) {
    return res.json(_stockCache.payload);
  }
  try {
    const [products, { happy }] = await Promise.all([loadProducts(), loadShop(pgPool)]);
    const stock = {};
    const flags = {};
    products.forEach(p => {
      if (p.category !== UNTRACKED_CATEGORY) stock[p.name.trim().toLowerCase()] = p.sizes && p.sizes.some(s => s.id) ? p.sizes.reduce((n, s) => n + Math.max(0, s.stock), 0) : p.stock;
      if (p.isNew || p.isBestSeller) flags[p.name.trim().toLowerCase()] = { isNew: !!p.isNew, bestseller: !!p.isBestSeller };
    });
    // catalog пустой намеренно: приложение, открытое до обновления, заводило из него товар-призрак
    const payload = { ok: true, stock, catalog: [], products: products.map(p => publicProduct(p, happy)), coffee: products.coffee, flags };
    _stockCache.payload = payload;
    _stockCache.ts = Date.now();
    res.json(payload);
  } catch(e) {
    console.error('/api/stock DB error:', e.message);
    res.json({ ok: false, error: 'db_error', stock: {}, catalog: [], flags: {} });
  }
}));

// Фото нового товара, загруженное в дашборде
app.get('/api/product-photo/:id', photoLimiter, safe(async (req, res) => {
  const id = Number(req.params.id);
  if (!pgPool || !Number.isInteger(id) || id <= 0 || id > 2147483647) return res.sendStatus(404);
  try {
    const { rows } = await pgPool.query('SELECT image FROM "Product" WHERE id = $1', [id]);
    const m = /^data:image\/(jpeg|jpg|png|webp|gif|avif);base64,/i.exec(rows[0]?.image || '');
    if (!m) return res.sendStatus(404);
    const type = m[1].toLowerCase();
    res.set({ 'Content-Type': `image/${type === 'jpg' ? 'jpeg' : type}`, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'public, max-age=604800' });
    res.send(Buffer.from(rows[0].image.slice(m[0].length), 'base64'));
  } catch(e) {
    console.error('/api/product-photo:', e.message);
    res.sendStatus(500);
  }
}));

// P2 #13: happy hour статус по серверному времени (UTC+3, Минск)
app.get('/api/happyhour', screenLimiter, safe(async (req, res) => {
  const shop = await shopForScreen(), active = isHappy(shop);
  res.json({ ok: true, active, minLeft: active ? happySpan(shop)[1] - minsk().min : 0 });
}));

// Настройки для Mini App (fetchConfig): часы, адрес, счастливый час, доставка.
app.get('/api/config', screenLimiter, safe(async (req, res) => {
  const { hours, contact, happy, delivery, preorder } = await shopForScreen();
  const old = ([start, end]) => ({ start: start / 60, end: end / 60 });
  res.json({
    ok: true,
    shop: { hours, contact, delivery, preorder: { span: preorder.span, till: preorder.till, full: _shopCache.full, left: _shopCache.left }, happy: { on: happy.on, weekday: happy.weekday, weekend: happy.weekend, pct: happy.pct } },
    // Прежний вид: приложение, открытое до обновления
    happyHour: { weekday: old(happy.weekday), weekend: old(happy.weekend), discount: happy.on ? happy.pct / 100 : 0 },
    // База ссылки для QR в чеке; только https, иначе не отдаём
    crmOrderUrl: /^https:\/\//.test(config.CRM_PUBLIC_URL) ? config.CRM_PUBLIC_URL + '/o/' : null,
  });
}));

app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));
app.get('/health', safe(async (req, res) => {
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
}));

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

// ─── Подписка на акции ────────────────────────────────────────────────────────
// Сам бот акции не рассылает (решение владельца): рассылку запускают из CRM.
// Здесь только списки, CRM их читает: bot_state.known_clients и bot_state.hh_optout.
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
// Получатели рассылки счастливого часа.
// Списки читаем и меняем прямо в базе, под блокировкой: копия в памяти затирала чужие записи,
// когда база была недоступна при запуске или при выкладке работали сразу два сервера.
const parseList = (v) => { try { const a = JSON.parse(v || '[]'); return Array.isArray(a) ? a.map(String) : []; } catch(e) { return []; } };
async function readList(key) {
  if (!pgPool) return parseList(getProp(key));
  const { rows } = await pgPool.query('SELECT value FROM bot_state WHERE key = $1', [key]);
  return parseList(rows[0]?.value);
}
// Добавляет id в список или убирает его; max — сколько последних записей хранить
async function changeList(key, id, add, max) {
  const next = (list) => (add ? [...list, id].slice(-max) : list.filter(x => x !== id));
  if (!pgPool) {
    const list = parseList(getProp(key));
    if (list.includes(id) !== add) setProp(key, JSON.stringify(next(list)));
    return;
  }
  const db = await pgPool.connect();
  try {
    await db.query('BEGIN');
    await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [key]);
    const list = parseList((await db.query('SELECT value FROM bot_state WHERE key = $1', [key])).rows[0]?.value);
    if (list.includes(id) !== add) {
      await db.query(
        'INSERT INTO bot_state (key, value, updated_at) VALUES ($1, $2, NOW()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()',
        [key, JSON.stringify(next(list))]
      );
    }
    await db.query('COMMIT');
  } catch(e) { await db.query('ROLLBACK').catch(() => {}); throw e; }
  finally { db.release(); }
}
const MAX_KNOWN_CLIENTS = 5000;
async function rememberClient(clientId) {
  if (/^\d{5,}$/.test(String(clientId))) await changeList('known_clients', String(clientId), true, MAX_KNOWN_CLIENTS);
}
const setOptout = (id, off) => changeList('hh_optout', id, off, 10000);

// Ошибка в самом запросе (битый JSON, слишком большой): отвечаем без внутренних подробностей
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  console.error('request error:', req.path, err.message);
  res.status(err.status || 500).json({ ok: false, error: err.status ? 'bad_request' : 'internal' });
});
// ─── Запуск ───────────────────────────────────────────────────────────────────
validateConfig();

app.listen(PORT, async () => {
  console.log(`Bot listening on port ${PORT}`);
  await initDB();             // состояние загружено из PostgreSQL
  await syncCatalogToWarehouse();
  await setWebhook();
  startWatch(pgPool, tg);
});
