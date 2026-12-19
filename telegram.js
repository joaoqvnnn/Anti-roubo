// telegram.js — Painel de controle e pareamento via Telegram
const TelegramBot = require('node-telegram-bot-api');
const pino = require('pino');
const fs = require('fs');
const path = require('path');

const config = require('./config');

const logger = pino({ level: 'info' });

const GROUP_LINK = 'https://chat.whatsapp.com/BkoXo4J8sL1Ka4j34hHKIg?s=cl&p=i&iam=2';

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
  return Boolean(fromId && Number(fromId) === Number(ownerId));
}

function getChatId(msgOrQuery) {
  return msgOrQuery?.chat?.id || msgOrQuery?.message?.chat?.id;
}

function send(chatId, text, options = {}) {
  if (!bot || !chatId) return Promise.resolve(null);
  return bot
    .sendMessage(chatId, text, { parse_mode: 'Markdown', ...options })
    .catch(err => logger.warn(`Telegram send falhou: ${err.message}`));
}

function sendOwner(text, options = {}) {
  if (!bot || !ownerId) return Promise.resolve(null);
  return send(ownerId, text, options);
}

function sendAuthDenied(chatId) {
  return send(chatId, '⛔ Você não tem autorização para usar este bot.');
}

function setSocket(sock) {
  sockRef = sock || null;
}

function setHandlers(handlers = {}) {
  handlersRef = handlers || {};
}

function stopPairingTimer() {
  if (pairingTimeout) {
    clearTimeout(pairingTimeout);
    pairingTimeout = null;
  }
  pairingInProgress = false;
}

// ===================== LEITURA DE ESTADO =====================
function readLocalState() {
  try {
    const dataDir = config.DATA_DIR || './data';
    const file = path.join(dataDir, 'bot_state.json');
    if (fs.existsSync(file)) {
      return JSON.parse(fs.readFileSync(file, 'utf-8'));
    }
  } catch {}
  return { groups: {}, incidents: [] };
}

function getGroupsStatus() {
  if (handlersRef.getGroupsStatus) {
    try {
      const res = handlersRef.getGroupsStatus();
      if (Array.isArray(res)) return res;
    } catch {}
  }

  const state = readLocalState();
  const out = [];
  for (const [jid, g] of Object.entries(state.groups || {})) {
    out.push({
      jid,
      name: g.name || jid,
      guarded: Boolean(g.guarded),
      emergency: Boolean(g.emergency),
      emergencyReason: g.emergencyReason || '',
      botIsAdmin: g.botIsAdmin,
      membersCount: g.membersCount || 0,
      incidentCount: state.incidents?.length || 0,
    });
  }
  return out;
}

function getIncidents(limit = 10) {
  if (handlersRef.getIncidents) {
    try {
      const res = handlersRef.getIncidents(limit);
      if (Array.isArray(res)) return res;
    } catch {}
  }
  const state = readLocalState();
  const list = state.incidents || [];
  return list.slice(-Math.max(1, limit)).reverse();
}

// ===================== TEXTO DE STATUS =====================
function buildStatusText() {
  const registered = Boolean(sockRef?.authState?.creds?.registered);
  const sockConnected = Boolean(sockRef?.ws?.readyState === 1 || registered);
  const groups = getGroupsStatus();
  const state = readLocalState();
  const incidents = state.incidents || [];
  const emergencyGroups = groups.filter(g => g.emergency);

  const lines = [
    '📊 *STATUS DO BOT ANTI-ROUBO*',
    '',
    `🔌 WhatsApp: ${registered ? '✅ Pareado' : '⚠️ Aguardando pareamento'}`,
  ];

  if (sockRef?.user?.id) lines.push(`👤 Conta: \`${sockRef.user.id}\``);
  lines.push(`👑 Dono: \`${config.OWNER_NUMBER || 'conta pareada'}\``);
  lines.push(`👥 Grupos vinculados: ${groups.filter(g => g.guarded).length}/${groups.length}`);
  lines.push(`📋 Incidentes: ${incidents.length}`);
  lines.push(`🚨 Emergência ativa: ${emergencyGroups.length ? emergencyGroups.map(g => g.name).join(', ') : 'Nenhuma'}`);

  const adminGroups = groups.filter(g => g.botIsAdmin === true).length;
  const notAdminGroups = groups.filter(g => g.botIsAdmin === false).length;
  lines.push(`🛡️ Bot admin: ${adminGroups} grupo(s) • 🔴 sem admin: ${notAdminGroups}`);

  return lines.join('\n');
}

// ===================== TECLADOS INLINE =====================
function buildMainKeyboard() {
  return {
    inline_keyboard: [
      [{ text: '🌐 Entrar no Grupo Oficial', url: GROUP_LINK }],
      [
        { text: '📊 Status', callback_data: 'tg:status' },
        { text: '📂 Grupos', callback_data: 'tg:groups' },
      ],
      [
        { text: '🔑 Parear', callback_data: 'tg:pair_prompt' },
        { text: '📥 Exportar dados', callback_data: 'tg:export' },
      ],
      [
        { text: '🚨 Incidentes', callback_data: 'tg:incidents' },
        { text: '📖 Ajuda', callback_data: 'tg:help' },
      ],
    ],
  };
}

function buildGroupsKeyboard(groups) {
  const rows = [];
  groups.slice(0, 8).forEach((g, idx) => {
    const adm = g.botIsAdmin === true ? '🛡️' : g.botIsAdmin === false ? '🔴' : '⚪';
    const em = g.emergency ? '🚨' : '🟢';
    rows.push([{
      text: `${em} ${adm} ${g.name.slice(0, 28)}`,
      callback_data: `tg:group:${idx}`,
    }]);
  });
  rows.push([
    { text: '🔄 Atualizar', callback_data: 'tg:groups' },
    { text: '🔙 Menu', callback_data: 'tg:menu' },
  ]);
  return { inline_keyboard: rows };
}

function buildGroupDetailKeyboard(idx) {
  return {
    inline_keyboard: [
      [
        { text: '🔙 Grupos', callback_data: 'tg:groups' },
        { text: '🏠 Menu', callback_data: 'tg:menu' },
      ],
    ],
  };
}

// ===================== PARECIAMENTO =====================
async function handlePairRequest(chatId, numberArg) {
  const raw = numberArg || config.PAIRING_NUMBER || '';
  const number = String(raw).replace(/\D/g, '');

  if (!number) {
    return send(
      chatId,
      '❌ Informe o número que deseja parear.\n\nExemplo:\n`/pair 573180771569`',
      { reply_markup: buildMainKeyboard() }
    );
  }

  if (!/^\d{10,15}$/.test(number)) {
    return send(
      chatId,
      '❌ Número inválido. Use apenas dígitos com DDI + DDD.\nExemplo: `/pair 573180771569`',
      { reply_markup: buildMainKeyboard() }
    );
  }

  if (!sockRef) {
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
      { reply_markup: buildMainKeyboard() }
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
          `Tente novamente mais tarde ou use:\n\`/pair <outro_número>\``,
        { reply_markup: buildMainKeyboard() }
      );
    } else {
      await send(chatId, `❌ Erro: \`${msg}\``, { reply_markup: buildMainKeyboard() });
    }
  }
}

// ===================== EXPORTAR =====================
async function handleExport(chatId) {
  try {
    let data;
    if (handlersRef.exportData) {
      data = await handlersRef.exportData();
    } else {
      data = readLocalState();
    }
    const json = JSON.stringify(data, null, 2);
    const buf = Buffer.from(json, 'utf-8');
    await bot.sendDocument(
      chatId,
      buf,
      { caption: `📥 Exportação dos dados do bot (${new Date().toLocaleString('pt-BR')})` },
      { filename: `anti_roubo_export_${Date.now()}.json`, contentType: 'application/json' }
    );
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
  bot.on('polling_error', err => logger.error(`Telegram polling: ${err.message}`));

  bot.onText(/^\/start(@\w+)?$/i, msg => {
    if (!isOwner(msg)) return sendAuthDenied(msg.chat.id);
    send(
      msg.chat.id,
      '🤖 *Bot ANTI-ROUBO*\n\n' +
        'Use os botões abaixo ou os comandos:\n' +
        '• `/pair 573180771569` — gerar código para qualquer número\n' +
        '• `/status` — estado da conexão\n' +
        '• `/grupos` — status de cada grupo\n' +
        '• `/incidentes` — últimos incidentes\n' +
        '• `/export` — exportar dados do bot\n' +
        '• `/help` — instruções completas',
      { reply_markup: buildMainKeyboard() }
    );
  });

  bot.onText(/^\/menu(@\w+)?$/i, msg => {
    if (!isOwner(msg)) return sendAuthDenied(msg.chat.id);
    send(msg.chat.id, '📋 *Painel do Bot ANTI-ROUBO*', {
      reply_markup: buildMainKeyboard(),
    });
  });

  bot.onText(/^\/help(@\w+)?$/i, msg => {
    if (!isOwner(msg)) return sendAuthDenied(msg.chat.id);
    send(
      msg.chat.id,
      '📖 *Ajuda do Bot ANTI-ROUBO*\n\n' +
        '*1. Pareamento*\n' +
        'Envie `/pair <número com DDI+DDD>`.\n' +
        'O código de 8 dígitos será enviado aqui.\n\n' +
        '*2. Rate limit*\n' +
        'Se o WhatsApp retornar `rate-overlimit`, aguarde ou use outro número.\n\n' +
        '*3. Grupos*\n' +
        'No grupo, o dono envia `/guard GUARD1` para vincular.\n' +
        'O bot precisa ser administrador do grupo para apagar mensagens, rebaixar e conter.\n\n' +
        '*4. Menus no grupo*\n' +
        '`/menumemb` para membros e `/menuadm` para administradores.',
      { reply_markup: buildMainKeyboard() }
    );
  });

  bot.onText(/^\/status(@\w+)?$/i, async msg => {
    if (!isOwner(msg)) return sendAuthDenied(msg.chat.id);
    if (handlersRef.onStatus) {
      try {
        const result = await handlersRef.onStatus();
        if (typeof result === 'string' && result.trim()) {
          return send(msg.chat.id, result, { reply_markup: buildMainKeyboard() });
        }
      } catch {}
    }
    send(msg.chat.id, buildStatusText(), { reply_markup: buildMainKeyboard() });
  });

  bot.onText(/^\/grupos(@\w+)?$/i, msg => {
    if (!isOwner(msg)) return sendAuthDenied(msg.chat.id);
    const groups = getGroupsStatus();
    if (!groups.length) {
      return send(msg.chat.id, '📂 Nenhum grupo vinculado ainda. Envie `/guard GUARD1` no grupo.', {
        reply_markup: buildMainKeyboard(),
      });
    }
    const lines = ['📂 *GRUPOS VINCULADOS*', ''];
    groups.forEach((g, i) => {
      lines.push(
        `*${i + 1}.* ${g.name}\n` +
          `   🔒 Proteção: ${g.guarded ? '🟢' : '⚪'} | 🛡️ Bot admin: ${g.botIsAdmin === true ? '🟢' : g.botIsAdmin === false ? '🔴' : '⚪'} | 🚨 Emergência: ${g.emergency ? '🔴' : '🟢'}\n` +
          `   👥 Membros: ${g.membersCount || 'n/d'}`
      );
    });
    send(msg.chat.id, lines.join('\n'), { reply_markup: buildGroupsKeyboard(groups) });
  });

  bot.onText(/^\/incidentes(@\w+)?$/i, msg => {
    if (!isOwner(msg)) return sendAuthDenied(msg.chat.id);
    const list = getIncidents(10);
    if (!list.length) return send(msg.chat.id, '📭 Nenhum incidente registrado.');
    const lines = ['🚨 *ÚLTIMOS INCIDENTES*', ''];
    list.forEach((inc, i) => {
      lines.push(`${i + 1}. \`${inc.type}\` • ${new Date(inc.ts || inc.timestamp).toLocaleString('pt-BR')}`);
      if (inc.sender) lines.push(`   👤 ${inc.sender}`);
      if (inc.reason) lines.push(`   📝 ${inc.reason}`);
    });
    send(msg.chat.id, lines.join('\n'), { reply_markup: buildMainKeyboard() });
  });

  bot.onText(/^\/pair(?:\s+(\S+))?$/i, async (msg, match) => {
    if (!isOwner(msg)) return sendAuthDenied(msg.chat.id);
    await handlePairRequest(msg.chat.id, match[1]);
  });

  bot.onText(/^\/export(@\w+)?$/i, async msg => {
    if (!isOwner(msg)) return sendAuthDenied(msg.chat.id);
    await handleExport(msg.chat.id);
  });

  // Callbacks dos botões inline
  bot.on('callback_query', async query => {
    try {
      if (!isOwner(query)) {
        await bot.answerCallbackQuery(query.id, { text: '⛔ Sem autorização.' });
        return;
      }

      const data = query.data || '';
      await bot.answerCallbackQuery(query.id).catch(() => {});
      const chatId = query.message?.chat?.id || query.from.id;

      if (data === 'tg:menu') {
        await send(chatId, '📋 *Painel do Bot ANTI-ROUBO*', { reply_markup: buildMainKeyboard() });
        return;
      }

      if (data === 'tg:status') {
        await send(chatId, buildStatusText(), { reply_markup: buildMainKeyboard() });
        return;
      }

      if (data === 'tg:groups') {
        const groups = getGroupsStatus();
        if (!groups.length) {
          await send(chatId, '📂 Nenhum grupo vinculado ainda.', { reply_markup: buildMainKeyboard() });
          return;
        }
        const lines = ['📂 *GRUPOS VINCULADOS*', ''];
        groups.forEach((g, i) => {
          lines.push(
            `*${i + 1}.* ${g.name}\n` +
              `   🔒 Proteção: ${g.guarded ? '🟢' : '⚪'} | 🛡️ Bot admin: ${g.botIsAdmin === true ? '🟢' : g.botIsAdmin === false ? '🔴' : '⚪'} | 🚨 Emergência: ${g.emergency ? '🔴' : '🟢'}\n` +
              `   👥 Membros: ${g.membersCount || 'n/d'}`
          );
        });
        await send(chatId, lines.join('\n'), { reply_markup: buildGroupsKeyboard(groups) });
        return;
      }

      if (data.startsWith('tg:group:')) {
        const idx = parseInt(data.split(':')[2], 10);
        const groups = getGroupsStatus();
        const g = groups[idx];
        if (!g) {
          await send(chatId, '❌ Grupo não encontrado.', { reply_markup: buildMainKeyboard() });
          return;
        }
        const text = [
          `📂 *DETALHES DO GRUPO*`,
          '',
          `🏷️ Nome: ${g.name}`,
          `🆔 JID: \`${g.jid}\``,
          `🔒 Proteção: ${g.guarded ? '🟢 Ativa' : '⚪ Inativa'}`,
          `🛡️ Bot é admin: ${g.botIsAdmin === true ? '🟢 Sim' : g.botIsAdmin === false ? '🔴 Não' : '⚪ Não verificado'}`,
          `🚨 Emergência: ${g.emergency ? '🔴 ' + (g.emergencyReason || 'Ativa') : '🟢 Inativa'}`,
          `👥 Membros: ${g.membersCount || 'n/d'}`,
          `📋 Incidentes: ${g.incidentCount || 0}`,
        ].join('\n');
        await send(chatId, text, { reply_markup: buildGroupDetailKeyboard(idx) });
        return;
      }

      if (data === 'tg:pair_prompt') {
        await send(
          chatId,
          '🔑 Para gerar o código, envie:\n`/pair 573180771569`\n\n' +
            (config.PAIRING_NUMBER ? 'Ou use o número padrão:\n`/pair`' : ''),
          { reply_markup: buildMainKeyboard() }
        );
        return;
      }

      if (data === 'tg:export') {
        await handleExport(chatId);
        return;
      }

      if (data === 'tg:incidents') {
        const list = getIncidents(10);
        if (!list.length) {
          await send(chatId, '📭 Nenhum incidente registrado.', { reply_markup: buildMainKeyboard() });
          return;
        }
        const lines = ['🚨 *ÚLTIMOS INCIDENTES*', ''];
        list.forEach((inc, i) => {
          lines.push(`${i + 1}. \`${inc.type}\` • ${new Date(inc.ts || inc.timestamp).toLocaleString('pt-BR')}`);
        });
        await send(chatId, lines.join('\n'), { reply_markup: buildMainKeyboard() });
        return;
      }

      if (data === 'tg:help') {
        await send(
          chatId,
          '📖 Use `/pair <número>`, `/status`, `/grupos`, `/incidentes`, `/export` ou `/help`.\n' +
            'No grupo, o dono usa `/guard GUARD1`.',
          { reply_markup: buildMainKeyboard() }
        );
        return;
      }
    } catch (e) {
      logger.warn(`Callback Telegram: ${e.message}`);
    }
  });

  logger.info('✅ Telegram Bot configurado (polling ativo)');
  return bot;
}

// ===================== NOTIFICAÇÕES =====================
function notifyOwner(text, options = {}) {
  return sendOwner(text, options);
}

function notifyIncident(type, details = {}) {
  const lines = [`🚨 *INCIDENTE:* ${escapeMd(type)}`];
  for (const [k, v] of Object.entries(details)) {
    if (v === undefined || v === null || v === '') continue;
    let val = v;
    if (Array.isArray(v)) val = v.slice(0, 10).join(', ');
    else if (typeof v === 'object') val = JSON.stringify(v);
    lines.push(`• ${escapeMd(k)}: \`${String(val).slice(0, 200)}\``);
  }
  return sendOwner(lines.join('\n'));
}

function stopPolling() {
  try { if (bot) bot.stopPolling(); } catch {}
}

function stopPairingTimerAndPolling() {
  stopPairingTimer();
  stopPolling();
}

module.exports = {
  setup,
  setSocket,
  setHandlers,
  send,
  sendOwner,
  sendAuthDenied,
  notifyOwner,
  notifyIncident,
  handlePairRequest,
  buildStatusText,
  buildMainKeyboard,
  getGroupsStatus,
  getIncidents,
  stopPolling,
  stopPairingTimer,
  stopPairingTimerAndPolling,
  getBot: () => bot,
  GROUP_LINK,
};
