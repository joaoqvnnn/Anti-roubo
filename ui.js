// ui.js — Cards, menções, botões interativos, listas, carrossel e fallback
const config = require('./config');
const { normalizeJid, digitsOnly, mentionInfo, formatMention, collectMentions } = require('./utils');

// ===================== MENSAGEM / EXTRAÇÃO =====================
function unwrapMessage(message) {
  let cur = message;
  for (let i = 0; i < 8 && cur; i++) {
    if (cur.ephemeralMessage?.message) { cur = cur.ephemeralMessage.message; continue; }
    if (cur.viewOnceMessage?.message) { cur = cur.viewOnceMessage.message; continue; }
    if (cur.viewOnceMessageV2?.message) { cur = cur.viewOnceMessageV2.message; continue; }
    if (cur.viewOnceMessageV2Extension?.message) { cur = cur.viewOnceMessageV2Extension.message; continue; }
    if (cur.documentWithCaptionMessage?.message) { cur = cur.documentWithCaptionMessage.message; continue; }
    break;
  }
  return cur;
}

function extractMessageText(msg) {
  const m = unwrapMessage(msg?.message);
  if (!m) return '';

  const parts = [];
  const push = (v) => { if (typeof v === 'string' && v.trim()) parts.push(v.trim()); };

  push(m.conversation);
  push(m.extendedTextMessage?.text);
  push(m.imageMessage?.caption);
  push(m.videoMessage?.caption);
  push(m.documentMessage?.caption);

  push(m.buttonsMessage?.contentText);
  push(m.buttonsMessage?.headerText);
  push(m.buttonsMessage?.footerText);

  push(m.listMessage?.title);
  push(m.listMessage?.description);
  push(m.listMessage?.footerText);
  push(m.listMessage?.buttonText);

  if (m.templateMessage?.hydratedTemplate) {
    const ht = m.templateMessage.hydratedTemplate;
    push(ht.hydratedContentText);
    push(ht.hydratedFooterText);
    push(ht.hydratedTitleText);
  }

  if (m.interactiveMessage) {
    const im = m.interactiveMessage;
    push(im.body?.text);
    push(im.footer?.text);
    push(im.header?.title);
    push(im.header?.subtitle);

    if (im.nativeFlowMessage?.buttons) {
      for (const b of im.nativeFlowMessage.buttons) {
        try {
          const p = JSON.parse(b.buttonParamsJson || '{}');
          push(p.display_text || p.text || p.title);
        } catch {}
      }
    }

    if (im.carouselMessage?.cards) {
      for (const card of im.carouselMessage.cards) {
        push(card.body?.text);
        push(card.footer?.text);
        push(card.header?.title);
      }
    }
  }

  push(m.templateButtonReplyMessage?.selectedDisplayText);
  push(m.listResponseMessage?.title);
  push(m.buttonsResponseMessage?.selectedDisplayText);

  return [...new Set(parts)].join('\n');
}

// Alias usado em versões anteriores
const extractText = extractMessageText;

function extractButtonResponse(msg) {
  const m = unwrapMessage(msg?.message);
  if (!m) return null;

  if (m.buttonsResponseMessage?.selectedButtonId) return m.buttonsResponseMessage.selectedButtonId;
  if (m.listResponseMessage?.singleSelectReply?.selectedRowId) return m.listResponseMessage.singleSelectReply.selectedRowId;
  if (m.templateButtonReplyMessage?.selectedId) return m.templateButtonReplyMessage.selectedId;

  const nf = m.interactiveResponseMessage?.nativeFlowResponseMessage;
  if (nf?.paramsJson) {
    try {
      const p = JSON.parse(nf.paramsJson);
      return p.id || p.selectedId || p.buttonId || p.selected_row_id || null;
    } catch {}
  }
  return null;
}

// ===================== CARD / PRETTY ALERT =====================
function card(title, lines = [], footer = '') {
  const body = Array.isArray(lines) ? lines.filter(Boolean).join('\n') : String(lines || '');
  return [
    `╭━━━〔 ${title || ''} 〕━━━╮`,
    body,
    footer
      ? `╰━━━━━━━━━━━━━━━━━━\n${footer}`
      : '╰━━━━━━━━━━━━━━━━━━'
  ].join('\n');
}

function prettyAlert(title, lines, footer = '') {
  return card(title, lines, footer);
}

// ===================== STATUS =====================
function buildStatusText(ctx) {
  const {
    guarded,
    emergency,
    emergencyReason,
    botAdmin,
    config: cfg = config,
    incidentCount = 0,
    guardedGroups = 0,
    boundGroup = null
  } = ctx || {};

  const on = guarded ? '🟢 Ativo' : '⚪ Inativo';

  return card('📊 STATUS', [
    `🔒 Proteção: ${on}`,
    `🚨 Emergência: ${emergency ? `🔴 ATIVO (${emergencyReason || 'motivo n/d'})` : '🟢 Inativa'}`,
    `🤖 Bot admin: ${botAdmin === true ? '🟢 Sim' : botAdmin === false ? '🔴 Não' : '⚪ Não verificado'}`,
    `👑 Proteção do dono: ${cfg.OWNER_PROTECTION ? '🟢 Ativa' : '⚪ Desativada'}`,
    '',
    `🛡️ Anti-Nuke: ${on}`,
    `⚖️ Anti-Golpe/Admin: ${on}`,
    `🚨 Ataque coordenado: ${on}`,
    `🔗 Anti-Link: ${on}`,
    `📡 Anti-Status: ${cfg.ANTI_STATUS_LINKS ? '🟢 Ativo' : '⚪ Inativo'}`,
    `💬 Anti-Spam: ${on}`,
    `🧱 Anti-Trava: ${cfg.ANTI_TRAVA ? '🟢 Ativo' : '⚪ Inativo'}`,
    '',
    `👥 Grupos protegidos: ${guardedGroups}`,
    `📌 Último grupo: ${boundGroup || 'nenhum'}`,
    `📋 Total de incidentes: ${incidentCount}`
  ], '🛡️ Anti-Roubo • Proteção inteligente');
}

// ===================== CARDS DE CONFIGURAÇÃO =====================
function buildConfigCards(ctx) {
  const {
    guarded,
    botAdmin,
    config: cfg = config,
    state
  } = ctx || {};

  const on = guarded ? '🟢 Ativo' : '⚪ Inativo';
  const emergency = state?.emergency
    ? `🔴 ${state.emergencyReason || 'ATIVO'}`
    : '🟢 Inativa';

  return [
    {
      title: '🛡️ Anti-Nuke',
      body: [
        `Status: ${on}`,
        `Admins removidos: ${cfg.ANTI_NUKE_ADMIN_THRESHOLD} em ${(cfg.ANTI_NUKE_WINDOW_MS || 60000) / 1000}s`,
        `Membros removidos: ${cfg.ANTI_NUKE_MEMBER_THRESHOLD} em ${(cfg.ANTI_NUKE_WINDOW_MS || 60000) / 1000}s`,
        'Ação: emergência + rebaixamento do infrator'
      ].join('\n'),
      footer: 'Proteção contra remoções em massa',
      buttons: [{ id: 'act:status', text: '📊 Status' }]
    },
    {
      title: '⚖️ Anti-Golpe / Abuso Admin',
      body: [
        `Status: ${on}`,
        `Rebaixamentos: ${cfg.ADMIN_ABUSE_THRESHOLD} em ${(cfg.ADMIN_ABUSE_WINDOW_MS || 60000) / 1000}s`,
        `Golpe imediato: ${cfg.ANTI_GOLPE_SINGLE_ADMIN ? '🟢 Ativo' : '⚪ Inativo'}`,
        'Ação: emergência + reversão de cargos'
      ].join('\n'),
      footer: 'Proteção administrativa',
      buttons: [{ id: 'act:status', text: '📊 Status' }]
    },
    {
      title: '🔗 Anti-Link Avançado',
      body: [
        `Status: ${on}`,
        `Dono isento: ${cfg.OWNER_EXEMPT_LINKS ? '🟢 Sim' : '⚪ Não'}`,
        `Pega admin: 🟢 Sim (após ${cfg.ADMIN_LINK_STRIKE_LIMIT || 3} links)`,
        `Strikes: ${cfg.LINK_STRIKE_LIMIT || 3} em ${(cfg.LINK_STRIKE_WINDOW_MS || 300000) / 60000} min`,
        `Permitidos: ${(cfg.ALLOWED_DOMAINS || []).length} • Bloqueados: ${(cfg.BLOCKED_DOMAINS || []).length}`,
        'Invisíveis/homoglifos: 🟢 Sim'
      ].join('\n'),
      footer: 'Links comuns, convites, encurtadores e disfarçados',
      buttons: [{ id: 'act:status', text: '📊 Status' }]
    },
    {
      title: '📡 Anti-Status',
      body: [
        `Status links: ${cfg.ANTI_STATUS_LINKS ? '🟢 Ativo' : '⚪ Inativo'}`,
        `Status invisível: ${cfg.ANTI_STATUS_INVISIBLE ? '🟢 Ativo' : '⚪ Inativo'}`,
        `Status no grupo: ${cfg.ANTI_STATUS_GROUP_POST ? '🟢 Ativo' : '⚪ Inativo'}`,
        'Obs: apagar status de terceiros não é permitido pela API'
      ].join('\n'),
      footer: 'Detecção e alerta no Telegram',
      buttons: [{ id: 'act:status', text: '📊 Status' }]
    },
    {
      title: '💬 Anti-Spam / Flood',
      body: [
        `Status: ${on}`,
        `Mensagens: ${cfg.SPAM_MAX_MESSAGES} em ${(cfg.SPAM_WINDOW_MS || 10000) / 1000}s`,
        `Repetidas: ${cfg.SPAM_REPEAT_LIMIT}`,
        `Strikes p/ remoção: ${cfg.SPAM_STRIKE_LIMIT} em ${(cfg.SPAM_STRIKE_WINDOW_MS || 300000) / 60000} min`
      ].join('\n'),
      footer: 'Flood e repetição',
      buttons: [{ id: 'act:status', text: '📊 Status' }]
    },
    {
      title: '📡 Emergência & Coordenado',
      body: [
        `Emergência: ${emergency}`,
        `Ataque coordenado: ${cfg.COORDINATED_ACTION_THRESHOLD} ações em ${(cfg.COORDINATED_WINDOW_MS || 30000) / 1000}s`,
        `Bot admin: ${botAdmin === true ? '🟢 Sim' : botAdmin === false ? '🔴 Não' : '⚪ Não verificado'}`
      ].join('\n'),
      footer: 'Monitoramento e contenção',
      buttons: [{ id: 'act:status', text: '📊 Status' }]
    }
  ];
}

function buildModuleCards(ctx) {
  const {
    guarded,
    emergency,
    emergencyReason,
    botAdmin,
    config: cfg = config,
    incidentCount = 0
  } = ctx || {};

  const on = guarded ? '🟢 Ativo' : '⚪ Inativo';

  return [
    {
      title: '🧩 Módulos de Proteção',
      body: [
        `🔒 Proteção: ${on}`,
        `🚨 Emergência: ${emergency ? `🔴 ${emergencyReason || 'ATIVO'}` : '🟢 Inativa'}`,
        `🤖 Bot admin: ${botAdmin === true ? '🟢 Sim' : botAdmin === false ? '🔴 Não' : '⚪ Não verificado'}`,
        `📋 Incidentes: ${incidentCount}`
      ].join('\n'),
      footer: 'Visão geral',
      buttons: [{ id: 'act:status', text: '📊 Status' }]
    },
    {
      title: '👑 Proteção do Proprietário',
      body: [
        'Se o dono for rebaixado/removido por não-dono:',
        '• Emergência imediata',
        '• Tentativa de restauração do cargo',
        '• Rebaixamento do infrator (se bot admin)',
        '• Alerta no grupo + Telegram'
      ].join('\n'),
      footer: 'Prioridade máxima',
      buttons: [{ id: 'act:status', text: '📊 Status' }]
    },
    {
      title: '🚨 Ataques Coordenados',
      body: [
        `Limite: ${cfg.COORDINATED_ACTION_THRESHOLD} ações em ${(cfg.COORDINATED_WINDOW_MS || 30000) / 1000}s`,
        'Detecta remoções/promoções/rebaixamentos em sequência',
        'Ativa emergência e alerta o proprietário'
      ].join('\n'),
      footer: 'Proteção contra tomada do grupo',
      buttons: [{ id: 'act:status', text: '📊 Status' }]
    }
  ];
}

// ===================== MENU ADMIN (TEXTO + CARDS) =====================
function buildAdminMenu() {
  return [
    '👸 *MENU ADMIN* 🫅',
    '',
    '╭━━━〔 🛡️ MODERAÇÃO 〕━━━╮',
    '• /abrir e /fechar — abre/fecha o grupo',
    '• /promover e /rebaixar @membro',
    '• /ban, /bam, /delete, /gotcha',
    '• /advertencia, /ver-adv, /limpar-adv',
    '• /mute e /unmute',
    '• /hidetag, /limpar, /revelar',
    '• /roleta-russa, /ban-inativos',
    '╰━━━━━━━━━━━━━━━━━━',
    '',
    '╭━━━〔 ⚙️ CONFIGURAÇÕES 〕━━━╮',
    '• /anti-link (1/0)',
    '• /anti-audio, /anti-video, /anti-image',
    '• /anti-sticker, /anti-document, /anti-div',
    '• /anti-trava, /anti-event, /anti-product',
    '• /anti-status-grupo (1/0)',
    '• /antidelete, /antiflood, /antifake',
    '• /auto-fig, /auto-responder',
    '╰━━━━━━━━━━━━━━━━━━',
    '',
    '╭━━━〔 👋 ENTRADA/SAÍDA 〕━━━╮',
    '• /welcome, /exit (1/0)',
    '• /legendabv, /legendaexit, /legendaban',
    '• /add-img-welcome, /add-img-exit',
    '• /apresentacao on|off|30m',
    '• /anti-inativos <tempo> ou off',
    '╰━━━━━━━━━━━━━━━━━━',
    '',
    '╭━━━〔 📅 AGENDAMENTO 〕━━━╮',
    '• /agendar-abertura HH:MM msg',
    '• /agendar-fechamento HH:MM msg',
    '• /agendar-mensagem HH:MM msg',
    '• /cancelar-abertura, /cancelar-fechamento',
    '• /cancelar-agendamento',
    '╰━━━━━━━━━━━━━━━━━━',
    '',
    '╭━━━〔 🚫 LISTAS E REGRAS 〕━━━╮',
    '• /listanegra add|remove|ver @membro',
    '• /banirbot e /desbanirbot @membro',
    '• /antifake (1/0), /permitirddi, /proibirddi',
    '• /proibirddd, /permitirddd, /somenteddd',
    '• /lista-proibidos',
    '• /editar-regras',
    '╰━━━━━━━━━━━━━━━━━━',
    '',
    '╭━━━〔 🤖 AUTOMAÇÃO 〕━━━╮',
    '• /add-auto-responder gatilho / resposta',
    '• /list-auto-responder, /delete-auto-responder',
    '• /criar-cmd nome / resposta, /rm-cmd nome',
    '• /atv-cmd nome',
    '• /set-prefix <novo>',
    '• /limitar-cmds <segundos>',
    '• /so-admin (1/0)',
    '• /contador (1/0), /reiniciar-contador',
    '• /sistemgold (1/0), /reset-golds',
    '• /historicoadms',
    '╰━━━━━━━━━━━━━━━━━━',
    '',
    '🍃═══════════════🍃',
    '✦═════════════════✦'
  ].join('\n');
}

function buildAdminMenuCards() {
  return [
    {
      title: '🛡️ Moderação',
      body: '• /abrir, /fechar\n• /promover, /rebaixar\n• /ban, /bam, /delete\n• /gotcha, /revelar\n• /advertencia, /ver-adv\n• /mute, /unmute\n• /hidetag, /roleta-russa',
      footer: 'Ações administrativas',
      buttons: [{ id: 'act:status', text: '📊 Status' }]
    },
    {
      title: '⚙️ Anti-mídia',
      body: '• /anti-link 1/0\n• /anti-audio 1/0\n• /anti-video 1/0\n• /anti-image 1/0\n• /anti-sticker 1/0\n• /anti-document 1/0\n• /anti-div 1/0\n• /anti-trava 1/0\n• /anti-event 1/0\n• /anti-product 1/0',
      footer: 'Filtros automáticos',
      buttons: [{ id: 'act:status', text: '📊 Status' }]
    },
    {
      title: '👋 Boas-vindas',
      body: '• /welcome 1/0\n• /exit 1/0\n• /legendabv texto\n• /legendaexit texto\n• /add-img-welcome\n• /add-img-exit\n• /apresentacao on 30m',
      footer: 'Entrada e saída',
      buttons: [{ id: 'act:status', text: '📊 Status' }]
    },
    {
      title: '📅 Agendamentos',
      body: '• /agendar-abertura HH:MM msg\n• /agendar-fechamento HH:MM msg\n• /agendar-mensagem HH:MM msg\n• /cancelar-abertura\n• /cancelar-fechamento\n• /cancelar-agendamento',
      footer: 'Horários automáticos',
      buttons: [{ id: 'act:status', text: '📊 Status' }]
    },
    {
      title: '🚫 Listas',
      body: '• /listanegra add|remove|ver\n• /banirbot @membro\n• /antifake 1/0\n• /permitirddi 55\n• /proibirddi 1\n• /proibirddd 11\n• /somenteddd 43',
      footer: 'Bloqueios e permissões',
      buttons: [{ id: 'act:status', text: '📊 Status' }]
    },
    {
      title: '🤖 Automação',
      body: '• /add-auto-responder gatilho / resposta\n• /criar-cmd nome / resposta\n• /set-prefix !\n• /limitar-cmds 3\n• /so-admin 1/0\n• /contador 1/0\n• /sistemgold 1/0\n• /historicoadms',
      footer: 'Respostas e extras',
      buttons: [{ id: 'act:status', text: '📊 Status' }]
    }
  ];
}

function fallbackFromCards(cards, header = '') {
  const parts = [];
  if (header) parts.push(header);
  for (const c of cards || []) {
    parts.push(card(c.title || '', String(c.body || '').split('\n'), c.footer || ''));
  }
  return parts.join('\n\n');
}

// ===================== ENVIO RICO (CARROSSEL → BOTÕES → LISTA → TEXTO) =====================
async function sendRich(sock, jid, opts = {}) {
  const {
    title = '',
    body = '',
    footer = '',
    buttons = [],
    cards = [],
    mentions = [],
    quoted = null,
    fallbackText = ''
  } = opts;

  const optsQuote = { mentions, ...(quoted ? { quoted } : {}) };
  const fullText = fallbackText || [title, body, footer].filter(Boolean).join('\n\n');

  // Modo texto simples (desligado via config)
  if (config.UI_INTERACTIVE === false) {
    await sock.sendMessage(jid, { text: fullText }, optsQuote);
    return { mode: 'text' };
  }

  // 1) Carrossel
  if (config.UI_CAROUSEL && Array.isArray(cards) && cards.length > 1) {
    try {
      const interactiveCards = cards.map(c => ({
        header: { title: c.title || '', subtitle: '', hasMediaAttachment: false },
        body: { text: c.body || '' },
        footer: { text: c.footer || '' },
        nativeFlowMessage: {
          buttons: (c.buttons || []).map(b => ({
            name: 'quick_reply',
            buttonParamsJson: JSON.stringify({ display_text: b.text, id: b.id })
          })),
          messageParamsJson: JSON.stringify({}),
          messageVersion: 1
        }
      }));

      await sock.sendMessage(jid, {
        interactiveMessage: {
          header: { title: title || '', subtitle: '', hasMediaAttachment: false },
          body: { text: body || '' },
          footer: { text: footer || '' },
          nativeFlowMessage: { buttons: [], messageParamsJson: JSON.stringify({}), messageVersion: 1 },
          carouselMessage: { cards: interactiveCards, messageVersion: 1 }
        }
      }, optsQuote);

      return { mode: 'carousel' };
    } catch {}
  }

  // 2) Botões legados
  if (buttons.length > 0) {
    try {
      await sock.sendMessage(jid, {
        text: fullText,
        footer: footer || '',
        buttons: buttons.map(b => ({
          buttonId: b.id,
          buttonText: { displayText: b.text },
          type: 1
        })),
        headerType: 1
      }, optsQuote);

      return { mode: 'buttons' };
    } catch {}
  }

  // 3) Lista
  if (buttons.length > 0) {
    try {
      await sock.sendMessage(jid, {
        text: body || fullText,
        title: title || '',
        footer: footer || '',
        buttonText: 'Abrir opções',
        sections: [
          {
            title: 'Ações',
            rows: buttons.map(b => ({
              title: b.text,
              rowId: b.id,
              description: ''
            }))
          }
        ]
      }, optsQuote);

      return { mode: 'list' };
    } catch {}
  }

  // 4) Fallback texto bonito
  const hint = buttons.length
    ? '\n\n🔘 *Opções:*\n' + buttons.map(b => `• ${b.text}`).join('\n')
    : '';

  await sock.sendMessage(jid, { text: fullText + hint }, optsQuote);
  return { mode: 'text' };
}

// ===================== ENQUETE VISÍVEL PARA TODOS =====================
async function sendPoll(sock, jid, { name, values = [], selectableCount = 1, quoted = null } = {}) {
  try {
    const sent = await sock.sendMessage(jid, {
      poll: {
        name: name || 'Vote:',
        values,
        selectableCount
      }
    }, quoted ? { quoted } : {});
    return sent;
  } catch {
    // Fallback como texto
    await sock.sendMessage(jid, {
      text: `📊 *Enquete:* ${name}\n\n${values.map((v, i) => `${i + 1}. ${v}`).join('\n')}\n\nResponda com o número da opção.`
    }, quoted ? { quoted } : {}).catch(() => {});
    return null;
  }
}

// ===================== EXPORTS =====================
module.exports = {
  // Mensagem
  unwrapMessage,
  extractMessageText,
  extractText,
  extractButtonResponse,

  // Menções (reexport para conveniência)
  mentionInfo,
  formatMention,
  collectMentions,

  // Cards
  card,
  prettyAlert,

  // Status / config / módulos
  buildStatusText,
  buildConfigCards,
  buildModuleCards,
  buildAdminMenu,
  buildAdminMenuCards,
  fallbackFromCards,

  // Envio rico
  sendRich,
  sendPoll
};
