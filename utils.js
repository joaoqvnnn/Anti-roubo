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

function digitsOnly(s) {
  return String(s || '').replace(/\D/g, '');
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
    .replace(/[\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180E\u2000-\u200F\u202A-\u202E\u2060-\u206F\u3164\uFE00-\uFE0F\uFEFF\uFFA0]/g, '')
    .replace(/\*|_|~|`|>|\|\|/g, ' ')
    .normalize('NFKC');
}

function normalizeHomoglyphs(s) {
  return s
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
  let s = sanitizeText(raw);
  s = normalizeHomoglyphs(s);
  s = s.replace(/\s*\[\s*\.\s*\]\s*/g, '.')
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

function hostMatches(host, list) {
  return list.some(d => host === d || host.endsWith('.' + d));
}

function checkLink(rawText) {
  const clean = deobfuscateForLinkCheck(rawText);
  const raw = String(rawText || '');

  for (const pattern of config.BLOCKED_INVITE_PATTERNS) {
    const m = clean.match(pattern) || raw.match(pattern);
    if (m) return { isSuspicious: true, reason: 'convite_whatsapp', matched: m[0] };
  }

  if (/\bhttps?:\/\/\d{1,3}(\.\d{1,3}){3}(:\d+)?(\/\S*)?/i.test(clean)) {
    return {
      isSuspicious: true,
      reason: 'ip_direto',
      matched: clean.match(/\bhttps?:\/\/\d{1,3}(\.\d{1,3}){3}\S*/i)[0]
    };
  }

  const urls = [];
  const schemeRegex = /(https?:\/\/[^\s]+)/gi;
  const mdRegex = /\[[^\]]*\]\((https?:\/\/[^)\s]+)\)/gi;
  let m;
  while ((m = schemeRegex.exec(clean))) urls.push(m[1]);
  while ((m = mdRegex.exec(clean))) urls.push(m[1]);

  const bareRegex = /\b(?:www\.)?([a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d+)?(?:\/[^\s]*)?)/gi;
  while ((m = bareRegex.exec(clean))) {
    const candidate = m[0];
    if (!/^https?:\/\//i.test(candidate) && /[a-z]/i.test(candidate)) {
      const hasKnownTld = /\.(com|net|org|link|xyz|top|info|io|me|br|co|app|site|online|club|ru|cn|ly|gd|tk|ml|ga|cf|gq)(\/|$|\?)/i.test(candidate);
      if (hasKnownTld) urls.push(`http://${candidate}`);
    }
  }

  for (const url of urls) {
    try {
      const hostname = new URL(url).hostname.replace(/^www\./, '').toLowerCase();

      if (hostname.includes('xn--')) {
        return { isSuspicious: true, reason: 'punycode', matched: url };
      }

      if (hostMatches(hostname, config.BLOCKED_DOMAINS)) {
        return { isSuspicious: true, reason: 'encurtador', matched: url };
      }

      if (hostMatches(hostname, config.ALLOWED_DOMAINS)) continue;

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

function findParticipantInMeta(meta, sock, jid, altJid) {
  if (!meta || !Array.isArray(meta.participants)) return null;
  const targets = [jid, altJid].filter(Boolean).map(normalizeJid);
  const targetDigits = targets.flatMap(t => [t.split('@')[0], digitsOnly(t)]).filter(Boolean);

  for (const p of meta.participants) {
    const pId = normalizeJid(p.id);
    const pLid = p.lid ? normalizeJid(p.lid) : '';
    const pPhone = p.phoneNumber ? normalizeJid(p.phoneNumber) : '';
    const pDigits = [digitsOnly(p.id), digitsOnly(p.phoneNumber || ''), digitsOnly(p.lid || '')].filter(Boolean);

    if (targets.includes(pId)) return { ...p, name: p.notify || p.name || null };
    if (pLid && targets.includes(pLid)) return { ...p, name: p.notify || p.name || null };
    if (pPhone && targets.includes(pPhone)) return { ...p, name: p.notify || p.name || null };
    if (targetDigits.some(d => pDigits.includes(d))) return { ...p, name: p.notify || p.name || null };
  }
  return null;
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

function digitsMatch(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.length >= 8 && b.length >= 8) return a.endsWith(b) || b.endsWith(a);
  return false;
}

async function resolveTargetParticipant(sock, groupJid, msg, argsText) {
  const meta = await sock.groupMetadata(groupJid);
  const participants = (meta.participants || []).map(p => ({
    id: p.id,
    phoneNumber: p.phoneNumber || null,
    lid: p.lid || null,
    admin: p.admin || null,
    name: p.notify || p.name || null,
    raw: p
  }));

  const ci =
    msg?.message?.extendedTextMessage?.contextInfo ||
    msg?.message?.imageMessage?.contextInfo ||
    msg?.message?.videoMessage?.contextInfo ||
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
      const pDigits = [digitsOnly(p.phoneNumber || ''), digitsOnly(p.id), digitsOnly(p.lid || '')].filter(Boolean);

      if (pIdNorm === candNorm) return p;
      if (pLidNorm && pLidNorm === candNorm) return p;
      if (pPhoneNorm && pPhoneNorm === candNorm) return p;
      if (candDigits && pDigits.some(d => digitsMatch(d, candDigits))) return p;
    }

    if (candNorm.endsWith('@lid')) {
      try {
        const userPart = candNorm.split('@')[0];
        const pn1 = await sock.signalRepository?.lidMapping?.getPNForLID?.(candNorm);
        const pn2 = await sock.signalRepository?.lidMapping?.getPNForLID?.(userPart);
        for (const pn of [pn1, pn2].filter(Boolean)) {
          const pnDigits = digitsOnly(pn);
          for (const p of participants) {
            const pDigits = [digitsOnly(p.phoneNumber || ''), digitsOnly(p.id), digitsOnly(p.lid || '')].filter(Boolean);
            if (pDigits.some(d => digitsMatch(d, pnDigits))) return { ...p, phoneNumber: p.phoneNumber || pn };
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
  digitsOnly,
  resolveSenderNumber,
  isOwnerSync,
  isOwnerAsync,
  isBotSync,
  sanitizeText,
  normalizeHomoglyphs,
  deobfuscateForLinkCheck,
  checkLink,
  findBotParticipantInMeta,
  findParticipantInMeta,
  isBotAdminInGroup,
  resolveTargetParticipant
};
