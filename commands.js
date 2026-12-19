const config = require('./config');
const store = require('./store');
const {
  isOwnerAsync,
  isBotSync,
  isBotAdminInGroup,
  resolveTargetParticipant
} = require('./utils');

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

  const { sock = null, msg = null } = opts;

  const authorized = await isOwnerAsync(senderJid, senderAltJid, sock);
  if (!authorized) {
    return '⛔ Você não tem autorização para executar comandos.';
  }

  if (!groupJid || !groupJid.endsWith('@g.us')) {
    return '⚠️ Este comando deve ser executado dentro de um grupo.';
  }

  // Comandos administrativos manuais
  if (['/admin', '/rebaixar', '/rebeixar', '/tirar', '/remover'].includes(command)) {
    const botAdmin = await isBotAdminInGroup(sock, groupJid);
    if (!botAdmin) {
      return '❌ O bot não é administrador deste grupo. Promova o bot a admin para usar este comando.';
    }

    const target = await resolveTargetParticipant(sock, groupJid, msg, argsText);
    if (!target) {
      return (
        '❌ Não encontrei essa pessoa no grupo.\n' +
        'Use respondendo à mensagem dela, marcando com @ ou digitando o número com DDI+DDD.\n' +
        'Exemplo: `/admin 573001234567`'
      );
    }

    const targetIsOwner = await isOwnerAsync(target.id, target.participant.phoneNumber, sock);
    if (targetIsOwner) {
      return '🛡️ O proprietário autorizado não pode ser rebaixado nem removido.';
    }

    const targetIsBot = isBotSync(target.id, target.participant.lid, sock);
    if (targetIsBot) {
      return '🛡️ O próprio bot não pode ser rebaixado nem removido por comando.';
    }

    try {
      if (command === '/admin') {
        await sock.groupParticipantsUpdate(groupJid, [target.id], 'promote');
        store.addIncident('MANUAL_PROMOTE', { groupJid, author: senderJid, target: target.id });
        return `✅ ${target.label} promovido a administrador.`;
      }

      if (command === '/rebaixar' || command === '/rebeixar') {
        await sock.groupParticipantsUpdate(groupJid, [target.id], 'demote');
        store.addIncident('MANUAL_DEMOTE', { groupJid, author: senderJid, target: target.id });
        return `✅ ${target.label} rebaixado de administrador.`;
      }

      if (command === '/tirar' || command === '/remover') {
        await sock.groupParticipantsUpdate(groupJid, [target.id], 'remove');
        store.addIncident('MANUAL_REMOVE', { groupJid, author: senderJid, target: target.id });
        return `✅ ${target.label} removido do grupo.`;
      }
    } catch (e) {
      return `❌ Falha ao executar a ação: ${e.message}`;
    }
  }

  // Comandos com código GUARD1
  if (command === '/guard') {
    if (code !== config.GUARD_CODE) {
      return `❌ Código inválido. Use exatamente: /guard ${config.GUARD_CODE}`;
    }

    const was = store.isGroupGuarded(groupJid);
    store.bindGroup(groupJid);
    store.addIncident('GUARD_ACTIVATED', { groupJid, activatedBy: senderJid || 'owner', wasAlreadyGuarded: was });

    const botAdmin = await isBotAdminInGroup(sock, groupJid);
    store.updateGroupState(groupJid, { botIsAdmin: botAdmin });

    const adminMsg = botAdmin
      ? '🛡️ Bot é administrador: pode apagar mensagens, rebaixar e conter.'
      : '⚠️ Bot NÃO é administrador. Promova o bot a admin para as ações de contenção funcionarem.';

    return (
      `✅ *Proteção ativada!*\n` +
      `🔗 Grupo vinculado: ${groupJid}\n` +
      `${adminMsg}\n\n` +
      `*Módulos ativos:*\n` +
      `• 👑 Proteção do proprietário\n` +
      `• 🛡️ Anti-Nuke (4 admins ou 5 membros em 60s)\n` +
      `• ⚖️ Anti-Abuso Admin (3 rebaixamentos em 60s)\n` +
      `• 🚨 Ataque coordenado\n` +
      `• 🔗 Anti-Link avançado\n` +
      `• 💬 Anti-Spam proporcional`
    );
  }

  if (command === '/status') {
    if (code !== config.GUARD_CODE) {
      return `❌ Código inválido. Use exatamente: /status ${config.GUARD_CODE}`;
    }
    return generateStatus(groupJid);
  }

  if (command === '/config') {
    if (code !== config.GUARD_CODE) {
      return `❌ Código inválido. Use exatamente: /config ${config.GUARD_CODE}`;
    }
    return generateConfig();
  }

  return null;
}

function generateStatus(groupJid) {
  const st = groupJid ? store.getGroupState(groupJid) : null;
  const guarded = groupJid ? store.isGroupGuarded(groupJid) : false;
  const emergency = st?.emergency;
  const botAdmin = st?.botIsAdmin;
  const groups = store.getGuardedGroups();
  const on = guarded ? '🟢 Ativo' : '⚪ Inativo (use /guard GUARD1)';

  return [
    '📊 *STATUS DO BOT ANTI-ROUBO*',
    '',
    `🔒 Proteção neste grupo: ${on}`,
    `🚨 Modo de emergência: ${emergency ? `🔴 ATIVO (${st.emergencyReason})` : '🟢 Inativo'}`,
    `🤖 Bot é admin: ${botAdmin === true ? '🟢 Sim' : botAdmin === false ? '🔴 Não' : '⚪ Não verificado'}`,
    `👑 Proteção do proprietário: ${config.OWNER_PROTECTION ? '🟢 Ativa' : '⚪ Desativada'}`,
    '',
    `🛡️ Anti-Nuke: ${on}`,
    `⚖️ Anti-Abuso Admin: ${on}`,
    `🚨 Anti-Ataque Coordenado: ${on}`,
    `🔗 Anti-Link: ${on}`,
    `💬 Anti-Spam: ${on}`,
    '',
    `👥 Grupos protegidos: ${groups.length}`,
    `📌 Último grupo vinculado: ${store.getBoundGroup() || 'nenhum'}`,
    `📋 Total de incidentes: ${store.getIncidentCount()}`
  ].join('\n');
}

function generateConfig() {
  return [
    '⚙️ *CONFIGURAÇÕES ATUAIS*',
    `🔢 Número de pareamento: ${config.PAIRING_NUMBER || 'via /pair'}`,
    `👑 Número autorizado: ${config.OWNER_NUMBER || 'conta pareada'}`,
    `🔑 Código GUARD: ${config.GUARD_CODE}`,
    '',
    `🛡️ Anti-Nuke admins: ${config.ANTI_NUKE_ADMIN_THRESHOLD} em ${config.ANTI_NUKE_WINDOW_MS / 1000}s`,
    `🛡️ Anti-Nuke membros: ${config.ANTI_NUKE_MEMBER_THRESHOLD} em ${config.ANTI_NUKE_WINDOW_MS / 1000}s`,
    `⚖️ Anti-Abuso admin: ${config.ADMIN_ABUSE_THRESHOLD} rebaixamentos em ${config.ADMIN_ABUSE_WINDOW_MS / 1000}s`,
    `🚨 Ataque coordenado: ${config.COORDINATED_ACTION_THRESHOLD} ações em ${config.COORDINATED_WINDOW_MS / 1000}s`,
    `🤖 Verificação do bot: a cada ${config.BOT_PERMISSION_CHECK_MS / 1000}s`,
    `💬 Anti-Spam: ${config.SPAM_MAX_MESSAGES} msgs/${config.SPAM_WINDOW_MS / 1000}s, ${config.SPAM_REPEAT_LIMIT} repetidas`,
    `💬 Strikes para remoção: ${config.SPAM_STRIKE_LIMIT} em ${config.SPAM_STRIKE_WINDOW_MS / 60000} min`,
    `🔗 Domínios permitidos: ${config.ALLOWED_DOMAINS.length}`,
    `⛔ Domínios bloqueados: ${config.BLOCKED_DOMAINS.length}`
  ].join('\n');
}

module.exports = { handleCommand };
