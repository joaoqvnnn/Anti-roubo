require('dotenv').config();

const cleanDigits = (v) => String(v || '').replace(/\D/g, '');

const config = {
  // ===== Identidade / Conexão =====
  BOT_NAME: process.env.BOT_NAME || 'Anti-Roubo Bot',
  VERSION: '9.8.0',
  DEFAULT_PREFIX: '/',

  PAIRING_NUMBER: cleanDigits(process.env.PAIRING_NUMBER),
  OWNER_NUMBER: cleanDigits(process.env.OWNER_NUMBER),
  GUARD_CODE: process.env.GUARD_CODE || 'GUARD1',

  // ===== Telegram =====
  TELEGRAM_BOT_TOKEN: process.env.TELEGRAM_BOT_TOKEN || '',
  TELEGRAM_OWNER_ID: process.env.TELEGRAM_OWNER_ID
    ? parseInt(process.env.TELEGRAM_OWNER_ID, 10)
    : 0,

  // ===== Persistência / Servidor =====
  AUTH_DIR: process.env.AUTH_DIR || './auth_info_baileys',
  DATA_DIR: process.env.DATA_DIR || './data',
  PORT: process.env.PORT || 3000,

  // ===== Proteção do proprietário =====
  OWNER_PROTECTION: true,
  OWNER_EXEMPT_LINKS: true,
  BOT_PERMISSION_CHECK_MS: 2 * 60 * 1000,

  // ===== Anti-Nuke (remoções em massa) =====
  ANTI_NUKE_ADMIN_THRESHOLD: 3,          // 3 admins removidos
  ANTI_NUKE_MEMBER_THRESHOLD: 5,         // 5 membros comuns removidos
  ANTI_NUKE_WINDOW_MS: 60 * 1000,        // em 60 segundos

  // ===== Anti-Golpe / Abuso administrativo =====
  ADMIN_ABUSE_THRESHOLD: 3,              // 3 rebaixamentos em 60s
  ADMIN_ABUSE_WINDOW_MS: 60 * 1000,
  ANTI_GOLPE_SINGLE_ADMIN: true,         // reage mesmo a 1 admin rebaixado sem ser dono

  // ===== Ataque coordenado =====
  COORDINATED_ACTION_THRESHOLD: 3,       // 3 ações administrativas em 30s
  COORDINATED_WINDOW_MS: 30 * 1000,

  // ===== Anti-Link =====
  LINK_STRIKE_LIMIT: 3,                  // 3 links suspeitos -> punição membro
  ADMIN_LINK_STRIKE_LIMIT: 3,            // 3 links suspeitos -> rebaixa admin
  LINK_STRIKE_WINDOW_MS: 5 * 60 * 1000,  // em 5 minutos
  LINK_FLOOD_WINDOW_MS: 10 * 1000,       // janela curta p/ flood de links
  LINK_FLOOD_THRESHOLD: 2,               // 2 links em 10s já gera strike

  // ===== Anti-Status =====
  ANTI_STATUS_LINKS: true,
  ANTI_STATUS_INVISIBLE: true,
  ANTI_STATUS_GROUP_POST: true,          // status postado dentro do grupo

  // ===== Anti-Spam / Flood =====
  SPAM_WINDOW_MS: 10 * 1000,
  SPAM_MAX_MESSAGES: 5,
  SPAM_REPEAT_LIMIT: 3,
  SPAM_STRIKE_LIMIT: 3,
  SPAM_STRIKE_WINDOW_MS: 5 * 60 * 1000,

  // ===== Anti-Trava =====
  ANTI_TRAVA: true,
  ANTI_TRAVA_MAX_PAYLOAD: 60000,
  ANTI_TRAVA_MAX_TEXT_LEN: 15000,

  // ===== Listas de links =====
  ALLOWED_DOMAINS: [
    'wa.me', 'chat.whatsapp.com', 'whatsapp.com', 'youtube.com', 'youtu.be',
    'instagram.com', 'twitter.com', 'x.com', 'github.com', 'google.com',
    'drive.google.com', 'docs.google.com', 'facebook.com', 'tiktok.com'
  ],
  BLOCKED_DOMAINS: [
    'bit.ly', 'tinyurl.com', 'encurtador.com', 'encurtador.com.br', 'cutt.ly',
    'shorturl.at', 'rb.gy', 'is.gd', 'v.gd', 't.co', 'linktr.ee', 'encurta.net',
    'urlz.fr', 'ow.ly', 'buff.ly'
  ],
  BLOCKED_INVITE_PATTERNS: [
    /chat\.whatsapp\.com\/[A-Za-z0-9]{10,}/i,
    /whatsapp\.com\/channel\/[A-Za-z0-9]+/i
  ],

  // ===== Interface =====
  UI_INTERACTIVE: true,
  UI_CAROUSEL: true,

  // ===== Emergência =====
  EMERGENCY_AUTO_CLEAR_MS: 15 * 60 * 1000,

  // ===== Antifake / DDI-DDD (menu admin) =====
  ANTIFAKE_ALLOWED_DDI: ['55', '57']
};

// Preenche display do dono caso configurado
config.OWNER_DISPLAY = config.OWNER_NUMBER ? `+${config.OWNER_NUMBER}` : 'Dono';

module.exports = config;
