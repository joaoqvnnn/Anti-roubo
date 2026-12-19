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

  OWNER_PROTECTION: true,
  OWNER_EXEMPT_LINKS: true,
  BOT_PERMISSION_CHECK_MS: 2 * 60 * 1000,

  ANTI_NUKE_ADMIN_THRESHOLD: 4,
  ANTI_NUKE_MEMBER_THRESHOLD: 5,
  ANTI_NUKE_WINDOW_MS: 60 * 1000,

  ADMIN_ABUSE_THRESHOLD: 3,
  ADMIN_ABUSE_WINDOW_MS: 60 * 1000,

  COORDINATED_ACTION_THRESHOLD: 3,
  COORDINATED_WINDOW_MS: 30 * 1000,

  // Anti-link
  LINK_STRIKE_LIMIT: 3,
  LINK_STRIKE_WINDOW_MS: 5 * 60 * 1000,
  ADMIN_LINK_STRIKE_LIMIT: 3,
  ANTI_STATUS_LINKS: true,

  // UI
  UI_INTERACTIVE: true,
  UI_CAROUSEL: true,

  ALLOWED_DOMAINS: [
    'wa.me', 'chat.whatsapp.com', 'whatsapp.com', 'youtube.com', 'youtu.be',
    'instagram.com', 'twitter.com', 'x.com', 'github.com', 'google.com',
    'drive.google.com', 'docs.google.com', 'facebook.com', 'tiktok.com'
  ],
  BLOCKED_DOMAINS: [
    'bit.ly', 'tinyurl.com', 'encurtador.com', 'encurtador.com.br',
    'cutt.ly', 'shorturl.at', 'rb.gy', 'is.gd', 'v.gd', 't.co',
    'linktr.ee', 'encurta.net', 'urlz.fr', 'ow.ly', 'buff.ly'
  ],
  BLOCKED_INVITE_PATTERNS: [
    /chat\.whatsapp\.com\/[A-Za-z0-9]{10,}/i,
    /whatsapp\.com\/channel\/[A-Za-z0-9]+/i
  ],

  SPAM_WINDOW_MS: 10 * 1000,
  SPAM_MAX_MESSAGES: 5,
  SPAM_REPEAT_LIMIT: 3,
  SPAM_STRIKE_LIMIT: 3,
  SPAM_STRIKE_WINDOW_MS: 5 * 60 * 1000,

  EMERGENCY_AUTO_CLEAR_MS: 15 * 60 * 1000
};

module.exports = config;
