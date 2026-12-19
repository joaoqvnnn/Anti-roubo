// index.js — Bot Anti-Roubo / Fera Bot (completo e autônomo)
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
const TelegramBot = require('node-telegram-bot-api');

let sharp = null;
try { sharp = require('sharp'); } catch (e) { console.error('⚠️ sharp não instalado. Figurinhas/brat podem falhar.'); }

const logger = pino({ level: 'info' });

// ===================== CONFIG =====================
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
  VERSION: '9.8.0',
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
  groups: {},        // groupJid -> { guarded, boundAt, emergency, emergencyReason, botIsAdmin, settings, advs, blacklist, history }
  absences: {},      // groupJid -> { userJid: { reason, since } }
  warnings: {},      // userJid -> { count, blocked, lastTs, lastText }
  incidents: [],     // últimos incidentes
};

let state = DEFAULT_STATE;
try {
  if (fs.existsSync(STATE_FILE)) {
    state = { ...DEFAULT_STATE, ...JSON.parse(fs.readFileSync(STATE_FILE, 'utf-8')) };
  }
} catch { state = DEFAULT_STATE; }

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
      settings: {
        prefix: CONFIG.DEFAULT_PREFIX,
        welcome: true,
        welcomeText: 'Bem-vindo(a) ao grupo, @user! 💚\nUse o prefixo / para ver o menu de membro.',
        welcomeImg: null,
        exitMsg: '@user saiu do grupo.',
        exit: true,
        antiLink: true,
        antiLinkInvisible: true,
        antiStatus: true,
        antiStatusInvisible: true,
        antiSpam: true,
        antiFloodLinks: true,
        antiNuke: true,
        antiGolpe: true,
        ownerProtect: true,
        antiTrava: true,
        maxWarnBeforeBlock: 3,
      },
      advs: {},
      blacklist: [],
      history: [],
    };
  }
  return state.groups[groupJid];
}

function addIncident(type, details = {}) {
  state.incidents.push({ id: Date.now(), ts: new Date().toISOString(), type, ...details });
  if (state.incidents.length > 1000) state.incidents = state.incidents.slice(-1000);
  saveState();
}

// ===================== HELPERS =====================
const sleep = ms => new Promise(r => setTimeout(r, ms));
function normalizeJid(jid) {
  if (!jid) return '';
  const s = String(jid).trim();
  if (!s.includes('@')) return `${s.split(':')[0]}@s.whatsapp.net`;
  const [u, d] = s.split('@');
  return `${u.split(':')[0]}@${d}`;
}
function digitsOnly(s) { return String(s || '').replace(/\D/g, ''); }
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
  return m.extendedTextMessage?.contextInfo || m.imageMessage?.contextInfo || m.videoMessage?.contextInfo ||
    m.audioMessage?.contextInfo || m.documentMessage?.contextInfo || m.stickerMessage?.contextInfo ||
    m.buttonsResponseMessage?.contextInfo || m.listResponseMessage?.contextInfo ||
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
  if (m.buttonsResponseMessage?.selectedButtonId) parts.push(m.buttonsResponseMessage.selectedButtonId);
  if (m.listResponseMessage?.singleSelectReply?.selectedRowId) parts.push(m.listResponseMessage.singleSelectReply.selectedRowId);
  return [...new Set(parts)].join('\n');
}
function isOwnerJid(jid, sock) {
  if (!jid) return false;
  const d = digitsOnly(jid);
  const ownerD = CONFIG.OWNER_NUMBER;
  if (ownerD && (d === ownerD || digitsOnly(jid.split('@')[0]) === ownerD)) return true;
  if (sock?.user?.id && normalizeJid(jid) === normalizeJid(sock.user.id)) return true;
  if (sock?.user?.lid && normalizeJid(jid) === normalizeJid(sock.user.lid)) return true;
  if (CONFIG.PAIRING_NUMBER && CONFIG.OWNER_NUMBER && CONFIG.PAIRING_NUMBER === CONFIG.OWNER_NUMBER) {
    if (sock?.user?.id && digitsOnly(jid).endsWith(digitsOnly(sock.user.id))) return true;
  }
  return false;
}
function isBotJid(jid, sock) {
  if (!jid) return false;
  const n = normalizeJid(jid);
  return n === normalizeJid(sock?.user?.id) || n === normalizeJid(sock?.user?.lid);
}
function getMentionFromParticipant(p) {
  if (!p) return { text: '@participante', jid: null };
  const cands = [];
  if (p.phoneNumber) cands.push(normalizeJid(p.phoneNumber));
  if (p.id) cands.push(normalizeJid(p.id));
  if (p.lid) cands.push(normalizeJid(p.lid));
  const jid = cands.find(j => j.endsWith('@s.whatsapp.net')) || cands[0];
  if (!jid) return { text: '@participante', jid: null };
  const num = jid.split('@')[0];
  return { text: `@${num}`, jid, num };
}
function getTargetParticipant(msg, meta, sock) {
  const ci = getContextInfo(msg);
  const rawCandidates = [];
  if (ci.participant) rawCandidates.push(ci.participant);
  if (ci.participantAlt) rawCandidates.push(ci.participantAlt);
  if (Array.isArray(ci.mentionedJid)) rawCandidates.push(...ci.mentionedJid);
  // Also number in text
  const text = extractText(msg);
  const numMatch = text.match(/\b\d{8,15}\b/);
  if (numMatch) rawCandidates.push(numMatch[0]);

  const participants = (meta?.participants || []).map(p => ({
    id: p.id, phoneNumber: p.phoneNumber || null, lid: p.lid || null,
    admin: p.admin || null, notify: p.notify || p.name || null,
  }));

  for (const cand of rawCandidates) {
    const cNorm = normalizeJid(cand);
    const cDig = digitsOnly(cand);
    for (const p of participants) {
      const pIds = [normalizeJid(p.id), p.phoneNumber ? normalizeJid(p.phoneNumber) : '', p.lid ? normalizeJid(p.lid) : ''].filter(Boolean);
      const pDigs = [digitsOnly(p.id), digitsOnly(p.phoneNumber || ''), digitsOnly(p.lid || '')].filter(Boolean);
      if (pIds.includes(cNorm) || (cDig.length >= 8 && pDigs.some(d => d === cDig || d.endsWith(cDig) || cDig.endsWith(d)))) {
        return { ...p, mention: getMentionFromParticipant(p) };
      }
    }
  }
  return null;
}
async function isAdminInGroup(sock, groupJid, jid, meta = null) {
  if (!meta) { try { meta = await sock.groupMetadata(groupJid); } catch { return false; } }
  const targetDigits = digitsOnly(jid);
  for (const p of meta.participants || []) {
    const ids = [p.id, p.phoneNumber, p.lid].filter(Boolean).map(normalizeJid);
    const digs = [p.id, p.phoneNumber, p.lid].filter(Boolean).map(digitsOnly);
    if (ids.includes(normalizeJid(jid)) || (targetDigits && digs.some(d => d === targetDigits || d.endsWith(targetDigits)))) {
      return p.admin === 'admin' || p.admin === 'superadmin';
    }
  }
  return false;
}
async function isBotAdminInGroup(sock, groupJid, meta = null) {
  if (!meta) { try { meta = await sock.groupMetadata(groupJid); } catch { return false; } }
  const botNum = digitsOnly(sock.user?.id || '');
  const botLid = digitsOnly(sock.user?.lid || '');
  for (const p of meta.participants || []) {
    const digs = [digitsOnly(p.id), digitsOnly(p.phoneNumber || ''), digitsOnly(p.lid || '')].filter(Boolean);
    if (digs.includes(botNum) || (botLid && digs.includes(botLid))) {
      return p.admin === 'admin' || p.admin === 'superadmin';
    }
  }
  return false;
}
async function safeGroupUpdate(sock, groupJid, jids, action) {
  try { await sock.groupParticipantsUpdate(groupJid, jids, action); return true; } catch (e) { logger.warn(`Falha ${action} ${jids}: ${e.message}`); return false; }
}
async function safeDeleteMsg(sock, groupJid, msg) {
  try {
    await sock.sendMessage(groupJid, {
      delete: { remoteJid: groupJid, fromMe: false, id: msg.key.id, participant: msg.key.participant }
    });
    return true;
  } catch { return false; }
}

// ===================== LINKS / SANITIZAÇÃO =====================
function sanitizeInvisible(s) {
  return String(s || '')
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\u00AD\u034F\u061C\u180E\u3164\uFFA0]/g, '')
    .normalize('NFKC');
}
function normalizeHomoglyphs(s) {
  return s.replace(/[аα]/g, 'a').replace(/[еε]/g, 'e').replace(/[оο]/g, 'o').replace(/[рρ]/g, 'p')
    .replace(/[сϲ]/g, 'c').replace(/[уυ]/g, 'y').replace(/[хχ]/g, 'x').replace(/[іι]/g, 'i')
    .replace(/[ј]/g, 'j').replace(/[ѕ]/g, 's').replace(/[。｡․∙⋅•]/g, '.');
}
function deobfuscateLink(raw) {
  let s = sanitizeInvisible(raw);
  s = normalizeHomoglyphs(s);
  s = s.replace(/\s*\[\s*\.\s*\]\s*/g, '.')
       .replace(/\s*\(\s*\.\s*\)\s*/g, '.')
       .replace(/\s*\{\s*\.\s*\}\s*/g, '.')
       .replace(/\s+dot\s+/gi, '.')
       .replace(/\bhxxp(s?)\b/gi, 'http$1')
       .replace(/h\s*t\s*t\s*p\s*s?\s*:\s*\/\s*\/?/gi, m => m.replace(/\s+/g, ''));
  return s;
}
function checkSuspiciousLink(rawText) {
  const raw = String(rawText || '');
  if (!raw) return { suspicious: false };
  const clean = deobfuscateLink(raw);
  const invisiblePresent = raw !== sanitizeInvisible(raw);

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
  // bare domains common TLDs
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
  if (invisiblePresent && /https?|www\.|chat\.whatsapp|bit\.ly|\.com|\.net|\.br/i.test(clean)) {
    return { suspicious: true, reason: 'link_invisivel', matched: clean.slice(0, 80), invisible: true };
  }
  return { suspicious: false };
}

// ===================== STICKER HELPERS =====================
function addStickerExif(webpBuffer, packname, author) {
  try {
    const json = {
      'sticker-pack-id': 'com.anti-roubo.bot',
      'sticker-pack-name': packname || 'Anti-Roubo Bot',
      'sticker-pack-publisher': author || 'Fera',
      emojis: ['💚', '🛡️'],
    };
    const jsonBuf = Buffer.from(JSON.stringify(json), 'utf8');
    const exifAttr = Buffer.from([
      0x49, 0x49, 0x2A, 0x00, 0x08, 0x00, 0x00, 0x00, 0x01, 0x00,
      0x41, 0x57, 0x07, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    ]);
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32LE(jsonBuf.length, 0);
    const exif = Buffer.concat([exifAttr, lenBuf, jsonBuf]);
    const chunkHeader = Buffer.from('EXIF');
    const chunkSize = Buffer.alloc(4);
    chunkSize.writeUInt32LE(exif.length, 0);
    const pad = exif.length % 2 ? Buffer.from([0x00]) : Buffer.alloc(0);
    const chunk = Buffer.concat([chunkHeader, chunkSize, exif, pad]);
    const newBuf = Buffer.concat([webpBuffer.slice(0, 12), webpBuffer.slice(12), chunk]);
    newBuf.writeUInt32LE(newBuf.length - 8, 4);
    return newBuf;
  } catch { return webpBuffer; }
}

async function imageBufferToSticker(buf, packname = 'Anti-Roubo Bot', author = 'Fera') {
  if (!sharp) return buf;
  const webp = await sharp(buf, { animated: true })
    .resize(512, 512, { fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 85 })
    .toBuffer();
  return addStickerExif(webp, packname, author);
}

async function makeBratSticker(text, packname = 'Brat', author = 'Anti-Roubo') {
  if (!sharp) throw new Error('sharp não instalado');
  const escaped = String(text || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const words = escaped.split(/\s+/);
  const lines = [];
  let cur = '';
  for (const w of words) {
    if ((cur + ' ' + w).trim().length > 14) { if (cur.trim()) lines.push(cur.trim()); cur = w; }
    else cur = (cur + ' ' + w).trim();
  }
  if (cur.trim()) lines.push(cur.trim());
  const fontSize = lines.length > 6 ? 40 : lines.length > 3 ? 56 : 74;
  const lineHeight = fontSize * 1.12;
  const startY = 256 - ((lines.length - 1) * lineHeight) / 2;
  const tspans = lines.map((l, i) => `<text x="256" y="${startY + i * lineHeight}" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-weight="bold" font-size="${fontSize}" fill="#111">${l}</text>`).join('');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512"><rect width="512" height="512" fill="#ffffff"/><g>${tspans}</g></svg>`;
  const webp = await sharp(Buffer.from(svg)).webp({ quality: 88 }).toBuffer();
  return addStickerExif(webp, packname, author);
}

async function makeAttpSticker(text, packname = 'ATTP', author = 'Anti-Roubo') {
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
    <text x="256" y="270" text-anchor="middle" font-family="Arial, sans-serif" font-weight="bold" font-size="64" fill="#ffffff" stroke="#a6ff00" stroke-width="4">${escaped}</text>
  </svg>`;
  const webp = await sharp(Buffer.from(svg)).webp({ quality: 88 }).toBuffer();
  return addStickerExif(webp, packname, author);
}

function getTargetMediaMessage(msg) {
  const m = unwrapMessage(msg.message);
  if (!m) return null;
  // direct media
  if (m.imageMessage || m.videoMessage || m.stickerMessage || m.audioMessage) return msg;
  // quoted media
  const ci = getContextInfo(msg);
  if (ci.quotedMessage) {
    const quoted = { ...msg, message: ci.quotedMessage };
    const inner = unwrapMessage(quoted.message);
    if (inner && (inner.imageMessage || inner.videoMessage || inner.stickerMessage || inner.audioMessage)) return quoted;
  }
  return null;
}

// ===================== MENUS =====================
function formatDateNow() {
  const d = new Date();
  const pad = n => String(n).padStart(2, '0');
  return {
    date: `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}`,
    time: `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`,
  };
}
function buildMenuText(kind, groupJid) {
  const g = getGroup(groupJid);
  const { date, time } = formatDateNow();
  const prefix = g.settings.prefix || '/';
  const head = kind === 'adm' ? '🛡️ 𝗠𝗘𝗡𝗨 𝗔𝗗𝗠𝗜𝗡 🛡️' : '💚 𝗠𝗘𝗡𝗨 𝗣𝗥𝗜𝗡𝗖𝗜𝗣𝗔𝗟 💚';
  const lines = [
    '✦══════════════✦',
    head,
    '✦════════════════✦',
    '',
    '✧━━━━━━━━━━━━━━━━━✧',
    `┃ 👋 Bem-vindo! ${CONFIG.BOT_NAME}`,
    `┃ 📅 Data: ${date}`,
    `┃ ⏰ Hora: ${time}`,
    `┃ 🔑 Prefixo: ${prefix}`,
    `┃ ⚙️  Versão: ${CONFIG.VERSION}`,
    `┃ 🧑‍💻 Meu dono: ${CONFIG.OWNER_DISPLAY}`,
    '✧━━━━━━━━━━━━━━━━✧',
    '',
  ];

  if (kind === 'adm') {
    lines.push(
      '╭━━━〔 🛡️ MODERAÇÃO 〕━━━╮',
      '┃ • /abrir e /fechar',
      '┃ • /admin ou /promover @membro',
      '┃ • /rebaixar ou /rebeixar @membro',
      '┃ • /tirar ou /remover / /ban',
      '┃ • /seradm — autopromoção (bot precisa ser admin)',
      '┃ • /adv @motivo, /ver-adv, /limpar-adv',
      '┃ • /hidetag, /link-grupo',
      '╰━━━━━━━━━━━━━━━━━━',
      '',
      '╭━━━〔 ⚙️ PROTEÇÕES 〕━━━╮',
      '┃ • /antilink 1/0 — anti-link comum e invisível',
      '┃ • /antistatus 1/0 — anti-status no grupo/status',
      '┃ • /antispam 1/0 — anti-flood/spam',
      '┃ • /antinuke 1/0 — anti-remoção em massa',
      '┃ • /antigolpe 1/0 — anti-golpe administrativo',
      '┃ • /antitrava 1/0 — anti-payload travante',
      '┃ • /guard GUARD1 — vincular grupo (dono)',
      '┃ • /status GUARD1 e /config GUARD1',
      '╰━━━━━━━━━━━━━━━━━━',
      '',
      '╭━━━〔 👋 BOAS-VINDAS 〕━━━╮',
      '┃ • /welcome 1/0',
      '┃ • /setwelcome texto com @user',
      '┃ • /add-img-welcome (responder imagem)',
      '┃ • /legendabv texto',
      '╰━━━━━━━━━━━━━━━━━━',
      '',
      '💚 Vote na enquete abaixo para abrir uma seção.',
      '⚠️ Apenas administradores podem usar comandos admin.'
    );
  } else {
    lines.push(
      '╭━━━〔 👤 COMANDOS DE MEMBRO 〕━━━╮',
      '┃ • /ausentar (motivo) — avisa ausência',
      '┃ • /voltei — remove ausência',
      '┃ • /sticker — responder foto/vizu única p/ figurinha',
      '┃ • /toimg — responder figurinha p/ imagem',
      '┃ • /brat (texto) — figurinha de texto',
      '┃ • /rename pacote | autor — renomear figurinha',
      '┃ • /attp (texto) — figurinha personalizada de texto',
      '┃ • /figaudio — figurinha + áudio',
      '┃ • /ping — status do bot',
      '┃ • /info comando — ajuda',
      '┃ • /sugestao ou /bug',
      '┃ • /menumemb — este menu',
      '┃ • /menuadm — apenas administradores',
      '╰━━━━━━━━━━━━━━━━━━',
      '',
      '╭━━━〔 ⚠️ IMPORTANTE 〕━━━╮',
      '┃ 💚 Mande UM comando e espere a resposta.',
      '┃ 🚫 Comandos em sequência/ repetidos podem banir do bot.',
      '┃ 🛡️ O dono e os administradores são protegidos.',
      '╰━━━━━━━━━━━━━━━━━━',
      '',
      '💚 Vote na enquete abaixo para escolher uma opção.'
    );
  }
  return lines.join('\n');
}

// Poll cache in-memory (pollCreationMessageKey id -> { groupJid, kind, message })
const pollCache = new Map();

async function sendMenuWithPoll(sock, groupJid, kind, quoted = null) {
  const text = buildMenuText(kind, groupJid);
  await sock.sendMessage(groupJid, { text }, quoted ? { quoted } : {});
  const options = kind === 'adm'
    ? ['📊 Status do Grupo', '🔗 Anti-Link', '🛡️ Anti-Nuke/Golpe', '⚙️ Boas-vindas', '🔒 Abrir/Fechar Grupo', '📜 Moderação']
    : ['📋 Menu Membro', '🎨 Figurinhas', '💤 Ausentar', '📊 Status', '❓ Ajuda'];
  const pollName = kind === 'adm'
    ? '🛡️ MENU ADMIN — vote para escolher:'
    : '💚 MENU PRINCIPAL — vote para escolher:';
  try {
    const sent = await sock.sendMessage(groupJid, {
      poll: { name: pollName, values: options, selectableCount: 1 }
    }, quoted ? { quoted } : {});
    if (sent?.key?.id) {
      pollCache.set(sent.key.id, { groupJid, kind, message: sent.message });
      if (pollCache.size > 200) {
        const first = pollCache.keys().next().value;
        pollCache.delete(first);
      }
    }
    // Also try native buttons for clients supporting interactive messages (transparent)
    try {
      await sock.sendMessage(groupJid, {
        text: kind === 'adm' ? '🛡️ *Atalhos do Menu Admin:*' : '💚 *Atalhos do Menu Membro:*',
        footer: CONFIG.BOT_NAME,
        buttons: options.slice(0, 3).map((opt, i) => ({
          buttonId: `poll_opt:${kind}:${i}`,
          buttonText: { displayText: opt },
          type: 1
        })),
        headerType: 1
      }, quoted ? { quoted } : {});
    } catch {}
  } catch (e) {
    logger.warn('sendMenuWithPoll poll:', e.message);
  }
}

// ===================== RATE LIMIT / ANTI-BAN =====================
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

// ===================== TELEGRAM =====================
let tgBot = null;
if (CONFIG.TELEGRAM_TOKEN && CONFIG.TELEGRAM_OWNER_ID) {
  try {
    tgBot = new TelegramBot(CONFIG.TELEGRAM_TOKEN, { polling: true });
    tgBot.on('polling_error', e => logger.error('Telegram polling:', e.message));
    tgBot.onText(/\/start/, msg => {
      if (msg.from.id !== CONFIG.TELEGRAM_OWNER_ID) return;
      tgBot.sendMessage(msg.chat.id, '🤖 *Anti-Roubo Bot*\n\nUse:\n/pair <número DDI+DDD>\n/status\n/help', { parse_mode: 'Markdown' });
    });
    tgBot.onText(/\/help/, msg => {
      if (msg.from.id !== CONFIG.TELEGRAM_OWNER_ID) return;
      tgBot.sendMessage(msg.chat.id, '📖 Envie /pair 573166086923 para gerar o código de pareamento.');
    });
    tgBot.onText(/\/status/, msg => {
      if (msg.from.id !== CONFIG.TELEGRAM_OWNER_ID) return;
      tgBot.sendMessage(msg.chat.id, `🔌 WhatsApp: ${sock?.authState?.creds?.registered ? 'Pareado' : 'Aguardando'}\n👥 Grupos vinculados: ${Object.values(state.groups).filter(g => g.guarded).length}`);
    });
    tgBot.onText(/\/pair(?:\s+(\S+))?/, async (msg, match) => {
      if (msg.from.id !== CONFIG.TELEGRAM_OWNER_ID) return;
      const number = (match[1] || CONFIG.PAIRING_NUMBER || '').replace(/\D/g, '');
      if (!number || !/^\d{10,15}$/.test(number)) {
        return tgBot.sendMessage(msg.chat.id, '❌ Use: /pair 573166086923');
      }
      if (!sock) return tgBot.sendMessage(msg.chat.id, '❌ Bot inicializando...');
      if (sock.authState.creds.registered) return tgBot.sendMessage(msg.chat.id, '✅ Já está pareado.');
      try {
        const code = await sock.requestPairingCode(number);
        logger.info(`🔑 Código para ${number}: ${code}`);
        tgBot.sendMessage(msg.chat.id, `🔑 *Código:* \`${code}\`\n\nDigite no WhatsApp em Dispositivos vinculados → Vincular com número de telefone.`, { parse_mode: 'Markdown' });
      } catch (e) {
        const m = e.message || String(e);
        tgBot.sendMessage(msg.chat.id, m.includes('rate-overlimit') ? `⚠️ rate-overlimit para ${number}. Tente outro número ou aguarde.` : `❌ Erro: ${m}`);
      }
    });
  } catch (e) { logger.error('Telegram init:', e.message); }
}
function notifyOwner(text) {
  if (tgBot && CONFIG.TELEGRAM_OWNER_ID) {
    tgBot.sendMessage(CONFIG.TELEGRAM_OWNER_ID, text).catch(() => {});
  }
}

// ===================== WHATSAPP SOCKET =====================
let sock = null;
let reconnectAttempts = 0;
const MAX_RECONNECT = 5;
let pairingTimeout = null;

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

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
    if (qr && !sock.authState.creds.registered) {
      logger.info('📱 QR recebido. Aguardando /pair via Telegram ou código.');
      notifyOwner('📱 *WhatsApp aguardando pareamento*\nEnvie /pair <número DDI+DDD>');
    }
    if (connection === 'open') {
      logger.info(`✅ Conectado ao WhatsApp como ${sock.user?.id}`);
      reconnectAttempts = 0;
      notifyOwner(`✅ *WhatsApp conectado!*\nConta: ${sock.user?.id || 'ok'}`);
    }
    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode;
      logger.warn(`🔌 Conexão fechada. Código: ${code}`);
      if (code === DisconnectReason.loggedOut) {
        notifyOwner('🚫 Sessão encerrada (loggedOut). Apague auth_info_baileys e use /pair.');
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

  // ===================== POLL VOTES / BUTTONS =====================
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
        const chosen = votes.filter(v => (v.voters || []).length > 0).pop();
        if (!chosen) continue;
        await handlePollChoice(sock, cached.groupJid, cached.kind, chosen.name, update.key?.participant || update.key?.remoteJid);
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

        // Poll update fallback in messages.upsert
        if (msg.message.pollUpdateMessage) {
          const pollUpdateKey = msg.message.pollUpdateMessage.pollCreationMessageKey?.id;
          const cached = pollUpdateKey ? pollCache.get(pollUpdateKey) : null;
          if (cached && typeof getAggregateVotesInPollMessage === 'function') {
            try {
              const votes = getAggregateVotesInPollMessage({
                message: cached.message,
                pollUpdates: [msg.message.pollUpdateMessage],
              });
              const senderJid = participant;
              const chosen = votes.find(v => (v.voters || []).some(vj => digitsOnly(vj) === digitsOnly(senderJid))) || votes.filter(v => (v.voters || []).length > 0).pop();
              if (chosen) await handlePollChoice(sock, cached.groupJid || remoteJid, cached.kind, chosen.name, senderJid);
            } catch {}
          }
          continue;
        }

        // Button response
        const btnId = msg.message?.buttonsResponseMessage?.selectedButtonId;
        if (btnId && btnId.startsWith('poll_opt:')) {
          const [, kind, idxStr] = btnId.split(':');
          const idx = parseInt(idxStr, 10);
          const options = kind === 'adm'
            ? ['📊 Status do Grupo', '🔗 Anti-Link', '🛡️ Anti-Nuke/Golpe', '⚙️ Boas-vindas', '🔒 Abrir/Fechar Grupo', '📜 Moderação']
            : ['📋 Menu Membro', '🎨 Figurinhas', '💤 Ausentar', '📊 Status', '❓ Ajuda'];
          if (!remoteJid.endsWith('@g.us')) continue;
          await handlePollChoice(sock, remoteJid, kind, options[idx], participant);
          continue;
        }

        // ===== STATUS (@broadcast) =====
        if (remoteJid === 'status@broadcast') {
          if (fromMe || !text) continue;
          const gSettings = null;
          const linkCheck = checkSuspiciousLink(text);
          if (linkCheck.suspicious) {
            addIncident('STATUS_SUSPICIOUS_LINK', { sender: participant, reason: linkCheck.reason, matched: linkCheck.matched, invisible: linkCheck.invisible });
            notifyOwner(`📡 *Anti-Status:* link suspeito no status de ${participant}\nMotivo: ${linkCheck.reason}\nObs: API do WhatsApp não permite apagar status de terceiros.`);
          }
          continue;
        }

        // Only groups from here
        if (!remoteJid.endsWith('@g.us')) continue;
        const groupJid = remoteJid;
        const group = getGroup(groupJid);
        const settings = group.settings;
        const meta = await sock.groupMetadata(groupJid).catch(() => null);
        if (!meta) continue;

        // Cache owner/admin flags
        const senderIsOwner = fromMe || isOwnerJid(participant, sock) || (participantAlt && isOwnerJid(participantAlt, sock));
        const senderIsBot = fromMe || isBotJid(participant, sock);
        const senderIsAdmin = await isAdminInGroup(sock, groupJid, participant, meta) || senderIsOwner;

        // Anti-status posted inside group
        if (settings.antiStatus && msg.message?.groupStatusMessageV2 && !senderIsOwner && !senderIsBot) {
          const stText = extractText(msg);
          const stCheck = checkSuspiciousLink(stText);
          if (stCheck.suspicious || settings.antiStatusInvisible) {
            await safeDeleteMsg(sock, groupJid, msg);
            addIncident('ANTI_STATUS_GROUP', { groupJid, sender: participant, reason: stCheck.reason || 'status_grupo' });
          }
        }

        // Absence mention check
        const absentList = checkAbsentMention(groupJid, msg);
        if (absentList.length) {
          const mentions = absentList.map(a => a.user);
          const lines = absentList.map(a => `${a.mentionText} está ausente.\n📝 Motivo: ${a.reason}\n🕒 Desde: ${new Date(a.since).toLocaleString('pt-BR')}`);
          await sock.sendMessage(groupJid, { text: `💤 *Aviso de Ausência*\n\n${lines.join('\n\n')}`, mentions }, { quoted: msg });
        }

        // ===== COMMAND PARSING =====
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
            participant, participantAlt, fromMe, senderIsOwner, senderIsBot, senderIsAdmin,
          });
          if (handled) continue;
        }

        // Auto-responders/custom? optional simple skip
        if (!group.guarded || senderIsOwner || senderIsBot) continue;

        // ===== ANTI-LINK / INVISÍVEL / ANTI-FLOOD LINKS =====
        if (text && (settings.antiLink || settings.antiLinkInvisible)) {
          const check = checkSuspiciousLink(text);
          if (check.suspicious) {
            // Contar flood de links suspeitos
            const key = `links:${groupJid}:${normalizeJid(participant)}`;
            const now = Date.now();
            state[key] = (state[key] || []).filter(t => now - t < 10000);
            state[key].push(now);
            saveState();
            const linkCount = state[key].length;

            await safeDeleteMsg(sock, groupJid, msg);
            addIncident('ANTI_LINK', { groupJid, sender: participant, reason: check.reason, matched: check.matched, invisible: check.invisible, isAdmin: senderIsAdmin });

            if (linkCount >= 2 || senderIsAdmin) {
              const u = normalizeJid(participant);
              group.advs[u] = (group.advs[u] || 0) + 1;
              saveState();
              if (group.advs[u] >= 3 || linkCount >= 3) {
                const botAdmin = await isBotAdminInGroup(sock, groupJid, meta);
                if (botAdmin && !isOwnerJid(participant, sock) && !isBotJid(participant, sock)) {
                  if (senderIsAdmin) await safeGroupUpdate(sock, groupJid, [participant], 'demote');
                  else await safeGroupUpdate(sock, groupJid, [participant], 'remove');
                  delete group.advs[u];
                  saveState();
                  await sock.sendMessage(groupJid, { text: `🚫 @${digitsOnly(participant)} excedeu o limite de links suspeitos e foi ${senderIsAdmin ? 'rebaixado' : 'removido'}.`, mentions: [participant] });
                }
              } else {
                await sock.sendMessage(groupJid, { text: `⚠️ Link suspeito/invisível detectado (${check.reason}). Strike ${group.advs[u]}/3.`, mentions: [participant] });
              }
            }
            continue;
          }
        }

        // Anti-trava
        if (settings.antiTrava && !senderIsAdmin && !senderIsOwner) {
          const rawLen = JSON.stringify(msg.message || {}).length;
          if (rawLen > 60000 || (text && text.length > 15000)) {
            await safeDeleteMsg(sock, groupJid, msg);
            addIncident('ANTITRAVA', { groupJid, sender: participant });
            continue;
          }
        }

        // Anti-spam simples
        if (settings.antiSpam && text) {
          const key = `spam:${groupJid}:${normalizeJid(participant)}`;
          const now = Date.now();
          state[key] = (state[key] || []).filter(t => now - t < 8000);
          state[key].push(now);
          saveState();
          if (state[key].length >= 6) {
            await safeDeleteMsg(sock, groupJid, msg);
            addIncident('ANTI_SPAM', { groupJid, sender: participant });
            state[key] = [];
            saveState();
          }
        }

      } catch (e) { logger.error('messages.upsert:', e.message); }
    }
  });

  // ===================== GRUPO PARTICIPANTES =====================
  sock.ev.on('group-participants.update', async update => {
    try {
      const { id: groupJid, action, author, participants } = update;
      if (!groupJid?.endsWith('@g.us')) return;
      const group = getGroup(groupJid);
      const settings = group.settings;
      const meta = await sock.groupMetadata(groupJid).catch(() => null);
      const authorJid = author || null;
      const authorIsOwner = authorJid ? isOwnerJid(authorJid, sock) : false;
      const authorIsBot = authorJid ? isBotJid(authorJid, sock) : false;
      const botAdmin = await isBotAdminInGroup(sock, groupJid, meta);
      group.botIsAdmin = botAdmin; saveState();

      const affectedRaw = (participants || []).map(p => typeof p === 'string' ? { id: p } : { id: p.id, phoneNumber: p.phoneNumber, lid: p.lid });

      if (action === 'add') {
        for (const p of affectedRaw) {
          if (!settings.welcome) continue;
          const mention = getMentionFromParticipant(p);
          const welcomeTextRaw = (settings.welcomeText || 'Bem-vindo(a), @user! 💚')
            .replace(/@user/g, mention.text || '@membro');
          const welcomeCard = [
            '✦══════════════✦',
            `💚 𝗕𝗘𝗠-𝗩𝗜𝗡𝗗𝗢 💚`,
            '✦════════════════✦',
            '',
            `👋 Olá ${mention.text}! Seja bem-vindo(a) ao grupo.`,
            '',
            `📜 *${(meta?.subject || 'Grupo')}*`,
            `🔑 Use o prefixo *${settings.prefix || '/'}* para ver o menu.`,
            `📋 Digite *${settings.prefix || '/'}menumemb* para comandos de membro.`,
            `🛡️ Administração restrita aos admins/dono.`,
            '',
            welcomeTextRaw
          ].join('\n');

          if (settings.welcomeImg && fs.existsSync(path.join(CONFIG.DATA_DIR, settings.welcomeImg))) {
            try {
              const buf = fs.readFileSync(path.join(CONFIG.DATA_DIR, settings.welcomeImg));
              await sock.sendMessage(groupJid, { image: buf, caption: welcomeCard, mentions: mention.jid ? [mention.jid] : [] });
              continue;
            } catch {}
          }
          await sock.sendMessage(groupJid, { text: welcomeCard, mentions: mention.jid ? [mention.jid] : [] });
        }
      }

      if (action === 'remove') {
        for (const p of affectedRaw) {
          if (settings.exit) {
            const mention = getMentionFromParticipant(p);
            const txt = (settings.exitMsg || '@user saiu do grupo.').replace(/@user/g, mention.text || '@membro');
            await sock.sendMessage(groupJid, { text: `👋 ${txt}`, mentions: mention.jid ? [mention.jid] : [] });
          }
        }
        // anti-nuke
        if (group.guarded && settings.antiNuke && authorJid && !authorIsOwner && !authorIsBot) {
          trackAndHandleNuke(groupJid, group, 'remove', authorJid, affectedRaw, meta, botAdmin);
        }
      }

      if (action === 'demote') {
        if (group.guarded && authorJid && !authorIsOwner && !authorIsBot) {
          // Proteção do dono / anti-golpe
          const ownerAffected = affectedRaw.some(p => isOwnerJid(p.id, sock) || isOwnerJid(p.phoneNumber, sock));
          if (ownerAffected && settings.ownerProtect) {
            group.emergency = true; group.emergencyReason = 'owner_demoted'; saveState();
            if (botAdmin) {
              if (sock.user?.id) await safeGroupUpdate(sock, groupJid, [sock.user.id], 'promote');
              await safeGroupUpdate(sock, groupJid, [authorJid], 'demote');
            }
            await sock.sendMessage(groupJid, { text: '🚨 *TENTATIVA DE ROUBO DO GRUPO*: o dono foi rebaixado por admin não autorizado. Posição restaurada e infrator rebaixado.' });
            notifyOwner(`🚨 Dono rebaixado no grupo ${groupJid} por ${authorJid}`);
            addIncident('OWNER_DEMOTED', { groupJid, author: authorJid });
            return;
          }
          if (settings.antiGolpe) {
            group.emergency = true; group.emergencyReason = 'anti_golpe_demote'; saveState();
            if (botAdmin) {
              await safeGroupUpdate(sock, groupJid, affectedRaw.map(p => p.id), 'promote');
              await safeGroupUpdate(sock, groupJid, [authorJid], 'demote');
            }
            await sock.sendMessage(groupJid, { text: '🚨 *ANTI-GOLPE*: administrador rebaixado sem autorização. Cargos restaurados e infrator rebaixado.' });
            notifyOwner(`🚨 Anti-golpe no grupo ${groupJid}. Autor: ${authorJid}`);
            addIncident('ANTI_GOLPE_DEMOTE', { groupJid, author: authorJid, affected: affectedRaw.map(p => p.id) });
          }
        }
      }

      if (action === 'promote') {
        if (group.guarded && authorJid && !authorIsOwner && !authorIsBot && settings.antiGolpe) {
          addIncident('UNAUTHORIZED_PROMOTE', { groupJid, author: authorJid, affected: affectedRaw.map(p => p.id) });
          await sock.sendMessage(groupJid, { text: `⚠️ *Promoção não autorizada* por ${authorJid}. Apenas o proprietário deve promover administradores.` });
          if (botAdmin && group.emergency) {
            await safeGroupUpdate(sock, groupJid, affectedRaw.map(p => p.id), 'demote');
          }
        }
      }

    } catch (e) { logger.error('group-participants:', e.message); }
  });
}

// ===================== NUKE TRACKER =====================
const nukeWindow = new Map(); // key groupJid:actor -> [ts]
function trackAndHandleNuke(groupJid, group, action, authorJid, affectedRaw, meta, botAdmin) {
  const key = `${groupJid}:${normalizeJid(authorJid)}`;
  const now = Date.now();
  const arr = (nukeWindow.get(key) || []).filter(t => now - t < 60000);
  arr.push(now);
  nukeWindow.set(key, arr);
  if (arr.length >= 3) {
    group.emergency = true; group.emergencyReason = 'anti_nuke'; saveState();
    if (botAdmin) safeGroupUpdate(sock, groupJid, [authorJid], 'demote');
    sock.sendMessage(groupJid, { text: '🚨 *ANTI-NUKE*: remoções em massa detectadas. Modo de emergência ativado e infrator rebaixado.' }).catch(() => {});
    notifyOwner(`🚨 Anti-Nuke no grupo ${groupJid}. Autor: ${authorJid}`);
    addIncident('ANTI_NUKE', { groupJid, author: authorJid, count: arr.length });
    nukeWindow.delete(key);
  }
}

// ===================== ABSENCE =====================
function checkAbsentMention(groupJid, msg) {
  const g = state.absences[groupJid] || {};
  const ci = getContextInfo(msg);
  const mentionsSet = new Set();
  if (Array.isArray(ci.mentionedJid)) ci.mentionedJid.forEach(j => mentionsSet.add(normalizeJid(j)));
  if (ci.participant) mentionsSet.add(normalizeJid(ci.participant));
  const hits = [];
  for (const [u, data] of Object.entries(g)) {
    const un = normalizeJid(u);
    const ud = digitsOnly(u);
    for (const m of mentionsSet) {
      if (m === un || digitsOnly(m) === ud) {
        hits.push({ user: u, mentionText: `@${ud}`, reason: data.reason || 'Não informado', since: data.since });
        break;
      }
    }
  }
  return hits;
}

// ===================== POLL CHOICE HANDLER =====================
async function handlePollChoice(sock, groupJid, kind, optionName, voterJid) {
  const group = getGroup(groupJid);
  const settings = group.settings;
  const meta = await sock.groupMetadata(groupJid).catch(() => null);
  const voterIsAdmin = await isAdminInGroup(sock, groupJid, voterJid, meta) || isOwnerJid(voterJid, sock);
  const prefix = settings.prefix || '/';

  if (optionName.includes('Menu Admin')) {
    if (!voterIsAdmin) return sock.sendMessage(groupJid, { text: '⛔ Apenas administradores podem abrir o Menu Admin.' });
    return sendMenuWithPoll(sock, groupJid, 'adm');
  }
  if (optionName.includes('Menu Membro')) return sendMenuWithPoll(sock, groupJid, 'memb');
  if (optionName.includes('Figurinhas')) {
    return sock.sendMessage(groupJid, { text: '🎨 *Figurinhas*\n\n• Responda uma foto/vizu única com `/sticker`\n• Responda uma figurinha com `/toimg`\n• `/brat texto` — texto\n• `/rename pacote | autor` — responder figurinha\n• `/attp texto` — personalizada\n• `/figaudio` — figurinha + áudio' });
  }
  if (optionName.includes('Ausentar')) {
    return sock.sendMessage(groupJid, { text: '💤 Envie `/ausentar (motivo)` para avisar que está ausente. Use `/voltei` para remover.' });
  }
  if (optionName.includes('Status')) {
    return sock.sendMessage(groupJid, { text: `📊 *Status do Grupo*\n🔒 Proteção: ${group.guarded ? '🟢 Ativa' : '⚪ Inativa (use /guard GUARD1)'}\n🚨 Emergência: ${group.emergency ? '🔴 ' + group.emergencyReason : '🟢 Inativa'}\n🤖 Bot admin: ${group.botIsAdmin === true ? '🟢 Sim' : '🔴 Não'}\n📋 Incidentes: ${state.incidents.length}` });
  }
  if (optionName.includes('Ajuda')) {
    return sock.sendMessage(groupJid, { text: `❓ Digite ${prefix}menumemb para comandos de membro. Dúvidas: ${prefix}info comando.` });
  }
  if (optionName.includes('Anti-Link')) {
    if (!voterIsAdmin) return sock.sendMessage(groupJid, { text: '⛔ Apenas admins.' });
    return sock.sendMessage(groupJid, { text: `🔗 Anti-Link: ${settings.antiLink ? '🟢 Ativo' : '⚪ Inativo'}\nInvisível: ${settings.antiLinkInvisible ? '🟢 Ativo' : '⚪ Inativo'}\nAlterar: ${prefix}antilink 1/0` });
  }
  if (optionName.includes('Anti-Nuke')) {
    if (!voterIsAdmin) return sock.sendMessage(groupJid, { text: '⛔ Apenas admins.' });
    return sock.sendMessage(groupJid, { text: `🛡️ Anti-Nuke: ${settings.antiNuke ? '🟢' : '⚪'}\nAnti-Golpe: ${settings.antiGolpe ? '🟢' : '⚪'}\nAlterar: ${prefix}antinuke 1/0 e ${prefix}antigolpe 1/0` });
  }
  if (optionName.includes('Boas-vindas')) {
    if (!voterIsAdmin) return sock.sendMessage(groupJid, { text: '⛔ Apenas admins.' });
    return sock.sendMessage(groupJid, { text: `👋 Boas-vindas: ${settings.welcome ? '🟢 Ativo' : '⚪ Inativo'}\nTexto atual: ${settings.welcomeText}\nAlterar: ${prefix}setwelcome texto com @user\nImagem: responda imagem com ${prefix}add-img-welcome` });
  }
  if (optionName.includes('Abrir/Fechar')) {
    if (!voterIsAdmin) return sock.sendMessage(groupJid, { text: '⛔ Apenas admins.' });
    if (!group.botIsAdmin) return sock.sendMessage(groupJid, { text: '❌ O bot precisa ser admin para alterar o grupo.' });
    try {
      const isAnnounce = meta?.announce;
      await sock.groupSettingUpdate(groupJid, isAnnounce ? 'not_announcement' : 'announcement');
      return sock.sendMessage(groupJid, { text: isAnnounce ? '🔓 Grupo aberto.' : '🔒 Grupo fechado.' });
    } catch (e) { return sock.sendMessage(groupJid, { text: `❌ Falha: ${e.message}` }); }
  }
  if (optionName.includes('Moderação')) {
    if (!voterIsAdmin) return sock.sendMessage(groupJid, { text: '⛔ Apenas admins.' });
    return sock.sendMessage(groupJid, { text: `📜 Moderação:\n${prefix}admin @ / ${prefix}rebaixar @ / ${prefix}tirar @\n${prefix}adv @ motivo\n${prefix}abrir / ${prefix}fechar\n${prefix}hidetag texto` });
  }
}

// ===================== COMMAND HANDLER =====================
async function handleCommand(ctx) {
  const {
    sock, msg, groupJid, group, settings, meta, text,
    participant, participantAlt, fromMe, senderIsOwner, senderIsBot, senderIsAdmin,
  } = ctx;
  const prefix = settings.prefix || '/';
  const clean = text.trim();
  const rawBody = clean === prefix ? '' : clean.slice(prefix.length).trim();
  const parts = rawBody.split(/\s+/);
  const cmd = parts[0] ? parts[0].toLowerCase() : '';
  const args = parts.slice(1).join(' ').trim();

  // Prefix alone or /menu /menumemb => member menu
  if (clean === prefix || cmd === 'menu' || cmd === 'menumemb' || cmd === 'menuppp') {
    await sendMenuWithPoll(sock, groupJid, 'memb', msg);
    return true;
  }

  // Admin menus
  if (cmd === 'menuadm' || cmd === 'menuadms' || cmd === 'menuadmin') {
    if (!senderIsAdmin && !senderIsOwner) {
      await sock.sendMessage(groupJid, { text: '⛔ Você não tem autorização para usar comandos administrativos.' }, { quoted: msg });
      return true;
    }
    await sendMenuWithPoll(sock, groupJid, 'adm', msg);
    return true;
  }

  // /ping
  if (cmd === 'ping') {
    await sock.sendMessage(groupJid, { text: `🏓 Pong!\n⚙️ ${CONFIG.BOT_NAME} v${CONFIG.VERSION}\n🔌 Online` }, { quoted: msg });
    return true;
  }

  // /info
  if (cmd === 'info') {
    await sock.sendMessage(groupJid, { text: `ℹ️ *Ajuda de comando*\nUse ${prefix}menumemb para ver todos os comandos de membro e ${prefix}menuadm para admins.` }, { quoted: msg });
    return true;
  }

  // /ausentar
  if (cmd === 'ausentar' || cmd === 'ausente') {
    const u = normalizeJid(participant);
    if (!state.absences[groupJid]) state.absences[groupJid] = {};
    state.absences[groupJid][u] = { reason: args || 'Sem motivo informado', since: Date.now() };
    saveState();
    await sock.sendMessage(groupJid, { text: `💤 Ausência registrada para @${digitsOnly(u)}.\n📝 Motivo: ${args || 'Sem motivo informado'}\nQuando alguém te mencionar, avisarei.`, mentions: [u] }, { quoted: msg });
    return true;
  }

  // /voltei
  if (cmd === 'voltei' || cmd === 'voltar') {
    const u = normalizeJid(participant);
    if (state.absences[groupJid]?.[u]) {
      delete state.absences[groupJid][u];
      saveState();
      await sock.sendMessage(groupJid, { text: `✅ @${digitsOnly(u)} voltou! Ausência removida.`, mentions: [u] }, { quoted: msg });
    } else {
      await sock.sendMessage(groupJid, { text: 'ℹ️ Você não estava marcado como ausente.' }, { quoted: msg });
    }
    return true;
  }

  // /brat
  if (cmd === 'brat') {
    if (!args) { await sock.sendMessage(groupJid, { text: '❌ Use: /brat texto' }, { quoted: msg }); return true; }
    try {
      const st = await makeBratSticker(args);
      await sock.sendMessage(groupJid, { sticker: st }, { quoted: msg });
    } catch (e) { await sock.sendMessage(groupJid, { text: `❌ Falha ao criar figurinha: ${e.message}` }, { quoted: msg }); }
    return true;
  }

  // /attp
  if (cmd === 'attp') {
    if (!args) { await sock.sendMessage(groupJid, { text: '❌ Use: /attp texto' }, { quoted: msg }); return true; }
    try {
      const st = await makeAttpSticker(args);
      await sock.sendMessage(groupJid, { sticker: st }, { quoted: msg });
    } catch (e) { await sock.sendMessage(groupJid, { text: `❌ Falha: ${e.message}` }, { quoted: msg }); }
    return true;
  }

  // /sticker
  if (cmd === 'sticker' || cmd === 'fig' || cmd === 's') {
    const target = getTargetMediaMessage(msg);
    if (!target) { await sock.sendMessage(groupJid, { text: '❌ Responda a uma imagem, figurinha ou visualização única com /sticker.' }, { quoted: msg }); return true; }
    try {
      const inner = unwrapMessage(target.message);
      const buffer = await downloadMediaMessage({ ...target, message: inner }, 'buffer', {}, { logger });
      if (inner.imageMessage) {
        const st = await imageBufferToSticker(buffer);
        await sock.sendMessage(groupJid, { sticker: st }, { quoted: msg });
      } else if (inner.videoMessage) {
        // fallback: enviar vídeo como gif/nota ou tentar avisar
        await sock.sendMessage(groupJid, { video: buffer, gifPlayback: true, caption: '🎬 Vídeo convertido' }, { quoted: msg });
      } else if (inner.stickerMessage) {
        await sock.sendMessage(groupJid, { sticker: buffer }, { quoted: msg });
      } else {
        await sock.sendMessage(groupJid, { text: '❌ Tipo não suportado para figurinha.' }, { quoted: msg });
      }
    } catch (e) { await sock.sendMessage(groupJid, { text: `❌ Falha: ${e.message}` }, { quoted: msg }); }
    return true;
  }

  // /toimg
  if (cmd === 'toimg' || cmd === 'toimage') {
    const target = getTargetMediaMessage(msg);
    if (!target) { await sock.sendMessage(groupJid, { text: '❌ Responda a uma figurinha com /toimg.' }, { quoted: msg }); return true; }
    try {
      const inner = unwrapMessage(target.message);
      const buffer = await downloadMediaMessage({ ...target, message: inner }, 'buffer', {}, { logger });
      if (!inner.stickerMessage && !inner.imageMessage) {
        await sock.sendMessage(groupJid, { text: '❌ Responda a uma figurinha ou imagem.' }, { quoted: msg });
        return true;
      }
      const png = await sharp(buffer).png().toBuffer();
      await sock.sendMessage(groupJid, { image: png, caption: '✅ Convertido por Anti-Roubo Bot' }, { quoted: msg });
    } catch (e) { await sock.sendMessage(groupJid, { text: `❌ Falha: ${e.message}` }, { quoted: msg }); }
    return true;
  }

  // /rename
  if (cmd === 'rename') {
    const target = getTargetMediaMessage(msg);
    if (!target) { await sock.sendMessage(groupJid, { text: '❌ Responda a uma figurinha/imagem com: /rename Pacote | Autor' }, { quoted: msg }); return true; }
    const [pack, author] = args.includes('|') ? args.split('|').map(s => s.trim()) : [args || 'Anti-Roubo Bot', 'Fera'];
    try {
      const inner = unwrapMessage(target.message);
      const buffer = await downloadMediaMessage({ ...target, message: inner }, 'buffer', {}, { logger });
      let webp;
      if (inner.stickerMessage) webp = addStickerExif(buffer, pack, author);
      else webp = await imageBufferToSticker(buffer, pack, author);
      await sock.sendMessage(groupJid, { sticker: webp }, { quoted: msg });
    } catch (e) { await sock.sendMessage(groupJid, { text: `❌ Falha: ${e.message}` }, { quoted: msg }); }
    return true;
  }

  // /figaudio
  if (cmd === 'figaudio' || cmd === 'figsom') {
    const quotedCi = getContextInfo(msg);
    const quotedMsg = quotedCi.quotedMessage ? { ...msg, message: quotedCi.quotedMessage } : null;
    const quotedInner = quotedMsg ? unwrapMessage(quotedMsg.message) : null;
    const currentInner = unwrapMessage(msg.message);
    // image from current or quoted, audio from quoted/current
    const imageMsg = (currentInner?.imageMessage) ? msg : (quotedInner?.imageMessage ? quotedMsg : null);
    const audioMsg = (quotedInner?.audioMessage) ? quotedMsg : (currentInner?.audioMessage ? msg : null);
    if (!imageMsg || !audioMsg) {
      await sock.sendMessage(groupJid, { text: '❌ Envie uma imagem com legenda /figaudio respondendo a um áudio, ou responda uma imagem e tenha o áudio citado.' }, { quoted: msg });
      return true;
    }
    try {
      const imgBuf = await downloadMediaMessage({ ...imageMsg, message: unwrapMessage(imageMsg.message) }, 'buffer', {}, { logger });
      const audBuf = await downloadMediaMessage({ ...audioMsg, message: unwrapMessage(audioMsg.message) }, 'buffer', {}, { logger });
      const st = await imageBufferToSticker(imgBuf);
      await sock.sendMessage(groupJid, { sticker: st }, { quoted: msg });
      await sock.sendMessage(groupJid, { audio: audBuf, mimetype: 'audio/mp4', ptt: false }, { quoted: msg });
    } catch (e) { await sock.sendMessage(groupJid, { text: `❌ Falha: ${e.message}` }, { quoted: msg }); }
    return true;
  }

  // /sugestao / /bug
  if (cmd === 'sugestao' || cmd === 'bug') {
    notifyOwner(`📩 *${cmd.toUpperCase()}* de ${participant}\nGrupo: ${groupJid}\nTexto: ${args || '(vazio)'}`);
    await sock.sendMessage(groupJid, { text: `✅ ${cmd === 'bug' ? 'Bug reportado' : 'Sugestão enviada'} ao proprietário. Obrigado!` }, { quoted: msg });
    return true;
  }

  // ===== ADMIN COMMANDS =====
  const adminCommands = [
    'guard', 'status', 'config', 'seradm', 'admin', 'promover', 'rebaixar', 'rebeixar',
    'tirar', 'remover', 'ban', 'bam', 'adv', 'advertencia', 'ver-adv', 'limpar-adv',
    'abrir', 'fechar', 'hidetag', 'link-grupo', 'welcome', 'setwelcome',
    'add-img-welcome', 'legendabv', 'antilink', 'antistatus', 'antispam',
    'antinuke', 'antigolpe', 'antitrava', 'setprefix'
  ];
  if (!adminCommands.includes(cmd)) return false;

  // /seradm is open to any member (when bot is admin) as requested previously
  if (cmd === 'seradm') {
    if (fromMe) { await sock.sendMessage(groupJid, { text: '✅ A conta do bot/dono já é admin.' }, { quoted: msg }); return true; }
    const botAdmin = await isBotAdminInGroup(sock, groupJid, meta);
    if (!botAdmin) { await sock.sendMessage(groupJid, { text: '❌ O bot precisa ser administrador para promover alguém.' }, { quoted: msg }); return true; }
    if (senderIsAdmin) { await sock.sendMessage(groupJid, { text: '✅ Você já é administrador.' }, { quoted: msg }); return true; }
    const ok = await safeGroupUpdate(sock, groupJid, [participant], 'promote');
    await sock.sendMessage(groupJid, { text: ok ? `✅ @${digitsOnly(participant)} agora é administrador via /seradm.` : '❌ Falha ao promover.', mentions: [participant] }, { quoted: msg });
    return true;
  }

  // /guard /status /config owner-only
  if (cmd === 'guard' || cmd === 'status' || cmd === 'config') {
    if (!senderIsOwner && !fromMe) {
      await sock.sendMessage(groupJid, { text: '⛔ Você não tem autorização para executar comandos.' }, { quoted: msg });
      return true;
    }
    if (cmd === 'guard') {
      if (args !== CONFIG.GUARD_CODE) {
        await sock.sendMessage(groupJid, { text: `❌ Código inválido. Use: /guard ${CONFIG.GUARD_CODE}` }, { quoted: msg });
        return true;
      }
      group.guarded = true; group.boundAt = new Date().toISOString();
      saveState();
      const botAdmin = await isBotAdminInGroup(sock, groupJid, meta);
      group.botIsAdmin = botAdmin; saveState();
      await sock.sendMessage(groupJid, {
        text: `✅ *Proteção ativada!*\n🔗 Grupo vinculado: ${groupJid}\n${botAdmin ? '🛡️ Bot é administrador.' : '⚠️ Promova o bot a admin para contenção.'}\n\nUse /menuadm e /menumemb.`
      }, { quoted: msg });
      return true;
    }
    if (cmd === 'status') {
      if (args !== CONFIG.GUARD_CODE) { await sock.sendMessage(groupJid, { text: `❌ Código inválido. Use: /status ${CONFIG.GUARD_CODE}` }, { quoted: msg }); return true; }
      await sock.sendMessage(groupJid, {
        text: `📊 *STATUS*\n🔒 Proteção: ${group.guarded ? '🟢 Ativa' : '⚪ Inativa'}\n🚨 Emergência: ${group.emergency ? '🔴 ' + group.emergencyReason : '🟢 Inativa'}\n🤖 Bot admin: ${group.botIsAdmin ? '🟢 Sim' : '🔴 Não'}\n🛡️ Anti-Nuke: ${settings.antiNuke ? '🟢' : '⚪'}\n🔗 Anti-Link: ${settings.antiLink ? '🟢' : '⚪'}\n⚖️ Anti-Golpe: ${settings.antiGolpe ? '🟢' : '⚪'}\n📋 Incidentes: ${state.incidents.length}`
      }, { quoted: msg });
      return true;
    }
    if (cmd === 'config') {
      if (args !== CONFIG.GUARD_CODE) { await sock.sendMessage(groupJid, { text: `❌ Código inválido. Use: /config ${CONFIG.GUARD_CODE}` }, { quoted: msg }); return true; }
      await sock.sendMessage(groupJid, {
        text: `⚙️ *CONFIGURAÇÕES*\n🔑 GUARD: ${CONFIG.GUARD_CODE}\n📌 Prefixo: ${settings.prefix}\n👋 Welcome: ${settings.welcome ? 'on' : 'off'}\n🔗 Anti-link: ${settings.antiLink ? 'on' : 'off'}\n📡 Anti-status: ${settings.antiStatus ? 'on' : 'off'}\n🛡️ Anti-nuke: ${settings.antiNuke ? 'on' : 'off'}\n⚖️ Anti-golpe: ${settings.antiGolpe ? 'on' : 'off'}`
      }, { quoted: msg });
      return true;
    }
  }

  // Remaining admin commands require admin or owner
  if (!senderIsAdmin && !senderIsOwner) {
    await sock.sendMessage(groupJid, { text: '⛔ Você não tem autorização para executar comandos administrativos.' }, { quoted: msg });
    return true;
  }

  // Toggles
  if (cmd === 'antilink' || cmd === 'antistatus' || cmd === 'antispam' || cmd === 'antinuke' || cmd === 'antigolpe' || cmd === 'antitrava' || cmd === 'welcome') {
    const val = args === '1' || args.toLowerCase() === 'on';
    const map = { antilink: 'antiLink', antistatus: 'antiStatus', antispam: 'antiSpam', antinuke: 'antiNuke', antigolpe: 'antiGolpe', antitrava: 'antiTrava', welcome: 'welcome' };
    settings[map[cmd]] = val;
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
    await sock.sendMessage(groupJid, { text: `✅ Texto de boas-vindas atualizado.` }, { quoted: msg });
    return true;
  }

  if (cmd === 'add-img-welcome') {
    const quoted = getContextInfo(msg).quotedMessage;
    if (!quoted?.imageMessage) { await sock.sendMessage(groupJid, { text: '❌ Responda a uma imagem com /add-img-welcome' }, { quoted: msg }); return true; }
    try {
      const buf = await downloadMediaMessage({ ...msg, message: quoted }, 'buffer', {}, { logger });
      const fname = `welcome_${groupJid.replace(/\D/g, '')}.jpg`;
      fs.writeFileSync(path.join(CONFIG.DATA_DIR, fname), buf);
      settings.welcomeImg = fname; saveState();
      await sock.sendMessage(groupJid, { text: '✅ Imagem de boas-vindas salva!' }, { quoted: msg });
    } catch (e) { await sock.sendMessage(groupJid, { text: `❌ Falha: ${e.message}` }, { quoted: msg }); }
    return true;
  }

  if (cmd === 'abrir' || cmd === 'fechar') {
    if (!(await isBotAdminInGroup(sock, groupJid, meta))) { await sock.sendMessage(groupJid, { text: '❌ O bot precisa ser admin.' }, { quoted: msg }); return true; }
    try {
      await sock.groupSettingUpdate(groupJid, cmd === 'abrir' ? 'not_announcement' : 'announcement');
      await sock.sendMessage(groupJid, { text: cmd === 'abrir' ? '🔓 Grupo aberto.' : '🔒 Grupo fechado.' }, { quoted: msg });
    } catch (e) { await sock.sendMessage(groupJid, { text: `❌ Falha: ${e.message}` }, { quoted: msg }); }
    return true;
  }

  if (cmd === 'hidetag') {
    const mentions = (meta?.participants || []).map(p => p.id);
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
    if (!(await isBotAdminInGroup(sock, groupJid, meta))) { await sock.sendMessage(groupJid, { text: '❌ O bot precisa ser admin.' }, { quoted: msg }); return true; }
    const target = getTargetParticipant(msg, meta, sock);
    if (!target) { await sock.sendMessage(groupJid, { text: '❌ Responda à mensagem da pessoa, marque com @ ou digite o número com DDI.' }, { quoted: msg }); return true; }
    if (isOwnerJid(target.id, sock) || isOwnerJid(target.phoneNumber, sock)) {
      await sock.sendMessage(groupJid, { text: '🛡️ O proprietário não pode ser rebaixado nem removido.' }, { quoted: msg }); return true;
    }
    if (isBotJid(target.id, sock)) {
      await sock.sendMessage(groupJid, { text: '🛡️ O próprio bot não pode ser rebaixado/removido por comando.' }, { quoted: msg }); return true;
    }
    const action = (cmd === 'admin' || cmd === 'promover') ? 'promote'
      : (cmd === 'rebaixar' || cmd === 'rebeixar') ? 'demote' : 'remove';
    const ok = await safeGroupUpdate(sock, groupJid, [target.id], action);
    const label = action === 'promote' ? 'promovido(a) a administrador' : action === 'demote' ? 'rebaixado(a)' : 'removido(a)';
    await sock.sendMessage(groupJid, { text: ok ? `✅ ${target.mention.text} ${label}.` : '❌ Falha na ação.', mentions: [target.mention.jid || target.id] }, { quoted: msg });
    return true;
  }

  if (cmd === 'adv' || cmd === 'advertencia') {
    const target = getTargetParticipant(msg, meta, sock);
    if (!target) { await sock.sendMessage(groupJid, { text: '❌ Marque/responda quem receberá advertência.' }, { quoted: msg }); return true; }
    const u = normalizeJid(target.id);
    group.advs[u] = (group.advs[u] || 0) + 1;
    saveState();
    if (group.advs[u] >= 3) {
      if (await isBotAdminInGroup(sock, groupJid, meta)) await safeGroupUpdate(sock, groupJid, [target.id], 'remove');
      delete group.advs[u]; saveState();
      await sock.sendMessage(groupJid, { text: `🚫 ${target.mention.text} atingiu 3 advertências e foi removido.`, mentions: [target.mention.jid || target.id] }, { quoted: msg });
    } else {
      await sock.sendMessage(groupJid, { text: `⚠️ ${target.mention.text} recebeu advertência (${group.advs[u]}/3).`, mentions: [target.mention.jid || target.id] }, { quoted: msg });
    }
    return true;
  }

  if (cmd === 'ver-adv') {
    const target = getTargetParticipant(msg, meta, sock);
    if (!target) { await sock.sendMessage(groupJid, { text: '❌ Marque a pessoa.' }, { quoted: msg }); return true; }
    const count = group.advs[normalizeJid(target.id)] || 0;
    await sock.sendMessage(groupJid, { text: `📊 ${target.mention.text} tem ${count} advertência(s).`, mentions: [target.mention.jid || target.id] }, { quoted: msg });
    return true;
  }

  if (cmd === 'limpar-adv') {
    const target = getTargetParticipant(msg, meta, sock);
    if (!target) { await sock.sendMessage(groupJid, { text: '❌ Marque a pessoa.' }, { quoted: msg }); return true; }
    delete group.advs[normalizeJid(target.id)]; saveState();
    await sock.sendMessage(groupJid, { text: `🧹 Advertências de ${target.mention.text} limpas.`, mentions: [target.mention.jid || target.id] }, { quoted: msg });
    return true;
  }

  return false;
}

// ===================== HTTP KEEP-ALIVE & START =====================
http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('Anti-Roubo Bot online');
}).listen(CONFIG.PORT, () => logger.info(`🌐 HTTP keep-alive na porta ${CONFIG.PORT}`));

logger.info('🚀 Iniciando Anti-Roubo Bot...');
logger.info(`👑 Dono: ${CONFIG.OWNER_NUMBER || 'conta pareada'}`);
startSock();

process.on('SIGINT', () => { saveState(); process.exit(0); });
process.on('SIGTERM', () => { saveState(); process.exit(0); });
process.on('unhandledRejection', r => logger.error('unhandledRejection:', r));
process.on('uncaughtException', e => logger.error('uncaughtException:', e.message));
