'use strict';
require('dotenv').config();

/**
 * Bot Арх #2: централизованная конфигурация и валидация схемы окружения.
 *
 * Все переменные окружения читаются и нормализуются в одном месте, а на старте
 * `validateConfig()` проверяет наличие обязательных значений и аварийно
 * завершает процесс с понятным сообщением вместо неявных сбоев в рантайме.
 */

const config = {
  // Telegram
  BOT_TOKEN:        (process.env.TELEGRAM_BOT_TOKEN || process.env.BOT_TOKEN || '').trim(),
  DELIVERY_CHAT_ID: (process.env.TELEGRAM_DELIVERY_CHAT_ID || process.env.DELIVERY_CHAT_ID || '').trim(),
  WEBHOOK_SECRET:   (process.env.WEBHOOK_SECRET || '').trim(),

  // HTTP
  PORT:             parseInt(process.env.PORT, 10) || 3000,
  ALLOWED_ORIGINS:  (process.env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean),

  // Хранилище
  DATABASE_URL:     (process.env.DATABASE_URL || '').trim(),
  // На Railway PostgreSQL использует самоподписанный сертификат внутри платформы.
  // По умолчанию rejectUnauthorized: false — нужно для Railway.
  // Для собственного PostgreSQL с доверенным CA установи DATABASE_SSL=verify
  DATABASE_SSL:     (process.env.DATABASE_SSL || 'no-verify').trim(),

  // Безопасность внутренних API
  ADMIN_SECRET:     (process.env.ADMIN_SECRET || '').trim(),

  // Публичный адрес CRM-дашборда: QR в чеке ведёт на <CRM>/o/<номер заказа>
  CRM_PUBLIC_URL:   (process.env.CRM_PUBLIC_URL || '').trim().replace(/\/+$/, ''),

  // Webhook (deploy-specific)
  WEBHOOK_BASE_URL: (process.env.RAILWAY_PUBLIC_DOMAIN
    ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`
    : (process.env.WEBHOOK_BASE_URL || '')).trim(),
};

// Схема: имя → { required, desc }
const SCHEMA = {
  BOT_TOKEN:        { required: true,  desc: 'Токен Telegram-бота (TELEGRAM_BOT_TOKEN или BOT_TOKEN)' },
  DATABASE_URL:     { required: false, desc: 'Строка подключения PostgreSQL (без неё состояние хранится только в памяти и теряется при рестарте)' },
  CRM_PUBLIC_URL:   { required: false, desc: 'Адрес CRM-дашборда (https://…). Без него QR в чеке содержит только текст с номером заказа' },
  ADMIN_SECRET:     { required: false, desc: 'Секрет X-Admin-Secret: подробный /health для мониторинга в CRM (там он BOT_ADMIN_SECRET — значения должны совпадать). Случайная строка 32+ символов.' },
};

function validateConfig() {
  const errors = [];
  const warnings = [];

  for (const [key, rule] of Object.entries(SCHEMA)) {
    const val = config[key];
    const empty = val == null || val === '' || (Array.isArray(val) && val.length === 0);
    if (!empty) continue;
    (rule.required ? errors : warnings).push(`  • ${key} — ${rule.desc}`);
  }

  if (warnings.length) {
    console.warn('[config] Необязательные переменные не заданы:\n' + warnings.join('\n'));
  }
  if (errors.length) {
    console.error('[config] Отсутствуют обязательные переменные окружения:\n' + errors.join('\n'));
    throw new Error('Некорректная конфигурация — заполните обязательные переменные окружения (см. .env.example)');
  }
  console.log('[config] Конфигурация проверена ✓');
}

module.exports = { config, validateConfig };
