require('dotenv').config();

const config = {
  // Números (apenas dígitos, com DDI, sem +, (), - ou espaços)
  PAIRING_NUMBER: (process.env.PAIRING_NUMBER || '').replace(/\D/g, ''),
  OWNER_NUMBER: (process.env.OWNER_NUMBER || '').replace(/\D/g, ''),
  GUARD_CODE: process.env.GUARD_CODE || 'GUARD1',

  // Caminhos de persistência (disco persistente no Render)
  AUTH_DIR: process.env.AUTH_DIR || './auth_info_baileys',
  DATA_DIR: process.env.DATA_DIR || './data',

  // Limites de proteção (ajustáveis)
  ANTI_NUKE_THRESHOLD: 3,        // remoções em 60s para emergência
  ANTI_NUKE_WINDOW_MS: 60_000,
  SPAM_WINDOW_MS: 10_000,        // janela de análise de spam
  SPAM_MAX_MESSAGES: 5,          // máximo de mensagens na janela
  SPAM_REPEAT_LIMIT: 3,          // mensagens idênticas consecutivas

  // Listas de links
  ALLOWED_DOMAINS: [
    'wa.me', 'chat.whatsapp.com', 'whatsapp.com', 'youtube.com', 'youtu.be',
    'instagram.com', 'twitter.com', 'x.com', 'github.com', 'google.com',
    'drive.google.com', 'docs.google.com', 'facebook.com', 'tiktok.com'
  ],
  BLOCKED_DOMAINS: [
    'bit.ly', 'tinyurl.com', 'encurtador.com', 'encurtador.com.br',
    'cutt.ly', 'shorturl.at', 'rb.gy', 'is.gd', 'v.gd', 't.co'
  ],
  BLOCKED_INVITE_PATTERNS: [
    /chat\.whatsapp\.com\/[A-Za-z0-9]{10,}/i,
    /whatsapp\.com\/channel\/[A-Za-z0-9]+/i
  ],
};

// Validação: PAIRING_NUMBER e OWNER_NUMBER podem ser iguais (intencional).
if (!config.PAIRING_NUMBER || !config.OWNER_NUMBER) {
  throw new Error('PAIRING_NUMBER e OWNER_NUMBER são obrigatórios.');
}

module.exports = config;
