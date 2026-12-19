const config = require('./config');

// ===================== ESTADO DE EMERGÊNCIA POR GRUPO =====================
const emergencyState = new Map(); // groupJid -> { active, reason, at, targets }

function setEmergency(groupJid, reason = 'desconhecido', extra = {}) {
  if (!groupJid) return;
  emergencyState.set(groupJid, {
    active: true,
    reason,
    at: new Date().toISOString(),
    ...extra
  });
}

function clearEmergency(groupJid) {
  if (!groupJid) return;
  emergencyState.delete(groupJid);
}

function isEmergency(groupJid) {
  return Boolean(groupJid && emergencyState.get(groupJid)?.active);
}

function getEmergency(groupJid) {
  return emergencyState.get(groupJid) || null;
}

// ===================== SANITIZAÇÃO E ANTI-LINK AVANÇADO =====================
function sanitizeInvisible(input) {
  if (typeof input !== 'string') return '';
  return input
    .replace(/[\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180E\u2000-\u200F\u202A-\u202E\u2060-\u206F\u3164\uFE00-\uFE0F\uFEFF\uFFA0]/g, '')
    .normalize('NFKC');
}

function normalizeHomoglyphs(s) {
  return String(s || '')
    .replace(/[аα]/g, 'a')
    .replace(/[еε]/g, 'e')
    .replace(/[оο]/g, 'o')
    .replace(/[рρ]/g, 'p')
    .replace(/[сϲ]/g, 'c')
    .replace(/[уυ]/g, 'y')
    .replace(/[хχ]/g, 'x')
    .replace(/[іι]/g, 'i')
    .replace(/[јЈ]/g, 'j')
    .replace(/[ѕ]/g, 's')
    .replace(/[ԁ]/g, 'd')
    .replace(/[ԛ]/g, 'q')
    .replace(/[ԝ]/g, 'w')
    .replace(/[。｡․∙⋅•]/g, '.');
}

function deobfuscateForLinkCheck(raw) {
  let s = sanitizeInvisible(raw);
  s = normalizeHomoglyphs(s);
  s = s
    .replace(/\s*\[\s*\.\s*\]\s*/g, '.')
    .replace(/\s*\(\s*\.\s*\)\s*/g, '.')
    .replace(/\s*\{\s*\.\s*\}\s*/g, '.')
    .replace(/\s+dot\s+/gi, '.')
    .replace(/\s*\[\s*:\s*\]\s*/g, ':')
    .replace(/\bhxxp(s?)\b/gi, 'http$1')
    .replace(/h\s*t\s*t\s*p\s*s?\s*:\s*\/\s*\/?/gi, m => m.replace(/\s+/g, ''));

  if (/(?:h\s*t\s*t\s*p)/i.test(raw)) {
    s = s.replace(/([a-z0-9])\s+([a-z0-9])/gi, '$1$2');
  }
  return s;
}

function hostInList(host, list) {
  return list.some(d => host === d || host.endsWith('.' + d));
}

/**
 * Verifica link comum, convite, encurtador, IP, punycode, domínio não permitido
 * e também link invisível/ofuscado com caracteres invisíveis.
 */
function checkSuspiciousLink(rawText) {
  const raw = String(rawText || '');
  if (!raw.trim()) return { isSuspicious: false, suspicious: false };

  const sanitized = sanitizeInvisible(raw);
  const invisiblePresent = sanitized !== raw;
  const clean = deobfuscateForLinkCheck(raw);

  // Convites WhatsApp
  for (const pattern of config.BLOCKED_INVITE_PATTERNS) {
    const match = clean.match(pattern) || raw.match(pattern);
    if (match) {
      return {
        isSuspicious: true,
        suspicious: true,
        reason: 'convite_whatsapp',
        matched: match[0],
        invisible: invisiblePresent
      };
    }
  }

  // IP direto
  const ipMatch = clean.match(/\bhttps?:\/\/\d{1,3}(\.\d{1,3}){3}(:\d+)?(\/\S*)?/i);
  if (ipMatch) {
    return {
      isSuspicious: true,
      suspicious: true,
      reason: 'ip_direto',
      matched: ipMatch[0],
      invisible: invisiblePresent
    };
  }

  const urls = [];

  // URLs com http(s)://
  const schemeRegex = /(https?:\/\/[^\s]+)/gi;
  let m;
  while ((m = schemeRegex.exec(clean))) urls.push(m[1]);

  // Markdown [texto](url)
  const mdRegex = /\[[^\]]*\]\((https?:\/\/[^)\s]+)\)/gi;
  while ((m = mdRegex.exec(clean))) urls.push(m[1]);

  // Domínios sem protocolo com TLD comum
  const bareRegex = /\b(?:www\.)?([a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d+)?(?:\/[^\s]*)?)/gi;
  while ((m = bareRegex.exec(clean))) {
    const cand = m[0];
    if (!/^https?:\/\//i.test(cand) && /[a-z]/i.test(cand)) {
      const knownTld = /\.(com|net|org|link|xyz|top|info|io|me|br|co|app|site|online|club|ru|cn|ly|gd|tk|ml|ga|cf|gq)(\/|$|\?)/i.test(cand);
      if (knownTld) urls.push(`http://${cand}`);
    }
  }

  for (const url of urls) {
    try {
      const host = new URL(url).hostname.replace(/^www\./, '').toLowerCase();

      if (host.includes('xn--')) {
        return {
          isSuspicious: true,
          suspicious: true,
          reason: 'punycode',
          matched: url,
          invisible: invisiblePresent
        };
      }

      if (hostInList(host, config.BLOCKED_DOMAINS)) {
        return {
          isSuspicious: true,
          suspicious: true,
          reason: 'encurtador',
          matched: url,
          invisible: invisiblePresent
        };
      }

      if (hostInList(host, config.ALLOWED_DOMAINS)) continue;

      return {
        isSuspicious: true,
        suspicious: true,
        reason: 'dominio_nao_permitido',
        matched: url,
        invisible: invisiblePresent
      };
    } catch {
      // URL malformada
    }
  }

  // Link disfarçado/invisível sem URL completa reconhecida
  if (invisiblePresent && /(?:https?|www\.|chat\.whatsapp|wa\.me|bit\.ly|\.com|\.net|\.br|\.ly|\.gd)/i.test(clean)) {
    return {
      isSuspicious: true,
      suspicious: true,
      reason: 'link_invisivel',
      matched: clean.slice(0, 120),
      invisible: true
    };
  }

  return { isSuspicious: false, suspicious: false };
}

// Aliases para compatibilidade com código antigo
function analyzeMessageForLink(text) {
  const res = checkSuspiciousLink(text);
  return res.suspicious ? res : null;
}

function analyzeStatusLink(text) {
  const res = checkSuspiciousLink(text);
  return res.suspicious ? res : null;
}

// ===================== ANTI-TRAVA =====================
function isTravaPayload(msg) {
  try {
    const raw = JSON.stringify(msg?.message || {});
    if (raw.length > config.ANTI_TRAVA_MAX_PAYLOAD) return true;
    const text = msg?.message?.conversation || msg?.message?.extendedTextMessage?.text || '';
    if (text.length > config.ANTI_TRAVA_MAX_TEXT_LEN) return true;
    return false;
  } catch {
    return false;
  }
}

// ===================== ANTI-NUKE (REMOÇÕES) =====================
const removalWindow = new Map(); // groupJid -> [{ ts, actor, target, wasAdmin }]

function trackRemoval(groupJid, actor, targets = [], adminFlags = []) {
  const now = Date.now();
  const list = removalWindow.get(groupJid) || [];

  targets.forEach((target, i) => {
    list.push({
      ts: now,
      actor: actor || 'desconhecido',
      target,
      wasAdmin: Boolean(adminFlags[i])
    });
  });

  const recent = list.filter(e => now - e.ts < config.ANTI_NUKE_WINDOW_MS);
  removalWindow.set(groupJid, recent);

  const adminsRemoved = recent.filter(e => e.wasAdmin).length;
  const totalRemoved = recent.length;

  const byActor = {};
  for (const e of recent) byActor[e.actor] = (byActor[e.actor] || 0) + 1;

  const triggerAdminNuke = adminsRemoved >= config.ANTI_NUKE_ADMIN_THRESHOLD;
  const triggerMassRemoval = totalRemoved >= config.ANTI_NUKE_MEMBER_THRESHOLD;

  if (triggerAdminNuke || triggerMassRemoval) {
    const reason = triggerAdminNuke ? 'anti_nuke_admins' : 'anti_nuke_mass_removal';

    let mainActor = actor || 'desconhecido';
    let max = 0;
    for (const [a, count] of Object.entries(byActor)) {
      if (count > max) { max = count; mainActor = a; }
    }

    setEmergency(groupJid, reason, {
      actor: mainActor,
      adminsRemoved,
      totalRemoved
    });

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

// ===================== ANTI-GOLPE / ABUSO ADMIN =====================
const adminDemotionWindow = new Map(); // groupJid -> [{ ts, actor, target }]

function trackAdminDemotion(groupJid, actor, targets = [], opts = {}) {
  const now = Date.now();
  const list = adminDemotionWindow.get(groupJid) || [];

  targets.forEach(target => {
    list.push({
      ts: now,
      actor: actor || 'desconhecido',
      target
    });
  });

  const recent = list.filter(e => now - e.ts < config.ADMIN_ABUSE_WINDOW_MS);
  adminDemotionWindow.set(groupJid, recent);

  const byActor = {};
  for (const e of recent) byActor[e.actor] = (byActor[e.actor] || 0) + 1;

  for (const [author, count] of Object.entries(byActor)) {
    const singleGolpe = opts.singleAdmin && config.ANTI_GOLPE_SINGLE_ADMIN && count >= 1;
    const massDemote = count >= config.ADMIN_ABUSE_THRESHOLD;

    if (singleGolpe || massDemote) {
      const affected = recent.filter(e => e.actor === author).map(e => e.target);
      const reason = singleGolpe && !massDemote ? 'anti_golpe_admin_demote' : 'admin_abuse';
      setEmergency(groupJid, reason, { author, count, targets: affected });

      return {
        triggered: true,
        reason,
        author,
        count,
        targets: affected
      };
    }
  }

  return { triggered: false };
}

// ===================== ATAQUE COORDENADO =====================
const coordinatedWindow = new Map(); // groupJid -> [{ ts, action, actor, target }]

function trackCoordinatedAction(groupJid, action, actor, targets = []) {
  const now = Date.now();
  const list = coordinatedWindow.get(groupJid) || [];

  targets.forEach(target => {
    list.push({
      ts: now,
      action,
      actor: actor || 'desconhecido',
      target
    });
  });

  const recent = list.filter(e => now - e.ts < config.COORDINATED_WINDOW_MS);
  coordinatedWindow.set(groupJid, recent);

  if (recent.length >= config.COORDINATED_ACTION_THRESHOLD) {
    const actors = [...new Set(recent.map(e => e.actor))];
    const actions = recent.map(e => e.action);
    setEmergency(groupJid, 'coordinated_attack', { actors, actions, count: recent.length });

    return {
      triggered: true,
      actors,
      actions,
      count: recent.length
    };
  }

  return { triggered: false };
}

// ===================== ANTI-LINK STRIKES / FLOOD DE LINKS =====================
const linkStrikeWindow = new Map();    // `${groupJid}:${sender}` -> [{ ts, isAdmin }]
const linkFloodWindow = new Map();     // `${groupJid}:${sender}` -> [ts]

function trackLinkFlood(groupJid, senderJid) {
  const key = `${groupJid}:${senderJid}`;
  const now = Date.now();
  const list = (linkFloodWindow.get(key) || []).filter(t => now - t < config.LINK_FLOOD_WINDOW_MS);
  list.push(now);
  linkFloodWindow.set(key, list);
  return { count: list.length, flooded: list.length >= config.LINK_FLOOD_THRESHOLD };
}

function trackLinkStrike(groupJid, senderJid, isAdmin = false, flooded = false) {
  const key = `${groupJid}:${senderJid}`;
  const now = Date.now();
  const list = (linkStrikeWindow.get(key) || []).filter(e => now - e.ts < config.LINK_STRIKE_WINDOW_MS);

  const addCount = flooded ? 2 : 1;
  for (let i = 0; i < addCount; i++) list.push({ ts: now, isAdmin });

  linkStrikeWindow.set(key, list);

  const limit = isAdmin ? config.ADMIN_LINK_STRIKE_LIMIT : config.LINK_STRIKE_LIMIT;
  const count = list.length;

  if (count >= limit) {
    linkStrikeWindow.delete(key);
    return { triggered: true, count, limit, isAdmin, flooded };
  }

  return { triggered: false, count, limit, isAdmin, flooded };
}

// ===================== ANTI-SPAM =====================
const spamWindow = new Map(); // `${groupJid}:${sender}` -> { ts: [], lastText, repeat: 0, strikes: [] }

function trackSpam(groupJid, senderJid, text) {
  const key = `${groupJid}:${senderJid}`;
  const now = Date.now();
  const clean = sanitizeInvisible(text);

  if (!spamWindow.has(key)) {
    spamWindow.set(key, { ts: [], lastText: '', repeat: 0, strikes: [] });
  }

  const entry = spamWindow.get(key);

  entry.ts.push(now);
  entry.ts = entry.ts.filter(t => now - t < config.SPAM_WINDOW_MS);

  if (clean && clean === entry.lastText) entry.repeat++;
  else { entry.repeat = 1; entry.lastText = clean; }

  const tooMany = entry.ts.length >= config.SPAM_MAX_MESSAGES;
  const tooRepeated = entry.repeat >= config.SPAM_REPEAT_LIMIT;

  if (tooMany || tooRepeated) {
    entry.strikes.push(now);
    entry.strikes = entry.strikes.filter(t => now - t < config.SPAM_STRIKE_WINDOW_MS);

    const strikeCount = entry.strikes.length;
    entry.ts = [];
    entry.repeat = 0;

    return {
      triggered: true,
      strike: strikeCount,
      severe: strikeCount >= config.SPAM_STRIKE_LIMIT,
      messagesInWindow: tooMany ? config.SPAM_MAX_MESSAGES : entry.repeat
    };
  }

  return { triggered: false, strike: 0, severe: false };
}

// ===================== LIMPEZA DE MEMÓRIA =====================
function clearGroupMemory(groupJid) {
  removalWindow.delete(groupJid);
  adminDemotionWindow.delete(groupJid);
  coordinatedWindow.delete(groupJid);
  emergencyState.delete(groupJid);
}

function resetAllMemory() {
  removalWindow.clear();
  adminDemotionWindow.clear();
  coordinatedWindow.clear();
  linkStrikeWindow.clear();
  linkFloodWindow.clear();
  spamWindow.clear();
  emergencyState.clear();
}

// ===================== EXPORTS =====================
module.exports = {
  // Emergência
  setEmergency,
  clearEmergency,
  isEmergency,
  getEmergency,

  // Sanitização e links
  sanitizeInvisible,
  normalizeHomoglyphs,
  deobfuscateForLinkCheck,
  checkSuspiciousLink,
  analyzeMessageForLink,
  analyzeStatusLink,

  // Anti-trava
  isTravaPayload,

  // Anti-nuke / golpe / coordenado
  trackRemoval,
  trackAdminDemotion,
  trackCoordinatedAction,

  // Links strikes / flood
  trackLinkFlood,
  trackLinkStrike,

  // Spam
  trackSpam,

  // Limpeza
  clearGroupMemory,
  resetAllMemory
};
