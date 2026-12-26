'use strict';
const { randomInt } = require('crypto');
// Бонусы и промокоды в Mini App. Настройки, коды и баланс ведёт CRM в общей базе.
// Правила должны совпадать с CRM: server/loyaltyRules.ts и server/loyalty.ts.
// Все суммы в копейках, 1 бонус = 1 копейка. Скидка действует на товары, не на доставку.

/** Ошибка, текст которой можно показать клиенту. */
class PerkError extends Error {}

const LOYALTY_OFF = { on: false, percent: 5, maxShare: 50 };
const whole = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;
function parseLoyalty(raw) {
  try {
    const v = JSON.parse(raw || '');
    return typeof v?.on === 'boolean' && whole(v.percent, 1, 50) && whole(v.maxShare, 1, 90)
      ? { on: v.on, percent: v.percent, maxShare: v.maxShare } : LOYALTY_OFF;
  } catch { return LOYALTY_OFF; }
}
/** «Приведи друга»: другу скидка на первый заказ, пригласившему бонусы (их начисляет CRM). Нет записи — CRM старой версии. */
function parseFriend(raw) {
  try {
    const v = JSON.parse(raw || '');
    if (v.on === true && whole(v.percent, 1, 50) && whole(v.bonus, 1, 100_000) && whole(v.minCents, 0, 1_000_000)) return { on: true, percent: v.percent, bonus: v.bonus, minCents: v.minCents };
  } catch { /* выключено */ }
  return { on: false };
}
/** Личный код MAMA12345 узнаём и в русской раскладке. */
const promoCode = (v) => (typeof v === 'string' ? v.replace(/\s+/g, '').toUpperCase().slice(0, 30).replace(/^МАМА(?=\d{5}$)/, 'MAMA') : '');
const minskDay = () => new Date(Date.now() + 3 * 3600_000).toISOString().slice(0, 10);
/** Ключ клиента в CRM. */
const customerKey = (phone) => `p:${String(phone || '').replace(/\D/g, '').slice(-9)}`;
const samePhone = (a, b) => !!a && !!b && customerKey(a) === customerKey(b);

function promoProblem(p, { cents, day, used, mine }) {
  const dm = (d) => `${d.slice(8)}.${d.slice(5, 7)}`;
  if (p.stoppedAt) return 'Промокод больше не действует';
  if (p.fromDay && day < p.fromDay) return `Промокод начнёт действовать ${dm(p.fromDay)}`;
  if (p.toDay && day > p.toDay) return `Промокод действовал до ${dm(p.toDay)}`;
  if (p.maxUses !== null && used >= p.maxUses) return 'Промокод уже закончился';
  if (p.once && mine === null) return 'Этот промокод одноразовый: сначала подтвердите номер';
  if (p.once && mine > 0) return 'Вы уже использовали этот промокод';
  if (cents < p.minCents) return `Промокод действует от ${(p.minCents / 100).toLocaleString('ru-RU')} р.`;
  return null;
}
/** Хотя бы копейка остаётся к оплате: иначе заказ не попал бы в деньги. */
const promoOff = (p, cents) => Math.max(0, Math.min(cents - 1, p.kind === 'percent' ? Math.round((cents * p.value) / 100) : p.value));
const maxBonus = (cents, balance, l) => (l.on ? Math.max(0, Math.min(balance, Math.floor((cents * l.maxShare) / 100))) : 0);

const loadLoyalty = async (db) => parseLoyalty((await db.query(`SELECT "value" FROM "Setting" WHERE "key" = 'crm_loyalty'`)).rows[0]?.value);
/** Бонусы выключены — пригласившему нечем платить, значит, и программа не работает. */
async function loadFriend(db, loyalty) {
  if (!loyalty.on) return { on: false };
  return parseFriend((await db.query(`SELECT "value" FROM "Setting" WHERE "key" = 'crm_friend'`)).rows[0]?.value);
}
const LIVE = `replace(lower(trim("status")), 'ё', 'е') NOT IN ('отменен', 'отклонен')`;
const bonusBalance = async (db, customerId) =>
  Number((await db.query('SELECT coalesce(sum("delta"), 0) AS s FROM "BonusMove" WHERE "customerId" = $1', [customerId])).rows[0].s);

/** Почему код друга не подходит. Прошлые заказы ищем и по телефону, и по Telegram: CRM привязывает их к клиенту не сразу. */
async function friendProblem(db, ownerId, customerId, { phone, telegramId }) {
  const tg = telegramId && telegramId !== '0' ? String(telegramId) : '';
  const { rows: [owner] } = await db.query('SELECT "telegramId" FROM "Customer" WHERE id = $1', [ownerId]);
  if (ownerId === customerId || (tg && owner?.telegramId === tg)) return 'Это ваш код. Отправьте его другу';
  if (customerId === null) return null; // дальше сработает «подтвердите номер»
  const { rowCount } = await db.query(
    `SELECT 1 FROM "Order" WHERE ${LIVE} AND ("customerId" = $1 OR ($2 <> '' AND "telegramId" = $2)
       OR right(regexp_replace(coalesce("phone", ''), '\\D', '', 'g'), 9) = $3) LIMIT 1`,
    [customerId, tg, customerKey(phone).slice(2)]);
  return rowCount ? 'Скидка от друга — только на первый заказ' : null;
}

/** customerId: id клиента, 0 — номер подтверждён, но клиент новый, null — номер не подтверждён. */
async function findPromo(db, code, { goods, full }, customerId, who, lock = false) {
  const { rows: [p] } = await db.query(`SELECT * FROM "PromoCode" WHERE "code" = $1${lock ? ' FOR UPDATE' : ''}`, [code]);
  if (!p) return { problem: 'Такого промокода нет' };
  if (p.ownerId) {
    const f = await loadFriend(db, await loadLoyalty(db));
    if (!f.on) return { problem: '«Приведи друга» сейчас не работает' };
    const problem = await friendProblem(db, p.ownerId, customerId, who);
    if (problem) return { problem };
    p.value = f.percent; p.minCents = f.minCents;
  }
  if (goods < full) return { problem: 'Промокод не складывается со скидкой счастливого часа' };
  // Отменённые заказы использованием не считаются
  const { rows: [u] } = await db.query(
    `SELECT count(*)::int AS used, (count(*) FILTER (WHERE "customerId" = $2))::int AS mine FROM "Order"
     WHERE "promoId" = $1 AND ${LIVE}`, [p.id, customerId || 0]);
  const problem = promoProblem(p, { cents: goods, day: minskDay(), used: u.used, mine: customerId === null ? null : u.mine });
  return { problem, once: p.once, id: p.id, off: problem ? 0 : promoOff(p, goods) };
}

/** Шеф мог объединить две карточки: старый номер ведёт в общую. Нет таблицы — CRM старой версии. */
async function findCustomer(db, key) {
  const own = await db.query('SELECT id FROM "Customer" WHERE "key" = $1', [key]);
  if (own.rows.length) return own;
  try { return await db.query('SELECT "keepId" AS id FROM "CustomerMerge" WHERE "key" = $1 AND "undoneAt" IS NULL', [key]); }
  catch (e) { if (e.code === '42P01') return own; throw e; }
}

/** Что доступно клиенту. Ничего не записывает. phone — только подтверждённый Telegram номер. */
async function previewPerks(db, { phone, telegramId, promo, goods, full }) {
  const code = promoCode(promo);
  const [loyalty, codes, customer] = await Promise.all([
    loadLoyalty(db),
    db.query('SELECT 1 FROM "PromoCode" WHERE "stoppedAt" IS NULL LIMIT 1'),
    phone ? findCustomer(db, customerKey(phone)) : { rows: [] },
  ]);
  const friend = await loadFriend(db, loyalty);
  const id = phone ? customer.rows[0]?.id || 0 : null;
  const [balance, found] = await Promise.all([
    id && loyalty.on ? bonusBalance(db, id) : 0,
    code ? findPromo(db, code, { goods, full }, id, { phone, telegramId }) : null,
  ]);
  return {
    on: loyalty.on, percent: loyalty.percent, maxShare: loyalty.maxShare, codes: codes.rows.length > 0 || friend.on, friend,
    phone: phone || '', balance: Math.max(0, balance),
    promoCents: found?.off || 0, problem: found?.problem || '', once: !!found?.once,
  };
}

/** Так же клиента заводит CRM (linkCustomer): она потом найдёт его по тому же ключу. Строка блокируется до конца транзакции.
 * confirmed — номер подтверждён этим Telegram. Иначе Telegram ставим только новой карточке, в готовую не вписываем. */
const upsertCustomer = async (db, { phone, name, telegramId, confirmed }) => (await db.query(
  `INSERT INTO "Customer" ("key", "name", "phone", "telegramId") VALUES ($1, $2, $3, $4)
   ON CONFLICT ("key") DO UPDATE SET
     "name"       = CASE WHEN "Customer"."name" = '' THEN EXCLUDED."name" ELSE "Customer"."name" END,
     "telegramId" = CASE WHEN $5 AND EXCLUDED."telegramId" <> '' THEN EXCLUDED."telegramId" ELSE "Customer"."telegramId" END
   RETURNING id`, [customerKey(phone), name || '', phone, telegramId === '0' ? '' : telegramId, !!confirmed])).rows[0];

/** Экран «Приведи друга»: условия, личный код (заводится при первом открытии) и кто уже пришёл — без имён. */
async function friendInfo(db, { phone, name, telegramId }) {
  const f = await loadFriend(db, await loadLoyalty(db));
  if (!f.on || !phone) return { ...f, phone: phone || '' };
  const { id } = await upsertCustomer(db, { phone, name, telegramId, confirmed: true });
  const own = async () => (await db.query('SELECT id, "code" FROM "PromoCode" WHERE "ownerId" = $1', [id])).rows[0];
  let p = await own();
  for (let i = 0; !p && i < 20; i++) {
    await db.query(`INSERT INTO "PromoCode" ("code", "kind", "value", "once", "ownerId", "createdBy") VALUES ($1, 'percent', $2, true, $3, 'telegram') ON CONFLICT DO NOTHING`,
      [`MAMA${randomInt(10000, 100000)}`, f.percent, id]);
    p = await own();
  }
  if (!p) throw new Error('не удалось подобрать код');
  const { rows } = await db.query(
    `SELECT o."createdAt" AS at, coalesce((SELECT sum("delta") FROM "BonusMove" WHERE "orderId" = o.id AND "kind" = 'friend' AND "customerId" = $2), 0)::int AS bonus
     FROM "Order" o WHERE o."promoId" = $1 AND ${LIVE} ORDER BY o.id DESC LIMIT 100`, [p.id, id]);
  // Итог — по всем друзьям, а не по сотне в списке
  const { rows: [sum] } = await db.query(`SELECT coalesce(sum("delta"), 0)::int AS earned FROM "BonusMove" WHERE "customerId" = $1 AND "kind" = 'friend'`, [id]);
  return { ...f, phone, code: p.code, friends: rows, earned: sum.earned };
}

/**
 * Внутри транзакции заказа: считает скидку заново и занимает код и бонусы.
 * Порядок блокировок как в CRM: клиент, код. expected — скидка, которую видел клиент.
 */
async function takePerks(db, { phone, orderPhone, name, telegramId, promo, bonusCents, expected, goods, full }) {
  const code = promoCode(promo), known = samePhone(phone, orderPhone);
  if (code && bonusCents) throw new PerkError('С промокодом бонусы не списываются. Выберите что-то одно');
  if (bonusCents && !known) throw new PerkError('Бонусы можно списать только с подтверждённого номера');
  const c = await upsertCustomer(db, { phone: orderPhone, name, telegramId, confirmed: known });
  let promoId = null, promoCents = 0;
  if (code) {
    const found = await findPromo(db, code, { goods, full }, known ? c.id : null, { phone: orderPhone, telegramId }, true);
    if (found.problem) throw new PerkError(found.problem);
    promoId = found.id; promoCents = found.off;
  }
  if (bonusCents) {
    const can = maxBonus(goods, await bonusBalance(db, c.id), await loadLoyalty(db));
    if (bonusCents > can) throw new PerkError(`Бонусами можно оплатить только ${(can / 100).toFixed(2)} р.`);
  }
  if (promoCents + bonusCents !== expected) throw new PerkError('Скидка изменилась. Проверьте сумму и повторите');
  return { customerId: c.id, promoId, promoCents, bonusCents };
}

const spendBonus = (db, customerId, orderId, cents) => db.query(
  `INSERT INTO "BonusMove" ("customerId", "orderId", "kind", "delta", "role") VALUES ($1, $2, 'spend', $3, 'telegram')`, [customerId, orderId, -cents]);

module.exports = { PerkError, parseLoyalty, promoCode, promoProblem, promoOff, maxBonus, previewPerks, friendInfo, takePerks, spendBonus };
