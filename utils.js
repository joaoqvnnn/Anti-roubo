const config = require('./config');

function normalizeJid(jid) {
  if (!jid) return '';
  const str = String(jid).trim();
  if (!str.includes('@')) return `${str.split(':')[0]}@s.whatsapp.net`;
  const [user, domain] = str.split('@');
  return `${user.split(':')[0]}@${domain}`;
}

function getPhoneNumber(jid) {
  if (!jid) return '';
  return normalizeJid(jid).split('@')[0];
}

function resolveSenderNumber(jid, altJid) {
  const primary = normalizeJid(jid);
  const alt = altJid ? normalizeJid(altJid) : '';
  if (alt.endsWith('@s.whatsapp.net')) return getPhoneNumber(alt);
  if (primary.endsWith('@s.whatsapp.net')) return getPhoneNumber(primary);
  return getPhoneNumber(primary);
}

function collectOwnIds(sock) {
  const ids = [];
  if (sock?.user?.id) ids.push(normalizeJid(sock.user.id));
  if (sock?.user?.lid) ids.push(normalizeJid(sock.user.lid));
  if (sock?.authState?.creds?.me?.id) ids.push(normalizeJid(sock.authState.creds.me.id));
  if (sock?.authState?.creds?.me?.lid) ids.push(normalizeJid(sock.authState.creds.me.lid));
  return ids;
}

/**
 * Verifica sincronamente se o JID/alt informado é o proprietário autorizado.
 * CORRIGIDO: agora verifica apenas o JID/alt do alvo/remetente, sem misturar ownIds.
 */
function isOwnerSync(jid, altJid, sock) {
  const targets = [];
  if (jid) targets.push(normalizeJid(jid));
  if (altJid) targets.push(normalizeJid(altJid));
  if (!targets.length) return false;

  const ownIds = collectOwnIds(sock);
  const ownerPn = config.OWNER_NUMBER ? `${config.OWNER_NUMBER}@s.whatsapp.net` : null;
  const sameNumber = Boolean(
    config.OWNER_NUMBER &&
    config.PAIRING_NUMBER &&
    config.OWNER_NUMBER === config.PAIRING_NUMBER
  );

  for (const c of targets) {
    if (!c) continue;
    if (ownerPn && c === ownerPn) return true;
    if (config.OWNER_NUMBER && c.endsWith('@s.whatsapp.net') && getPhoneNumber(c) === config.OWNER_NUMBER) return true;
    if (sameNumber && ownIds.includes(c)) return true;
    if (!config.OWNER_NUMBER && ownIds.includes(c)) return true;
  }
  return false;
}

/**
 * Versão assíncrona: tenta também resolver LID -> PN via mapeamento do Baileys.
 * CORRIGIDO: não inclui ownIds como alvos.
 */
async function isOwnerAsync(jid, altJid, sock) {
  if (isOwnerSync(jid, altJid, sock)) return true;

  const targets = [jid, altJid].filter(Boolean);
  for (const raw of targets) {
    const norm = normalizeJid(raw);
    if (norm.endsWith('@lid')) {
      try {
        const userPart = norm.split('@')[0];
        const pn1 = await sock?.signalRepository?.lidMapping?.getPNForLID?.(norm);
        const pn2 = await sock?.signalRepository?.lidMapping?.getPNForLID?.(userPart);
        for (const pn of [pn1, pn2].filter(Boolean)) {
          if (config.OWNER_NUMBER && getPhoneNumber(pn) === config.OWNER_NUMBER) return true;
          if (!config.OWNER_NUMBER && collectOwnIds(sock).includes(normalizeJid(pn))) return true;
        }
      } catch {}
    }
  }
  return false;
}

function isBotSync(jid, altJid, sock) {
  const ownIds = collectOwnIds(sock);
  const targets = [];
  if (jid) targets.push(normalizeJid(jid));
  if (altJid) targets.push(normalizeJid(altJid));
  return targets.some(c => c && ownIds.includes(c));
}

function sanitizeText(text) {
  if (typeof text !== 'string') return '';
  return text
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g, '')
    .normalize('NFKC');
}

function deobfuscateForLinkCheck(raw) {
  let s = sanitizeText(raw);
  s = s.replace(/\s*\[\s*\.\s*\]\s*/g, '.')
       .replace(/\s*\(\s*\.\s*\)\s*/g, '.')
       .replace(/\s*\{\s*\.\s*\}\s*/g, '.')
       .replace(/\s+dot\s+/gi, '.')
       .replace(/h\s*t\s*t\s*p\s*s?\s*:\s*\/\s*\/?/gi, m => m.replace(/\s+/g, ''));

  if (/(?:h\s*t\s*t\s*p)/i.test(raw)) {
    s = s.replace(/([a-z0-9])\s+([a-z0-9])/gi, '$1$2');
  }
  return s;
}

function checkLink(rawText) {
  const clean = deobfuscateForLinkCheck(rawText);

  for (const pattern of config.BLOCKED_INVITE_PATTERNS) {
    if (pattern.test(clean)) {
      return { isSuspicious: true, reason: 'convite_whatsapp', matched: clean.match(pattern)[0] };
    }
  }

  if (/\bhttps?:\/\/\d{1,3}(\.\d{1,3}){3}(:\d+)?(\/\S*)?/i.test(clean)) {
    return { isSuspicious: true, reason: 'ip_direto', matched: clean.match(/\bhttps?:\/\/\d{1,3}(\.\d{1,3}){3}\S*/i)[0] };
  }

  const urlRegex = /(https?:\/\/[^\s]+)/gi;
  const urls = clean.match(urlRegex) || [];

  for (const url of urls) {
    try {
      const hostname = new URL(url).hostname.replace(/^www\./, '').toLowerCase();
      if (hostname.includes('xn--')) {
        return { isSuspicious: true, reason: 'punycode', matched: url };
      }
      if (config.BLOCKED_DOMAINS.some(d => hostname === d || hostname.endsWith('.' + d))) {
        return { isSuspicious: true, reason: 'encurtador', matched: url };
      }
      if (config.ALLOWED_DOMAINS.some(d => hostname === d || hostname.endsWith('.' + d))) continue;
      return { isSuspicious: true, reason: 'dominio_nao_permitido', matched: url };
    } catch {}
  }
  return { isSuspicious: false };
}

async function findBotParticipantInMeta(sock, meta) {
  const botPn = (sock.user?.id || '').split(':')[0].split('@')[0];
  const botLid = (sock.user?.lid || '').split(':')[0].split('@')[0];
  return (meta.participants || []).find(p => {
    const id = (p.id || '').split(':')[0].split('@')[0];
    const lid = (p.lid || '').split(':')[0].split('@')[0];
    const phone = (p.phoneNumber || '').split(':')[0].split('@')[0];
    return id === botPn || id === botLid || lid === botPn || lid === botLid || phone === botPn;
  });
}

async function isBotAdminInGroup(sock, groupJid) {
  try {
    const meta = await sock.groupMetadata(groupJid);
    const botP = await findBotParticipantInMeta(sock, meta);
    return Boolean(botP && (botP.admin === 'admin' || botP.admin === 'superadmin'));
  } catch {
    return false;
  }
}

function digitsOnly(s) {
  return String(s || '').replace(/\D/g, '');
}

async function resolveTargetParticipant(sock, groupJid, msg, argsText) {
  const meta = await sock.groupMetadata(groupJid);
  const participants = (meta.participants || []).map(p => ({
    id: p.id,
    phoneNumber: p.phoneNumber || null,
    lid: p.lid || null,
    admin: p.admin || null,
    raw: p
  }));

  const ci =
    msg.message?.extendedTextMessage?.contextInfo ||
    msg.message?.imageMessage?.contextInfo ||
    msg.message?.videoMessage?.contextInfo ||
    {};

  const candidates = [];
  if (ci.participant) candidates.push(ci.participant);
  if (ci.participantAlt) candidates.push(ci.participantAlt);
  if (ci.participantPn) candidates.push(ci.participantPn);
  if (Array.isArray(ci.mentionedJid)) candidates.push(...ci.mentionedJid);

  if (argsText && argsText.trim()) {
    const trimmed = argsText.trim();
    const d = digitsOnly(trimmed);
    if (d.length >= 8) candidates.push(d);
    if (trimmed.includes('@')) candidates.push(trimmed.replace(/^@+/, ''));
  }

  async function matchCandidate(cand) {
    if (!cand) return null;
    const candNorm = normalizeJid(String(cand));
    const candDigits = digitsOnly(cand);

    for (const p of participants) {
      const pIdNorm = normalizeJid(p.id);
      const pLidNorm = p.lid ? normalizeJid(p.lid) : '';
      const pPhoneNorm = p.phoneNumber ? normalizeJid(p.phoneNumber) : '';
      const pDigits = digitsOnly(p.phoneNumber || p.id);
      const pIdDigits = digitsOnly(p.id);

      if (pIdNorm === candNorm) return p;
      if (pLidNorm && pLidNorm === candNorm) return p;
      if (pPhoneNorm && pPhoneNorm === candNorm) return p;
      if (candDigits && (pDigits === candDigits || pIdDigits === candDigits)) return p;
    }

    if (candNorm.endsWith('@lid')) {
      try {
        const userPart = candNorm.split('@')[0];
        const pn1 = await sock.signalRepository?.lidMapping?.getPNForLID?.(candNorm);
        const pn2 = await sock.signalRepository?.lidMapping?.getPNForLID?.(userPart);
        for (const pn of [pn1, pn2].filter(Boolean)) {
          const pnDigits = digitsOnly(pn);
          for (const p of participants) {
            if (digitsOnly(p.phoneNumber || p.id) === pnDigits || digitsOnly(p.id) === pnDigits) {
              return p;
            }
          }
        }
      } catch {}
    }
    return null;
  }

  for (const cand of candidates) {
    const found = await matchCandidate(cand);
    if (found) {
      return {
        id: found.id,
        participant: found,
        label: found.phoneNumber || found.id
      };
    }
  }
  return null;
}

module.exports = {
  normalizeJid,
  getPhoneNumber,
  resolveSenderNumber,
  isOwnerSync,
  isOwnerAsync,
  isBotSync,
  sanitizeText,
  deobfuscateForLinkCheck,
  checkLink,
  findBotParticipantInMeta,
  isBotAdminInGroup,
  resolveTargetParticipant
};
