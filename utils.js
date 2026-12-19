// utils.js — Identificação (PN/LID), sanitização, links invisíveis e alvos
const config = require('./config');

// ===================== JID / NÚMEROS =====================
function normalizeJid(jid) {
  if (!jid) return '';
  const s = String(jid).trim();
  if (!s) return '';
  if (!s.includes('@')) return `${s.split(':')[0]}@s.whatsapp.net`;
  const [user, domain] = s.split('@');
  return `${user.split(':')[0]}@${domain}`;
}

function getPhoneNumber(jid) {
  if (!jid) return '';
  return normalizeJid(jid).split('@')[0];
}

function digitsOnly(v) {
  return String(v || '').replace(/\D/g, '');
}

function digitsMatch(a, b) {
  const da = digitsOnly(a);
  const db = digitsOnly(b);
  if (!da || !db) return false;
  if (da === db) return true;
  if (da.length >= 8 && db.length >= 8) return da.endsWith(db) || db.endsWith(da);
  return false;
}

function resolveSenderNumber(jid, altJid) {
  const primary = normalizeJid(jid);
  const alt = altJid ? normalizeJid(altJid) : '';
  if (alt.endsWith('@s.whatsapp.net')) return getPhoneNumber(alt);
  if (primary.endsWith('@s.whatsapp.net')) return getPhoneNumber(primary);
  return getPhoneNumber(primary);
}

// ===================== IDs DA PRÓPRIA CONTA (BOT/DONO) =====================
function collectOwnIds(sock) {
  const ids = [];
  const push = (v) => { if (v) { const n = normalizeJid(v); if (n && !ids.includes(n)) ids.push(n); } };
  push(sock?.user?.id);
  push(sock?.user?.lid);
  push(sock?.authState?.creds?.me?.id);
  push(sock?.authState?.creds?.me?.lid);
  return ids;
}

// ===================== PROPRIETÁRIO =====================
/**
 * Verifica se o JID/alt informado é o proprietário autorizado.
 * CORRIGIDO: NÃO mistura os IDs do próprio bot na lista de alvos (evita
 * reconhecer qualquer pessoa como dono quando PAIRING === OWNER).
 */
function isOwnerSync(jid, altJid, sock) {
  const targets = [];
  if (jid) targets.push(normalizeJid(jid));
  if (altJid) targets.push(normalizeJid(altJid));
  if (!targets.length) return false;

  const ownerDigits = digitsOnly(config.OWNER_NUMBER || '');
  const ownIds = collectOwnIds(sock);
  const sameNumber = Boolean(
    ownerDigits &&
    digitsOnly(config.PAIRING_NUMBER || '') === ownerDigits
  );

  for (const t of targets) {
    if (!t) continue;

    // 1) Comparação direta por número (PN)
    if (ownerDigits && t.endsWith('@s.whatsapp.net')) {
      if (digitsMatch(getPhoneNumber(t), ownerDigits)) return true;
    }

    // 2) Se o número do bot = número do dono, o LID da própria conta também é dono
    if (sameNumber && ownIds.includes(t)) return true;

    // 3) Sem OWNER_NUMBER configurado: qualquer ID da própria conta é dono
    if (!ownerDigits && ownIds.includes(t)) return true;
  }

  return false;
}

async function resolveLidToPn(jid, sock) {
  const norm = normalizeJid(jid);
  if (!norm || !norm.endsWith('@lid')) return null;
  try {
    const userPart = norm.split('@')[0];
    const map = sock?.signalRepository?.lidMapping;
    if (!map?.getPNForLID) return null;
    const pn1 = await map.getPNForLID(norm);
    if (pn1) return normalizeJid(pn1);
    const pn2 = await map.getPNForLID(userPart);
    if (pn2) return normalizeJid(pn2);
  } catch {}
  return null;
}

async function isOwnerAsync(jid, altJid, sock) {
  if (isOwnerSync(jid, altJid, sock)) return true;

  const ownerDigits = digitsOnly(config.OWNER_NUMBER || '');
  const targets = [jid, altJid].filter(Boolean).map(normalizeJid);

  for (const t of targets) {
    if (!t.endsWith('@lid')) continue;
    const pn = await resolveLidToPn(t, sock);
    if (pn) {
      if (ownerDigits && digitsMatch(getPhoneNumber(pn), ownerDigits)) return true;
      if (isOwnerSync(pn, null, sock)) return true;
    }
  }
  return false;
}

// ===================== BOT =====================
function isBotSync(jid, altJid, sock) {
  const ownIds = collectOwnIds(sock);
  const targets = [];
  if (jid) targets.push(normalizeJid(jid));
  if (altJid) targets.push(normalizeJid(altJid));
  return targets.some(t => t && ownIds.includes(t));
}

function isBotAsync(jid, altJid, sock) {
  if (isBotSync(jid, altJid, sock)) return true;
  // fallback síncrono suficiente para este projeto
  return false;
}

// ===================== MENÇÕES =====================
function mentionInfo(p) {
  if (!p) return null;

  if (typeof p === 'string') {
    const jid = normalizeJid(p);
    if (!jid) return null;
    const digits = getPhoneNumber(jid);
    return { text: `@${digits}`, jid, digits, name: null };
  }

  const candidates = [];
  if (p.phoneNumber) candidates.push(normalizeJid(p.phoneNumber));
  if (p.id) candidates.push(normalizeJid(p.id));
  if (p.lid) candidates.push(normalizeJid(p.lid));
  const mentionJid = candidates.find(j => j.endsWith('@s.whatsapp.net')) || candidates[0];
  if (!mentionJid) return null;

  const digits = getPhoneNumber(mentionJid);
  return {
    text: `@${digits}`,
    jid: mentionJid,
    digits,
    name: p.notify || p.name || null
  };
}

function formatMention(p) {
  const info = mentionInfo(p);
  if (!info) return { text: 'participante', mentions: [], jid: null, digits: '' };
  return {
    text: info.name ? `${info.text} (${info.name})` : info.text,
    mentions: [info.jid],
    jid: info.jid,
    digits: info.digits,
    name: info.name
  };
}

function collectMentions(list) {
  const out = [];
  for (const item of list || []) {
    const info = mentionInfo(item);
    if (info?.jid && !out.includes(info.jid)) out.push(info.jid);
  }
  return out;
}

// ===================== PARTICIPANTES / ADMIN =====================
function participantMatches(p, jid, altJid) {
  if (!p) return false;
  const targets = [jid, altJid].filter(Boolean).map(normalizeJid);
  if (!targets.length) return false;

  const pIds = [p.id, p.phoneNumber, p.lid].filter(Boolean).map(normalizeJid);
  const pDigits = [p.id, p.phoneNumber, p.lid].filter(Boolean).map(digitsOnly).filter(Boolean);

  for (const t of targets) {
    if (pIds.includes(t)) return true;
    const td = digitsOnly(t);
    if (td && pDigits.some(pd => pd === td || (pd.length >= 8 && td.length >= 8 && (pd.endsWith(td) || td.endsWith(pd))))) {
      return true;
    }
  }
  return false;
}

function findParticipantInMeta(meta, sock, jid, altJid = null) {
  if (!meta || !Array.isArray(meta.participants)) return null;
  for (const p of meta.participants) {
    if (participantMatches(p, jid, altJid)) {
      return {
        ...p,
        name: p.notify || p.name || null
      };
    }
  }
  return null;
}

function findBotParticipantInMeta(sock, meta) {
  if (!meta || !Array.isArray(meta.participants)) return null;
  const botId = sock?.user?.id;
  const botLid = sock?.user?.lid;
  for (const p of meta.participants) {
    if (participantMatches(p, botId, botLid)) {
      return { ...p, name: p.notify || p.name || null };
    }
  }
  return null;
}

async function isBotAdminInGroup(sock, groupJid, meta = null) {
  try {
    if (!meta) meta = await sock.groupMetadata(groupJid);
    const botP = findBotParticipantInMeta(sock, meta);
    return Boolean(botP && (botP.admin === 'admin' || botP.admin === 'superadmin'));
  } catch {
    return false;
  }
}

async function isUserAdminInGroup(sock, groupJid, jid, altJid = null, meta = null) {
  try {
    if (!meta) meta = await sock.groupMetadata(groupJid);
    const p = findParticipantInMeta(meta, sock, jid, altJid);
    return Boolean(p && (p.admin === 'admin' || p.admin === 'superadmin'));
  } catch {
    return false;
  }
}

// ===================== ALVO DE COMANDOS =====================
async function resolveTargetParticipant(sock, groupJid, msg, argsText = '') {
  let meta;
  try { meta = await sock.groupMetadata(groupJid); } catch { return null; }

  const participants = (meta.participants || []).map(p => ({
    id: p.id,
    phoneNumber: p.phoneNumber || null,
    lid: p.lid || null,
    admin: p.admin || null,
    notify: p.notify || p.name || null
  }));

  const m = msg?.message || {};
  const ci =
    m.extendedTextMessage?.contextInfo ||
    m.imageMessage?.contextInfo ||
    m.videoMessage?.contextInfo ||
    m.audioMessage?.contextInfo ||
    m.documentMessage?.contextInfo ||
    m.stickerMessage?.contextInfo ||
    m.buttonsResponseMessage?.contextInfo ||
    m.listResponseMessage?.contextInfo ||
    m.templateButtonReplyMessage?.contextInfo ||
    {};

  const candidates = [];
  if (ci.participant) candidates.push(ci.participant);
  if (ci.participantAlt) candidates.push(ci.participantAlt);
  if (ci.participantPn) candidates.push(ci.participantPn);
  if (Array.isArray(ci.mentionedJid)) candidates.push(...ci.mentionedJid);

  if (argsText && argsText.trim()) {
    const t = argsText.trim();
    const d = digitsOnly(t);
    if (d.length >= 8) candidates.push(d);
    const at = t.match(/@(\d{8,15})/);
    if (at) candidates.push(at[1]);
  }

  async function tryMatch(cand) {
    if (!cand) return null;
    const candNorm = normalizeJid(String(cand));
    const candDigits = digitsOnly(cand);

    for (const p of participants) {
      if (participantMatches(p, candNorm, null)) return p;
    }

    if (candNorm.endsWith('@lid')) {
      const pn = await resolveLidToPn(candNorm, sock);
      if (pn) {
        for (const p of participants) {
          if (participantMatches(p, pn, null)) {
            return { ...p, phoneNumber: p.phoneNumber || pn };
          }
        }
      }
    }

    if (candDigits.length >= 8) {
      for (const p of participants) {
        if (participantMatches(p, candDigits, null)) return p;
      }
    }

    return null;
  }

  for (const c of candidates) {
    const found = await tryMatch(c);
    if (found) {
      return {
        id: found.id,
        participant: found,
        label: found.phoneNumber || found.id,
        mention: mentionInfo(found)
      };
    }
  }

  return null;
}

// ===================== SANITIZAÇÃO / ANTI-LINK INVISÍVEL =====================
const INVISIBLE_RE = /[\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180E\u2000-\u200F\u202A-\u202E\u2060-\u206F\u3164\uFE00-\uFE0F\uFEFF\uFFA0]/g;

function sanitizeText(text) {
  if (typeof text !== 'string') return '';
  return text
    .replace(INVISIBLE_RE, '')
    .replace(/\*|_|~|`|>|\|\|/g, ' ')
    .normalize('NFKC');
}

function sanitizeInvisible(text) {
  if (typeof text !== 'string') return '';
  return text.replace(INVISIBLE_RE, '').normalize('NFKC');
}

function hasInvisibleChars(text) {
  if (typeof text !== 'string') return false;
  INVISIBLE_RE.lastIndex = 0;
  return INVISIBLE_RE.test(text);
}

function normalizeHomoglyphs(s) {
  return String(s || '')
    .replace(/[аΑα]/g, 'a')
    .replace(/[еΕε]/g, 'e')
    .replace(/[оΟο]/g, 'o')
    .replace(/[рΡρ]/g, 'p')
    .replace(/[сϲ]/g, 'c')
    .replace(/[уΥυ]/g, 'y')
    .replace(/[хΧχ]/g, 'x')
    .replace(/[іΙι]/g, 'i')
    .replace(/[јЈ]/g, 'j')
    .replace(/[ѕ]/g, 's')
    .replace(/[ԁ]/g, 'd')
    .replace(/[ԛ]/g, 'q')
    .replace(/[ԝ]/g, 'w')
    .replace(/[。｡․∙⋅•]/g, '.');
}

function deobfuscateForLinkCheck(raw) {
  let s = sanitizeInvisible(String(raw || ''));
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
  return (list || []).some(d => host === d || host.endsWith('.' + d));
}

function checkSuspiciousLink(rawText) {
  const raw = String(rawText || '');
  if (!raw.trim()) return { isSuspicious: false, suspicious: false };

  const invisible = hasInvisibleChars(raw);
  const clean = deobfuscateForLinkCheck(raw);

  // Convites WhatsApp
  for (const pattern of config.BLOCKED_INVITE_PATTERNS || []) {
    const m = clean.match(pattern) || raw.match(pattern);
    if (m) {
      return {
        isSuspicious: true,
        suspicious: true,
        reason: 'convite_whatsapp',
        matched: m[0],
        invisible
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
      invisible
    };
  }

  const urls = [];
  let m;

  const schemeRegex = /(https?:\/\/[^\s]+)/gi;
  while ((m = schemeRegex.exec(clean))) urls.push(m[1]);

  const mdRegex = /\[[^\]]*\]\((https?:\/\/[^)\s]+)\)/gi;
  while ((m = mdRegex.exec(clean))) urls.push(m[1]);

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
        return { isSuspicious: true, suspicious: true, reason: 'punycode', matched: url, invisible };
      }

      if (hostInList(host, config.BLOCKED_DOMAINS)) {
        return { isSuspicious: true, suspicious: true, reason: 'encurtador', matched: url, invisible };
      }

      if (hostInList(host, config.ALLOWED_DOMAINS)) continue;

      return { isSuspicious: true, suspicious: true, reason: 'dominio_nao_permitido', matched: url, invisible };
    } catch {}
  }

  // Link disfarçado só com invisíveis
  if (invisible && /(?:https?|www\.|chat\.whatsapp|wa\.me|bit\.ly|\.com|\.net|\.br|\.ly|\.gd)/i.test(clean)) {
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

// Alias compatível
function checkLink(text) {
  return checkSuspiciousLink(text);
}

function isTravaPayload(msg) {
  try {
    const raw = JSON.stringify(msg?.message || {});
    const maxPayload = config.ANTI_TRAVA_MAX_PAYLOAD || 60000;
    const maxText = config.ANTI_TRAVA_MAX_TEXT_LEN || 15000;
    if (raw.length > maxPayload) return true;
    const text =
      msg?.message?.conversation ||
      msg?.message?.extendedTextMessage?.text ||
      '';
    if (text.length > maxText) return true;
    return false;
  } catch {
    return false;
  }
}

// ===================== EXPORTS =====================
module.exports = {
  normalizeJid,
  getPhoneNumber,
  digitsOnly,
  digitsMatch,
  resolveSenderNumber,

  collectOwnIds,
  isOwnerSync,
  isOwnerAsync,
  isBotSync,
  isBotAsync,
  resolveLidToPn,

  mentionInfo,
  formatMention,
  collectMentions,

  participantMatches,
  findParticipantInMeta,
  findBotParticipantInMeta,
  isBotAdminInGroup,
  isUserAdminInGroup,
  resolveTargetParticipant,

  sanitizeText,
  sanitizeInvisible,
  hasInvisibleChars,
  normalizeHomoglyphs,
  deobfuscateForLinkCheck,
  checkSuspiciousLink,
  checkLink,
  isTravaPayload
};
