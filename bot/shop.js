'use strict';
// Настройки пекарни: часы, адрес, счастливый час, доставка, предзаказ. Меняет их шеф в CRM (раздел «Настройки»), лежат в общей базе.
// Правила должны совпадать с CRM: src/utils/shop.ts. Время — минуты от полуночи по Минску.
const SHOP = {
  hours: { weekday: [540, 1200], sat: [540, 1080], sun: [540, 1080], days: [] },
  contact: { city: 'Витебск', street: 'ул. Ленина, 74', phone: '+375 (29) 722-20-22' },
  happy: { on: true, weekday: [1140, 1200], weekend: [1020, 1080], pct: 30, categories: ['Хлеб', 'Пироги', 'Пирожки', 'Пицца'], names: ['пончик глазированный'], till: false },
  delivery: { cents: 350, from: 30, to: 40 },
  preorder: { span: [420, 660], limit: 0, till: 1260 }, // limit 0 — без лимита на день; till — до скольких принимаем накануне
};
const whole = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;
const isSpan = (v) => Array.isArray(v) && v.length === 2 && whole(v[0], 0, 1439) && whole(v[1], 0, 1439) && v[0] < v[1];
const spanOrOff = (v) => v === null || isSpan(v);
const text = (v, max) => typeof v === 'string' && v.trim() !== '' && v.length <= max && !/[<>\n\r]/.test(v);
const texts = (v) => Array.isArray(v) && v.every(s => text(s, 200));
const OK = {
  hours: v => spanOrOff(v.weekday) && spanOrOff(v.sat) && spanOrOff(v.sun) && !!(v.weekday || v.sat || v.sun)
    && Array.isArray(v.days) && v.days.every(d => d && /^\d{4}-\d{2}-\d{2}$/.test(d.day) && spanOrOff(d.span)),
  contact: v => text(v.city, 40) && text(v.street, 80) && typeof v.phone === 'string' && /^\+?[\d ()-]{7,25}$/.test(v.phone),
  happy: v => typeof v.on === 'boolean' && isSpan(v.weekday) && isSpan(v.weekend) && whole(v.pct, 1, 90) && texts(v.categories) && texts(v.names),
  delivery: v => whole(v.cents, 0, 10_000) && whole(v.from, 5, 600) && whole(v.to, 5, 600) && v.from <= v.to,
  preorder: v => isSpan(v.span) && whole(v.limit, 0, 1000) && whole(v.till, 0, 1439),
};

/** Нет записи или она испорчена — прежние значения. */
async function loadShop(db) {
  if (!db) return SHOP;
  const { rows } = await db.query(`SELECT "key", "value" FROM "Setting" WHERE "key" = ANY($1)`, [Object.keys(SHOP).map(s => `crm_shop_${s}`)]);
  const out = {};
  for (const s of Object.keys(SHOP)) {
    let v = null;
    try { v = JSON.parse(rows.find(r => r.key === `crm_shop_${s}`)?.value || 'null'); } catch { /* прежние значения */ }
    // Запись до появления нового поля: недостающее берём из прежних значений
    if (s === 'preorder' && v && typeof v === 'object') v = { ...SHOP.preorder, ...v };
    out[s] = v && typeof v === 'object' && OK[s](v) ? v : SHOP[s];
  }
  return out;
}

const hhmm = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
/** Минск = UTC+3 круглый год. */
const minsk = (now = Date.now()) => {
  const d = new Date(now + 3 * 3600_000);
  return { day: d.toISOString().slice(0, 10), min: d.getUTCHours() * 60 + d.getUTCMinutes(), week: d.getUTCDay() };
};
/** Часы работы в этот день: особый день важнее дня недели. null — закрыто. */
function daySpan(hours, day) {
  const own = hours.days.find(d => d.day === day);
  if (own) return own.span;
  const w = new Date(day).getUTCDay();
  return w === 0 ? hours.sun : w === 6 ? hours.sat : hours.weekday;
}
function isOpen(shop, now) {
  const { day, min } = minsk(now), s = daySpan(shop.hours, day);
  return !!s && min >= s[0] && min < s[1];
}
/** Промежутки доставки на сегодня: начало в минутах, по полчаса, до закрытия. slack — запас, пока клиент дописывает адрес. */
const SLOT = 30;
function deliverySlots(shop, now, slack = 0) {
  const { day, min } = minsk(now), s = daySpan(shop.hours, day), out = [];
  if (!s) return out;
  for (let t = Math.ceil((Math.max(min, s[0]) + shop.delivery.from - slack) / SLOT) * SLOT; t + SLOT <= s[1]; t += SLOT) out.push(t);
  return out;
}
/** Когда обещаем привезти: выбранный промежуток или обычное время из настроек. null — до закрытия уже не успеем. */
function deliveryDue(shop, slot, now = Date.now()) {
  if (!slot) {
    // 5 минут — запас, пока клиент дописывает адрес
    const { day, min } = minsk(now), s = daySpan(shop.hours, day);
    if (!s || min + shop.delivery.to - 5 > s[1]) return null;
    return { from: new Date(now + shop.delivery.from * 60_000), to: new Date(now + shop.delivery.to * 60_000) };
  }
  const t = deliverySlots(shop, now, 15).find(m => hhmm(m) === slot);
  if (t === undefined) return null;
  const from = Date.parse(`${minsk(now).day}T${hhmm(t)}:00+03:00`);
  return { from: new Date(from), to: new Date(from + SLOT * 60_000) };
}
/** Когда откроемся: «в 09:00» сегодня или завтра, иначе «02.01 в 09:00». */
function nextOpen(shop, now = Date.now()) {
  const { min } = minsk(now);
  for (let i = 0; i < 62; i++) {
    const { day } = minsk(now + i * 86400_000), s = daySpan(shop.hours, day);
    if (s && (i || min < s[0])) return `${i > 1 ? `${day.slice(8)}.${day.slice(5, 7)} ` : ''}в ${hhmm(s[0])}`;
  }
  return 'позже';
}
// Живые предзаказы. Год в адресе не пишется, поэтому берём оформленные за 130 дней, как в CRM.
const LIVE_PREORDERS = `"isPreorder" AND "createdAt" > now() - interval '130 days' AND "status" NOT IN ('Отменен', 'Отменён', 'Отклонен', 'Отклонён')`;
/** Сколько живых предзаказов на каждый день: { '28.12': 5 }. */
async function preorderCounts(db) {
  const { rows } = await db.query(`
    SELECT substring("address" from '\\((\\d{2}\\.\\d{2}) в ') AS d, count(*)::int AS n FROM "Order"
    WHERE ${LIVE_PREORDERS} GROUP BY 1`);
  return Object.fromEntries(rows.filter(r => r.d).map(r => [r.d, r.n]));
}
const dm = (day) => `${day.slice(8, 10)}.${day.slice(5, 7)}`;
/** Дни из ближайших 30, на которые предзаказов уже хватает. */
async function fullDays(db, limit) {
  if (!db || !limit) return [];
  const n = await preorderCounts(db);
  return Array.from({ length: 31 }, (_, i) => minsk(Date.now() + i * 86400_000).day).filter(d => (n[dm(d)] || 0) >= limit);
}

/** Товары, которым шеф поставил «к предзаказу не больше … в день»: [{ id, name, size, max }]. size пустой, если у товара один размер. */
async function preorderLimits(db) {
  const { rows } = await db.query(`
    SELECT p.id, trim(coalesce(b.name, p.name)) AS name, p."preorderLimit" AS max,
           CASE WHEN p."sizeOf" IS NOT NULL OR EXISTS (SELECT 1 FROM "Product" s WHERE s."sizeOf" = p.id) THEN p.weight ELSE '' END AS size
    FROM "Product" p LEFT JOIN "Product" b ON b.id = p."sizeOf" WHERE p."preorderLimit" IS NOT NULL ORDER BY p.id`);
  return rows;
}
/** Сколько штук этих товаров уже предзаказали: { '28.12': { 15: 30 } }. */
async function preorderTaken(db, ids) {
  // CRM разбирает заказ бота раз в минуту. Пока не разобрала, состав берём из самого заказа: stockId пишет сервер
  const { rows } = await db.query(`
    SELECT substring(o."address" from '\\((\\d{2}\\.\\d{2}) в ') AS d, o."content", (SELECT json_agg(json_build_array(i."productId", i."qty")) FROM "OrderItem" i WHERE i."orderId" = o.id) AS lines
    FROM "Order" o WHERE ${LIVE_PREORDERS}`);
  const want = new Set(ids), out = {};
  for (const r of rows) {
    if (!r.d) continue;
    let lines = r.lines;
    if (!lines) { try { lines = JSON.parse(r.content).map(i => [i.stockId, i.quantity]); } catch { lines = []; } }
    for (const [id, qty] of lines) if (want.has(id) && qty > 0) { const day = out[r.d] ||= {}; day[id] = (day[id] || 0) + qty; }
  }
  return out;
}
/** Для экрана: что ограничено и сколько осталось по дням, где уже заказывали: [{ name, size, max, days: { '2026-12-28': 4 } }]. */
async function preorderLeft(db) {
  const limits = db ? await preorderLimits(db) : [];
  if (!limits.length) return [];
  const taken = await preorderTaken(db, limits.map(l => l.id)), days = Array.from({ length: 31 }, (_, i) => minsk(Date.now() + i * 86400_000).day);
  return limits.map(({ id, ...l }) => ({ ...l, days: Object.fromEntries(days.filter(d => taken[dm(d)]?.[id]).map(d => [d, Math.max(0, l.max - taken[dm(d)][id])])) }));
}

/** Ближайший день, на который ещё принимаем предзаказ: завтра, а после часа till — послезавтра. */
const firstPreorderDay = (till, now = Date.now()) => minsk(now + (minsk(now).min < till ? 1 : 2) * 86400_000).day;

/** Счастливый час сегодня, минуты от и до: по расписанию и только пока пекарня открыта. null — его нет. */
function happySpan(shop, now) {
  const { day, week } = minsk(now), open = daySpan(shop.hours, day), w = week === 0 || week === 6 ? shop.happy.weekend : shop.happy.weekday;
  if (!shop.happy.on || !open) return null;
  const s = [Math.max(w[0], open[0]), Math.min(w[1], open[1])];
  return s[0] < s[1] ? s : null;
}
function isHappy(shop, now) {
  const s = happySpan(shop, now), { min } = minsk(now);
  return !!s && min >= s[0] && min < s[1];
}
/** Кофе не участвует: доплаты за добавки приложение и сервер считают по-разному. */
const key = (s) => String(s || '').trim().toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ');
const happyItem = (happy, p) => p.category !== 'Кофе' && (happy.categories.includes(p.category) || happy.names.map(key).some(n => n === p.key || n === key(p.name)));

module.exports = { SHOP, loadShop, minsk, daySpan, isOpen, nextOpen, deliverySlots, deliveryDue, happySpan, isHappy, happyItem, preorderCounts, fullDays, preorderLimits, preorderTaken, preorderLeft, firstPreorderDay, dm, hhmm };
