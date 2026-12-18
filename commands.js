const config = require('./config');
const store = require('./store');
const { isOwnerAsync } = require('./utils');

async function handleCommand(text, senderJid, senderAltJid, groupJid, opts = {}) {
  const clean = (text || '').trim();
  if (!clean.startsWith('/')) return null;

  const parts = clean.split(/\s+/);
  const command = parts[0].toLowerCase();
  const code = parts[1] || '';

  const validCommands = ['/guard', '/status', '/config'];
  if (!validCommands.includes(command)) return null;

  const { fromMe = false, sock = null } = opts;

  const authorized = fromMe ? true : await isOwnerAsync(senderJid, senderAltJid, sock);
  if (!authorized) return '⛔ Você não tem autorização para executar comandos.';
  if (code !== config.GUARD_CODE) return '❌ Código inválido.';

  switch (command) {
    case '/guard': {
      if (!groupJid || !groupJid.endsWith('@g.us')) {
        return '⚠️ Este comando deve ser executado dentro de um grupo.';
      }
      const was = store.isGroupGuarded(groupJid);
      store.bindGroup(groupJid);
      store.addIncident('GUARD_ACTIVATED', { groupJid, activatedBy: senderJid || 'owner', wasAlreadyGuarded: was });

      let botInfo = '';
      try {
        const meta = await sock.groupMetadata(groupJid);
        const botPn = (sock.user?.id || '').split(':')[0].split('@')[0];
        const botLid = (sock.user?.lid || '').split(':')[0].split('@')[0];
        const botP = meta.participants.find(p => {
          const id = (p.id || '').split(':')[0].split('@')[0];
          const lid = (p.lid || p.phoneNumber || '').split(':')[0].split('@')[0];
          return id === botPn || id === botLid || lid === botPn || lid === botLid;
        });
        const isAdmin = botP && (botP.admin === 'admin' || botP.admin === 'superadmin');
        store.updateGroupState(groupJid, { botIsAdmin: Boolean(isAdmin) });
        botInfo = isAdmin
          ? '\n🛡️ Permissões do bot: *Administrador* (pode apagar, rebaixar e conter).'
          : '\n⚠️ Permissões do bot: *Participante comum*. Promova o bot a admin para ações de contenção.';
      } catch (e) {
        botInfo = `\n⚠️ Não foi possível verificar permissões do bot: ${e.message}`;
      }

      return (
        `✅ *Proteção ativada!*\n` +
        `🔗 Grupo vinculado: ${groupJid}\n` +
        botInfo + `\n\n` +
        `*Módulos ativos:*\n` +
        `• 👑 Proteção do proprietário\n` +
        `• 🤖 Autoconsciência e verificação de permissões\n` +
        `• 🛡️ Anti-Nuke (4 admins ou 5 membros em 60s)\n` +
        `• ⚖️ Anti-Abuso Admin (3 rebaixamentos em 60s)\n` +
        `• 🚨 Detecção de ataque coordenado\n` +
        `• 🔗 Anti-Link avançado\n` +
        `• 💬 Anti-Spam proporcional`
      );
    }

    case '/status':
      return generateStatus(groupJid);
    case '/config':
      return generateConfig();
    default:
      return null;
  }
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
