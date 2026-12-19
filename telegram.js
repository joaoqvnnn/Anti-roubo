const TelegramBot = require('node-telegram-bot-api');
const pino = require('pino');

const logger = pino({ level: 'info' });
let bot = null;
let ownerId = 0;

function setup(token, owner, handlers) {
  if (!token || !owner) {
    logger.warn('⚠️ Telegram não configurado. Defina TELEGRAM_BOT_TOKEN e TELEGRAM_OWNER_ID.');
    return null;
  }
  ownerId = owner;
  bot = new TelegramBot(token, { polling: true });

  bot.on('polling_error', err => logger.error(`Erro no polling do Telegram: ${err.message}`));

  bot.onText(/\/start/, msg => {
    if (!isOwner(msg)) return sendAuthDenied(msg.chat.id);
    send(msg.chat.id,
      '🤖 *Bot ANTI-ROUBO*\n\n' +
      '• /pair 573001234567 — parear número da Colômbia\n' +
      '• /status — estado da conexão\n' +
      '• /help — instruções'
    );
  });

  bot.onText(/\/help/, msg => {
    if (!isOwner(msg)) return sendAuthDenied(msg.chat.id);
    send(msg.chat.id,
      '📖 *Ajuda*\n\n' +
      '1. Envie `/pair <número com DDI+DDD>`.\n' +
      '2. Digite o código no WhatsApp do número escolhido em Dispositivos vinculados.\n' +
      '3. Promova o bot a administrador no grupo.\n' +
      '4. Envie `/guard GUARD1` no grupo para vincular.\n' +
      '5. Comandos admin: /admin, /rebaixar, /tirar (respondendo, marcando @ ou com número).'
    );
  });

  bot.onText(/\/pair(?:\s+(\S+))?/, async (msg, match) => {
    if (!isOwner(msg)) return sendAuthDenied(msg.chat.id);
    await handlers.onPair(msg.chat.id, match[1]);
  });

  bot.onText(/\/status/, async msg => {
    if (!isOwner(msg)) return sendAuthDenied(msg.chat.id);
    send(msg.chat.id, await handlers.onStatus());
  });

  logger.info('✅ Telegram Bot configurado (polling ativo)');
  return bot;
}

function isOwner(msg) { return msg.from && msg.from.id === ownerId; }

function send(chatId, text, options = {}) {
  if (!bot) return Promise.resolve();
  return bot.sendMessage(chatId, text, { parse_mode: 'Markdown', ...options })
    .catch(err => logger.warn(`Falha ao enviar no Telegram: ${err.message}`));
}
function sendOwner(text, options = {}) {
  if (!bot || !ownerId) return Promise.resolve();
  return send(ownerId, text, options);
}
function sendAuthDenied(chatId) {
  return send(chatId, '⛔ Você não tem autorização para usar este bot.');
}

module.exports = { setup, sendOwner, send };
