const config = require('./config');

/**
 * Normaliza JID: remove sufixo de dispositivo (:2, :3, etc.)
 * Ex.: 5544999564227:2@s.whatsapp.net -> 5544999564227@s.whatsapp.net
 */
function normalizeJid(jid) {
  if (!jid) return '';
  const [user, domain] = jid.split('@');
  const userClean = user.split(':')[0]; // remove device id
  return `${userClean}@${domain}`;
}

/**
 * Extrai o número de telefone (PN) de um JID.
 * Funciona com @s.whatsapp.net e @lid (retorna o ID LID, não o PN).
 */
function getPhoneNumber(jid) {
  if (!jid) return '';
  return normalizeJid(jid).split('@')[0];
}

/**
 * Tenta obter o PN (phone number) a partir de um JID LID, usando participantAlt ou key.participantAlt.
 * Se não houver alternativa, retorna o próprio LID.
 */
function resolveSenderNumber(jid, altJid) {
  const primary = normalizeJid(jid);
  const alt = altJid ? normalizeJid(altJid) : '';

  // Prefere sempre o PN (termina com @s.whatsapp.net)
  if (alt && alt.endsWith('@s.whatsapp.net')) {
    return getPhoneNumber(alt);
  }
  if (primary.endsWith('@s.whatsapp.net')) {
    return getPhoneNumber(primary);
  }
  // Se ambos forem LID, retorna o primary (não há PN disponível)
  return getPhoneNumber(primary);
}

/**
 * Verifica se o remetente é o proprietário autorizado.
 * Compara o número extraído (PN ou LID) com OWNER_NUMBER.
 */
function isOwner(jid, altJid) {
  const senderNumber = resolveSenderNumber(jid, altJid);
  return senderNumber === config.OWNER_NUMBER;
}

/**
 * Sanitiza texto: remove caracteres invisíveis (zero-width, RTL, etc.)
 * e normaliza Unicode.
 */
function sanitizeText(text) {
  if (typeof text !== 'string') return '';
  return text
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g, '') // invisíveis
    .normalize('NFKC'); // normalização Unicode
}

/**
 * Verifica se uma mensagem contém link suspeito (com base nas listas de config).
 * Retorna { isSuspicious, reason, matched } ou null.
 */
function checkLink(text) {
  const clean = sanitizeText(text);

  // 1) Links de convite do WhatsApp (bloqueados por padrão)
  for (const pattern of config.BLOCKED_INVITE_PATTERNS) {
    if (pattern.test(clean)) {
      return { isSuspicious: true, reason: 'convite_whatsapp', matched: clean.match(pattern)[0] };
    }
  }

  // 2) Extrai URLs
  const urlRegex = /(https?:\/\/[^\s]+)/gi;
  const urls = clean.match(urlRegex) || [];

  for (const url of urls) {
    try {
      const hostname = new URL(url).hostname.replace(/^www\./, '').toLowerCase();

      // Domínios bloqueados (encurtadores)
      if (config.BLOCKED_DOMAINS.some(d => hostname === d || hostname.endsWith('.' + d))) {
        return { isSuspicious: true, reason: 'encurtador', matched: url };
      }

      // Domínios permitidos
      if (config.ALLOWED_DOMAINS.some(d => hostname === d || hostname.endsWith('.' + d))) {
        continue; // permitido
      }

      // Qualquer outro domínio é considerado suspeito (comportamento conservador)
      return { isSuspicious: true, reason: 'dominio_nao_permitido', matched: url };
    } catch {
      // URL malformada – ignorar ou marcar como suspeita
    }
  }

  return { isSuspicious: false };
}

module.exports = {
  normalizeJid,
  getPhoneNumber,
  resolveSenderNumber,
  isOwner,
  sanitizeText,
  checkLink,
};
