const config = require('./config');

function normalizeJid(jid) {
  if (!jid) return '';
  const str = String(jid).trim();
  if (!str.includes('@')) {
    return `${str.split(':')[0]}@s.whatsapp.net`;
  }
  const [user, domain] = str.split('@');
  const userClean = user.split(':')[0]; // remove device id
  return `${userClean}@${domain}`;
}

function getPhoneNumber(jid) {
  if (!jid) return '';
  return normalizeJid(jid).split('@')[0];
}

function resolveSenderNumber(jid, altJid) {
  const primary = normalizeJid(jid);
  const alt = altJid ? normalizeJid(altJid) : '';

  if (alt && alt.endsWith('@s.whatsapp.net')) {
    return getPhoneNumber(alt);
  }
  if (primary.endsWith('@s.whatsapp.net')) {
    return getPhoneNumber(primary);
  }
  return getPhoneNumber(primary);
}

/**
 * Verifica sincronamente se o JID/alt pertence ao proprietário autorizado.
 * Como PAIRING_NUMBER === OWNER_NUMBER, a própria conta do bot é o proprietário.
 * Inclui comparação com o LID da conta (sock.user.lid / creds.me.lid).
 */
function isOwnerSync(jid, altJid, sock) {
  const ownerPn = `${config.OWNER_NUMBER}@s.whatsapp.net`;
  const candidates = [];

  if (jid) candidates.push(normalizeJid(jid));
  if (altJid) candidates.push(normalizeJid(altJid));

  const ownIds = [];
  if (sock?.user?.id) ownIds.push(normalizeJid(sock.user.id));
  if (sock?.user?.lid) ownIds.push(normalizeJid(sock.user.lid));
  if (sock?.authState?.creds?.me?.id) ownIds.push(normalizeJid(sock.authState.creds.me.id));
  if (sock?.authState?.creds?.me?.lid) ownIds.push(normalizeJid(sock.authState.creds.me.lid));

  candidates.push(...ownIds);

  for (const c of candidates) {
    if (!c) continue;
    if (c === ownerPn) return true;
    if (c.endsWith('@s.whatsapp.net') && getPhoneNumber(c) === config.OWNER_NUMBER) return true;
    if (ownIds.includes(c)) return true; // LID da própria conta
  }
  return false;
}

/**
 * Versão assíncrona: tenta também resolver LID -> PN via mapeamento do Baileys.
 */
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
      } catch {
        // ignora falha na resolução
      }
    }
  }
  return false;
}

function isOwner(jid, altJid, sock) {
  return isOwnerSync(jid, altJid, sock);
}

function sanitizeText(text) {
  if (typeof text !== 'string') return '';
  return text
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g, '')
    .normalize('NFKC');
}

function checkLink(text) {
  const clean = sanitizeText(text);

  for (const pattern of config.BLOCKED_INVITE_PATTERNS) {
    if (pattern.test(clean)) {
      return { isSuspicious: true, reason: 'convite_whatsapp', matched: clean.match(pattern)[0] };
    }
  }

  const urlRegex = /(https?:\/\/[^\s]+)/gi;
  const urls = clean.match(urlRegex) || [];

  for (const url of urls) {
    try {
      const hostname = new URL(url).hostname.replace(/^www\./, '').toLowerCase();

      if (config.BLOCKED_DOMAINS.some(d => hostname === d || hostname.endsWith('.' + d))) {
        return { isSuspicious: true, reason: 'encurtador', matched: url };
      }

      if (config.ALLOWED_DOMAINS.some(d => hostname === d || hostname.endsWith('.' + d))) {
        continue;
      }

      return { isSuspicious: true, reason: 'dominio_nao_permitido', matched: url };
    } catch {
      // URL malformada
    }
  }

  return { isSuspicious: false };
}

module.exports = {
  normalizeJid,
  getPhoneNumber,
  resolveSenderNumber,
  isOwnerSync,
  isOwnerAsync,
  isOwner,
  sanitizeText,
  checkLink,
};
