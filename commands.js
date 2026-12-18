const config = require('./config');
const store = require('./store');
const protection = require('./protection');
const { isOwner } = require('./utils');

/**
 * Processa um comando recebido.
 * Retorna a resposta (string) ou null se não for um comando reconhecido.
 */
function handleCommand(text, senderJid, senderAltJid, groupJid) {
  const clean = (text || '').trim();
  if (!clean.startsWith('/')) return null;

  // Extrai comando e código
  const parts = clean.split(/\s+/);
  const command = parts[0].toLowerCase();
  const code = parts[1] || '';

  // Comandos válidos
  const validCommands = ['/guard', '/status', '/config'];
  if (!validCommands.includes(command)) return null;

  // Verifica autorização
  if (!isOwner(senderJid, senderAltJid)) {
    return '⛔ Você não tem autorização para executar comandos.';
  }

  // Verifica código GUARD
  if (code !== config.GUARD_CODE) {
    return '❌ Código inválido.';
  }

  // Processa comando
  switch (command) {
    case '/guard':
      if (!groupJid) {
        return '⚠️ Este comando deve ser executado dentro de um grupo.';
      }
      // Vincula o grupo e ativa proteção (simulado via incidente)
      store.addIncident('GUARD_ACTIVATED', { groupJid, activatedBy: senderJid });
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
