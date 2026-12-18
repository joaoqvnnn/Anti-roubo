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

  // 1. Proprietário
  OWNER_PROTECTION: true,

  // 2. Verificação periódica do bot
  BOT_PERMISSION_CHECK_MS: 2 * 60 * 1000, // 2 minutos

  // 3. Anti-Nuke
  ANTI_NUKE_ADMIN_THRESHOLD: 4,          // 4 admins removidos
  ANTI_NUKE_MEMBER_THRESHOLD: 5,         // 5 membros comuns removidos
  ANTI_NUKE_WINDOW_MS: 60 * 1000,        // em 60s

  // 4. Abuso administrativo
  ADMIN_ABUSE_THRESHOLD: 3,              // 3 rebaixamentos
  ADMIN_ABUSE_WINDOW_MS: 60 * 1000,

  // 5/8. Ataque coordenado
  COORDINATED_ACTION_THRESHOLD: 3,       // ações admin em sequência
  COORDINATED_WINDOW_MS: 30 * 1000,

  // 6. Anti-link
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

  // 7. Anti-spam
  SPAM_WINDOW_MS: 10 * 1000,
  SPAM_MAX_MESSAGES: 5,
  SPAM_REPEAT_LIMIT: 3,
  SPAM_STRIKE_LIMIT: 3,                  // após 3 strikes -> remoção (se bot admin)
  SPAM_STRIKE_WINDOW_MS: 5 * 60 * 1000,

  // 9. Emergência
  EMERGENCY_AUTO_CLEAR_MS: 15 * 60 * 1000, // monitoramento intenso por 15 min
};

module.exports = config;
