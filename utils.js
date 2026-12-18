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

function isOwnerSync(jid, altJid, sock) {
  const candidates = [];
  if (jid) candidates.push(normalizeJid(jid));
  if (altJid) candidates.push(normalizeJid(altJid));
  const ownIds = collectOwnIds(sock);
  candidates.push(...ownIds);

  const ownerPn = config.OWNER_NUMBER ? `${config.OWNER_NUMBER}@s.whatsapp.net` : null;

  for (const c of candidates) {
    if (!c) continue;
    if (ownerPn && c === ownerPn) return true;
    if (c.endsWith('@s.whatsapp.net') && config.OWNER_NUMBER && getPhoneNumber(c) === config.OWNER_NUMBER) return true;
    // Como PAIRING_NUMBER === OWNER_NUMBER, a própria conta do bot é o dono
    if (config.PAIRING_NUMBER && config.OWNER_NUMBER &&
        config.PAIRING_NUMBER === config.OWNER_NUMBER && ownIds.includes(c)) return true;
    if (ownIds.includes(c)) return true;
  }
  return false;
}

async function isOwnerAsync(jid, altJid, sock) {
  if (isOwnerSync(jid, altJid, sock)) return true;

  const rawCandidates = [jid, altJid].filter(Boolean);
  for (const raw of rawCandidates) {
    const norm = normalizeJid(raw);
    if (norm.endsWith('@lid')) {
      try {
        const userPart = norm.split('@')[0];
        const pn1 = await sock?.signalRepository?.lidMapping?.getPNForLID?.(norm);
        if (pn1 && getPhoneNumber(pn1) === config.OWNER_NUMBER) return true;
        const pn2 = await sock?.signalRepository?.lidMapping?.getPNForLID?.(userPart);
        if (pn2 && getPhoneNumber(pn2) === config.OWNER_NUMBER) return true;
      } catch {}
    }
  }
  return false;
}

function isBotSync(jid, altJid, sock) {
  const ownIds = collectOwnIds(sock);
  const candidates = [];
  if (jid) candidates.push(normalizeJid(jid));
  if (altJid) candidates.push(normalizeJid(altJid));
  return candidates.some(c => c && ownIds.includes(c));
}

function sanitizeText(text) {
  if (typeof text !== 'string') return '';
  return text
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g, '')
    .normalize('NFKC');
}

function deobfuscateForLinkCheck(raw) {
  let s = sanitizeText(raw);
  // desofusca [.] (.) {.} e " dot "
  s = s.replace(/\s*\[\s*\.\s*\]\s*/g, '.')
       .replace(/\s*\(\s*\.\s*\)\s*/g, '.')
       .replace(/\s*\{\s*\.\s*\}\s*/g, '.')
       .replace(/\s+dot\s+/gi, '.')
       .replace(/h\s*t\s*t\s*p\s*s?\s*:\s*\/\s*\/?/gi, m => m.replace(/\s+/g, ''));
  // junta letras separadas por espaços em URLs suspeitas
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

  // IP direto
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

      if (config.ALLOWED_DOMAINS.some(d => hostname === d || hostname.endsWith('.' + d))) {
        continue;
      }

      // Outros domínios considerados suspeitos
      return { isSuspicious: true, reason: 'dominio_nao_permitido', matched: url };
    } catch {}
  }

  return { isSuspicious: false };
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
  checkLink
};
