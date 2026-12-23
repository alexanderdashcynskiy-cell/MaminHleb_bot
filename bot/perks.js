'use strict';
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
const promoCode = (v) => (typeof v === 'string' ? v.replace(/\s+/g, '').toUpperCase().slice(0, 30) : '');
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
const bonusBalance = async (db, customerId) =>
  Number((await db.query('SELECT coalesce(sum("delta"), 0) AS s FROM "BonusMove" WHERE "customerId" = $1', [customerId])).rows[0].s);

/** customerId: id клиента, 0 — номер подтверждён, но клиент новый, null — номер не подтверждён. */
async function findPromo(db, code, { goods, full }, customerId, lock = false) {
  const { rows: [p] } = await db.query(`SELECT * FROM "PromoCode" WHERE "code" = $1${lock ? ' FOR UPDATE' : ''}`, [code]);
  if (!p) return { problem: 'Такого промокода нет' };
  if (goods < full) return { problem: 'Промокод не складывается со скидкой счастливого часа' };
  // Отменённые заказы использованием не считаются
  const { rows: [u] } = await db.query(
    `SELECT count(*)::int AS used, (count(*) FILTER (WHERE "customerId" = $2))::int AS mine FROM "Order"
     WHERE "promoId" = $1 AND replace(lower(trim("status")), 'ё', 'е') NOT IN ('отменен', 'отклонен')`, [p.id, customerId || 0]);
  const problem = promoProblem(p, { cents: goods, day: minskDay(), used: u.used, mine: customerId === null ? null : u.mine });
  return { problem, once: p.once, id: p.id, off: problem ? 0 : promoOff(p, goods) };
}

/** Что доступно клиенту. Ничего не записывает. phone — только подтверждённый Telegram номер. */
async function previewPerks(db, { phone, promo, goods, full }) {
  const code = promoCode(promo);
  const [loyalty, codes, customer] = await Promise.all([
    loadLoyalty(db),
    db.query('SELECT 1 FROM "PromoCode" WHERE "stoppedAt" IS NULL LIMIT 1'),
    phone ? db.query('SELECT id FROM "Customer" WHERE "key" = $1', [customerKey(phone)]) : { rows: [] },
  ]);
  const id = phone ? customer.rows[0]?.id || 0 : null;
  const [balance, found] = await Promise.all([
    id && loyalty.on ? bonusBalance(db, id) : 0,
    code ? findPromo(db, code, { goods, full }, id) : null,
  ]);
  return {
    on: loyalty.on, percent: loyalty.percent, maxShare: loyalty.maxShare, codes: codes.rows.length > 0,
    phone: phone || '', balance: Math.max(0, balance),
    promoCents: found?.off || 0, problem: found?.problem || '', once: !!found?.once,
  };
}

/**
 * Внутри транзакции заказа: считает скидку заново и занимает код и бонусы.
 * Порядок блокировок как в CRM: клиент, код. expected — скидка, которую видел клиент.
 */
async function takePerks(db, { phone, orderPhone, name, telegramId, promo, bonusCents, expected, goods, full }) {
  const code = promoCode(promo), known = samePhone(phone, orderPhone);
  if (bonusCents && !known) throw new PerkError('Бонусы можно списать только с подтверждённого номера');
  // Так же клиента заводит CRM (linkCustomer): она потом найдёт его по тому же ключу
  const { rows: [c] } = await db.query(
    `INSERT INTO "Customer" ("key", "name", "phone", "telegramId") VALUES ($1, $2, $3, $4)
     ON CONFLICT ("key") DO UPDATE SET
       "name"       = CASE WHEN "Customer"."name" = '' THEN EXCLUDED."name" ELSE "Customer"."name" END,
       "telegramId" = CASE WHEN "Customer"."telegramId" = '' THEN EXCLUDED."telegramId" ELSE "Customer"."telegramId" END
     RETURNING id`, [customerKey(orderPhone), name, orderPhone, telegramId === '0' ? '' : telegramId]);
  let promoId = null, promoCents = 0;
  if (code) {
    const found = await findPromo(db, code, { goods, full }, known ? c.id : null, true);
    if (found.problem) throw new PerkError(found.problem);
    promoId = found.id; promoCents = found.off;
  }
  if (bonusCents) {
    const can = maxBonus(goods - promoCents, await bonusBalance(db, c.id), await loadLoyalty(db));
    if (bonusCents > can) throw new PerkError(`Бонусами можно оплатить только ${(can / 100).toFixed(2)} р.`);
  }
  if (promoCents + bonusCents !== expected) throw new PerkError('Скидка изменилась. Проверьте сумму и повторите');
  return { customerId: c.id, promoId, promoCents, bonusCents };
}

const spendBonus = (db, customerId, orderId, cents) => db.query(
  `INSERT INTO "BonusMove" ("customerId", "orderId", "kind", "delta", "role") VALUES ($1, $2, 'spend', $3, 'telegram')`, [customerId, orderId, -cents]);

module.exports = { PerkError, parseLoyalty, promoCode, promoProblem, promoOff, maxBonus, previewPerks, takePerks, spendBonus };
