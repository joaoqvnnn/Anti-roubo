const config = require('./config');
const { normalizeJid, digitsOnly } = require('./utils');

function unwrapMessage(message) {
  let cur = message;
  for (let i = 0; i < 6 && cur; i++) {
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
  push(m.buttonsMessage?.footerText);
  push(m.buttonsMessage?.headerText);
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

  if (m.templateButtonReplyMessage?.selectedDisplayText) push(m.templateButtonReplyMessage.selectedDisplayText);
  if (m.listResponseMessage?.title) push(m.listResponseMessage.title);
  if (m.buttonsResponseMessage?.selectedDisplayText) push(m.buttonsResponseMessage.selectedDisplayText);

  return [...new Set(parts)].join('\n');
}

function extractButtonResponse(msg) {
  const m = unwrapMessage(msg?.message);
  if (!m) return null;
  if (m.buttonsResponseMessage?.selectedButtonId) return m.buttonsResponseMessage.selectedButtonId;
  if (m.listResponseMessage?.singleSelectReply?.selectedRowId) return m.listResponseMessage.singleSelectReply.selectedRowId;
  if (m.templateButtonReplyMessage?.selectedId) return m.templateButtonReplyMessage.selectedId;

  const nf = m.interactiveResponseMessage?.nativeFlowResponseMessage;
  if (nf?.paramsJson) {
    try {
      const parsed = JSON.parse(nf.paramsJson);
      return parsed.id || parsed.selectedId || parsed.buttonId || parsed.selected_row_id || null;
    } catch {}
  }
  return null;
}

function mentionInfo(p) {
  if (!p) return null;
  if (typeof p === 'string') {
    const jid = normalizeJid(p);
    const user = jid.split('@')[0];
    return { text: `@${user}`, jid, digits: user, name: null };
  }
  const candidates = [];
  if (p.phoneNumber) candidates.push(normalizeJid(p.phoneNumber));
  if (p.id) candidates.push(normalizeJid(p.id));
  if (p.lid) candidates.push(normalizeJid(p.lid));
  const mentionJid = candidates.find(j => j.endsWith('@s.whatsapp.net')) || candidates[0];
  if (!mentionJid) return null;
  const digits = mentionJid.split('@')[0];
  return {
    text: `@${digits}`,
    jid: mentionJid,
    digits,
    name: p.notify || p.name || null
  };
}

function formatMention(p) {
  const info = mentionInfo(p);
  if (!info) return { text: 'participante', mentions: [] };
  const label = info.name ? `${info.text} (${info.name})` : info.text;
  return { text: label, mentions: [info.jid] };
}

function collectMentions(list) {
  const arr = [];
  for (const item of list || []) {
    const info = mentionInfo(item);
    if (info?.jid && !arr.includes(info.jid)) arr.push(info.jid);
  }
  return arr;
}

function card(title, lines = [], footer = '') {
  const body = Array.isArray(lines) ? lines.filter(Boolean).join('\n') : String(lines || '');
  return [
    `╭━━━〔 ${title} 〕━━━╮`,
    body,
    footer ? `╰━━━━━━━━━━━━━━━━━━\n${footer}` : '╰━━━━━━━━━━━━━━━━━━'
  ].join('\n');
}

function prettyAlert(title, lines, footer = '') {
  return card(title, lines, footer);
}

function buildStatusText(ctx) {
  const { guarded, emergency, emergencyReason, botAdmin, config: cfg, incidentCount, guardedGroups, boundGroup } = ctx;
  const on = guarded ? '🟢 Ativo' : '⚪ Inativo';
  return card('📊 STATUS', [
    `🔒 Proteção: ${on}`,
    `🚨 Emergência: ${emergency ? `🔴 ATIVO (${emergencyReason || 'motivo n/d'})` : '🟢 Inativa'}`,
    `🤖 Bot admin: ${botAdmin === true ? '🟢 Sim' : botAdmin === false ? '🔴 Não' : '⚪ Não verificado'}`,
    `👑 Proteção do dono: ${cfg.OWNER_PROTECTION ? '🟢 Ativa' : '⚪ Desativada'}`,
    '',
    `🛡️ Anti-Nuke: ${on}`,
    `⚖️ Anti-Abuso Admin: ${on}`,
    `🚨 Ataque coordenado: ${on}`,
    `🔗 Anti-Link: ${on}`,
    `💬 Anti-Spam: ${on}`,
    `📡 Anti-Status Link: ${cfg.ANTI_STATUS_LINKS ? '🟢 Ativo' : '⚪ Inativo'}`,
    '',
    `👥 Grupos protegidos: ${guardedGroups}`,
    `📌 Último grupo: ${boundGroup || 'nenhum'}`,
    `📋 Incidentes: ${incidentCount}`
  ], '🛡️ Anti-Roubo • Proteção inteligente');
}

function buildConfigCards(ctx) {
  const { guarded, botAdmin, config: cfg, state } = ctx;
  const on = guarded ? '🟢 Ativo' : '⚪ Inativo';
  const emergency = state?.emergency ? `🔴 ${state.emergencyReason || 'ATIVO'}` : '🟢 Inativa';

  return [
    {
      title: '🛡️ Anti-Nuke',
      body: [
        `Status: ${on}`,
        `Admins removidos: ${cfg.ANTI_NUKE_ADMIN_THRESHOLD} em ${cfg.ANTI_NUKE_WINDOW_MS / 1000}s`,
        `Membros removidos: ${cfg.ANTI_NUKE_MEMBER_THRESHOLD} em ${cfg.ANTI_NUKE_WINDOW_MS / 1000}s`,
        'Ação: emergência + rebaixamento do infrator'
      ].join('\n'),
      footer: 'Proteção contra remoções em massa',
      buttons: [{ id: 'act:status', text: '📊 Status' }]
    },
    {
      title: '⚖️ Anti-Abuso Admin',
      body: [
        `Status: ${on}`,
        `Rebaixamentos: ${cfg.ADMIN_ABUSE_THRESHOLD} em ${cfg.ADMIN_ABUSE_WINDOW_MS / 1000}s`,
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
        `Pega admin: 🟢 Sim (após ${cfg.ADMIN_LINK_STRIKE_LIMIT} links suspeitos rebaixa)`,
        `Strikes: ${cfg.LINK_STRIKE_LIMIT} em ${cfg.LINK_STRIKE_WINDOW_MS / 60000} min`,
        `Permitidos: ${cfg.ALLOWED_DOMAINS.length} • Bloqueados: ${cfg.BLOCKED_DOMAINS.length}`,
        'Invisíveis/homoglifos: 🟢 Sim'
      ].join('\n'),
      footer: 'Links comuns, convites, encurtadores e disfarçados',
      buttons: [{ id: 'act:status', text: '📊 Status' }]
    },
    {
      title: '💬 Anti-Spam',
      body: [
        `Status: ${on}`,
        `Mensagens: ${cfg.SPAM_MAX_MESSAGES} em ${cfg.SPAM_WINDOW_MS / 1000}s`,
        `Repetidas: ${cfg.SPAM_REPEAT_LIMIT}`,
        `Strikes para remoção: ${cfg.SPAM_STRIKE_LIMIT} em ${cfg.SPAM_STRIKE_WINDOW_MS / 60000} min`
      ].join('\n'),
      footer: 'Flood e repetição',
      buttons: [{ id: 'act:status', text: '📊 Status' }]
    },
    {
      title: '📡 Anti-Status & Emergência',
      body: [
        `Anti-Status Link: ${cfg.ANTI_STATUS_LINKS ? '🟢 Ativo' : '⚪ Inativo'}`,
        `Emergência: ${emergency}`,
        `Ataque coordenado: ${cfg.COORDINATED_ACTION_THRESHOLD} ações em ${cfg.COORDINATED_WINDOW_MS / 1000}s`,
        `Bot admin: ${botAdmin === true ? '🟢 Sim' : botAdmin === false ? '🔴 Não' : '⚪ Não verificado'}`
      ].join('\n'),
      footer: 'Monitoramento e contenção',
      buttons: [{ id: 'act:status', text: '📊 Status' }]
    }
  ];
}

function buildModuleCards(ctx) {
  const { guarded, emergency, emergencyReason, botAdmin, config: cfg, incidentCount } = ctx;
  const on = guarded ? '🟢 Ativo' : '⚪ Inativo';
  return [
    {
      title: '🛡️ Módulos de Proteção',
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
        `Limite: ${cfg.COORDINATED_ACTION_THRESHOLD} ações em ${cfg.COORDINATED_WINDOW_MS / 1000}s`,
        'Detecta remoções/promoções/rebaixamentos em sequência',
        'Ativa emergência e alerta o proprietário'
      ].join('\n'),
      footer: 'Proteção contra tomada do grupo',
      buttons: [{ id: 'act:status', text: '📊 Status' }]
    }
  ];
}

function fallbackFromCards(cards, header = '') {
  const parts = [];
  if (header) parts.push(header);
  for (const c of cards) {
    parts.push(card(c.title || '', String(c.body || '').split('\n'), c.footer || ''));
  }
  return parts.join('\n\n');
}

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

  if (!config.UI_INTERACTIVE) {
    await sock.sendMessage(jid, { text: fullText }, optsQuote);
    return { mode: 'text' };
  }

  // 1) Carrossel
  if (config.UI_CAROUSEL && cards.length > 1) {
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

      const payload = {
        interactiveMessage: {
          header: { title: title || '', subtitle: '', hasMediaAttachment: false },
          body: { text: body || '' },
          footer: { text: footer || '' },
          nativeFlowMessage: { buttons: [], messageParamsJson: JSON.stringify({}), messageVersion: 1 },
          carouselMessage: { cards: interactiveCards, messageVersion: 1 }
        }
      };

      await sock.sendMessage(jid, payload, optsQuote);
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
        sections: [{
          title: 'Ações',
          rows: buttons.map(b => ({ title: b.text, rowId: b.id, description: '' }))
        }]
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

module.exports = {
  extractMessageText,
  extractButtonResponse,
  mentionInfo,
  formatMention,
  collectMentions,
  card,
  prettyAlert,
  buildStatusText,
  buildConfigCards,
  buildModuleCards,
  fallbackFromCards,
  sendRich
};
