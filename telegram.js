// telegram.js
const TelegramBot = require('node-telegram-bot-api');
const pino = require('pino');

const logger = pino({ level: 'info' });

let bot = null;
let ownerId = 0;

/**
 * Inicializa o bot do Telegram e registra os handlers.
 * Só aceita comandos do ID numérico configurado em TELEGRAM_OWNER_ID.
 */
function setup(token, owner, handlers) {
  if (!token || !owner) {
    logger.warn('⚠️ Telegram não configurado. Defina TELEGRAM_BOT_TOKEN e TELEGRAM_OWNER_ID.');
    return null;
  }

  ownerId = owner;
  bot = new TelegramBot(token, { polling: true });

  bot.on('polling_error', (err) => {
    logger.error(`Erro no polling do Telegram: ${err.message}`);
  });

  bot.onText(/\/start/, (msg) => {
    if (!isOwner(msg)) return sendAuthDenied(msg.chat.id);
    send(
      msg.chat.id,
      '🤖 *Bot ANTI-ROUBO*\n\n' +
        'Comandos:\n' +
        '• /pair — gerar código de pareamento do WhatsApp\n' +
        '• /pair 5544999564227 — parear um número específico\n' +
        '• /status — estado atual da conexão\n' +
        '• /help — instruções completas'
    );
  });

  bot.onText(/\/help/, (msg) => {
    if (!isOwner(msg)) return sendAuthDenied(msg.chat.id);
    send(
      msg.chat.id,
      '📖 *Ajuda*\n\n' +
        '*1. Pareamento*\n' +
        'Envie /pair para gerar um código de 8 dígitos.\n' +
        'No WhatsApp do número configurado:\n' +
        '  Configurações → Dispositivos vinculados → Vincular com número de telefone → digite o código.\n\n' +
        '*2. Rate limit*\n' +
        'O WhatsApp permite ~5 tentativas por hora. Se receber erro de rate limit, aguarde 15–40 minutos sem reiniciar o bot.\n\n' +
        '*3. Reset*\n' +
        'Se a sessão cair (loggedOut), apague manualmente a pasta de autenticação no servidor e use /pair novamente.'
    );
  });

  bot.onText(/\/pair(?:\s+(\S+))?/, async (msg, match) => {
    if (!isOwner(msg)) return sendAuthDenied(msg.chat.id);
    await handlers.onPair(msg.chat.id, match[1]);
  });

  bot.onText(/\/status/, async (msg) => {
    if (!isOwner(msg)) return sendAuthDenied(msg.chat.id);
    const status = await handlers.onStatus();
    send(msg.chat.id, status);
  });

  logger.info('✅ Telegram Bot configurado (polling ativo)');
  return bot;
}

function isOwner(msg) {
  return msg.from && msg.from.id === ownerId;
}

function send(chatId, text, options = {}) {
  if (!bot) return Promise.resolve();
  return bot
    .sendMessage(chatId, text, { parse_mode: 'Markdown', ...options })
    .catch((err) => logger.warn(`Falha ao enviar mensagem no Telegram: ${err.message}`));
}

function sendOwner(text, options = {}) {
  if (!bot || !ownerId) return Promise.resolve();
  return send(ownerId, text, options);
}

function sendAuthDenied(chatId) {
  return send(chatId, '⛔ Você não tem autorização para usar este bot.');
}

module.exports = { setup, sendOwner, send };
