const config = require('./config');
const store = require('./store');
const { checkLink, sanitizeText, deobfuscateForLinkCheck } = require('./utils');

const removalWindow = new Map();
const adminActionWindow = new Map();
const adminDemotionWindow = new Map();
const spamTracker = new Map();
const linkStrikeTracker = new Map();

function prune(list, now, win) {
  return list.filter(e => now - e.ts < win);
}

function trackRemoval(groupJid, actor, targets = [], adminFlags = []) {
  const now = Date.now();
  const list = removalWindow.get(groupJid) || [];
  targets.forEach((t, i) => list.push({
    ts: now,
    actor: actor || 'desconhecido',
    target: t,
    wasAdmin: Boolean(adminFlags[i])
  }));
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
    store.addIncident('ANTI_NUKE_EMERGENCY', {
      groupJid, actor, adminsRemoved, totalRemoved, targets, reason
    });

    let mainActor = actor;
    let max = 0;
    Object.entries(byActor).forEach(([a, c]) => { if (c > max) { max = c; mainActor = a; } });

    return {
      triggered: true,
      reason,
      actor: mainActor,
      adminsRemoved,
      totalRemoved,
      targets: recent.map(e => e.target)
    };
  }
  return { triggered: false, adminsRemoved, totalRemoved };
}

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
      store.addIncident('ADMIN_ABUSE_DETECTED', {
        groupJid, author: a, count, targets: targetsAll
      });
      return { triggered: true, author: a, count, targets: targetsAll };
    }
  }
  return { triggered: false };
}

function trackCoordinatedAction(groupJid, action, actor, targets = []) {
  const now = Date.now();
  const list = adminActionWindow.get(groupJid) || [];
  targets.forEach(t => list.push({
    ts: now,
    action,
    actor: actor || 'desconhecido',
    target: t
  }));
  const recent = prune(list, now, config.COORDINATED_WINDOW_MS);
  adminActionWindow.set(groupJid, recent);

  if (recent.length >= config.COORDINATED_ACTION_THRESHOLD) {
    const actors = [...new Set(recent.map(e => e.actor))];
    const actions = recent.map(e => e.action);
    store.setEmergency(groupJid, 'coordinated_attack');
    store.addIncident('COORDINATED_ATTACK', {
      groupJid, actors, actions,
      countInWindow: recent.length,
      windowMs: config.COORDINATED_WINDOW_MS
    });
    return { triggered: true, actors, actions, count: recent.length };
  }
  return { triggered: false };
}

function analyzeMessageForLink(text, senderJid, extra = {}) {
  const result = checkLink(text);
  if (result.isSuspicious) {
    store.addIncident('SUSPICIOUS_LINK', {
      reason: result.reason,
      matched: result.matched,
      sender: senderJid || 'desconhecido',
      preview: deobfuscateForLinkCheck(text).slice(0, 120),
      ...extra
    });
    return result;
  }
  return null;
}

function analyzeStatusLink(text, senderJid) {
  const result = checkLink(text);
  if (result.isSuspicious) {
    store.addIncident('STATUS_SUSPICIOUS_LINK', {
      reason: result.reason,
      matched: result.matched,
      sender: senderJid || 'desconhecido',
      preview: deobfuscateForLinkCheck(text).slice(0, 120)
    });
    return result;
  }
  return null;
}

function trackLinkStrike(groupJid, senderJid, isAdmin = false) {
  const key = `${groupJid}:${senderJid}`;
  const now = Date.now();
  const list = (linkStrikeTracker.get(key) || []).filter(t => now - t.ts < config.LINK_STRIKE_WINDOW_MS);
  list.push({ ts: now, isAdmin });
  linkStrikeTracker.set(key, list);

  const limit = isAdmin ? config.ADMIN_LINK_STRIKE_LIMIT : config.LINK_STRIKE_LIMIT;
  const count = list.length;

  if (count >= limit) {
    linkStrikeTracker.delete(key);
    store.addIncident('LINK_STRIKE_ESCALATION', {
      groupJid, sender: senderJid, count, isAdmin, limit
    });
    return { triggered: true, count, limit, isAdmin };
  }
  return { triggered: false, count, limit, isAdmin };
}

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
    const strikeCount = entry.strikes.length;
    entry.ts = [];
    entry.repeat = 0;

    store.addIncident('SPAM', {
      groupJid,
      sender: senderJid,
      messagesInWindow: tooMany ? config.SPAM_MAX_MESSAGES : entry.repeat,
      repeatCount: entry.repeat,
      strike: strikeCount
    });

    return { triggered: true, strike: strikeCount, severe: strikeCount >= config.SPAM_STRIKE_LIMIT };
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
  analyzeStatusLink,
  trackLinkStrike,
  trackSpam,
  clearGroupMemory
};
