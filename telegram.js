// telegram.js — Painel de pareamento e notificações via Telegram
const TelegramBot = require('node-telegram-bot-api');
const pino = require('pino');
const store = require('./store');
const config = require('./config');

const logger = pino({ level: 'info' });

let bot = null;
let ownerId = 0;
let sockRef = null;
let handlersRef = {};
let pairingInProgress = false;
let pairingTimeout = null;

// ===================== HELPERS =====================
function escapeMd(text) {
  return String(text || '').replace(/([_*\[\]()~`>#+\-=|{}.!])/g, '\\$1');
}

function isOwner(msgOrQuery) {
  const fromId = msgOrQuery?.from?.id || msgOrQuery?.message?.from?.id;
  return Boolean(fromId && fromId === ownerId);
}

function getChatId(msgOrQuery) {
  return msgOrQuery?.chat?.id || msgOrQuery?.message?.chat?.id;
}

function send(chatId, text, options = {}) {
  if (!bot || !chatId) return Promise.resolve(null);
  return bot
    .sendMessage(chatId, text, {
      parse_mode: 'Markdown',
      ...options,
    })
    .catch(err => logger.warn(`Telegram send falhou: ${err.message}`));
}

function sendOwner(text, options = {}) {
  if (!bot || !ownerId) return Promise.resolve(null);
  return send(ownerId, text, options);
}

function sendAuthDenied(chatId) {
  return send(chatId, '⛔ Você não tem autorização para usar este bot.');
}

function stopPairingTimer() {
  if (pairingTimeout) {
    clearTimeout(pairingTimeout);
    pairingTimeout = null;
  }
  pairingInProgress = false;
}

function setSocket(sock) {
  sockRef = sock || null;
}

function setHandlers(handlers = {}) {
  handlersRef = handlers || {};
}

// ===================== MENU INLINE =====================
function buildMainKeyboard() {
  return {
    inline_keyboard: [
      [
        { text: '📊 Status', callback_data: 'tg:status' },
        { text: '🔑 Parear', callback_data: 'tg:pair_prompt' },
      ],
      [
        { text: '📖 Ajuda', callback_data: 'tg:help' },
        { text: '📁 Exportar dados', callback_data: 'tg:export' },
      ],
    ],
  };
}

// ===================== STATUS TEXT =====================
async function buildStatusText() {
  const lines = ['📊 *STATUS DO BOT ANTI-ROUBO*', ''];

  const registered = Boolean(sockRef?.authState?.creds?.registered);
  if (!sockRef) {
    lines.push('🔌 WhatsApp: ❌ Socket não inicializado');
  } else if (registered) {
    lines.push('🔌 WhatsApp: ✅ Pareado');
    if (sockRef.user?.id) lines.push(`👤 Conta: \`${sockRef.user.id}\``);
  } else {
    lines.push('🔌 WhatsApp: ⚠️ Aguardando pareamento');
  }

  lines.push(`👑 Dono configurado: \`${config.OWNER_NUMBER || 'conta pareada'}\``);
  lines.push(`👥 Grupos protegidos: ${store.getGuardedGroups().length}`);
  lines.push(`📋 Incidentes: ${store.getIncidentCount()}`);

  const emergencyGroups = store.getGuardedGroups().filter(g => store.isEmergency(g));
  lines.push(`🚨 Emergência ativa: ${emergencyGroups.length ? emergencyGroups.join(', ') : 'Nenhuma'}`);

  return lines.join('\n');
}

// ===================== PARECIAMENTO =====================
async function handlePairRequest(chatId, numberArg) {
  if (!bot) return;

  const raw = numberArg || config.PAIRING_NUMBER || '';
  const number = String(raw).replace(/\D/g, '');

  if (!number) {
    return send(
      chatId,
      '❌ Informe o número que deseja parear.\n\nExemplo:\n`/pair 573166086923`'
    );
  }

  if (!/^\d{10,15}$/.test(number)) {
    return send(
      chatId,
      '❌ Número inválido. Use apenas dígitos com DDI + DDD.\nExemplo: `/pair 573166086923`'
    );
  }

  if (!sockRef) {
    if (handlersRef.onPair) {
      try {
        const result = await handlersRef.onPair(chatId, number);
        if (result) return;
      } catch {}
    }
    return send(chatId, '❌ Bot ainda inicializando. Aguarde alguns segundos e tente novamente.');
  }

  if (sockRef.authState?.creds?.registered) {
    return send(chatId, '✅ O bot já está pareado e conectado ao WhatsApp.');
  }

  if (pairingInProgress) {
    return send(chatId, '⏳ Já existe um pareamento em andamento. Aguarde o código.');
  }

  pairingInProgress = true;
  await send(chatId, `📲 Solicitando código de pareamento para *${number}*...`);

  try {
    const code = await sockRef.requestPairingCode(number);

    if (!code) {
      pairingInProgress = false;
      return send(chatId, '❌ O WhatsApp retornou um código vazio. Tente novamente.');
    }

    logger.info(`🔑 Código de pareamento para ${number}: ${code}`);

    await send(
      chatId,
      `🔑 *Código de pareamento:*\n\`${code}\`\n\n` +
        `📱 *Como usar:*\n` +
        `1. Abra o WhatsApp no número *${number}*\n` +
        `2. Configurações → Dispositivos vinculados\n` +
        `3. Vincular com número de telefone\n` +
        `4. Digite o código acima\n\n` +
        `⏳ O código expira em ~5 minutos.`,
      {
        reply_markup: {
          inline_keyboard: [
            [{ text: '📊 Ver status', callback_data: 'tg:status' }],
          ],
        },
      }
    );

    if (pairingTimeout) clearTimeout(pairingTimeout);
    pairingTimeout = setTimeout(() => {
      if (pairingInProgress) {
        pairingInProgress = false;
        sendOwner('⏳ O tempo para usar o código expirou. Use /pair <número> para gerar outro.');
      }
    }, 5 * 60 * 1000);
  } catch (error) {
    pairingInProgress = false;
    const msg = error.message || String(error);
    logger.error(`Erro no pareamento para ${number}: ${msg}`);

    if (msg.includes('rate-overlimit') || msg.includes('429')) {
      await send(
        chatId,
        `⚠️ O WhatsApp retornou *rate-overlimit* para o número *${number}*.\n\n` +
          `Isso é um bloqueio temporário do próprio WhatsApp para esse número.\n` +
          `Você pode tentar novamente mais tarde ou usar:\n` +
          `\`/pair <outro_número>\``
      );
    } else if (msg.includes('not-authorized') || msg.includes('bad-request')) {
      await send(
        chatId,
        `❌ Número rejeitado pelo WhatsApp: \`${msg}\`\n\nVerifique o número e tente novamente.`
      );
    } else {
      await send(chatId, `❌ Erro: \`${msg}\``);
    }
  }
}

// ===================== EXPORTAR DADOS =====================
async function handleExport(chatId) {
  try {
    const data = store.exportAllData();
    const json = JSON.stringify(data, null, 2);
    const buf = Buffer.from(json, 'utf-8');
    await bot.sendDocument(chatId, buf, {
      caption: `📁 Exportação de dados (${new Date().toLocaleString('pt-BR')})`,
    }, {
      filename: `anti_roubo_export_${Date.now()}.json`,
      contentType: 'application/json',
    });
  } catch (e) {
    await send(chatId, `❌ Falha ao exportar: \`${e.message}\``);
  }
}

// ===================== SETUP =====================
function setup(token, owner, handlers = {}) {
  const finalToken = token || config.TELEGRAM_BOT_TOKEN;
  const finalOwner = owner || config.TELEGRAM_OWNER_ID;

  if (!finalToken || !finalOwner) {
    logger.warn('⚠️ Telegram não configurado. Defina TELEGRAM_BOT_TOKEN e TELEGRAM_OWNER_ID.');
    return null;
  }

  ownerId = Number(finalOwner);
  handlersRef = handlers || {};

  if (bot) {
    try { bot.stopPolling(); } catch {}
  }

  bot = new TelegramBot(finalToken, { polling: true });

  bot.on('polling_error', err => {
    logger.error(`Erro no polling do Telegram: ${err.message}`);
  });

  // /start
  bot.onText(/^\/start(@\w+)?$/i, msg => {
    if (!isOwner(msg)) return sendAuthDenied(msg.chat.id);
    send(
      msg.chat.id,
      '🤖 *Bot ANTI-ROUBO*\n\n' +
        'Comandos:\n' +
        '• `/pair 573166086923` — gerar código para qualquer número\n' +
        '• `/pair` — usar o número padrão configurado\n' +
        '• `/status` — estado da conexão\n' +
        '• `/export` — exportar dados do bot\n' +
        '• `/help` — instruções completas',
      { reply_markup: buildMainKeyboard() }
    );
  });

  // /menu
  bot.onText(/^\/menu(@\w+)?$/i, msg => {
    if (!isOwner(msg)) return sendAuthDenied(msg.chat.id);
    send(msg.chat.id, '📋 *Painel do Bot ANTI-ROUBO*', {
      reply_markup: buildMainKeyboard(),
    });
  });

  // /help
  bot.onText(/^\/help(@\w+)?$/i, msg => {
    if (!isOwner(msg)) return sendAuthDenied(msg.chat.id);
    send(
      msg.chat.id,
      '📖 *Ajuda do Bot ANTI-ROUBO*\n\n' +
        '*1. Pareamento*\n' +
        'Envie `/pair <número com DDI+DDD>`.\n' +
        'Exemplo: `/pair 573166086923`\n' +
        'O código de 8 dígitos será enviado aqui.\n\n' +
        'No WhatsApp do número escolhido:\n' +
        'Configurações → Dispositivos vinculados → Vincular com número de telefone → digite o código.\n\n' +
        '*2. Rate limit*\n' +
        'Se o WhatsApp retornar `rate-overlimit`, aquele número ficou temporariamente bloqueado pelo próprio WhatsApp. Tente novamente depois ou use `/pair <outro_número>`.\n\n' +
        '*3. Sessão encerrada*\n' +
        'Se a sessão cair (`loggedOut`), apague a pasta de autenticação no servidor e use `/pair` novamente.\n\n' +
        '*4. Grupos*\n' +
        'No grupo, o dono envia `/guard GUARD1` para vincular.\n' +
        'Comandos de administração: `/menuadm` e `/menumemb`.',
      { reply_markup: buildMainKeyboard() }
    );
  });

  // /status
  bot.onText(/^\/status(@\w+)?$/i, async msg => {
    if (!isOwner(msg)) return sendAuthDenied(msg.chat.id);
    if (handlersRef.onStatus) {
      try {
        const result = await handlersRef.onStatus(msg.chat.id);
        if (typeof result === 'string' && result.trim()) {
          return send(msg.chat.id, result, { reply_markup: buildMainKeyboard() });
        }
      } catch {}
    }
    const text = await buildStatusText();
    send(msg.chat.id, text, { reply_markup: buildMainKeyboard() });
  });

  // /pair
  bot.onText(/^\/pair(?:\s+(\S+))?$/i, async (msg, match) => {
    if (!isOwner(msg)) return sendAuthDenied(msg.chat.id);
    await handlePairRequest(msg.chat.id, match[1]);
  });

  // /export
  bot.onText(/^\/export(@\w+)?$/i, async msg => {
    if (!isOwner(msg)) return sendAuthDenied(msg.chat.id);
    await handleExport(msg.chat.id);
  });

  // Callbacks dos botões
  bot.on('callback_query', async query => {
    try {
      if (!isOwner(query)) {
        await bot.answerCallbackQuery(query.id, { text: '⛔ Sem autorização.' });
        return;
      }

      const data = query.data || '';
      await bot.answerCallbackQuery(query.id).catch(() => {});
      const chatId = query.message?.chat?.id || query.from.id;

      if (data === 'tg:status') {
        const text = await buildStatusText();
        await send(chatId, text, { reply_markup: buildMainKeyboard() });
        return;
      }

      if (data === 'tg:pair_prompt') {
        const defaultNum = config.PAIRING_NUMBER || '';
        await send(
          chatId,
          '🔑 Para gerar o código, envie:\n' +
            '`/pair 573166086923`\n\n' +
            (defaultNum ? `Ou use o número padrão:\n\`/pair\`` : ''),
          { reply_markup: buildMainKeyboard() }
        );
        return;
      }

      if (data === 'tg:help') {
        await send(
          chatId,
          '📖 Use `/pair <número>`, `/status`, `/export` ou `/help`.\n' +
            'No grupo, o dono usa `/guard GUARD1`.',
          { reply_markup: buildMainKeyboard() }
        );
        return;
      }

      if (data === 'tg:export') {
        await handleExport(chatId);
        return;
      }
    } catch (e) {
      logger.warn(`Callback Telegram: ${e.message}`);
    }
  });

  logger.info('✅ Telegram Bot configurado (polling ativo)');
  return bot;
}

// ===================== NOTIFICAÇÕES DE INCIDENTE =====================
function notifyIncident(type, details = {}) {
  if (!bot || !ownerId) return;
  const lines = [`🚨 *INCIDENTE:* ${escapeMd(type)}`];
  for (const [k, v] of Object.entries(details)) {
    if (v === undefined || v === null || v === '') continue;
    let val = v;
    if (Array.isArray(v)) val = v.slice(0, 10).join(', ');
    else if (typeof v === 'object') val = JSON.stringify(v);
    lines.push(`• ${escapeMd(k)}: \`${String(val).slice(0, 200)}\``);
  }
  sendOwner(lines.join('\n'));
}

function stopPolling() {
  try { if (bot) bot.stopPolling(); } catch {}
}

module.exports = {
  setup,
  setSocket,
  setHandlers,
  send,
  sendOwner,
  sendAuthDenied,
  notifyIncident,
  stopPolling,
  stopPairingTimer,
  buildMainKeyboard,
  buildStatusText,
  handlePairRequest,
  getBot: () => bot,
};
