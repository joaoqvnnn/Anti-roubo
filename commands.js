const config = require('./config');
const store = require('./store');
const {
  isOwnerAsync,
  isBotSync,
  isBotAdminInGroup,
  resolveTargetParticipant
} = require('./utils');
const ui = require('./ui');

async function getGroupUiContext(groupJid, sock) {
  const st = groupJid ? store.getGroupState(groupJid) : null;
  const guarded = groupJid ? store.isGroupGuarded(groupJid) : false;
  const emergency = Boolean(st?.emergency);
  const emergencyReason = st?.emergencyReason || '';
  let botAdmin = st?.botIsAdmin;

  if (sock && groupJid) {
    const isAdmin = await isBotAdminInGroup(sock, groupJid);
    botAdmin = isAdmin;
    if (st) store.updateGroupState(groupJid, { botIsAdmin: isAdmin });
  }

  return {
    groupJid,
    state: st,
    guarded,
    emergency,
    emergencyReason,
    botAdmin,
    config,
    incidentCount: store.getIncidentCount(),
    guardedGroups: store.getGuardedGroups().length,
    boundGroup: store.getBoundGroup()
  };
}

async function buildStatusResponse(groupJid, sock) {
  const ctx = await getGroupUiContext(groupJid, sock);
  const body = ui.buildStatusText(ctx);
  const buttons = [
    { id: 'act:status', text: '🔄 Atualizar' },
    { id: 'act:config', text: '⚙️ Configurações' },
    { id: 'act:modules', text: '🧩 Módulos' }
  ];
  return {
    rich: {
      body,
      footer: '🛡️ Anti-Roubo • Proteção inteligente',
      buttons,
      fallbackText: `${body}\n\nUse: /status ${config.GUARD_CODE}`
    }
  };
}

async function buildConfigResponse(groupJid, sock) {
  const ctx = await getGroupUiContext(groupJid, sock);
  const cards = ui.buildConfigCards(ctx);
  const fallbackText = ui.fallbackFromCards(cards, '⚙️ *CONFIGURAÇÕES ATUAIS*');
  return {
    rich: {
      title: '⚙️ CONFIGURAÇÕES',
      body: '⚙️ *CONFIGURAÇÕES DO BOT*\nDeslize os cards para ver cada módulo.',
      footer: `🛡️ Use /config ${config.GUARD_CODE}`,
      cards,
      buttons: [
        { id: 'act:status', text: '📊 Status' },
        { id: 'act:modules', text: '🧩 Módulos' }
      ],
      fallbackText
    }
  };
}

async function buildModulesResponse(groupJid, sock) {
  const ctx = await getGroupUiContext(groupJid, sock);
  const cards = ui.buildModuleCards(ctx);
  const fallbackText = ui.fallbackFromCards(cards, '🧩 *MÓDULOS DE PROTEÇÃO*');
  return {
    rich: {
      title: '🧩 MÓDULOS',
      body: '🧩 *MÓDULOS ATIVOS*\nDeslize para ver os detalhes.',
      footer: '🛡️ Anti-Roubo',
      cards,
      buttons: [
        { id: 'act:status', text: '📊 Status' },
        { id: 'act:config', text: '⚙️ Configurações' }
      ],
      fallbackText
    }
  };
}

async function handleButtonAction(buttonId, senderJid, senderAltJid, groupJid, opts = {}) {
  if (!buttonId || !buttonId.startsWith('act:')) return null;
  const { sock = null, fromMe = false } = opts;
  const authorized = fromMe || (await isOwnerAsync(senderJid, senderAltJid, sock));
  if (!authorized) {
    return { text: '⛔ Você não tem autorização para executar comandos.', mentions: [] };
  }
  if (!groupJid || !groupJid.endsWith('@g.us')) {
    return { text: '⚠️ Este botão só funciona dentro de um grupo.', mentions: [] };
  }

  const action = buttonId.slice(4);
  if (action === 'status') return buildStatusResponse(groupJid, sock);
  if (action === 'config') return buildConfigResponse(groupJid, sock);
  if (action === 'modules') return buildModulesResponse(groupJid, sock);
  return null;
}

async function handleCommand(text, senderJid, senderAltJid, groupJid, opts = {}) {
  const clean = (text || '').trim();
  if (!clean.startsWith('/')) return null;

  const parts = clean.split(/\s+/);
  const command = parts[0].toLowerCase();
  const code = parts[1] || '';
  const argsText = parts.slice(1).join(' ').trim();

  const validCommands = [
    '/guard', '/status', '/config',
    '/admin', '/rebaixar', '/rebeixar', '/tirar', '/remover'
  ];
  if (!validCommands.includes(command)) return null;

  const { sock = null, msg = null, fromMe = false } = opts;

  const authorized = fromMe || (await isOwnerAsync(senderJid, senderAltJid, sock));
  if (!authorized) {
    return '⛔ Você não tem autorização para executar comandos.';
  }

  if (!groupJid || !groupJid.endsWith('@g.us')) {
    return '⚠️ Este comando deve ser executado dentro de um grupo.';
  }

  if (['/admin', '/rebaixar', '/rebeixar', '/tirar', '/remover'].includes(command)) {
    const botAdmin = await isBotAdminInGroup(sock, groupJid);
    if (!botAdmin) {
      return '❌ O bot não é administrador deste grupo. Promova o bot a admin para usar este comando.';
    }

    const target = await resolveTargetParticipant(sock, groupJid, msg, argsText);
    if (!target) {
      return (
        '❌ Não encontrei essa pessoa no grupo.\n' +
        'Responda à mensagem dela, marque com @ ou digite o número com DDI+DDD.\n' +
        'Exemplo: `/admin 573166086923`'
      );
    }

    let targetP = target.participant;
    if (!targetP.phoneNumber && targetP.id?.endsWith('@lid')) {
      try {
        const pn = await sock.signalRepository?.lidMapping?.getPNForLID?.(targetP.id);
        if (pn) targetP = { ...targetP, phoneNumber: pn };
      } catch {}
    }

    const targetIsOwner = await isOwnerAsync(target.id, targetP.phoneNumber, sock);
    if (targetIsOwner) {
      return '🛡️ O proprietário autorizado não pode ser rebaixado nem removido.';
    }

    const targetIsBot = isBotSync(target.id, targetP.lid, sock);
    if (targetIsBot) {
      return '🛡️ O próprio bot não pode ser rebaixado nem removido por comando.';
    }

    const mention = ui.formatMention(targetP);

    try {
      if (command === '/admin') {
        await sock.groupParticipantsUpdate(groupJid, [target.id], 'promote');
        store.addIncident('MANUAL_PROMOTE', { groupJid, author: senderJid, target: target.id });
        return {
          text: `✅ ${mention.text} promovido a administrador.`,
          mentions: mention.mentions
        };
      }

      if (command === '/rebaixar' || command === '/rebeixar') {
        await sock.groupParticipantsUpdate(groupJid, [target.id], 'demote');
        store.addIncident('MANUAL_DEMOTE', { groupJid, author: senderJid, target: target.id });
        return {
          text: `✅ ${mention.text} rebaixado de administrador.`,
          mentions: mention.mentions
        };
      }

      if (command === '/tirar' || command === '/remover') {
        await sock.groupParticipantsUpdate(groupJid, [target.id], 'remove');
        store.addIncident('MANUAL_REMOVE', { groupJid, author: senderJid, target: target.id });
        return {
          text: `✅ ${mention.text} removido do grupo.`,
          mentions: mention.mentions
        };
      }
    } catch (e) {
      return `❌ Falha ao executar a ação: ${e.message}`;
    }
  }

  if (command === '/guard') {
    if (code !== config.GUARD_CODE) {
      return `❌ Código inválido. Use exatamente: /guard ${config.GUARD_CODE}`;
    }

    const was = store.isGroupGuarded(groupJid);
    store.bindGroup(groupJid);
    store.addIncident('GUARD_ACTIVATED', {
      groupJid,
      activatedBy: senderJid || 'owner',
      wasAlreadyGuarded: was
    });

    const botAdmin = await isBotAdminInGroup(sock, groupJid);
    store.updateGroupState(groupJid, { botIsAdmin: botAdmin });

    const body = ui.prettyAlert('✅ PROTEÇÃO ATIVADA', [
      `🔗 Grupo: ${groupJid}`,
      botAdmin
        ? '🛡️ Bot é administrador: pode apagar, rebaixar e conter.'
        : '⚠️ Bot NÃO é administrador. Promova o bot a admin para as ações de contenção funcionarem.',
      '',
      '🧩 *Módulos ativos:*',
      '• 👑 Proteção do proprietário',
      '• 🛡️ Anti-Nuke (admins/membros em janela)',
      '• ⚖️ Anti-Abuso Admin',
      '• 🚨 Ataque coordenado',
      '• 🔗 Anti-Link avançado (status, invisíveis e admins)',
      '• 💬 Anti-Spam proporcional',
      '• 📡 Anti-Status Link'
    ], `Use /status ${config.GUARD_CODE} para acompanhar`);

    return {
      rich: {
        body,
        footer: '🛡️ Anti-Roubo • Proteção inteligente',
        buttons: [
          { id: 'act:status', text: '📊 Ver Status' },
          { id: 'act:config', text: '⚙️ Configurações' },
          { id: 'act:modules', text: '🧩 Módulos' }
        ],
        fallbackText: `${body}\n\nUse /status ${config.GUARD_CODE}`
      }
    };
  }

  if (command === '/status') {
    if (code !== config.GUARD_CODE) {
      return `❌ Código inválido. Use exatamente: /status ${config.GUARD_CODE}`;
    }
    return buildStatusResponse(groupJid, sock);
  }

  if (command === '/config') {
    if (code !== config.GUARD_CODE) {
      return `❌ Código inválido. Use exatamente: /config ${config.GUARD_CODE}`;
    }
    return buildConfigResponse(groupJid, sock);
  }

  return null;
}

module.exports = {
  handleCommand,
  handleButtonAction,
  buildStatusResponse,
  buildConfigResponse,
  buildModulesResponse
};
