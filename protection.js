const config = require('./config');
const store = require('./store');
const { sanitizeText, checkLink } = require('./utils');

// ===================== ANTI-NUKE =====================
const removalTimestamps = new Map(); // groupJid -> [timestamps]
let emergencyMode = false;

function trackRemoval(groupJid, count = 1) {
  const now = Date.now();
  const windowMs = config.ANTI_NUKE_WINDOW_MS;

  if (!removalTimestamps.has(groupJid)) removalTimestamps.set(groupJid, []);
  const list = removalTimestamps.get(groupJid);

  for (let i = 0; i < count; i++) list.push(now);

  // Limpa entradas antigas
  const recent = list.filter(t => now - t < windowMs);
  removalTimestamps.set(groupJid, recent);

  if (recent.length >= config.ANTI_NUKE_THRESHOLD) {
    emergencyMode = true;
    store.addIncident('ANTI_NUKE_EMERGENCY', {
      groupJid,
      removalsInWindow: recent.length,
      windowMs,
    });
    return true; // emergência ativada
  }
  return false;
}

function isEmergencyMode() {
  return emergencyMode;
}

function resetEmergencyMode() {
  emergencyMode = false;
  removalTimestamps.clear();
}

// ===================== PROTEÇÃO ADMINISTRATIVA =====================
function handleAdminAction(action, groupJid, author, participants) {
  // author: JID de quem executou (pode ser null)
  // participants: array de JIDs afetados
  const details = {
    groupJid,
    author: author || 'desconhecido',
    participants: participants || [],
  };

  if (action === 'promote') {
    store.addIncident('ADMIN_PROMOTE', details);
  } else if (action === 'demote') {
    store.addIncident('ADMIN_DEMOTE', details);
  }
}

// ===================== ANTI-LINK =====================
function analyzeMessageForLink(text) {
  const result = checkLink(text);
  if (result.isSuspicious) {
    store.addIncident('ANTI_LINK', {
      reason: result.reason,
      matched: result.matched,
      textPreview: sanitizeText(text).slice(0, 80),
    });
    return result;
  }
  return null;
}

// ===================== ANTI-SPAM =====================
const spamTracker = new Map(); // key: groupJid + senderJid -> { timestamps, lastText, repeatCount }

function trackSpam(groupJid, senderJid, text) {
  const key = `${groupJid}:${senderJid}`;
  const now = Date.now();
  const clean = sanitizeText(text);

  if (!spamTracker.has(key)) {
    spamTracker.set(key, { timestamps: [], lastText: '', repeatCount: 0 });
  }

  const entry = spamTracker.get(key);
  entry.timestamps.push(now);

  // Mantém apenas a janela recente
  entry.timestamps = entry.timestamps.filter(t => now - t < config.SPAM_WINDOW_MS);

  // Detecta repetição
  if (clean === entry.lastText && clean.length > 0) {
    entry.repeatCount++;
  } else {
    entry.repeatCount = 1;
    entry.lastText = clean;
  }

  const tooMany = entry.timestamps.length >= config.SPAM_MAX_MESSAGES;
  const tooRepeated = entry.repeatCount >= config.SPAM_REPEAT_LIMIT;

  if (tooMany || tooRepeated) {
    store.addIncident('ANTI_SPAM', {
      groupJid,
      senderJid,
      messagesInWindow: entry.timestamps.length,
      repeatCount: entry.repeatCount,
    });
    // Reseta contadores para evitar flood de incidentes
    entry.timestamps = [];
    entry.repeatCount = 0;
    return true;
  }
  return false;
}

module.exports = {
  trackRemoval,
  isEmergencyMode,
  resetEmergencyMode,
  handleAdminAction,
  analyzeMessageForLink,
  trackSpam,
};
