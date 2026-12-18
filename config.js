require('dotenv').config();

const config = {
  PAIRING_NUMBER: (process.env.PAIRING_NUMBER || '').replace(/\D/g, ''),
  OWNER_NUMBER: (process.env.OWNER_NUMBER || '').replace(/\D/g, ''),
  GUARD_CODE: process.env.GUARD_CODE || 'GUARD1',

  TELEGRAM_BOT_TOKEN: process.env.TELEGRAM_BOT_TOKEN || '',
  TELEGRAM_OWNER_ID: process.env.TELEGRAM_OWNER_ID
    ? parseInt(process.env.TELEGRAM_OWNER_ID, 10)
    : 0,

  AUTH_DIR: process.env.AUTH_DIR || './auth_info_baileys',
  DATA_DIR: process.env.DATA_DIR || './data',

  // Anti-nuke (remoções em massa)
  ANTI_NUKE_THRESHOLD: 3,
  ANTI_NUKE_WINDOW_MS: 60_000,

  // Anti-abuso administrativo (rebaixamentos em massa por não-dono)
  ADMIN_ABUSE_THRESHOLD: 3,
  ADMIN_ABUSE_WINDOW_MS: 60_000,
  OWNER_PROTECTION: true,

  // Anti-spam
  SPAM_WINDOW_MS: 10_000,
  SPAM_MAX_MESSAGES: 5,
  SPAM_REPEAT_LIMIT: 3,

  ALLOWED_DOMAINS: [
    'wa.me', 'chat.whatsapp.com', 'whatsapp.com', 'youtube.com', 'youtu.be',
    'instagram.com', 'twitter.com', 'x.com', 'github.com', 'google.com',
    'drive.google.com', 'docs.google.com', 'facebook.com', 'tiktok.com',
  ],
  BLOCKED_DOMAINS: [
    'bit.ly', 'tinyurl.com', 'encurtador.com', 'encurtador.com.br',
    'cutt.ly', 'shorturl.at', 'rb.gy', 'is.gd', 'v.gd', 't.co',
  ],
  BLOCKED_INVITE_PATTERNS: [
    /chat\.whatsapp\.com\/[A-Za-z0-9]{10,}/i,
    /whatsapp\.com\/channel\/[A-Za-z0-9]+/i,
  ],
};

if (!config.PAIRING_NUMBER || !config.OWNER_NUMBER) {
  throw new Error('PAIRING_NUMBER e OWNER_NUMBER são obrigatórios.');
}

module.exports = config;
