// index.js — Anti-Roubo Bot / Fera Bot v9.8.3 (completo e integrado ao telegram.js)
require('dotenv').config();

const makeWASocket = require('@whiskeysockets/baileys').default;
const {
  DisconnectReason,
  delay,
  fetchLatestBaileysVersion,
  downloadMediaMessage,
  useMultiFileAuthState,
  makeCacheableSignalKeyStore,
  getAggregateVotesInPollMessage,
} = require('@whiskeysockets/baileys');

const pino = require('pino');
const fs = require('fs');
const path = require('path');
const http = require('http');

let sharp = null;
try { sharp = require('sharp'); } catch (e) { console.error('⚠️ sharp não instalado.'); }

const telegram = require('./telegram');

const logger = pino({ level: 'info' });

// ===================== CONFIG =====================
const GROUP_LINK = 'https://chat.whatsapp.com/BkoXo4J8sL1Ka4j34hHKIg?s=cl&p=i&iam=2';

const CONFIG = {
  PAIRING_NUMBER: (process.env.PAIRING_NUMBER || '').replace(/\D/g, ''),
  OWNER_NUMBER: (process.env.OWNER_NUMBER || '').replace(/\D/g, ''),
  GUARD_CODE: process.env.GUARD_CODE || 'GUARD1',
  TELEGRAM_TOKEN: process.env.TELEGRAM_BOT_TOKEN || '',
  TELEGRAM_OWNER_ID: process.env.TELEGRAM_OWNER_ID ? parseInt(process.env.TELEGRAM_OWNER_ID, 10) : 0,
  AUTH_DIR: process.env.AUTH_DIR || './auth_info_baileys',
  DATA_DIR: process.env.DATA_DIR || './data',
  PORT: process.env.PORT || 3000,
  BOT_NAME: 'Anti-Roubo Bot',
  VERSION: '9.8.3',
  DEFAULT_PREFIX: '/',
  OWNER_DISPLAY: process.env.OWNER_NUMBER ? `+${process.env.OWNER_NUMBER.replace(/\D/g, '')}` : 'Dono',
  ALLOWED_DOMAINS: [
    'wa.me', 'chat.whatsapp.com', 'whatsapp.com', 'youtube.com', 'youtu.be',
    'instagram.com', 'twitter.com', 'x.com', 'github.com', 'google.com',
    'drive.google.com', 'docs.google.com', 'facebook.com', 'tiktok.com'
  ],
  BLOCKED_DOMAINS: [
    'bit.ly', 'tinyurl.com', 'encurtador.com', 'encurtador.com.br', 'cutt.ly',
    'shorturl.at', 'rb.gy', 'is.gd', 'v.gd', 't.co', 'linktr.ee', 'encurta.net',
    'urlz.fr', 'ow.ly', 'buff.ly'
  ],
  BLOCKED_INVITE_PATTERNS: [
    /chat\.whatsapp\.com\/[A-Za-z0-9]{10,}/i,
    /whatsapp\.com\/channel\/[A-Za-z0-9]+/i
  ],
};

if (!fs.existsSync(CONFIG.DATA_DIR)) fs.mkdirSync(CONFIG.DATA_DIR, { recursive: true });
if (!fs.existsSync(CONFIG.AUTH_DIR)) fs.mkdirSync(CONFIG.AUTH_DIR, { recursive: true });

// ===================== STATE PERSISTENTE =====================
const STATE_FILE = path.join(CONFIG.DATA_DIR, 'bot_state.json');
const DEFAULT_STATE = {
  groups: {},
  absences: {},
  warnings: {},
  incidents: [],
};

let state = JSON.parse(JSON.stringify(DEFAULT_STATE));
try {
  if (fs.existsSync(STATE_FILE)) {
    state = { ...DEFAULT_STATE, ...JSON.parse(fs.readFileSync(STATE_FILE, 'utf-8')) };
  }
} catch { state = JSON.parse(JSON.stringify(DEFAULT_STATE)); }

function saveState() {
  try { fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2)); } catch (e) { logger.warn('saveState:', e.message); }
}

function getGroup(groupJid) {
  if (!state.groups[groupJid]) {
    state.groups[groupJid] = {
      guarded: false,
      boundAt: null,
      emergency: false,
      emergencyReason: '',
      botIsAdmin: null,
      name: null,
      membersCount: 0,
      settings: {
        prefix: CONFIG.DEFAULT_PREFIX,
        welcome: true,
        welcomeText: 'Seja muito bem-vindo(a), @user! 💚\nUse o prefixo / para abrir o menu.',
        welcomeImg: null,
        exit: true,
        exitMsg: '@user saiu do grupo.',
        antiLink: true,
        antiLinkInvisible: true,
        antiStatus: true,
        antiStatusInvisible: true,
        antiSpam: true,
        antiNuke: true,
        antiGolpe: true,
        antiTrava: true,
        ownerProtect: true,
        onlyAdmin: false,
      },
      advs: {},
      blacklist: [],
    };
  }
  return state.groups[groupJid];
}

function addIncident(type, details = {}) {
  state.incidents.push({ id: Date.now(), ts: new Date().toISOString(), type, ...details });
  if (state.incidents.length > 1000) state.incidents = state.incidents.slice(-1000);
  saveState();
}

// ===================== HELPERS DE ID / JID =====================
function normalizeJid(jid) {
  if (!jid) return '';
  const s = String(jid).trim();
  if (!s) return '';
  if (!s.includes('@')) return `${s.split(':')[0]}@s.whatsapp.net`;
  const [u, d] = s.split('@');
  return `${u.split(':')[0]}@${d}`;
}

function digitsOnly(v) {
  return String(v || '').replace(/\D/g, '');
}

function getAllIdsOfParticipant(p) {
  if (!p) return [];
  if (typeof p === 'string') return [normalizeJid(p)].filter(Boolean);
  const out = [];
  for (const v of [p.id, p.jid, p.phoneNumber, p.lid, p.participant, p.participantAlt, p.participantPn]) {
    if (v) {
      const n = normalizeJid(v);
      if (n && !out.includes(n)) out.push(n);
    }
  }
  return out;
}

function getAllDigitsOfParticipant(p) {
  return getAllIdsOfParticipant(p).map(digitsOnly).filter(d => d && d.length >= 7);
}

function participantMatches(p, ...candidates) {
  const pIds = getAllIdsOfParticipant(p);
  const pDigs = getAllDigitsOfParticipant(p);
  for (const cand of candidates.flat()) {
    if (!cand) continue;
    const cn = normalizeJid(cand);
    if (cn && pIds.includes(cn)) return true;
    const cd = digitsOnly(cand);
    if (cd && cd.length >= 7) {
      if (pDigs.some(pd => pd === cd || (pd.length >= 8 && cd.length >= 8 && (pd.endsWith(cd) || cd.endsWith(pd))))) {
        return true;
      }
    }
  }
  return false;
}

function isOwnerJid(jid, sock) {
  if (!jid) return false;
  const ownerD = digitsOnly(CONFIG.OWNER_NUMBER);
  const d = digitsOnly(jid);
  if (ownerD && d && (d === ownerD || d.endsWith(ownerD) || ownerD.endsWith(d))) return true;

  const ownIds = [
    sock?.user?.id,
    sock?.user?.lid,
    sock?.authState?.creds?.me?.id,
    sock?.authState?.creds?.me?.lid,
  ].filter(Boolean).map(normalizeJid);

  if (ownIds.includes(normalizeJid(jid))) return true;
  return false;
}

async function resolveLidToPn(jid, sock) {
  const n = normalizeJid(jid);
  if (!n.endsWith('@lid')) return null;
  try {
    const repo = sock?.signalRepository?.lidMapping;
    if (!repo?.getPNForLID) return null;
    const pn1 = await repo.getPNForLID(n);
    if (pn1) return normalizeJid(pn1);
    const pn2 = await repo.getPNForLID(n.split('@')[0]);
    if (pn2) return normalizeJid(pn2);
  } catch {}
  return null;
}

async function isOwnerAsync(jid, altJid, sock) {
  if (isOwnerJid(jid, sock) || (altJid && isOwnerJid(altJid, sock))) return true;
  for (const c of [jid, altJid].filter(Boolean)) {
    const pn = await resolveLidToPn(c, sock);
    if (pn && isOwnerJid(pn, sock)) return true;
  }
  return false;
}

function isBotJid(jid, sock) {
  if (!jid) return false;
  const n = normalizeJid(jid);
  const ownIds = [
    sock?.user?.id,
    sock?.user?.lid,
    sock?.authState?.creds?.me?.id,
    sock?.authState?.creds?.me?.lid,
  ].filter(Boolean).map(normalizeJid);
  return ownIds.includes(n);
}

// ===================== ADMIN / BOT ADMIN =====================
async function isBotAdminInGroup(sock, groupJid, meta = null) {
  try {
    if (!meta) meta = await sock.groupMetadata(groupJid);
    const botCandidates = [
      sock?.user?.id,
      sock?.user?.lid,
      sock?.authState?.creds?.me?.id,
      sock?.authState?.creds?.me?.lid,
      digitsOnly(sock?.user?.id),
      digitsOnly(sock?.user?.lid),
    ].filter(Boolean);

    for (const p of meta.participants || []) {
      if (participantMatches(p, botCandidates)) {
        if (p.admin === 'admin' || p.admin === 'superadmin') return true;
      }
    }

    const ownerJid = meta.owner || meta.subjectOwner;
    if (ownerJid && participantMatches({ id: ownerJid }, botCandidates)) return true;
    return false;
  } catch (e) {
    logger.warn('isBotAdminInGroup:', e.message);
    return false;
  }
}

async function isUserAdminInGroup(sock, groupJid, jid, altJid = null, meta = null) {
  try {
    if (!meta) meta = await sock.groupMetadata(groupJid);
    for (const p of meta.participants || []) {
      if (participantMatches(p, jid, altJid)) {
        return p.admin === 'admin' || p.admin === 'superadmin';
      }
    }
    return false;
  } catch { return false; }
}

async function findTargetParticipant(sock, groupJid, msg, argsText = '', meta = null) {
  try {
    if (!meta) meta = await sock.groupMetadata(groupJid);
  } catch { return null; }

  const ci = getContextInfo(msg);
  const candidates = [];
  if (ci.participant) candidates.push(ci.participant);
  if (ci.participantAlt) candidates.push(ci.participantAlt);
  if (ci.participantPn) candidates.push(ci.participantPn);
  if (Array.isArray(ci.mentionedJid)) candidates.push(...ci.mentionedJid);

  const text = (argsText || extractText(msg) || '').trim();
  const numMatch = text.match(/\b\d{8,15}\b/);
  if (numMatch) candidates.push(numMatch[0]);
  const atMatch = text.match(/@(\d{8,15})/);
  if (atMatch) candidates.push(atMatch[1]);

  const participants = (meta.participants || []).map(p => ({
    id: p.id,
    phoneNumber: p.phoneNumber || null,
    lid: p.lid || null,
    admin: p.admin || null,
    notify: p.notify || p.name || null,
  }));

  for (const cand of candidates) {
    for (const p of participants) {
      if (participantMatches(p, cand)) {
        return { ...p, mention: formatMentionObj(p) };
      }
    }
    const pn = await resolveLidToPn(cand, sock);
    if (pn) {
      for (const p of participants) {
        if (participantMatches(p, pn)) {
          return { ...p, phoneNumber: p.phoneNumber || pn, mention: formatMentionObj({ ...p, phoneNumber: p.phoneNumber || pn }) };
        }
      }
    }
  }
  return null;
}

async function updateParticipantsSafe(sock, groupJid, target, action) {
  const idsToTry = [];
  for (const v of [target.id, target.phoneNumber, target.lid]) {
    if (v) {
      const n = normalizeJid(v);
      if (n && !idsToTry.includes(n)) idsToTry.push(n);
    }
  }
  for (const jid of idsToTry) {
    try {
      await sock.groupParticipantsUpdate(groupJid, [jid], action);
      return true;
    } catch (e) {
      logger.warn(`Tentativa ${action} com ${jid} falhou: ${e.message}`);
    }
  }
  return false;
}

// ===================== EXTRAÇÃO DE MENSAGEM =====================
function unwrapMessage(m) {
  let cur = m;
  for (let i = 0; i < 8 && cur; i++) {
    if (cur.ephemeralMessage?.message) { cur = cur.ephemeralMessage.message; continue; }
    if (cur.viewOnceMessage?.message) { cur = cur.viewOnceMessage.message; continue; }
    if (cur.viewOnceMessageV2?.message) { cur = cur.viewOnceMessageV2.message; continue; }
    if (cur.viewOnceMessageV2Extension?.message) { cur = cur.viewOnceMessageV2Extension.message; continue; }
    if (cur.documentWithCaptionMessage?.message) { cur = cur.documentWithCaptionMessage.message; continue; }
    break;
  }
  return cur;
}

function getContextInfo(msg) {
  const m = unwrapMessage(msg?.message) || {};
  return m.extendedTextMessage?.contextInfo ||
    m.imageMessage?.contextInfo ||
    m.videoMessage?.contextInfo ||
    m.audioMessage?.contextInfo ||
    m.documentMessage?.contextInfo ||
    m.stickerMessage?.contextInfo ||
    m.buttonsResponseMessage?.contextInfo ||
    m.listResponseMessage?.contextInfo ||
    m.templateButtonReplyMessage?.contextInfo || {};
}

function extractText(msg) {
  const m = unwrapMessage(msg?.message);
  if (!m) return '';
  const parts = [];
  const push = v => { if (typeof v === 'string' && v.trim()) parts.push(v.trim()); };
  push(m.conversation);
  push(m.extendedTextMessage?.text);
  push(m.imageMessage?.caption);
  push(m.videoMessage?.caption);
  push(m.documentMessage?.caption);
  push(m.buttonsResponseMessage?.selectedDisplayText);
  push(m.listResponseMessage?.title);
  push(m.templateButtonReplyMessage?.selectedDisplayText);
  return [...new Set(parts)].join('\n');
}

function formatMentionObj(p) {
  if (!p) return { text: '@participante', jid: null, digits: '' };
  if (typeof p === 'string') {
    const j = normalizeJid(p);
    const d = digitsOnly(j);
    return { text: `@${d}`, jid: j, digits: d };
  }
  const cands = [p.phoneNumber, p.id, p.lid].filter(Boolean).map(normalizeJid);
  const jid = cands.find(j => j.endsWith('@s.whatsapp.net')) || cands[0] || null;
  const digits = jid ? digitsOnly(jid) : '';
  return { text: digits ? `@${digits}` : '@participante', jid, digits };
}

// ===================== LINKS INVISÍVEIS =====================
function sanitizeInvisible(s) {
  return String(s || '')
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\u00AD\u034F\u061C\u180E\u3164\uFFA0]/g, '')
    .normalize('NFKC');
}

function normalizeHomoglyphs(s) {
  return s
    .replace(/[аα]/g, 'a').replace(/[еε]/g, 'e').replace(/[оο]/g, 'o').replace(/[рρ]/g, 'p')
    .replace(/[сϲ]/g, 'c').replace(/[уυ]/g, 'y').replace(/[хχ]/g, 'x').replace(/[іι]/g, 'i')
    .replace(/[ј]/g, 'j').replace(/[ѕ]/g, 's').replace(/[。｡․∙⋅•]/g, '.');
}

function deobfuscateLink(raw) {
  let s = sanitizeInvisible(raw);
  s = normalizeHomoglyphs(s);
  s = s
    .replace(/\s*\[\s*\.\s*\]\s*/g, '.')
    .replace(/\s*\(\s*\.\s*\)\s*/g, '.')
    .replace(/\s*\{\s*\.\s*\}\s*/g, '.')
    .replace(/\s+dot\s+/gi, '.')
    .replace(/\bhxxp(s?)\b/gi, 'http$1')
    .replace(/h\s*t\s*t\s*p\s*s?\s*:\s*\/\s*\/?/gi, m => m.replace(/\s+/g, ''));
  return s;
}

function checkSuspiciousLink(rawText) {
  const raw = String(rawText || '');
  if (!raw.trim()) return { suspicious: false };
  const invisiblePresent = raw !== sanitizeInvisible(raw);
  const clean = deobfuscateLink(raw);

  for (const pat of CONFIG.BLOCKED_INVITE_PATTERNS) {
    const m = clean.match(pat) || raw.match(pat);
    if (m) return { suspicious: true, reason: 'convite_whatsapp', matched: m[0], invisible: invisiblePresent };
  }

  if (/\bhttps?:\/\/\d{1,3}(\.\d{1,3}){3}(:\d+)?(\/\S*)?/i.test(clean)) {
    return { suspicious: true, reason: 'ip_direto', matched: clean.match(/\bhttps?:\/\/\d{1,3}(\.\d{1,3}){3}\S*/i)[0], invisible: invisiblePresent };
  }

  const urls = [];
  const re = /(https?:\/\/[^\s]+)/gi;
  let m;
  while ((m = re.exec(clean))) urls.push(m[1]);

  const bare = /\b(?:www\.)?([a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d+)?(?:\/[^\s]*)?)/gi;
  while ((m = bare.exec(clean))) {
    if (/\.(com|net|org|link|xyz|top|info|io|me|br|co|app|site|online|club|ru|cn|ly|gd|tk|ml|ga|cf|gq)(\/|$|\?)/i.test(m[0])) {
      if (!urls.includes(`http://${m[0]}`)) urls.push(`http://${m[0]}`);
    }
  }

  for (const u of urls) {
    try {
      const host = new URL(u).hostname.replace(/^www\./, '').toLowerCase();
      if (host.includes('xn--')) return { suspicious: true, reason: 'punycode', matched: u, invisible: invisiblePresent };
      if (CONFIG.BLOCKED_DOMAINS.some(d => host === d || host.endsWith('.' + d))) return { suspicious: true, reason: 'encurtador', matched: u, invisible: invisiblePresent };
      if (CONFIG.ALLOWED_DOMAINS.some(d => host === d || host.endsWith('.' + d))) continue;
      return { suspicious: true, reason: 'dominio_nao_permitido', matched: u, invisible: invisiblePresent };
    } catch {}
  }

  if (invisiblePresent && /https?|www\.|chat\.whatsapp|wa\.me|bit\.ly|\.com|\.net|\.br/i.test(clean)) {
    return { suspicious: true, reason: 'link_invisivel', matched: clean.slice(0, 100), invisible: true };
  }
  return { suspicious: false };
}

// ===================== STICKER / MÍDIA =====================
async function bufferToSticker(buf) {
  if (!sharp) return buf;
  return sharp(buf, { animated: true })
    .resize({
      width: 512,
      height: 512,
      fit: 'contain',
      background: { r: 0, g: 0, b: 0, alpha: 0 },
      withoutEnlargement: true,
    })
    .webp({ quality: 85, effort: 4 })
    .toBuffer();
}

async function makeBratSticker(text) {
  if (!sharp) throw new Error('sharp não instalado');
  const escaped = String(text || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const words = escaped.split(/\s+/);
  const lines = [];
  let cur = '';
  for (const w of words) {
    if ((cur + ' ' + w).trim().length > 14) {
      if (cur.trim()) lines.push(cur.trim());
      cur = w;
    } else {
      cur = (cur + ' ' + w).trim();
    }
  }
  if (cur.trim()) lines.push(cur.trim());

  const fontSize = lines.length > 6 ? 42 : lines.length > 3 ? 58 : 76;
  const lineHeight = fontSize * 1.12;
  const startY = 256 - ((lines.length - 1) * lineHeight) / 2;
  const tspans = lines.map((l, i) =>
    `<text x="256" y="${startY + i * lineHeight}" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-weight="bold" font-size="${fontSize}" fill="#111111">${l}</text>`
  ).join('');

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512"><rect width="512" height="512" fill="#ffffff"/>${tspans}</svg>`;
  return sharp(Buffer.from(svg)).webp({ quality: 88 }).toBuffer();
}

async function makeAttpSticker(text) {
  if (!sharp) throw new Error('sharp não instalado');
  const escaped = String(text || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512">
    <defs>
      <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="#032b16"/>
        <stop offset="50%" stop-color="#00b34a"/>
        <stop offset="100%" stop-color="#00140a"/>
      </linearGradient>
    </defs>
    <rect width="512" height="512" fill="url(#bg)"/>
    <text x="256" y="270" text-anchor="middle" font-family="Arial, sans-serif" font-weight="bold" font-size="64" fill="#ffffff" stroke="#a6ff00" stroke-width="3">${escaped}</text>
  </svg>`;
  return sharp(Buffer.from(svg)).webp({ quality: 88 }).toBuffer();
}

function getMediaTarget(msg) {
  const m = unwrapMessage(msg.message);
  if (!m) return null;
  if (m.imageMessage || m.videoMessage || m.stickerMessage || m.audioMessage) {
    return { msg, inner: m };
  }
  const ci = getContextInfo(msg);
  if (ci.quotedMessage) {
    const qMsg = { ...msg, message: ci.quotedMessage };
    const qInner = unwrapMessage(qMsg.message);
    if (qInner && (qInner.imageMessage || qInner.videoMessage || qInner.stickerMessage || qInner.audioMessage)) {
      return { msg: qMsg, inner: qInner };
    }
  }
  return null;
}

function thumbToBuffer(thumb) {
  if (!thumb) return null;
  if (Buffer.isBuffer(thumb)) return thumb;
  if (thumb instanceof Uint8Array) return Buffer.from(thumb);
  return null;
}

async function downloadTarget(target) {
  if (!target?.msg) return null;
  try {
    return await downloadMediaMessage(target.msg, 'buffer', {}, { logger });
  } catch {
    return null;
  }
}

// ===================== MENUS INTERATIVOS =====================
function formatNow() {
  const d = new Date();
  const pad = n => String(n).padStart(2, '0');
  return {
    date: `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}`,
    time: `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`,
  };
}

const ADMIN_POLL_OPTIONS = [
  '🛡️ Moderação',
  '⚙️ Proteções',
  '👋 Boas-vindas',
  '📊 Status do Grupo',
  '🔗 Anti-Link',
  '🌐 Entrar no Grupo',
];

const MEMBER_POLL_OPTIONS = [
  '🎨 Figurinhas',
  '💤 Ausentar / Voltei',
  '📊 Status do Bot',
  '❓ Ajuda / Comandos',
  '🌐 Entrar no Grupo',
];

const pollCache = new Map();

function buildMenuHeader(kind, groupJid, meta) {
  const g = getGroup(groupJid);
  const { date, time } = formatNow();
  const prefix = g.settings.prefix || '/';
  const title = kind === 'adm' ? '🛡️ 𝗠𝗘𝗡𝗨 𝗔𝗗𝗠𝗜𝗡 🛡️' : '💚 𝗠𝗘𝗡𝗨 𝗠𝗘𝗠𝗕𝗥𝗢 💚';
  const membersCount = meta?.participants?.length || 0;
  return [
    '╭━━━〔 ' + title + ' 〕━━━╮',
    `┃ 👋 ${CONFIG.BOT_NAME}`,
    `┃ 📅 ${date} • ⏰ ${time}`,
    `┃ 🔑 Prefixo: ${prefix}`,
    `┃ 👑 Dono: ${CONFIG.OWNER_DISPLAY}`,
    `┃ 👥 Membros: ${membersCount}`,
    '╰━━━━━━━━━━━━━━━━━━',
    '',
    kind === 'adm'
      ? '👇 *Vote na enquete abaixo ou use os botões* para abrir cada seção administrativa.'
      : '👇 *Vote na enquete abaixo ou use os botões* para acessar os comandos de membro.'
  ].join('\n');
}

function buildInteractivePayload(kind) {
  const options = kind === 'adm' ? ADMIN_POLL_OPTIONS : MEMBER_POLL_OPTIONS;
  const nativeButtons = [
    {
      name: 'cta_url',
      buttonParamsJson: JSON.stringify({
        display_text: '🌐 Entrar no Grupo',
        url: GROUP_LINK,
        merchant_url: GROUP_LINK,
      }),
    },
    {
      name: 'quick_reply',
      buttonParamsJson: JSON.stringify({
        display_text: options[0],
        id: `menu:${kind}:0`,
      }),
    },
    {
      name: 'quick_reply',
      buttonParamsJson: JSON.stringify({
        display_text: options[1],
        id: `menu:${kind}:1`,
      }),
    },
  ];

  return {
    interactiveMessage: {
      header: { title: kind === 'adm' ? '🛡️ MENU ADMIN' : '💚 MENU MEMBRO', subtitle: CONFIG.BOT_NAME, hasMediaAttachment: false },
      body: { text: 'Escolha uma opção abaixo ou vote na enquete.' },
      footer: { text: '🛡️ Anti-Roubo Bot • ' + CONFIG.VERSION },
      nativeFlowMessage: {
        buttons: nativeButtons,
        messageParamsJson: JSON.stringify({}),
        messageVersion: 1,
      },
    },
  };
}

async function sendInteractiveMenu(sock, groupJid, kind = 'memb', meta = null, quoted = null) {
  if (!meta) { try { meta = await sock.groupMetadata(groupJid); } catch {} }
  const group = getGroup(groupJid);
  if (meta) {
    group.name = meta.subject || group.name;
    group.membersCount = meta.participants?.length || group.membersCount;
    saveState();
  }

  const header = buildMenuHeader(kind, groupJid, meta);
  const options = kind === 'adm' ? ADMIN_POLL_OPTIONS : MEMBER_POLL_OPTIONS;

  await sock.sendMessage(groupJid, { text: header }, quoted ? { quoted } : {});

  try {
    const pollSent = await sock.sendMessage(groupJid, {
      poll: {
        name: kind === 'adm' ? '🛡️ Selecione a seção ADMIN:' : '💚 Selecione a seção MEMBRO:',
        values: options,
        selectableCount: 1,
      },
    });
    if (pollSent?.key?.id) {
      pollCache.set(pollSent.key.id, { groupJid, kind, message: pollSent.message });
      if (pollCache.size > 300) {
        const first = pollCache.keys().next().value;
        pollCache.delete(first);
      }
    }
  } catch (e) { logger.warn('Enquete falhou:', e.message); }

  try {
    await sock.sendMessage(groupJid, buildInteractivePayload(kind));
  } catch (e) {
    logger.warn('Interactive buttons falhou:', e.message);
    try {
      await sock.sendMessage(groupJid, {
        text: '🔘 *Atalhos:*',
        footer: CONFIG.BOT_NAME,
        buttons: [
          { buttonId: `menu:${kind}:0`, buttonText: { displayText: options[0] }, type: 1 },
          { buttonId: `menu:${kind}:1`, buttonText: { displayText: options[1] }, type: 1 },
        ],
        headerType: 1,
      });
    } catch {}
  }
}

async function sendSectionDetails(sock, groupJid, kind, sectionName, actorJid, meta = null) {
  const g = getGroup(groupJid);
  const prefix = g.settings.prefix || '/';
  if (!meta) { try { meta = await sock.groupMetadata(groupJid); } catch {} }
  const botAdmin = await isBotAdminInGroup(sock, groupJid, meta);
  const actorIsAdmin = await isUserAdminInGroup(sock, groupJid, actorJid, null, meta) || await isOwnerAsync(actorJid, null, sock);

  const header = `📌 *${sectionName}*`;
  const backText = `🔙 Para voltar ao menu use ` + (kind === 'adm' ? `\`${prefix}menuadm\`` : `\`${prefix}menumemb\``);

  if (sectionName.includes('Moderação')) {
    if (!actorIsAdmin) return sock.sendMessage(groupJid, { text: '⛔ Apenas administradores podem ver esta seção.' });
    return sock.sendMessage(groupJid, {
      text: [
        header, '',
        `┃ 🤖 Bot admin: ${botAdmin ? '🟢 Sim' : '🔴 Não'}`,
        `┃ 🔓 Abrir grupo: \`${prefix}abrir\``,
        `┃ 🔒 Fechar grupo: \`${prefix}fechar\``,
        `┃ ⬆️ Promover (responder/@/número): \`${prefix}promover\``,
        `┃ ⬇️ Rebaixar: \`${prefix}rebaixar\``,
        `┃ ❌ Remover: \`${prefix}tirar\``,
        `┃ ⚠️ Advertir: \`${prefix}adv motivo\``,
        `┃ 🧹 Limpar advertências: \`${prefix}limpar-adv\``,
        `┃ ✅ Aceitar todas solicitações: \`${prefix}aceitar\``,
        `┃ 📢 Marcar todos: \`${prefix}hidetag texto\``,
        `┃ 💣 Expulsar todos: \`${prefix}kickall\` (ou \`${prefix}tirar-todos\`)`,
        `┃ 🔗 Link do grupo: \`${prefix}link-grupo\``, '',
        backText
      ].join('\n'),
    });
  }

  if (sectionName.includes('Proteções')) {
    if (!actorIsAdmin) return sock.sendMessage(groupJid, { text: '⛔ Apenas administradores podem ver esta seção.' });
    return sock.sendMessage(groupJid, {
      text: [
        header, '',
        `┃ 🔗 Anti-Link: ${g.settings.antiLink ? '🟢 ON' : '⚪ OFF'} — \`${prefix}antilink 1/0\``,
        `┃ 📡 Anti-Status: ${g.settings.antiStatus ? '🟢 ON' : '⚪ OFF'} — \`${prefix}antistatus 1/0\``,
        `┃ 💬 Anti-Spam: ${g.settings.antiSpam ? '🟢 ON' : '⚪ OFF'} — \`${prefix}antispam 1/0\``,
        `┃ 🛡️ Anti-Nuke: ${g.settings.antiNuke ? '🟢 ON' : '⚪ OFF'} — \`${prefix}antinuke 1/0\``,
        `┃ ⚖️ Anti-Golpe: ${g.settings.antiGolpe ? '🟢 ON' : '⚪ OFF'} — \`${prefix}antigolpe 1/0\``,
        `┃ 🧱 Anti-Trava: ${g.settings.antiTrava ? '🟢 ON' : '⚪ OFF'} — \`${prefix}antitrava 1/0\``,
        `┃ 👑 Vincular grupo: \`${prefix}guard ${CONFIG.GUARD_CODE}\``,
        `┃ 📊 Status: \`${prefix}status ${CONFIG.GUARD_CODE}\``,
        `┃ ⚙️ Configurações: \`${prefix}config ${CONFIG.GUARD_CODE}\``, '',
        backText
      ].join('\n'),
    });
  }

  if (sectionName.includes('Boas-vindas')) {
    if (!actorIsAdmin) return sock.sendMessage(groupJid, { text: '⛔ Apenas administradores podem ver esta seção.' });
    return sock.sendMessage(groupJid, {
      text: [
        header, '',
        `┃ 👋 Boas-vindas: ${g.settings.welcome ? '🟢 ON' : '⚪ OFF'} — \`${prefix}welcome 1/0\``,
        `┃ ✏️ Texto: \`${prefix}setwelcome Bem-vindo @user!\``,
        `┃ 🖼️ Foto de perfil: automática no boas-vindas`,
        `┃ 👋 Saída: ${g.settings.exit ? '🟢 ON' : '⚪ OFF'} — \`${prefix}exit 1/0\``,
        `┃ 📝 Texto atual: ${g.settings.welcomeText}`, '',
        backText
      ].join('\n'),
    });
  }

  if (sectionName.includes('Status do Grupo')) {
    const total = meta?.participants?.length || 0;
    const admins = (meta?.participants || []).filter(p => p.admin === 'admin' || p.admin === 'superadmin').length;
    return sock.sendMessage(groupJid, {
      text: [
        header, '',
        `┃ 🔒 Proteção: ${g.guarded ? '🟢 Ativa' : '⚪ Inativa'}`,
        `┃ 🤖 Bot admin: ${botAdmin ? '🟢 Sim' : '🔴 Não'}`,
        `┃ 🚨 Emergência: ${g.emergency ? '🔴 ' + g.emergencyReason : '🟢 Inativa'}`,
        `┃ 👥 Membros: ${total} (${admins} admins)`,
        `┃ 📋 Incidentes: ${state.incidents.length}`, '',
        backText
      ].join('\n'),
    });
  }

  if (sectionName.includes('Anti-Link')) {
    if (!actorIsAdmin) return sock.sendMessage(groupJid, { text: '⛔ Apenas administradores podem ver esta seção.' });
    return sock.sendMessage(groupJid, {
      text: [
        header, '',
        `┃ Status: ${g.settings.antiLink ? '🟢 Ativo' : '⚪ Inativo'}`,
        `┃ Invisível: ${g.settings.antiLinkInvisible ? '🟢 Ativo' : '⚪ Inativo'}`,
        `┃ Domínios permitidos: ${CONFIG.ALLOWED_DOMAINS.length}`,
        `┃ Domínios bloqueados: ${CONFIG.BLOCKED_DOMAINS.length}`,
        `┃ Alterar: \`${prefix}antilink 1/0\``, '',
        backText
      ].join('\n'),
    });
  }

  if (sectionName.includes('Figurinhas')) {
    return sock.sendMessage(groupJid, {
      text: [
        header, '',
        `┃ 🖼️ Foto/figurinha/vizu única → figurinha: responda com \`${prefix}sticker\``,
        `┃ 🔄 Figurinha → imagem: responda com \`${prefix}toimg\``,
        `┃ 🔤 Texto estilo brat: \`${prefix}brat texto\``,
        `┃ ✨ Texto personalizado: \`${prefix}attp texto\``,
        `┃ ✏️ Renomear: responda figurinha com \`${prefix}rename Pacote | Autor\``,
        `┃ 🎵 Figurinha + áudio: envie imagem/vídeo com \`${prefix}figaudio\` (ou responda áudio)`, '',
        backText
      ].join('\n'),
    });
  }

  if (sectionName.includes('Ausentar')) {
    return sock.sendMessage(groupJid, {
      text: [
        header, '',
        `┃ 💤 \`${prefix}ausentar motivo\` — marca ausência`,
        `┃ ✅ \`${prefix}voltei\` — remove ausência`,
        '┃ Quando alguém te mencionar, o bot avisa o motivo e desde quando está ausente.', '',
        backText
      ].join('\n'),
    });
  }

  if (sectionName.includes('Status do Bot')) {
    return sock.sendMessage(groupJid, {
      text: [
        header, '',
        `┃ ⚙️ ${CONFIG.BOT_NAME} v${CONFIG.VERSION}`,
        `┃ 🔌 WhatsApp: 🟢 Online`,
        `┃ 👑 Dono: ${CONFIG.OWNER_DISPLAY}`,
        `┃ 🛡️ Grupos vinculados: ${Object.values(state.groups).filter(g => g.guarded).length}`, '',
        backText
      ].join('\n'),
    });
  }

  if (sectionName.includes('Ajuda')) {
    return sock.sendMessage(groupJid, {
      text: [
        header, '',
        `┃ 💚 Mande UM comando e aguarde a resposta.`,
        `┃ 🚫 Comandos repetidos/em sequência podem bloquear você do bot.`,
        `┃ 🎨 Figurinhas: \`${prefix}sticker\`, \`${prefix}toimg\`, \`${prefix}brat\`, \`${prefix}attp\`, \`${prefix}rename\`, \`${prefix}figaudio\``,
        `┃ 💤 Ausência: \`${prefix}ausentar motivo\`, \`${prefix}voltei\``,
        `┃ ⚡ Autopromoção: \`${prefix}seradm\` (se o bot for admin)`,
        `┃ ✅ Aceitar solicitações: \`${prefix}aceitar\` (admin)`,
        `┃ 📊 Status: \`${prefix}ping\``, '',
        backText
      ].join('\n'),
    });
  }

  if (sectionName.includes('Entrar no Grupo')) {
    try {
      await sock.sendMessage(groupJid, {
        interactiveMessage: {
          header: { title: '🌐 Grupo Oficial', subtitle: CONFIG.BOT_NAME, hasMediaAttachment: false },
          body: { text: 'Clique no botão abaixo para entrar no grupo.' },
          footer: { text: '🛡️ Anti-Roubo Bot' },
          nativeFlowMessage: {
            buttons: [
              {
                name: 'cta_url',
                buttonParamsJson: JSON.stringify({
                  display_text: '🌐 Entrar no Grupo',
                  url: GROUP_LINK,
                  merchant_url: GROUP_LINK,
                }),
              },
            ],
            messageParamsJson: JSON.stringify({}),
            messageVersion: 1,
          },
        },
      });
    } catch {
      await sock.sendMessage(groupJid, { text: '🌐 Entre no nosso grupo oficial:\n' + GROUP_LINK });
    }
    return;
  }

  await sock.sendMessage(groupJid, { text: header + '\n\n' + backText });
}

// ===================== RATE LIMIT =====================
const CMD_WINDOW_MS = 2500;
function checkRateLimit(userJid, text) {
  const u = normalizeJid(userJid);
  const w = state.warnings[u] || { count: 0, blocked: false, lastTs: 0, lastText: '' };
  if (w.blocked) return { blocked: true, warn: w.count };

  const now = Date.now();
  const clean = String(text || '').trim().toLowerCase();
  const tooFast = w.lastTs && now - w.lastTs < CMD_WINDOW_MS;
  const repeated = w.lastText && clean === w.lastText && now - w.lastTs < 8000;

  if (tooFast || repeated) {
    w.count += 1;
    w.lastTs = now;
    w.lastText = clean;
    if (w.count >= 3) {
      w.blocked = true;
      state.warnings[u] = w;
      saveState();
      return { blocked: true, warn: w.count };
    }
    state.warnings[u] = w;
    saveState();
    return { blocked: false, warn: w.count };
  }

  w.lastTs = now;
  w.lastText = clean;
  state.warnings[u] = w;
  saveState();
  return { blocked: false, warn: 0 };
}

// ===================== AUSÊNCIAS =====================
function checkAbsentMention(groupJid, msg) {
  const g = state.absences[groupJid] || {};
  const ci = getContextInfo(msg);
  const mentions = new Set();
  if (Array.isArray(ci.mentionedJid)) ci.mentionedJid.forEach(j => mentions.add(normalizeJid(j)));
  if (ci.participant) mentions.add(normalizeJid(ci.participant));

  const hits = [];
  for (const [u, data] of Object.entries(g)) {
    const un = normalizeJid(u);
    const ud = digitsOnly(u);
    for (const m of mentions) {
      if (m === un || digitsOnly(m) === ud) {
        hits.push({
          user: u,
          mentionText: `@${ud}`,
          reason: data.reason || 'Não informado',
          since: data.since,
        });
        break;
      }
    }
  }
  return hits;
}

// ===================== BOAS-VINDAS COM FOTO DE PERFIL =====================
async function buildWelcomeMessage(sock, groupJid, group, settings, meta, p) {
  const mention = formatMentionObj(p);
  const { date, time } = formatNow();
  const groupName = meta?.subject || group.name || 'Grupo';
  const totalMembers = meta?.participants?.length || group.membersCount || 0;
  const prefix = settings.prefix || '/';

  const caption = [
    '✦══════════════✦',
    '💚 𝗕𝗘𝗠-𝗩𝗜𝗡𝗗𝗢(𝗔) 💚',
    '✦════════════════✦',
    '',
    `👋 Olá ${mention.text}! Seja bem-vindo(a) ao grupo!`,
    '',
    '╭━━━〔 📌 INFORMAÇÕES 〕━━━╮',
    `┃ 🏷️ Grupo: ${groupName}`,
    `┃ 👥 Membros: ${totalMembers}`,
    `┃ 📅 Data: ${date} • ⏰ ${time}`,
    `┃ 🔑 Prefixo: ${prefix}`,
    `┃ 👑 Dono: ${CONFIG.OWNER_DISPLAY}`,
    '╰━━━━━━━━━━━━━━━━━━',
    '',
    (settings.welcomeText || 'Use o prefixo / para abrir o menu.')
      .replace(/@user/g, mention.text),
    '',
    `💚 Digite *${prefix}menumemb* ou *${prefix}menu* para ver os comandos.`
  ].join('\n');

  const mentionJid = mention.jid || normalizeJid(p.id || p.phoneNumber || p.lid);

  let imageBuf = null;
  try {
    let ppUrl = null;
    try { ppUrl = await sock.profilePictureUrl(mentionJid, 'image'); } catch {}
    if (!ppUrl) {
      try { ppUrl = await sock.profilePictureUrl(groupJid, 'image'); } catch {}
    }
    if (ppUrl) {
      const res = await fetch(ppUrl);
      if (res.ok) {
        const ab = await res.arrayBuffer();
        imageBuf = Buffer.from(ab);
      }
    }
  } catch {}

  return { caption, imageBuf, mentionJid };
}

// ===================== WHATSAPP SOCKET =====================
let sock = null;
let reconnectAttempts = 0;
const MAX_RECONNECT = 5;

async function startSock() {
  const { state: authState, saveCreds } = await useMultiFileAuthState(CONFIG.AUTH_DIR);
  const { version } = await fetchLatestBaileysVersion();

  sock = makeWASocket({
    version,
    auth: {
      creds: authState.creds,
      keys: makeCacheableSignalKeyStore(authState.keys, logger),
    },
    logger,
    printQRInTerminal: false,
    browser: ['Chrome', 'Chrome', '1.0.0'],
    syncFullHistory: false,
    markOnlineOnConnect: false,
  });

  telegram.setSocket(sock);
  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
    if (qr && !sock.authState.creds.registered) {
      logger.info('📱 QR recebido. Aguardando /pair via Telegram.');
      telegram.notifyOwner('📱 *WhatsApp aguardando pareamento*\nEnvie /pair <número DDI+DDD>');
    }
    if (connection === 'open') {
      logger.info(`✅ Conectado ao WhatsApp como ${sock.user?.id}`);
      reconnectAttempts = 0;
      telegram.notifyOwner(`✅ *WhatsApp conectado!*\nConta: ${sock.user?.id || 'ok'}`);
    }
    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode;
      logger.warn(`🔌 Conexão fechada. Código: ${code}`);
      if (code === DisconnectReason.loggedOut) {
        telegram.notifyOwner('🚫 Sessão encerrada (loggedOut). Apague auth_info_baileys e use /pair.');
        return;
      }
      if (code === DisconnectReason.restartRequired) { await startSock(); return; }
      if (reconnectAttempts < MAX_RECONNECT) {
        reconnectAttempts++;
        const wait = Math.min(5000 * reconnectAttempts, 30000);
        logger.warn(`⏳ Reconectando em ${wait / 1000}s...`);
        await delay(wait);
        await startSock();
      } else {
        logger.error('❌ Máximo de reconexões atingido.');
        process.exit(1);
      }
    }
  });

  // ===================== POLL UPDATES =====================
  sock.ev.on('messages.update', async updates => {
    for (const update of updates) {
      if (!update.pollUpdates) continue;
      try {
        const pollUpdateKey = update.pollUpdates[0]?.pollUpdateMessageKey?.id || update.key?.id;
        const cached = pollUpdateKey ? pollCache.get(pollUpdateKey) : null;
        if (!cached) continue;
        if (typeof getAggregateVotesInPollMessage !== 'function') continue;

        const votes = getAggregateVotesInPollMessage({
          message: cached.message,
          pollUpdates: update.pollUpdates,
        });

        const voter = update.key?.participant || update.key?.remoteJid;
        let chosenName = null;
        for (const v of votes) {
          if ((v.voters || []).some(vj => participantMatches({ id: vj }, voter))) {
            chosenName = v.name;
            break;
          }
        }
        if (!chosenName) {
          const any = votes.find(v => (v.voters || []).length > 0);
          chosenName = any?.name;
        }
        if (!chosenName) continue;

        const targetGroup = cached.groupJid || update.key?.remoteJid;
        if (!targetGroup || !targetGroup.endsWith('@g.us')) continue;

        await sendSectionDetails(sock, targetGroup, cached.kind, chosenName, voter);
      } catch (e) { logger.warn('poll update:', e.message); }
    }
  });

  // ===================== MENSAGENS =====================
  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;

    for (const msg of messages) {
      try {
        if (!msg.message) continue;
        const remoteJid = msg.key.remoteJid;
        if (!remoteJid) continue;
        const fromMe = Boolean(msg.key.fromMe);
        const text = extractText(msg);
        const participant = msg.key.participant || (fromMe ? (sock.user?.id || sock.user?.lid) : remoteJid);
        const participantAlt = msg.key.participantAlt || null;

        if (msg.message.pollUpdateMessage) {
          const pollUpdateKey = msg.message.pollUpdateMessage.pollCreationMessageKey?.id;
          const cached = pollUpdateKey ? pollCache.get(pollUpdateKey) : null;
          if (cached && typeof getAggregateVotesInPollMessage === 'function') {
            try {
              const votes = getAggregateVotesInPollMessage({
                message: cached.message,
                pollUpdates: [msg.message.pollUpdateMessage],
              });
              const chosen = votes.find(v => (v.voters || []).some(vj => participantMatches({ id: vj }, participant)))
                || votes.find(v => (v.voters || []).length > 0);
              if (chosen) {
                await sendSectionDetails(sock, cached.groupJid || remoteJid, cached.kind, chosen.name, participant);
              }
            } catch {}
          }
          continue;
        }

        const btnId = msg.message?.buttonsResponseMessage?.selectedButtonId
          || msg.message?.listResponseMessage?.singleSelectReply?.selectedRowId
          || msg.message?.interactiveResponseMessage?.nativeFlowResponseMessage?.paramsJson;
        if (btnId && remoteJid.endsWith('@g.us')) {
          let parsed = btnId;
          if (typeof btnId === 'string' && btnId.startsWith('{')) {
            try { parsed = JSON.parse(btnId).id || ''; } catch {}
          }
          if (typeof parsed === 'string' && parsed.startsWith('menu:')) {
            const [, kind, idxStr] = parsed.split(':');
            const options = kind === 'adm' ? ADMIN_POLL_OPTIONS : MEMBER_POLL_OPTIONS;
            const idx = parseInt(idxStr, 10);
            if (options[idx]) {
              await sendSectionDetails(sock, remoteJid, kind, options[idx], participant);
              continue;
            }
          }
        }

        if (remoteJid === 'status@broadcast') {
          if (fromMe || !text) continue;
          const chk = checkSuspiciousLink(text);
          if (chk.suspicious) {
            addIncident('STATUS_SUSPICIOUS_LINK', { sender: participant, reason: chk.reason, matched: chk.matched });
            telegram.notifyOwner(`📡 *Anti-Status:* link suspeito no status de ${participant}\nMotivo: ${chk.reason}`);
          }
          continue;
        }

        if (!remoteJid.endsWith('@g.us')) continue;
        const groupJid = remoteJid;
        const group = getGroup(groupJid);
        const settings = group.settings;
        let meta = null;
        try { meta = await sock.groupMetadata(groupJid); } catch { continue; }

        group.name = meta.subject || group.name;
        group.membersCount = meta.participants?.length || group.membersCount;

        const senderIsOwner = fromMe || await isOwnerAsync(participant, participantAlt, sock);
        const senderIsBot = fromMe || isBotJid(participant, sock);
        const senderIsAdmin = senderIsOwner || await isUserAdminInGroup(sock, groupJid, participant, participantAlt, meta);

        const botAdminNow = await isBotAdminInGroup(sock, groupJid, meta);
        group.botIsAdmin = botAdminNow;
        saveState();

        if (settings.antiStatus && msg.message?.groupStatusMessageV2 && !senderIsOwner && !senderIsBot) {
          const stText = extractText(msg);
          const chk = checkSuspiciousLink(stText);
          if (chk.suspicious || settings.antiStatusInvisible) {
            try {
              await sock.sendMessage(groupJid, {
                delete: { remoteJid: groupJid, fromMe: false, id: msg.key.id, participant: msg.key.participant }
              });
            } catch {}
            addIncident('ANTI_STATUS_GROUP', { groupJid, sender: participant, reason: chk.reason || 'status_grupo' });
          }
        }

        const absentList = checkAbsentMention(groupJid, msg);
        if (absentList.length) {
          const mentions = absentList.map(a => normalizeJid(a.user));
          const lines = absentList.map(a =>
            `${a.mentionText} está ausente.\n📝 Motivo: ${a.reason}\n🕒 Desde: ${new Date(a.since).toLocaleString('pt-BR')}`
          );
          await sock.sendMessage(groupJid, {
            text: `💤 *Aviso de Ausência*\n\n${lines.join('\n\n')}`,
            mentions
          }, { quoted: msg });
        }

        const prefix = settings.prefix || '/';
        const isCommand = text && (text === prefix || text.startsWith(prefix));
        if (isCommand && !senderIsOwner && !senderIsBot) {
          const rate = checkRateLimit(participant, text);
          if (rate.blocked) {
            addIncident('BOT_BLOCKED_ABUSE', { groupJid, sender: participant });
            continue;
          }
          if (rate.warn) {
            await sock.sendMessage(groupJid, {
              text: `⚠️ *Aviso ${rate.warn}/2*\nNão mande comandos em sequência ou repetidos. No próximo você será bloqueado do bot.`,
            }, { quoted: msg });
            continue;
          }
        }

        if (isCommand) {
          const handled = await handleCommand({
            sock, msg, groupJid, group, settings, meta, text,
            participant, participantAlt, fromMe, senderIsOwner, senderIsBot, senderIsAdmin, botAdminNow,
          });
          if (handled) continue;
        }

        if (!group.guarded || senderIsOwner || senderIsBot) continue;

        if (text && (settings.antiLink || settings.antiLinkInvisible)) {
          const chk = checkSuspiciousLink(text);
          if (chk.suspicious) {
            const key = `links:${groupJid}:${normalizeJid(participant)}`;
            const now = Date.now();
            state[key] = (state[key] || []).filter(t => now - t < 10000);
            state[key].push(now);
            saveState();
            const linkCount = state[key].length;

            try {
              await sock.sendMessage(groupJid, {
                delete: { remoteJid: groupJid, fromMe: false, id: msg.key.id, participant: msg.key.participant }
              });
            } catch {}

            addIncident('ANTI_LINK', { groupJid, sender: participant, reason: chk.reason, matched: chk.matched, invisible: chk.invisible, isAdmin: senderIsAdmin });
            telegram.notifyIncident('ANTI_LINK', { group: group.name || groupJid, sender: participant, reason: chk.reason });

            const u = normalizeJid(participant);
            group.advs[u] = (group.advs[u] || 0) + 1;
            saveState();

            if (linkCount >= 2 || senderIsAdmin) {
              if (group.advs[u] >= 3 || linkCount >= 3) {
                if (botAdminNow) {
                  const targetP = (meta.participants || []).find(p => participantMatches(p, participant, participantAlt)) || { id: participant };
                  if (senderIsAdmin) await updateParticipantsSafe(sock, groupJid, targetP, 'demote');
                  else await updateParticipantsSafe(sock, groupJid, targetP, 'remove');
                  delete group.advs[u];
                  saveState();
                  const mention = formatMentionObj(targetP);
                  await sock.sendMessage(groupJid, {
                    text: `🚫 ${mention.text} excedeu o limite de links suspeitos e foi ${senderIsAdmin ? 'rebaixado' : 'removido'}.`,
                    mentions: mention.jid ? [mention.jid] : []
                  });
                }
              } else {
                const mention = formatMentionObj(participant);
                await sock.sendMessage(groupJid, {
                  text: `⚠️ Link suspeito/invisível detectado (${chk.reason}). Strike ${group.advs[u]}/3.`,
                  mentions: mention.jid ? [mention.jid] : []
                });
              }
            }
            continue;
          }
        }

        if (settings.antiTrava && !senderIsAdmin && !senderIsOwner) {
          const rawLen = JSON.stringify(msg.message || {}).length;
          if (rawLen > 60000 || (text && text.length > 15000)) {
            try {
              await sock.sendMessage(groupJid, {
                delete: { remoteJid: groupJid, fromMe: false, id: msg.key.id, participant: msg.key.participant }
              });
            } catch {}
            addIncident('ANTITRAVA', { groupJid, sender: participant });
            continue;
          }
        }

        if (settings.antiSpam && text) {
          const key = `spam:${groupJid}:${normalizeJid(participant)}`;
          const now = Date.now();
          state[key] = (state[key] || []).filter(t => now - t < 8000);
          state[key].push(now);
          saveState();
          if (state[key].length >= 6) {
            try {
              await sock.sendMessage(groupJid, {
                delete: { remoteJid: groupJid, fromMe: false, id: msg.key.id, participant: msg.key.participant }
              });
            } catch {}
            addIncident('ANTI_SPAM', { groupJid, sender: participant });
            state[key] = [];
            saveState();
          }
        }

      } catch (e) {
        logger.error('messages.upsert:', e.message);
      }
    }
  });

  // ===================== PARTICIPANTES =====================
  sock.ev.on('group-participants.update', async update => {
    try {
      const { id: groupJid, action, author, participants } = update;
      if (!groupJid?.endsWith('@g.us')) return;
      const group = getGroup(groupJid);
      const settings = group.settings;
      let meta = null;
      try { meta = await sock.groupMetadata(groupJid); } catch {}

      if (meta) {
        group.name = meta.subject || group.name;
        group.membersCount = meta.participants?.length || group.membersCount;
      }

      const authorIsOwner = author ? await isOwnerAsync(author, null, sock) : false;
      const authorIsBot = author ? isBotJid(author, sock) : false;
      const botAdmin = await isBotAdminInGroup(sock, groupJid, meta);
      group.botIsAdmin = botAdmin;
      saveState();

      const affectedRaw = (participants || []).map(p =>
        typeof p === 'string' ? { id: p } : { id: p.id, phoneNumber: p.phoneNumber, lid: p.lid }
      );

      if (action === 'add') {
        for (const p of affectedRaw) {
          const metaP = (meta?.participants || []).find(mp => participantMatches(mp, p.id, p.phoneNumber, p.lid)) || p;
          if (!settings.welcome) continue;

          const built = await buildWelcomeMessage(sock, groupJid, group, settings, meta, metaP);
          try {
            if (built.imageBuf) {
              await sock.sendMessage(groupJid, {
                image: built.imageBuf,
                caption: built.caption,
                mentions: built.mentionJid ? [built.mentionJid] : [],
              });
            } else {
              await sock.sendMessage(groupJid, {
                text: built.caption,
                mentions: built.mentionJid ? [built.mentionJid] : [],
              });
            }
          } catch (e) {
            await sock.sendMessage(groupJid, { text: built.caption, mentions: built.mentionJid ? [built.mentionJid] : [] }).catch(() => {});
          }
        }
      }

      if (action === 'remove') {
        for (const p of affectedRaw) {
          if (settings.exit) {
            const mention = formatMentionObj(p);
            const txt = (settings.exitMsg || '@user saiu do grupo.').replace(/@user/g, mention.text);
            await sock.sendMessage(groupJid, {
              text: `👋 ${txt}`,
              mentions: mention.jid ? [mention.jid] : []
            }).catch(() => {});
          }
        }
        if (group.guarded && settings.antiNuke && author && !authorIsOwner && !authorIsBot) {
          trackNuke(groupJid, group, 'remove', author, affectedRaw, botAdmin);
        }
      }

      if (action === 'demote') {
        if (group.guarded && author && !authorIsOwner && !authorIsBot) {
          const ownerAffected = affectedRaw.some(p => isOwnerJid(p.id, sock) || isOwnerJid(p.phoneNumber, sock));
          if (ownerAffected && settings.ownerProtect) {
            group.emergency = true;
            group.emergencyReason = 'owner_demoted';
            saveState();
            if (botAdmin) {
              const botId = sock.user?.id;
              const botMetaP = (meta?.participants || []).find(p => participantMatches(p, botId, sock.user?.lid));
              if (botMetaP) await updateParticipantsSafe(sock, groupJid, botMetaP, 'promote');
              const authorMetaP = (meta?.participants || []).find(p => participantMatches(p, author)) || { id: author };
              await updateParticipantsSafe(sock, groupJid, authorMetaP, 'demote');
            }
            await sock.sendMessage(groupJid, {
              text: '🚨 *TENTATIVA DE ROUBO DO GRUPO*: o dono foi rebaixado por admin não autorizado. Cargo restaurado e infrator rebaixado.'
            }).catch(() => {});
            telegram.notifyOwner(`🚨 Dono rebaixado no grupo ${group.name || groupJid} por ${author}`);
            addIncident('OWNER_DEMOTED', { groupJid, author });
            return;
          }

          if (settings.antiGolpe) {
            group.emergency = true;
            group.emergencyReason = 'anti_golpe_demote';
            saveState();
            if (botAdmin) {
              for (const p of affectedRaw) {
                const mp = (meta?.participants || []).find(x => participantMatches(x, p.id, p.phoneNumber, p.lid)) || p;
                await updateParticipantsSafe(sock, groupJid, mp, 'promote');
              }
              const authorMetaP = (meta?.participants || []).find(p => participantMatches(p, author)) || { id: author };
              await updateParticipantsSafe(sock, groupJid, authorMetaP, 'demote');
            }
            await sock.sendMessage(groupJid, {
              text: '🚨 *ANTI-GOLPE*: administrador rebaixado sem autorização. Cargos restaurados e infrator rebaixado.'
            }).catch(() => {});
            telegram.notifyOwner(`🚨 Anti-golpe no grupo ${group.name || groupJid}. Autor: ${author}`);
            addIncident('ANTI_GOLPE_DEMOTE', { groupJid, author });
          }
        }
      }

      if (action === 'promote') {
        if (group.guarded && author && !authorIsOwner && !authorIsBot && settings.antiGolpe) {
          addIncident('UNAUTHORIZED_PROMOTE', { groupJid, author, affected: affectedRaw.map(p => p.id) });
          await sock.sendMessage(groupJid, {
            text: `⚠️ *Promoção não autorizada* por ${author}. Apenas o dono deve promover administradores.`
          }).catch(() => {});
          if (botAdmin && group.emergency) {
            for (const p of affectedRaw) {
              const mp = (meta?.participants || []).find(x => participantMatches(x, p.id, p.phoneNumber, p.lid)) || p;
              await updateParticipantsSafe(sock, groupJid, mp, 'demote');
            }
          }
        }
      }
    } catch (e) {
      logger.error('group-participants:', e.message);
    }
  });
}

// ===================== NUKE TRACKER =====================
const nukeWindow = new Map();
function trackNuke(groupJid, group, action, author, affectedRaw, botAdmin) {
  const key = `${groupJid}:${normalizeJid(author)}`;
  const now = Date.now();
  const arr = (nukeWindow.get(key) || []).filter(t => now - t < 60000);
  arr.push(now);
  nukeWindow.set(key, arr);
  if (arr.length >= 3) {
    group.emergency = true;
    group.emergencyReason = 'anti_nuke';
    saveState();
    if (botAdmin) {
      updateParticipantsSafe(sock, groupJid, { id: author }, 'demote').catch(() => {});
    }
    sock.sendMessage(groupJid, {
      text: '🚨 *ANTI-NUKE*: remoções em massa detectadas. Modo de emergência ativado e infrator rebaixado.'
    }).catch(() => {});
    telegram.notifyOwner(`🚨 Anti-Nuke no grupo ${group.name || groupJid}. Autor: ${author}`);
    addIncident('ANTI_NUKE', { groupJid, author, count: arr.length });
    nukeWindow.delete(key);
  }
}

// ===================== HANDLER DE COMANDOS =====================
async function handleCommand(ctx) {
  const {
    sock, msg, groupJid, group, settings, meta, text,
    participant, participantAlt, fromMe, senderIsOwner, senderIsBot, senderIsAdmin, botAdminNow,
  } = ctx;

  const prefix = settings.prefix || '/';
  const clean = text.trim();
  const rawBody = clean === prefix ? '' : clean.slice(prefix.length).trim();
  const parts = rawBody.split(/\s+/);
  const cmd = parts[0] ? parts[0].toLowerCase() : '';
  const args = parts.slice(1).join(' ').trim();

  if (clean === prefix || ['menu', 'menumemb', 'menuppp'].includes(cmd)) {
    await sendInteractiveMenu(sock, groupJid, 'memb', meta, msg);
    return true;
  }

  if (['menuadm', 'menuadms', 'menuadmin'].includes(cmd)) {
    if (!senderIsAdmin && !senderIsOwner) {
      await sock.sendMessage(groupJid, { text: '⛔ Você não tem autorização para executar comandos administrativos.' }, { quoted: msg });
      return true;
    }
    await sendInteractiveMenu(sock, groupJid, 'adm', meta, msg);
    return true;
  }

  if (cmd === 'ping') {
    await sock.sendMessage(groupJid, {
      text: `🏓 Pong!\n⚙️ ${CONFIG.BOT_NAME} v${CONFIG.VERSION}\n🤖 Bot admin: ${botAdminNow ? '🟢 Sim' : '🔴 Não'}\n🔌 Online`
    }, { quoted: msg });
    return true;
  }

  if (cmd === 'info') {
    await sock.sendMessage(groupJid, {
      text: `ℹ️ *Ajuda*\nUse ${prefix}menumemb para comandos de membro e ${prefix}menuadm para administração.`
    }, { quoted: msg });
    return true;
  }

  if (cmd === 'ausentar' || cmd === 'ausente') {
    const u = normalizeJid(participant);
    if (!state.absences[groupJid]) state.absences[groupJid] = {};
    state.absences[groupJid][u] = {
      reason: args || 'Sem motivo informado',
      since: Date.now(),
    };
    saveState();
    const mention = formatMentionObj(participant);
    await sock.sendMessage(groupJid, {
      text: `💤 Ausência registrada para ${mention.text}.\n📝 Motivo: ${args || 'Sem motivo informado'}\nQuando alguém te mencionar, avisarei.`,
      mentions: mention.jid ? [mention.jid] : []
    }, { quoted: msg });
    return true;
  }

  if (cmd === 'voltei' || cmd === 'voltar') {
    const u = normalizeJid(participant);
    if (state.absences[groupJid]?.[u]) {
      delete state.absences[groupJid][u];
      saveState();
      const mention = formatMentionObj(participant);
      await sock.sendMessage(groupJid, {
        text: `✅ ${mention.text} voltou! Ausência removida.`,
        mentions: mention.jid ? [mention.jid] : []
      }, { quoted: msg });
    } else {
      await sock.sendMessage(groupJid, { text: 'ℹ️ Você não estava marcado como ausente.' }, { quoted: msg });
    }
    return true;
  }

  if (cmd === 'brat') {
    if (!args) { await sock.sendMessage(groupJid, { text: '❌ Use: /brat texto' }, { quoted: msg }); return true; }
    try {
      const st = await makeBratSticker(args);
      await sock.sendMessage(groupJid, { sticker: st }, { quoted: msg });
    } catch (e) { await sock.sendMessage(groupJid, { text: `❌ Falha ao criar figurinha: ${e.message}` }, { quoted: msg }); }
    return true;
  }

  if (cmd === 'attp') {
    if (!args) { await sock.sendMessage(groupJid, { text: '❌ Use: /attp texto' }, { quoted: msg }); return true; }
    try {
      const st = await makeAttpSticker(args);
      await sock.sendMessage(groupJid, { sticker: st }, { quoted: msg });
    } catch (e) { await sock.sendMessage(groupJid, { text: `❌ Falha: ${e.message}` }, { quoted: msg }); }
    return true;
  }

  if (['sticker', 'fig', 's'].includes(cmd)) {
    const target = getMediaTarget(msg);
    if (!target) {
      await sock.sendMessage(groupJid, { text: '❌ Responda a uma imagem, vídeo, figurinha ou visualização única com /sticker.' }, { quoted: msg });
      return true;
    }
    try {
      const inner = target.inner;
      const buffer = await downloadTarget(target);

      if (inner.imageMessage && buffer) {
        const st = await bufferToSticker(buffer);
        await sock.sendMessage(groupJid, { sticker: st }, { quoted: msg });
      } else if (inner.stickerMessage && buffer) {
        await sock.sendMessage(groupJid, { sticker: buffer }, { quoted: msg });
      } else if (inner.videoMessage) {
        const thumb = thumbToBuffer(inner.videoMessage.jpegThumbnail) || buffer;
        if (thumb) {
          const st = await bufferToSticker(thumb);
          await sock.sendMessage(groupJid, { sticker: st }, { quoted: msg });
        } else {
          await sock.sendMessage(groupJid, { text: '❌ Não foi possível extrair imagem do vídeo.' }, { quoted: msg });
        }
      } else {
        await sock.sendMessage(groupJid, { text: '❌ Tipo não suportado para figurinha.' }, { quoted: msg });
      }
    } catch (e) {
      await sock.sendMessage(groupJid, { text: `❌ Falha: ${e.message}` }, { quoted: msg });
    }
    return true;
  }

  if (cmd === 'toimg' || cmd === 'toimage') {
    const target = getMediaTarget(msg);
    if (!target) { await sock.sendMessage(groupJid, { text: '❌ Responda a uma figurinha com /toimg.' }, { quoted: msg }); return true; }
    try {
      const inner = target.inner;
      if (!inner.stickerMessage && !inner.imageMessage) {
        await sock.sendMessage(groupJid, { text: '❌ Responda a uma figurinha ou imagem.' }, { quoted: msg });
        return true;
      }
      const buffer = await downloadTarget(target);
      if (!buffer) throw new Error('download vazio');
      const png = sharp ? await sharp(buffer).png().toBuffer() : buffer;
      await sock.sendMessage(groupJid, { image: png, caption: '✅ Convertido por Anti-Roubo Bot' }, { quoted: msg });
    } catch (e) {
      await sock.sendMessage(groupJid, { text: `❌ Falha: ${e.message}` }, { quoted: msg });
    }
    return true;
  }

  if (cmd === 'rename') {
    const target = getMediaTarget(msg);
    if (!target) { await sock.sendMessage(groupJid, { text: '❌ Responda a uma figurinha/imagem com: /rename Pacote | Autor' }, { quoted: msg }); return true; }
    try {
      const buffer = await downloadTarget(target);
      if (!buffer) throw new Error('download vazio');
      const st = await bufferToSticker(buffer);
      await sock.sendMessage(groupJid, { sticker: st }, { quoted: msg });
    } catch (e) {
      await sock.sendMessage(groupJid, { text: `❌ Falha: ${e.message}` }, { quoted: msg });
    }
    return true;
  }

  if (cmd === 'figaudio' || cmd === 'figsom' || cmd === 'fogaudio') {
    const currentInner = unwrapMessage(msg.message);
    const ci = getContextInfo(msg);
    const quotedMsg = ci.quotedMessage ? { ...msg, message: ci.quotedMessage } : null;
    const quotedInner = quotedMsg ? unwrapMessage(quotedMsg.message) : null;

    const visualTarget =
      currentInner?.imageMessage || currentInner?.videoMessage
        ? { msg, inner: currentInner }
        : quotedInner?.imageMessage || quotedInner?.videoMessage
          ? { msg: quotedMsg, inner: quotedInner }
          : null;

    const audioTarget =
      quotedInner?.audioMessage
        ? { msg: quotedMsg, inner: quotedInner }
        : currentInner?.audioMessage
          ? { msg, inner: currentInner }
          : null;

    if (!visualTarget) {
      await sock.sendMessage(groupJid, {
        text: '❌ Envie/responda uma imagem ou vídeo com `/figaudio` (e cite um áudio, se tiver).'
      }, { quoted: msg });
      return true;
    }

    try {
      const vInner = visualTarget.inner;
      let stickerBuf = null;

      if (vInner.imageMessage) {
        const imgBuf = await downloadTarget(visualTarget);
        if (imgBuf) stickerBuf = await bufferToSticker(imgBuf);
      } else if (vInner.videoMessage) {
        const thumb = thumbToBuffer(vInner.videoMessage.jpegThumbnail);
        if (thumb) stickerBuf = await bufferToSticker(thumb);
      }

      if (stickerBuf) {
        await sock.sendMessage(groupJid, { sticker: stickerBuf }, { quoted: msg });
      }

      if (audioTarget) {
        const audBuf = await downloadTarget(audioTarget);
        if (audBuf) {
          await sock.sendMessage(groupJid, {
            audio: audBuf,
            mimetype: audioTarget.inner.audioMessage?.mimetype || 'audio/mp4',
            ptt: false,
          }, { quoted: msg });
        }
      } else if (vInner.videoMessage) {
        const vidBuf = await downloadTarget(visualTarget);
        if (vidBuf) {
          await sock.sendMessage(groupJid, { video: vidBuf, gifPlayback: false }, { quoted: msg });
        }
      } else {
        await sock.sendMessage(groupJid, {
          text: 'ℹ️ Figurinha criada da imagem. Para enviar áudio junto, responda a um áudio com `/figaudio`.'
        }, { quoted: msg });
      }
    } catch (e) {
      await sock.sendMessage(groupJid, { text: `❌ Falha: ${e.message}` }, { quoted: msg });
    }
    return true;
  }

  if (cmd === 'sugestao' || cmd === 'bug') {
    telegram.notifyOwner(`📩 *${cmd.toUpperCase()}* de ${participant}\nGrupo: ${group.name || groupJid}\nTexto: ${args || '(vazio)'}`);
    await sock.sendMessage(groupJid, {
      text: `✅ ${cmd === 'bug' ? 'Bug reportado' : 'Sugestão enviada'} ao proprietário. Obrigado!`
    }, { quoted: msg });
    return true;
  }

  if (cmd === 'seradm') {
    if (fromMe) { await sock.sendMessage(groupJid, { text: '✅ A conta do bot/dono já é admin.' }, { quoted: msg }); return true; }
    if (!botAdminNow) { await sock.sendMessage(groupJid, { text: '❌ O bot precisa ser administrador para promover alguém.' }, { quoted: msg }); return true; }
    if (senderIsAdmin) { await sock.sendMessage(groupJid, { text: '✅ Você já é administrador.' }, { quoted: msg }); return true; }

    const metaP = (meta?.participants || []).find(p => participantMatches(p, participant, participantAlt)) || { id: participant };
    const ok = await updateParticipantsSafe(sock, groupJid, metaP, 'promote');
    const mention = formatMentionObj(metaP);
    await sock.sendMessage(groupJid, {
      text: ok ? `✅ ${mention.text} agora é administrador via /seradm.` : '❌ Falha ao promover.',
      mentions: mention.jid ? [mention.jid] : []
    }, { quoted: msg });
    return true;
  }

  if (['guard', 'status', 'config'].includes(cmd)) {
    if (!senderIsOwner) {
      await sock.sendMessage(groupJid, { text: '⛔ Você não tem autorização para executar comandos.' }, { quoted: msg });
      return true;
    }
    if (cmd === 'guard') {
      if (args !== CONFIG.GUARD_CODE) {
        await sock.sendMessage(groupJid, { text: `❌ Código inválido. Use: /guard ${CONFIG.GUARD_CODE}` }, { quoted: msg });
        return true;
      }
      group.guarded = true;
      group.boundAt = new Date().toISOString();
      group.botIsAdmin = botAdminNow;
      group.name = meta?.subject || group.name;
      group.membersCount = meta?.participants?.length || group.membersCount;
      saveState();
      await sock.sendMessage(groupJid, {
        text: `✅ *Proteção ativada!*\n🔗 Grupo vinculado: ${groupJid}\n${botAdminNow ? '🛡️ Bot é administrador.' : '⚠️ Promova o bot a admin para contenção.'}\n\nUse /menuadm e /menumemb.`
      }, { quoted: msg });
      return true;
    }
    if (cmd === 'status') {
      if (args !== CONFIG.GUARD_CODE) {
        await sock.sendMessage(groupJid, { text: `❌ Código inválido. Use: /status ${CONFIG.GUARD_CODE}` }, { quoted: msg });
        return true;
      }
      await sock.sendMessage(groupJid, {
        text: `📊 *STATUS*\n🔒 Proteção: ${group.guarded ? '🟢 Ativa' : '⚪ Inativa'}\n🚨 Emergência: ${group.emergency ? '🔴 ' + group.emergencyReason : '🟢 Inativa'}\n🤖 Bot admin: ${botAdminNow ? '🟢 Sim' : '🔴 Não'}\n🛡️ Anti-Nuke: ${settings.antiNuke ? '🟢' : '⚪'}\n🔗 Anti-Link: ${settings.antiLink ? '🟢' : '⚪'}\n⚖️ Anti-Golpe: ${settings.antiGolpe ? '🟢' : '⚪'}\n📋 Incidentes: ${state.incidents.length}`
      }, { quoted: msg });
      return true;
    }
    if (cmd === 'config') {
      if (args !== CONFIG.GUARD_CODE) {
        await sock.sendMessage(groupJid, { text: `❌ Código inválido. Use: /config ${CONFIG.GUARD_CODE}` }, { quoted: msg });
        return true;
      }
      await sock.sendMessage(groupJid, {
        text: `⚙️ *CONFIGURAÇÕES*\n🔑 GUARD: ${CONFIG.GUARD_CODE}\n📌 Prefixo: ${prefix}\n👋 Welcome: ${settings.welcome ? 'on' : 'off'}\n🔗 Anti-link: ${settings.antiLink ? 'on' : 'off'}\n📡 Anti-status: ${settings.antiStatus ? 'on' : 'off'}\n🛡️ Anti-nuke: ${settings.antiNuke ? 'on' : 'off'}\n⚖️ Anti-golpe: ${settings.antiGolpe ? 'on' : 'off'}`
      }, { quoted: msg });
      return true;
    }
  }

  // ===== COMANDOS ADMIN =====
  const adminCommands = [
    'admin', 'promover', 'rebaixar', 'rebeixar', 'tirar', 'remover', 'ban', 'bam',
    'kickall', 'tirar-todos', 'limpar-todos', 'nuke',
    'aceitar', 'aceitar-todos', 'aprovar', 'aprovar-todos', 'aceitar-tudo',
    'adv', 'advertencia', 'ver-adv', 'limpar-adv', 'abrir', 'fechar', 'hidetag',
    'link-grupo', 'welcome', 'exit', 'setwelcome', 'legendabv', 'add-img-welcome',
    'antilink', 'antistatus', 'antispam', 'antinuke', 'antigolpe', 'antitrava',
    'setprefix', 'roleta-russa', 'delete'
  ];

  if (!adminCommands.includes(cmd)) return false;

  if (!senderIsAdmin && !senderIsOwner) {
    await sock.sendMessage(groupJid, { text: '⛔ Você não tem autorização para executar comandos administrativos.' }, { quoted: msg });
    return true;
  }

  // ===== ACEITAR TODAS AS SOLICITAÇÕES PENDENTES =====
  if (['aceitar', 'aceitar-todos', 'aprovar', 'aprovar-todos', 'aceitar-tudo'].includes(cmd)) {
    if (!botAdminNow) {
      await sock.sendMessage(groupJid, { text: '❌ O bot precisa ser administrador do grupo para aceitar solicitações.' }, { quoted: msg });
      return true;
    }
    if (typeof sock.groupRequestParticipantsList !== 'function' || typeof sock.groupRequestParticipantsUpdate !== 'function') {
      await sock.sendMessage(groupJid, { text: '❌ Sua versão do Baileys não suporta aprovação de solicitações.' }, { quoted: msg });
      return true;
    }

    try {
      const pending = await sock.groupRequestParticipantsList(groupJid);
      if (!pending || !pending.length) {
        await sock.sendMessage(groupJid, { text: '📭 Nenhuma solicitação de entrada pendente neste grupo.' }, { quoted: msg });
        return true;
      }

      const pendingJids = pending
        .map(r => (typeof r === 'string' ? normalizeJid(r) : normalizeJid(r.jid || r.id || r.phoneNumber || '')))
        .filter(Boolean);

      const uniqueJids = [...new Set(pendingJids)];
      if (!uniqueJids.length) {
        await sock.sendMessage(groupJid, { text: '📭 Nenhuma solicitação válida encontrada.' }, { quoted: msg });
        return true;
      }

      await sock.sendMessage(groupJid, {
        text: `✅ *Aprovando solicitações...*\n\n📥 Total pendente: ${uniqueJids.length}\n⏳ Processando em lotes...`
      }, { quoted: msg });

      let approved = 0;
      let failed = 0;
      const chunkSize = 10;

      for (let i = 0; i < uniqueJids.length; i += chunkSize) {
        const chunk = uniqueJids.slice(i, i + chunkSize);
        try {
          await sock.groupRequestParticipantsUpdate(groupJid, chunk, 'approve');
          approved += chunk.length;
        } catch (e) {
          failed += chunk.length;
          logger.warn(`Falha ao aprovar lote: ${e.message}`);
        }
        if (i + chunkSize < uniqueJids.length) await delay(1000);
      }

      addIncident('APPROVE_ALL_REQUESTS', {
        groupJid,
        author: participant,
        approved,
        failed,
        total: uniqueJids.length,
      });
      telegram.notifyOwner(
        `✅ *Solicitações aprovadas* no grupo ${group.name || groupJid}\nAprovados: ${approved}\nFalhas: ${failed}`
      );

      await sock.sendMessage(groupJid, {
        text: `✅ *Solicitações processadas!*\n\n➖ Aprovados: ${approved}\n⚠️ Falhas: ${failed}\n📥 Total: ${uniqueJids.length}`
      }, { quoted: msg });
    } catch (e) {
      logger.warn('Erro ao aceitar solicitações:', e.message);
      await sock.sendMessage(groupJid, { text: `❌ Falha ao buscar/aceitar solicitações: ${e.message}` }, { quoted: msg });
    }
    return true;
  }

  // ===== EXPULSÃO EM MASSA (KICKALL / NUKAR MEMBROS) =====
  if (['kickall', 'tirar-todos', 'limpar-todos', 'nuke'].includes(cmd)) {
    if (!botAdminNow) {
      await sock.sendMessage(groupJid, { text: '❌ O bot precisa ser administrador do grupo para expulsar todos.' }, { quoted: msg });
      return true;
    }

    const allParticipants = meta?.participants || [];
    const botIsSuper = allParticipants.some(mp =>
      participantMatches(mp, sock.user?.id, sock.user?.lid) && mp.admin === 'superadmin'
    );

    const toRemove = [];
    const skipped = [];

    for (const p of allParticipants) {
      if (isBotJid(p.id, sock) || participantMatches(p, sock.user?.id, sock.user?.lid)) {
        skipped.push(p);
        continue;
      }
      if (isOwnerJid(p.id, sock) || isOwnerJid(p.phoneNumber, sock)) {
        skipped.push(p);
        continue;
      }

      const targetIsAdmin = p.admin === 'admin' || p.admin === 'superadmin';
      if (targetIsAdmin) {
        if (botIsSuper && p.admin === 'admin') {
          toRemove.push(p);
        } else {
          skipped.push(p);
        }
      } else {
        toRemove.push(p);
      }
    }

    if (!toRemove.length) {
      await sock.sendMessage(groupJid, {
        text: '⚠️ Nenhum membro elegível para remoção (todos são admins/dono ou protegidos).'
      }, { quoted: msg });
      return true;
    }

    await sock.sendMessage(groupJid, {
      text: `💣 *Expulsão em massa iniciada!*\n\n👥 Alvos: ${toRemove.length}\n🛡️ Preservados: ${skipped.length}\n⏳ Removendo em lotes para evitar bloqueio...`
    }, { quoted: msg });

    let removedCount = 0;
    let failedCount = 0;
    const chunkSize = 10;

    for (let i = 0; i < toRemove.length; i += chunkSize) {
      const chunk = toRemove.slice(i, i + chunkSize);
      const adminsInChunk = chunk.filter(p => p.admin === 'admin').map(p => p.id).filter(Boolean);
      const normalsInChunk = chunk.filter(p => p.admin !== 'admin').map(p => p.id).filter(Boolean);

      if (adminsInChunk.length) {
        try {
          await sock.groupParticipantsUpdate(groupJid, adminsInChunk, 'demote');
          await delay(1000);
        } catch (e) { logger.warn(`Demote lote falhou: ${e.message}`); }

        try {
          await sock.groupParticipantsUpdate(groupJid, adminsInChunk, 'remove');
          removedCount += adminsInChunk.length;
        } catch (e) {
          failedCount += adminsInChunk.length;
          logger.warn(`Remove admins falhou: ${e.message}`);
        }
      }

      if (normalsInChunk.length) {
        try {
          await sock.groupParticipantsUpdate(groupJid, normalsInChunk, 'remove');
          removedCount += normalsInChunk.length;
        } catch (e) {
          failedCount += normalsInChunk.length;
          logger.warn(`Remove membros falhou: ${e.message}`);
        }
      }

      await delay(1500);
    }

    addIncident('KICK_ALL', {
      groupJid,
      author: participant,
      removed: removedCount,
      failed: failedCount,
      skipped: skipped.length,
    });
    telegram.notifyOwner(
      `💣 *Expulsão em massa* no grupo ${group.name || groupJid}\n` +
      `Removidos: ${removedCount}\nFalhas: ${failedCount}\nPreservados: ${skipped.length}`
    );

    await sock.sendMessage(groupJid, {
      text: `✅ *Expulsão concluída!*\n\n➖ Removidos: ${removedCount}\n⚠️ Falhas: ${failedCount}\n🛡️ Preservados (dono/bot/admins): ${skipped.length}`
    }, { quoted: msg });
    return true;
  }

  if (['antilink', 'antistatus', 'antispam', 'antinuke', 'antigolpe', 'antitrava', 'welcome', 'exit'].includes(cmd)) {
    const val = args === '1' || args.toLowerCase() === 'on' || args.toLowerCase() === 'ativar';
    const map = {
      antilink: 'antiLink', antistatus: 'antiStatus', antispam: 'antiSpam',
      antinuke: 'antiNuke', antigolpe: 'antiGolpe', antitrava: 'antiTrava',
      welcome: 'welcome', exit: 'exit'
    };
    settings[map[cmd]] = val;
    if (cmd === 'antilink') settings.antiLinkInvisible = val;
    if (cmd === 'antistatus') settings.antiStatusInvisible = val;
    saveState();
    await sock.sendMessage(groupJid, { text: `✅ ${cmd} agora está ${val ? 'ATIVADO 🟢' : 'DESATIVADO ⚪'}.` }, { quoted: msg });
    return true;
  }

  if (cmd === 'setprefix') {
    if (!args) { await sock.sendMessage(groupJid, { text: '❌ Use: /setprefix !' }, { quoted: msg }); return true; }
    settings.prefix = args.trim().slice(0, 3);
    saveState();
    await sock.sendMessage(groupJid, { text: `✅ Prefixo alterado para: ${settings.prefix}` }, { quoted: msg });
    return true;
  }

  if (cmd === 'setwelcome' || cmd === 'legendabv') {
    if (!args) { await sock.sendMessage(groupJid, { text: '❌ Use: /setwelcome texto com @user' }, { quoted: msg }); return true; }
    settings.welcomeText = args;
    saveState();
    await sock.sendMessage(groupJid, { text: '✅ Texto de boas-vindas atualizado.' }, { quoted: msg });
    return true;
  }

  if (cmd === 'add-img-welcome') {
    await sock.sendMessage(groupJid, { text: 'ℹ️ O bot já usa automaticamente a foto de perfil do membro nas boas-vindas!' }, { quoted: msg });
    return true;
  }

  if (cmd === 'abrir' || cmd === 'fechar') {
    if (!botAdminNow) { await sock.sendMessage(groupJid, { text: '❌ O bot precisa ser admin.' }, { quoted: msg }); return true; }
    try {
      await sock.groupSettingUpdate(groupJid, cmd === 'abrir' ? 'not_announcement' : 'announcement');
      await sock.sendMessage(groupJid, { text: cmd === 'abrir' ? '🔓 Grupo aberto.' : '🔒 Grupo fechado.' }, { quoted: msg });
    } catch (e) { await sock.sendMessage(groupJid, { text: `❌ Falha: ${e.message}` }, { quoted: msg }); }
    return true;
  }

  if (cmd === 'hidetag') {
    const mentions = (meta?.participants || []).map(p => p.id).filter(Boolean);
    await sock.sendMessage(groupJid, { text: args || '📢', mentions });
    return true;
  }

  if (cmd === 'link-grupo') {
    try {
      const code = await sock.groupInviteCode(groupJid);
      await sock.sendMessage(groupJid, { text: `🔗 Link do grupo:\nhttps://chat.whatsapp.com/${code}` }, { quoted: msg });
    } catch (e) { await sock.sendMessage(groupJid, { text: `❌ Falha: ${e.message}` }, { quoted: msg }); }
    return true;
  }

  if (['admin', 'promover', 'rebaixar', 'rebeixar', 'tirar', 'remover', 'ban', 'bam'].includes(cmd)) {
    if (!botAdminNow) {
      await sock.sendMessage(groupJid, { text: '❌ O bot precisa ser administrador do grupo para isso.' }, { quoted: msg });
      return true;
    }
    const target = await findTargetParticipant(sock, groupJid, msg, args, meta);
    if (!target) {
      await sock.sendMessage(groupJid, { text: '❌ Responda à mensagem da pessoa, marque com @ ou digite o número com DDI.' }, { quoted: msg });
      return true;
    }
    if (isOwnerJid(target.id, sock) || isOwnerJid(target.phoneNumber, sock)) {
      await sock.sendMessage(groupJid, { text: '🛡️ O proprietário não pode ser rebaixado nem removido.' }, { quoted: msg });
      return true;
    }
    if (isBotJid(target.id, sock)) {
      await sock.sendMessage(groupJid, { text: '🛡️ O próprio bot não pode ser rebaixado/removido por comando.' }, { quoted: msg });
      return true;
    }

    const action = (cmd === 'admin' || cmd === 'promover') ? 'promote'
      : (cmd === 'rebaixar' || cmd === 'rebeixar') ? 'demote'
      : 'remove';

    const ok = await updateParticipantsSafe(sock, groupJid, target, action);
    const label = action === 'promote' ? 'promovido(a) a administrador'
      : action === 'demote' ? 'rebaixado(a)'
      : 'removido(a)';

    await sock.sendMessage(groupJid, {
      text: ok ? `✅ ${target.mention.text} ${label}.` : '❌ Falha na ação (verifique se o bot é admin).',
      mentions: target.mention.jid ? [target.mention.jid] : []
    }, { quoted: msg });
    return true;
  }

  if (cmd === 'adv' || cmd === 'advertencia') {
    const target = await findTargetParticipant(sock, groupJid, msg, args.replace(/^@?\S+\s*/, ''), meta);
    if (!target) { await sock.sendMessage(groupJid, { text: '❌ Marque/responda quem receberá advertência.' }, { quoted: msg }); return true; }
    const u = normalizeJid(target.id);
    group.advs[u] = (group.advs[u] || 0) + 1;
    saveState();
    if (group.advs[u] >= 3) {
      if (botAdminNow) await updateParticipantsSafe(sock, groupJid, target, 'remove');
      delete group.advs[u];
      saveState();
      await sock.sendMessage(groupJid, {
        text: `🚫 ${target.mention.text} atingiu 3 advertências e foi removido.`,
        mentions: target.mention.jid ? [target.mention.jid] : []
      }, { quoted: msg });
    } else {
      await sock.sendMessage(groupJid, {
        text: `⚠️ ${target.mention.text} recebeu advertência (${group.advs[u]}/3).`,
        mentions: target.mention.jid ? [target.mention.jid] : []
      }, { quoted: msg });
    }
    return true;
  }

  if (cmd === 'ver-adv') {
    const target = await findTargetParticipant(sock, groupJid, msg, args, meta);
    if (!target) { await sock.sendMessage(groupJid, { text: '❌ Marque a pessoa.' }, { quoted: msg }); return true; }
    const count = group.advs[normalizeJid(target.id)] || 0;
    await sock.sendMessage(groupJid, {
      text: `📊 ${target.mention.text} tem ${count} advertência(s).`,
      mentions: target.mention.jid ? [target.mention.jid] : []
    }, { quoted: msg });
    return true;
  }

  if (cmd === 'limpar-adv') {
    const target = await findTargetParticipant(sock, groupJid, msg, args, meta);
    if (!target) { await sock.sendMessage(groupJid, { text: '❌ Marque a pessoa.' }, { quoted: msg }); return true; }
    delete group.advs[normalizeJid(target.id)];
    saveState();
    await sock.sendMessage(groupJid, {
      text: `🧹 Advertências de ${target.mention.text} limpas.`,
      mentions: target.mention.jid ? [target.mention.jid] : []
    }, { quoted: msg });
    return true;
  }

  if (cmd === 'roleta-russa') {
    if (!botAdminNow) { await sock.sendMessage(groupJid, { text: '❌ O bot precisa ser admin.' }, { quoted: msg }); return true; }
    const eligible = (meta?.participants || []).filter(p =>
      p.admin !== 'admin' && p.admin !== 'superadmin' &&
      !isOwnerJid(p.id, sock) && !isBotJid(p.id, sock)
    );
    if (!eligible.length) { await sock.sendMessage(groupJid, { text: '🎲 Nenhum membro elegível.' }, { quoted: msg }); return true; }
    const chosen = eligible[Math.floor(Math.random() * eligible.length)];
    const ok = await updateParticipantsSafe(sock, groupJid, chosen, 'remove');
    const mention = formatMentionObj(chosen);
    await sock.sendMessage(groupJid, {
      text: ok ? `🎲 A roleta escolheu ${mention.text} e removeu.` : '❌ Falha ao remover.',
      mentions: mention.jid ? [mention.jid] : []
    }, { quoted: msg });
    return true;
  }

  if (cmd === 'delete') {
    const ci = getContextInfo(msg);
    if (ci.stanzaId) {
      try {
        await sock.sendMessage(groupJid, {
          delete: { remoteJid: groupJid, fromMe: false, id: ci.stanzaId, participant: ci.participant }
        });
      } catch {
        await sock.sendMessage(groupJid, { text: '❌ Não foi possível apagar.' }, { quoted: msg });
      }
    } else {
      await sock.sendMessage(groupJid, { text: '⚠️ Responda à mensagem que deseja apagar.' }, { quoted: msg });
    }
    return true;
  }

  return false;
}

// ===================== TELEGRAM SETUP =====================
function getGroupsStatusForTelegram() {
  const out = [];
  for (const [jid, g] of Object.entries(state.groups || {})) {
    out.push({
      jid,
      name: g.name || jid,
      guarded: Boolean(g.guarded),
      emergency: Boolean(g.emergency),
      emergencyReason: g.emergencyReason || '',
      botIsAdmin: g.botIsAdmin,
      membersCount: g.membersCount || 0,
      incidentCount: state.incidents?.length || 0,
    });
  }
  return out;
}

const tgReady = telegram.setup(CONFIG.TELEGRAM_TOKEN, CONFIG.TELEGRAM_OWNER_ID, {
  onStatus: () => telegram.buildStatusText(),
  getGroupsStatus: getGroupsStatusForTelegram,
  getIncidents: (limit = 10) => state.incidents.slice(-limit).reverse(),
  exportData: () => ({ exportedAt: new Date().toISOString(), ...state }),
});
if (!tgReady) logger.warn('⚠️ Telegram não configurado.');

// ===================== HTTP KEEP-ALIVE & START =====================
http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('Anti-Roubo Bot online');
}).listen(CONFIG.PORT, () => logger.info(`🌐 HTTP keep-alive na porta ${CONFIG.PORT}`));

logger.info('🚀 Iniciando Anti-Roubo Bot...');
logger.info(`👑 Dono: ${CONFIG.OWNER_NUMBER || 'conta pareada'}`);
startSock();

process.on('SIGINT', () => { saveState(); telegram.stopPolling(); process.exit(0); });
process.on('SIGTERM', () => { saveState(); telegram.stopPolling(); process.exit(0); });
process.on('unhandledRejection', r => logger.error('unhandledRejection:', r));
process.on('uncaughtException', e => logger.error('uncaughtException:', e.message));
