'use strict';
// Экран «Написать нам» в Mini App. Таблицу "ClientMessage" создаёт CRM (server/messageRoutes.ts), отвечают из неё же.

const MAX_TEXT = 2000;
const LIMIT = { count: 20, minutes: 10 };

/** Ошибка, текст которой можно показать клиенту. */
class ChatError extends Error {}

const unread = async (db, telegramId) =>
  (await db.query('SELECT count(*)::int AS n FROM "ClientMessage" WHERE "telegramId" = $1 AND NOT "fromClient" AND NOT "seen"', [telegramId])).rows[0].n;

/** Переписка клиента. Открыл экран — ответы пекарни считаются прочитанными. */
async function readChat(db, telegramId) {
  const { rows } = await db.query(
    `SELECT "id", "fromClient" AS me, "text", "orderNumber" AS "order", (extract(epoch FROM "createdAt" AT TIME ZONE 'UTC') * 1000)::float8 AS at
     FROM "ClientMessage" WHERE "telegramId" = $1 ORDER BY "id" DESC LIMIT 100`, [telegramId]);
  if (rows.length) await db.query('UPDATE "ClientMessage" SET "seen" = true WHERE "telegramId" = $1 AND NOT "fromClient" AND NOT "seen" AND "id" <= $2', [telegramId, rows[0].id]);
  return rows.reverse();
}

async function sendChat(db, user, body) {
  const telegramId = String(user.id), text = typeof body.text === 'string' ? body.text.trim() : '';
  if (!text) throw new ChatError('Напишите сообщение');
  if (text.length > MAX_TEXT) throw new ChatError(`Сообщение длиннее ${MAX_TEXT} знаков`);
  const name = [user.first_name, user.last_name].filter(Boolean).join(' ').slice(0, 200);
  // Спросить можно только о своём заказе
  let order = typeof body.order === 'string' ? body.order.slice(0, 32) : '';
  if (order && !(await db.query('SELECT 1 FROM "Order" WHERE "orderNumber" = $1 AND "telegramId" = $2 LIMIT 1', [order, telegramId])).rowCount) order = '';
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(740218, hashtext($1))', [telegramId]);
    const { rows: [r] } = await client.query(
      `SELECT count(*)::int AS n, coalesce(bool_or("text" = $2 AND "createdAt" > (now() AT TIME ZONE 'UTC') - interval '30 seconds'), false) AS again
       FROM "ClientMessage" WHERE "telegramId" = $1 AND "fromClient" AND "createdAt" > (now() AT TIME ZONE 'UTC') - make_interval(mins => $3)`, [telegramId, text, LIMIT.minutes]);
    // Связь оборвалась, и клиент нажал ещё раз: второй раз не записываем
    if (!r.again) {
      if (r.n >= LIMIT.count) throw new ChatError('Слишком много сообщений подряд. Подождите несколько минут или позвоните нам');
      await client.query(
        `INSERT INTO "ClientMessage" ("createdAt", "telegramId", "clientName", "fromClient", "text", "orderNumber") VALUES (now() AT TIME ZONE 'UTC', $1, $2, true, $3, $4)`,
        [telegramId, name, text, order]);
    }
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally { client.release(); }
}

module.exports = { ChatError, unread, readChat, sendChat };
