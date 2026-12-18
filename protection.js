const config = require('./config');
const store = require('./store');
const { checkLink, sanitizeText, deobfuscateForLinkCheck } = require('./utils');

// ===== janelas em memória =====
const removalWindow = new Map();      // groupJid -> [{ts, actor, target, wasAdmin}]
const adminActionWindow = new Map();  // groupJid -> [{ts, action, actor, target}]
const adminDemotionWindow = new Map();// groupJid -> [{ts, actor, target}]
const spamTracker = new Map();        // groupJid:sender -> {ts[], lastText, repeat, strikes[]}

function prune(list, now, win) {
  return list.filter(e => now - e.ts < win);
}

// ===== 3. Anti-Nuke (remoções) =====
function trackRemoval(groupJid, actor, targets = [], adminFlags = []) {
  const now = Date.now();
  const list = removalWindow.get(groupJid) || [];
  targets.forEach((t, i) => list.push({ ts: now, actor: actor || 'desconhecido', target: t, wasAdmin: Boolean(adminFlags[i]) }));
  const recent = prune(list, now, config.ANTI_NUKE_WINDOW_MS);
  removalWindow.set(groupJid, recent);

  const adminsRemoved = recent.filter(e => e.wasAdmin).length;
  const totalRemoved = recent.length;
  const byActor = {};
  recent.forEach(e => byActor[e.actor] = (byActor[e.actor] || 0) + 1);

  const triggerAdminNuke = adminsRemoved >= config.ANTI_NUKE_ADMIN_THRESHOLD;
  const triggerMassRemoval = totalRemoved >= config.ANTI_NUKE_MEMBER_THRESHOLD;

  if (triggerAdminNuke || triggerMassRemoval) {
    const reason = triggerAdminNuke ? 'anti_nuke_admins' : 'anti_nuke_mass_removal';
    store.setEmergency(groupJid, reason);
    store.addIncident('ANTI_NUKE_EMERGENCY', { groupJid, actor, adminsRemoved, totalRemoved, targets, reason });

    // Identifica autor mais ativo na janela para contenção
    let mainActor = actor;
    let max = 0;
    Object.entries(byActor).forEach(([a, c]) => { if (c > max) { max = c; mainActor = a; } });

    return { triggered: true, reason, actor: mainActor, adminsRemoved, totalRemoved, targets: recent.map(e => e.target) };
  }
  return { triggered: false };
}

// ===== 4. Alterações administrativas =====
function trackAdminDemotion(groupJid, actor, targets = []) {
  const now = Date.now();
  const list = adminDemotionWindow.get(groupJid) || [];
  targets.forEach(t => list.push({ ts: now, actor: actor || 'desconhecido', target: t }));
  const recent = prune(list, now, config.ADMIN_ABUSE_WINDOW_MS);
  adminDemotionWindow.set(groupJid, recent);

  const byActor = {};
  recent.forEach(e => byActor[e.actor] = (byActor[e.actor] || 0) + 1);

  for (const [a, count] of Object.entries(byActor)) {
    if (count >= config.ADMIN_ABUSE_THRESHOLD) {
      const targetsAll = recent.filter(e => e.actor === a).map(e => e.target);
      store.setEmergency(groupJid, 'admin_abuse');
      store.addIncident('ADMIN_ABUSE_DETECTED', { groupJid, author: a, count, targets: targetsAll });
      return { triggered: true, author: a, count, targets: targetsAll };
    }
  }
  return { triggered: false };
}

// ===== 5 e 8. Ataque coordenado =====
function trackCoordinatedAction(groupJid, action, actor, targets = []) {
  const now = Date.now();
  const list = adminActionWindow.get(groupJid) || [];
  targets.forEach(t => list.push({ ts: now, action, actor: actor || 'desconhecido', target: t }));
  const recent = prune(list, now, config.COORDINATED_WINDOW_MS);
  adminActionWindow.set(groupJid, recent);

  if (recent.length >= config.COORDINATED_ACTION_THRESHOLD) {
    const actors = [...new Set(recent.map(e => e.actor))];
    const actions = recent.map(e => e.action);
    store.setEmergency(groupJid, 'coordinated_attack');
    store.addIncident('COORDINATED_ATTACK', {
      groupJid,
      actors,
      actions,
      countInWindow: recent.length,
      windowMs: config.COORDINATED_WINDOW_MS
    });
    return { triggered: true, actors, actions, count: recent.length };
  }
  return { triggered: false };
}

// ===== 6. Anti-link =====
function analyzeMessageForLink(text, senderJid) {
  const result = checkLink(text);
  if (result.isSuspicious) {
    store.addIncident('SUSPICIOUS_LINK', {
      reason: result.reason,
      matched: result.matched,
      sender: senderJid || 'desconhecido',
      preview: deobfuscateForLinkCheck(text).slice(0, 120)
    });
    return result;
  }
  return null;
}

// ===== 7. Anti-spam com strikes proporcionais =====
function trackSpam(groupJid, senderJid, text) {
  const key = `${groupJid}:${senderJid}`;
  const now = Date.now();
  const clean = sanitizeText(text);

  if (!spamTracker.has(key)) {
    spamTracker.set(key, { ts: [], lastText: '', repeat: 0, strikes: [] });
  }
  const entry = spamTracker.get(key);

  entry.ts.push(now);
  entry.ts = prune(entry.ts.map(t => ({ ts: t })), now, config.SPAM_WINDOW_MS).map(x => x.ts);

  if (clean && clean === entry.lastText) entry.repeat++;
  else { entry.repeat = 1; entry.lastText = clean; }

  const tooMany = entry.ts.length >= config.SPAM_MAX_MESSAGES;
  const tooRepeated = entry.repeat >= config.SPAM_REPEAT_LIMIT;

  if (tooMany || tooRepeated) {
    entry.strikes.push(now);
    entry.strikes = prune(entry.strikes.map(t => ({ ts: t })), now, config.SPAM_STRIKE_WINDOW_MS).map(x => x.ts);
    entry.ts = [];
    entry.repeat = 0;

    const strikeCount = entry.strikes.length;
    store.addIncident('SPAM', {
      groupJid,
      sender: senderJid,
      messagesInWindow: tooMany ? config.SPAM_MAX_MESSAGES : entry.repeat,
      repeatCount: entry.repeat,
      strike: strikeCount
    });

    return {
      triggered: true,
      strike: strikeCount,
      severe: strikeCount >= config.SPAM_STRIKE_LIMIT
    };
  }
  return { triggered: false, strike: 0, severe: false };
}

function clearGroupMemory(groupJid) {
  removalWindow.delete(groupJid);
  adminActionWindow.delete(groupJid);
  adminDemotionWindow.delete(groupJid);
}

module.exports = {
  trackRemoval,
  trackAdminDemotion,
  trackCoordinatedAction,
  analyzeMessageForLink,
  trackSpam,
  clearGroupMemory
};
