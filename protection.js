const config = require('./config');
const store = require('./store');
const { sanitizeText, checkLink } = require('./utils');

// ===================== ESTADO DE EMERGÊNCIA =====================
let emergencyMode = false;
let emergencyReason = '';
let emergencyAt = null;

function setEmergency(reason = 'desconhecido') {
  emergencyMode = true;
  emergencyReason = reason;
  emergencyAt = new Date().toISOString();
}

function isEmergencyMode() { return emergencyMode; }
function getEmergencyReason() { return emergencyReason; }
function getEmergencyAt() { return emergencyAt; }

function resetEmergencyMode() {
  emergencyMode = false;
  emergencyReason = '';
  emergencyAt = null;
  removalTimestamps.clear();
  adminDemotionTracker.clear();
}

// ===================== ANTI-NUKE (remoções) =====================
const removalTimestamps = new Map(); // groupJid -> [timestamps]

function trackRemoval(groupJid, count = 1) {
  const now = Date.now();
  const windowMs = config.ANTI_NUKE_WINDOW_MS;

  if (!removalTimestamps.has(groupJid)) removalTimestamps.set(groupJid, []);
  const list = removalTimestamps.get(groupJid);

  for (let i = 0; i < count; i++) list.push(now);

  const recent = list.filter(t => now - t < windowMs);
  removalTimestamps.set(groupJid, recent);

  if (recent.length >= config.ANTI_NUKE_THRESHOLD) {
    setEmergency('anti_nuke_removals');
    store.addIncident('ANTI_NUKE_EMERGENCY', {
      groupJid,
      removalsInWindow: recent.length,
      windowMs,
    });
    return true;
  }
  return false;
}

// ===================== ANTI-ABUSO ADMINISTRATIVO =====================
// Rastreia rebaixamentos (demote) por autor dentro de uma janela.
const adminDemotionTracker = new Map(); // groupJid -> [{ ts, author, target }]

function trackAdminDemotion(groupJid, authorJid, targets = []) {
  const now = Date.now();
  const windowMs = config.ADMIN_ABUSE_WINDOW_MS;

  if (!adminDemotionTracker.has(groupJid)) adminDemotionTracker.set(groupJid, []);
  const list = adminDemotionTracker.get(groupJid);

  for (const t of targets) {
    list.push({ ts: now, author: authorJid || 'desconhecido', target: t });
  }

  const recent = list.filter(e => now - e.ts < windowMs);
  adminDemotionTracker.set(groupJid, recent);

  // Agrupa por autor para não somar ações de pessoas diferentes
  const byAuthor = new Map();
  for (const e of recent) {
    byAuthor.set(e.author, (byAuthor.get(e.author) || 0) + 1);
  }

  for (const [author, count] of byAuthor.entries()) {
    if (count >= config.ADMIN_ABUSE_THRESHOLD) {
      const affectedTargets = recent
        .filter(e => e.author === author)
        .map(e => e.target);

      store.addIncident('ADMIN_ABUSE_DETECTED', {
        groupJid,
        author,
        count,
        windowMs,
        targets: affectedTargets,
      });

      return {
        triggered: true,
        author,
        count,
        targets: affectedTargets,
      };
    }
  }

  return { triggered: false };
}

function clearAdminTracker(groupJid) {
  adminDemotionTracker.delete(groupJid);
}

// ===================== PROTEÇÃO ADMINISTRATIVA (registro) =====================
function handleAdminAction(action, groupJid, author, participants) {
  const details = {
    groupJid,
    author: author || 'desconhecido',
    participants: participants || [],
  };
  if (action === 'promote') store.addIncident('ADMIN_PROMOTE', details);
  else if (action === 'demote') store.addIncident('ADMIN_DEMOTE', details);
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
const spamTracker = new Map();

function trackSpam(groupJid, senderJid, text) {
  const key = `${groupJid}:${senderJid}`;
  const now = Date.now();
  const clean = sanitizeText(text);

  if (!spamTracker.has(key)) {
    spamTracker.set(key, { timestamps: [], lastText: '', repeatCount: 0 });
  }

  const entry = spamTracker.get(key);
  entry.timestamps.push(now);
  entry.timestamps = entry.timestamps.filter(t => now - t < config.SPAM_WINDOW_MS);

  if (clean === entry.lastText && clean.length > 0) entry.repeatCount++;
  else { entry.repeatCount = 1; entry.lastText = clean; }

  const tooMany = entry.timestamps.length >= config.SPAM_MAX_MESSAGES;
  const tooRepeated = entry.repeatCount >= config.SPAM_REPEAT_LIMIT;

  if (tooMany || tooRepeated) {
    store.addIncident('ANTI_SPAM', {
      groupJid,
      senderJid,
      messagesInWindow: entry.timestamps.length,
      repeatCount: entry.repeatCount,
    });
    entry.timestamps = [];
    entry.repeatCount = 0;
    return true;
  }
  return false;
}

module.exports = {
  // emergência
  setEmergency,
  isEmergencyMode,
  getEmergencyReason,
  getEmergencyAt,
  resetEmergencyMode,
  // anti-nuke
  trackRemoval,
  // anti-abuso admin
  trackAdminDemotion,
  clearAdminTracker,
  // admin
  handleAdminAction,
  // link/spam
  analyzeMessageForLink,
  trackSpam,
};
