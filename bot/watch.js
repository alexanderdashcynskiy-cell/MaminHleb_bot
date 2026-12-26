'use strict';
// Сигнал владельцу, если перестала отвечать CRM. За ботом и базой следит сама CRM (server/watch.ts), правила одинаковые.
// Кому писать и какой адрес проверять, CRM записывает в bot_state при запуске.
const FAILS = 3; // одна-две неудачи — это перезапуск или выкладка
const isNight = (now) => { const h = new Date(now + 3 * 3600_000).getUTCHours(); return h >= 22 || h < 7; };
const DOWN = '<b>CRM не отвечает</b>\nПриложение для клиентов работает и принимает заказы, но в CRM их сейчас не видно. Они появятся, когда CRM заработает.\n\nЕсли через 10 минут не придёт сообщение, что всё заработало, перезапустите CRM в Railway.';
const UP = 'CRM снова работает. Проверьте в ней новые заказы.';

const alive = (url) => fetch(url, { signal: AbortSignal.timeout(10_000) })
  .then(async r => r.status === 429 || (r.ok && (await r.json())?.status === 'ok')).catch(() => false);

function startWatch(pool, tg) {
  if (!pool) return;
  let to = null, fails = 0, told = '', marked = false, busy = false;
  const look = async () => {
    if (busy) return;
    busy = true;
    try {
      // Базы нет — работаем по тому, что запомнили
      const row = await pool.query("SELECT value FROM bot_state WHERE key = 'watch'").then(r => r.rows[0], () => null);
      if (row) { try { to = JSON.parse(row.value); } catch { /* останется прежнее */ } }
      if (!to || !to.chat || !/^https?:\/\//.test(to.url)) return;
      const ok = await alive(`${to.url}/api/health`), night = isNight(Date.now());
      fails = ok ? 0 : fails + 1;
      const word = ok ? (told ? 'up' : '') : fails >= FAILS && (!told || (told === 'quiet' && !night)) ? 'down' : '';
      if (word) {
        const r = await tg('sendMessage', { chat_id: to.chat, text: word === 'up' ? UP : DOWN, parse_mode: 'HTML', disable_notification: night });
        if (r && r.ok) told = word === 'up' ? '' : night ? 'quiet' : 'loud'; // не дошло — скажем при следующей проверке
      }
      if (ok && !marked) {
        await pool.query("INSERT INTO bot_state (key, value, updated_at) VALUES ('watch_ok', '1', NOW()) ON CONFLICT (key) DO UPDATE SET updated_at = NOW()");
        marked = true;
      }
    } catch (e) { console.error('[watch]', e.message); } finally { busy = false; }
  };
  look();
  setInterval(look, Number(process.env.WATCH_MS) || 60_000);
}
module.exports = { startWatch };
