const config = require('./config');
const store = require('./store');
const protection = require('./protection');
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

      const wasGuarded = store.isGroupGuarded(groupJid);
      store.bindGroup(groupJid);
      store.addIncident('GUARD_ACTIVATED', {
        groupJid,
        activatedBy: senderJid || 'owner',
        wasAlreadyGuarded: wasGuarded,
      });

      let adminWarning = '';
      try {
        const meta = await sock.groupMetadata(groupJid);
        const botNumber = (sock.user?.id || '').split(':')[0].split('@')[0];
        const botParticipant = meta.participants.find(p => {
          const pid = (p.id || '').split(':')[0].split('@')[0];
          return pid === botNumber;
        });
        const isAdmin = botParticipant &&
          (botParticipant.admin === 'admin' || botParticipant.admin === 'superadmin');
        if (!isAdmin) {
          adminWarning = '\n\n⚠️ *Atenção*: o bot *não é administrador* deste grupo. Ele vai detectar links, spam e abusos administrativos, mas *não conseguirá apagar mensagens nem reverter rebaixamentos* até ser promovido a admin.';
        }
      } catch (e) {
        adminWarning = `\n\n⚠️ Não foi possível verificar se o bot é admin: ${e.message}`;
      }

      if (wasGuarded) {
        return `✅ Proteção já estava ativa neste grupo.\n🔗 Grupo: ${groupJid}\n\nMódulos ativos: Anti-Nuke, Anti-Link, Anti-Spam, Proteção Admin.${adminWarning}`;
      }

      return (
        `✅ *Proteção ativada!*\n` +
        `🔗 Grupo vinculado: ${groupJid}\n\n` +
        `*Módulos ativos:*\n` +
        `• 🛡️ Anti-Nuke (remoções em massa)\n` +
        `• ⚖️ Anti-Abuso Admin (rebaixamentos em massa)\n` +
        `• 🔗 Anti-Link (links suspeitos)\n` +
        `• 💬 Anti-Spam (flood/repetição)\n` +
        `• 👑 Proteção do Dono\n` +
        adminWarning
      );
    }

    case '/status':
      return generateStatusResponse(groupJid);
    case '/config':
      return generateConfigResponse();
    default:
      return null;
  }
}

function generateStatusResponse(groupJid) {
  const emergency = protection.isEmergencyMode();
  const reason = protection.getEmergencyReason();
  const incidentCount = store.getIncidentCount();
  const boundGroup = store.getBoundGroup();
  const guardedGroups = store.getGuardedGroups();
  const currentGuarded = groupJid ? store.isGroupGuarded(groupJid) : false;
  const on = currentGuarded ? '🟢 Ativo' : '⚪ Inativo (use /guard)';

  const lines = [
    '📊 *STATUS DO BOT ANTI-ROUBO*',
    '',
    `🚨 Modo de emergência: ${emergency ? `🔴 ATIVO (${reason || 'motivo n/d'})` : '🟢 Inativo'}`,
    `🔗 Anti-link: ${on}`,
    `💬 Anti-spam: ${on}`,
    `🛡️ Anti-nuke: ${on}`,
    `⚖️ Anti-abuso admin: ${on}`,
    `👑 Proteção do dono: ${config.OWNER_PROTECTION ? '🟢 Ativa' : '⚪ Desativada'}`,
    '',
    `👥 Grupos protegidos: ${guardedGroups.length}`,
    `📌 Último grupo vinculado: ${boundGroup || 'nenhum'}`,
    `📋 Total de incidentes: ${incidentCount}`,
  ];
  return lines.join('\n');
}

function generateConfigResponse() {
  return [
    '⚙️ *CONFIGURAÇÕES ATUAIS*',
    `🔢 Número de pareamento: ${config.PAIRING_NUMBER}`,
    `👑 Número autorizado: ${config.OWNER_NUMBER}`,
    `🔑 Código GUARD: ${config.GUARD_CODE}`,
    `🚫 Anti-nuke: ${config.ANTI_NUKE_THRESHOLD} remoções em ${config.ANTI_NUKE_WINDOW_MS / 1000}s`,
    `⚖️ Anti-abuso admin: ${config.ADMIN_ABUSE_THRESHOLD} rebaixamentos em ${config.ADMIN_ABUSE_WINDOW_MS / 1000}s`,
    `👑 Proteção do dono: ${config.OWNER_PROTECTION ? 'Ativa' : 'Desativada'}`,
    `💬 Anti-spam: ${config.SPAM_MAX_MESSAGES} msgs em ${config.SPAM_WINDOW_MS / 1000}s`,
    `🔗 Domínios permitidos: ${config.ALLOWED_DOMAINS.length}`,
    `⛔ Domínios bloqueados: ${config.BLOCKED_DOMAINS.length}`,
  ].join('\n');
}

module.exports = { handleCommand };
