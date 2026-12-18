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

  // Como o número do bot é o mesmo do proprietário, fromMe=true significa
  // que a mensagem partiu da própria conta autorizada.
  const authorized = fromMe ? true : await isOwnerAsync(senderJid, senderAltJid, sock);

  if (!authorized) {
    return '⛔ Você não tem autorização para executar comandos.';
  }

  if (code !== config.GUARD_CODE) {
    return '❌ Código inválido.';
  }

  switch (command) {
    case '/guard':
      if (!groupJid) {
        return '⚠️ Este comando deve ser executado dentro de um grupo.';
      }
      store.addIncident('GUARD_ACTIVATED', { groupJid, activatedBy: senderJid || 'owner' });
      return `✅ Proteção ativada para o grupo ${groupJid}.`;

    case '/status':
      return generateStatusResponse();

    case '/config':
      return generateConfigResponse();

    default:
      return null;
  }
}

function generateStatusResponse() {
  const emergency = protection.isEmergencyMode() ? '🔴 ATIVO' : '🟢 Inativo';
  const incidentCount = store.getIncidentCount();

  return [
    '📊 *STATUS DO BOT ANTI-ROUBO*',
    `🔒 Proteção: ${emergency === '🟢 Inativo' ? '🟢 Ativa' : '🔴 Emergência'}`,
    `🚨 Modo de emergência: ${emergency}`,
    '🔗 Anti-link: 🟢 Ativo',
    '💬 Anti-spam: 🟢 Ativo',
    '👥 Grupo vinculado: (último grupo com /guard)',
    `📋 Total de incidentes: ${incidentCount}`,
  ].join('\n');
}

function generateConfigResponse() {
  return [
    '⚙️ *CONFIGURAÇÕES ATUAIS*',
    `🔢 Número de pareamento: ${config.PAIRING_NUMBER}`,
    `👑 Número autorizado: ${config.OWNER_NUMBER}`,
    `🔑 Código GUARD: ${config.GUARD_CODE}`,
    `🚫 Limite anti-nuke: ${config.ANTI_NUKE_THRESHOLD} remoções em ${config.ANTI_NUKE_WINDOW_MS / 1000}s`,
    `💬 Anti-spam: ${config.SPAM_MAX_MESSAGES} msgs em ${config.SPAM_WINDOW_MS / 1000}s`,
    `🔗 Domínios permitidos: ${config.ALLOWED_DOMAINS.length}`,
    `⛔ Domínios bloqueados: ${config.BLOCKED_DOMAINS.length}`,
  ].join('\n');
}

module.exports = { handleCommand };
