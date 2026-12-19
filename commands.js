// commands.js — Comandos, menus interativos (enquete/botões) e utilitários do bot
const fs = require('fs');
const path = require('path');
const { downloadMediaMessage } = require('@whiskeysockets/baileys');

const config = require('./config');
const protection = require('./protection');

// sharp opcional (para figurinhas/brat/attp/toimg)
let sharp = null;
try { sharp = require('sharp'); } catch {}

// Fallbacks de utils (evita quebra se utils.js não exportar algo)
let utils = {};
try { utils = require('./utils'); } catch { utils = {}; }

// Fallbacks de ui (opcional)
let ui = {};
try { ui = require('./ui'); } catch { ui = {}; }

// ===================== HELPERS BÁSICOS =====================
function normalizeJid(jid) {
  if (utils.normalizeJid) return utils.normalizeJid(jid);
  if (!jid) return '';
  const s = String(jid).trim();
  if (!s.includes('@')) return `${s.split(':')[0]}@s.whatsapp.net`;
  const [u, d] = s.split('@');
  return `${u.split(':')[0]}@${d}`;
}

function digitsOnly(s) {
  if (utils.digitsOnly) return utils.digitsOnly(s);
  return String(s || '').replace(/\D/g, '');
}

function unwrapMessage(message) {
  if (ui.unwrapMessage) return ui.unwrapMessage(message);
  let cur = message;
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

function extractText(msg) {
  if (ui.extractMessageText) return ui.extractMessageText(msg);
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

function safeGroupUpdate(sock, groupJid, jids, action) {
  return sock.groupParticipantsUpdate(groupJid, jids, action)
    .then(() => true)
    .catch(() => false);
}

// ===================== PERSISTÊNCIA LOCAL DE COMANDOS =====================
const DATA_FILE = path.join(config.DATA_DIR || './data', 'commands_data.json');

function ensureDataDir() {
  const dir = config.DATA_DIR || './data';
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

let cmdData = {
  groups: {},     // groupJid -> settings
  advs: {},       // groupJid -> { userJid: count }
  absences: {},   // groupJid -> { userJid: { reason, since } }
  warnings: {},   // userJid -> { count, blocked, lastTs, lastText }
};

try {
  ensureDataDir();
  if (fs.existsSync(DATA_FILE)) {
    cmdData = { ...cmdData, ...JSON.parse(fs.readFileSync(DATA_FILE, 'utf-8')) };
  }
} catch {}

function saveCmdData() {
  try {
    ensureDataDir();
    fs.writeFileSync(DATA_FILE, JSON.stringify(cmdData, null, 2));
  } catch {}
}

function getGroupSettings(groupJid) {
  if (!cmdData.groups[groupJid]) {
    cmdData.groups[groupJid] = {
      prefix: config.DEFAULT_PREFIX || '/',
      welcome: true,
      welcomeText: 'Bem-vindo(a), @user! 💚\nUse o prefixo / para ver o menu.',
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
      onlyAdmin: false,
      botBlockedUsers: [],
      emergency: false,
      emergencyReason: '',
      guarded: true,
      botIsAdmin: null,
    };
    saveCmdData();
  }
  return cmdData.groups[groupJid];
}

// ===================== AUTORIZAÇÃO / ADMIN / MENÇÕES =====================
function isOwnerJid(jid, sock) {
  if (!jid) return false;
  if (utils.isOwnerSync) {
    try { if (utils.isOwnerSync(jid, null, sock)) return true; } catch {}
  }
  const d = digitsOnly(jid);
  const ownerD = digitsOnly(config.OWNER_NUMBER || '');
  if (ownerD && d && (d === ownerD || d.endsWith(ownerD) || ownerD.endsWith(d))) return true;

  if (sock?.user?.id && normalizeJid(jid) === normalizeJid(sock.user.id)) return true;
  if (sock?.user?.lid && normalizeJid(jid) === normalizeJid(sock.user.lid)) return true;

  if (config.OWNER_NUMBER && config.PAIRING_NUMBER && config.OWNER_NUMBER === config.PAIRING_NUMBER) {
    const ownIds = [sock?.user?.id, sock?.user?.lid, sock?.authState?.creds?.me?.id, sock?.authState?.creds?.me?.lid]
      .filter(Boolean)
      .map(normalizeJid);
    if (ownIds.includes(normalizeJid(jid))) return true;
  }
  return false;
}

async function isOwnerAsyncJid(jid, altJid, sock) {
  if (isOwnerJid(jid, sock) || (altJid && isOwnerJid(altJid, sock))) return true;
  if (utils.isOwnerAsync) {
    try { if (await utils.isOwnerAsync(jid, altJid, sock)) return true; } catch {}
  }
  // Resolve LID via Baileys
  const targets = [jid, altJid].filter(Boolean).map(normalizeJid);
  for (const t of targets) {
    if (t.endsWith('@lid')) {
      try {
        const pn = await sock?.signalRepository?.lidMapping?.getPNForLID?.(t)
          || await sock?.signalRepository?.lidMapping?.getPNForLID?.(t.split('@')[0]);
        if (pn && digitsOnly(pn) === digitsOnly(config.OWNER_NUMBER || '')) return true;
      } catch {}
    }
  }
  return false;
}

function isBotJid(jid, sock) {
  if (!jid) return false;
  if (utils.isBotSync) {
    try { if (utils.isBotSync(jid, null, sock)) return true; } catch {}
  }
  const n = normalizeJid(jid);
  return n === normalizeJid(sock?.user?.id) || n === normalizeJid(sock?.user?.lid);
}

function participantMatches(p, jid, altJid) {
  const targets = [jid, altJid].filter(Boolean).map(normalizeJid);
  const targetDigits = targets.flatMap(t => [digitsOnly(t), digitsOnly(t.split('@')[0])]).filter(Boolean);

  const pIds = [p.id, p.phoneNumber, p.lid].filter(Boolean).map(normalizeJid);
  const pDigits = [p.id, p.phoneNumber, p.lid].filter(Boolean).map(digitsOnly).filter(Boolean);

  for (const t of targets) if (pIds.includes(t)) return true;
  for (const d of targetDigits) {
    if (pDigits.some(pd => pd === d || (pd.length >= 8 && d.length >= 8 && (pd.endsWith(d) || d.endsWith(pd))))) {
      return true;
    }
  }
  return false;
}

async function isAdminInGroup(sock, groupJid, jid, altJid = null, meta = null) {
  if (!meta) { try { meta = await sock.groupMetadata(groupJid); } catch { return false; } }
  for (const p of meta.participants || []) {
    if (participantMatches(p, jid, altJid)) {
      return p.admin === 'admin' || p.admin === 'superadmin';
    }
  }
  return false;
}

async function isBotAdminInGroup(sock, groupJid, meta = null) {
  if (!meta) { try { meta = await sock.groupMetadata(groupJid); } catch { return false; } }
  const botId = sock?.user?.id;
  const botLid = sock?.user?.lid;
  for (const p of meta.participants || []) {
    if (participantMatches(p, botId, botLid)) {
      return p.admin === 'admin' || p.admin === 'superadmin';
    }
  }
  return false;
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

function resolveTargetFromMsg(msg, meta, sock, argsText = '') {
  const ci = getContextInfo(msg);
  const candidates = [];
  if (ci.participant) candidates.push(ci.participant);
  if (ci.participantAlt) candidates.push(ci.participantAlt);
  if (ci.participantPn) candidates.push(ci.participantPn);
  if (Array.isArray(ci.mentionedJid)) candidates.push(...ci.mentionedJid);

  const text = (argsText || extractText(msg) || '').trim();
  const numMatch = text.match(/\b\d{8,15}\b/);
  if (numMatch) candidates.push(numMatch[0]);
  if (text.includes('@')) {
    const m = text.match(/@(\d{8,15})/);
    if (m) candidates.push(m[1]);
  }

  const participants = (meta?.participants || []).map(p => ({
    id: p.id,
    phoneNumber: p.phoneNumber || null,
    lid: p.lid || null,
    admin: p.admin || null,
    notify: p.notify || p.name || null,
  }));

  for (const cand of candidates) {
    for (const p of participants) {
      if (participantMatches(p, cand, null)) {
        return { ...p, mention: formatMentionObj(p) };
      }
    }
  }
  return null;
}

// ===================== RATE LIMIT / ANTI-BAN =====================
const CMD_WINDOW_MS = 2500;

function checkRateLimit(userJid, text) {
  const u = normalizeJid(userJid);
  const w = cmdData.warnings[u] || { count: 0, blocked: false, lastTs: 0, lastText: '' };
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
      cmdData.warnings[u] = w;
      saveCmdData();
      return { blocked: true, warn: w.count };
    }
    cmdData.warnings[u] = w;
    saveCmdData();
    return { blocked: false, warn: w.count };
  }

  w.lastTs = now;
  w.lastText = clean;
  cmdData.warnings[u] = w;
  saveCmdData();
  return { blocked: false, warn: 0 };
}

// ===================== FIGURINHAS / MÍDIA =====================
function addStickerExif(webpBuffer, packname = 'Anti-Roubo Bot', author = 'Fera') {
  try {
    const json = {
      'sticker-pack-id': 'com.anti-roubo.bot',
      'sticker-pack-name': packname,
      'sticker-pack-publisher': author,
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
  } catch {
    return webpBuffer;
  }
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
    if ((cur + ' ' + w).trim().length > 14) {
      if (cur.trim()) lines.push(cur.trim());
      cur = w;
    } else {
      cur = (cur + ' ' + w).trim();
    }
  }
  if (cur.trim()) lines.push(cur.trim());

  const fontSize = lines.length > 6 ? 40 : lines.length > 3 ? 56 : 74;
  const lineHeight = fontSize * 1.12;
  const startY = 256 - ((lines.length - 1) * lineHeight) / 2;
  const tspans = lines.map((l, i) =>
    `<text x="256" y="${startY + i * lineHeight}" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-weight="bold" font-size="${fontSize}" fill="#111">${l}</text>`
  ).join('');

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
  if (m.imageMessage || m.videoMessage || m.stickerMessage || m.audioMessage) return msg;
  const ci = getContextInfo(msg);
  if (ci.quotedMessage) {
    const quoted = { ...msg, message: ci.quotedMessage };
    const inner = unwrapMessage(quoted.message);
    if (inner && (inner.imageMessage || inner.videoMessage || inner.stickerMessage || inner.audioMessage)) {
      return quoted;
    }
  }
  return null;
}

// ===================== MENUS BONITOS =====================
function formatDateNow() {
  const d = new Date();
  const pad = n => String(n).padStart(2, '0');
  return {
    date: `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}`,
    time: `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`,
  };
}

function buildMenuText(kind, groupJid) {
  const g = getGroupSettings(groupJid);
  const { date, time } = formatDateNow();
  const prefix = g.prefix || config.DEFAULT_PREFIX || '/';
  const head = kind === 'adm' ? '🛡️ 𝗠𝗘𝗡𝗨 𝗔𝗗𝗠𝗜𝗡 🛡️' : '💚 𝗠𝗘𝗡𝗨 𝗣𝗥𝗜𝗡𝗖𝗜𝗣𝗔𝗟 💚';

  const lines = [
    '✦══════════════✦',
    head,
    '✦════════════════✦',
    '',
    '✧━━━━━━━━━━━━━━━━━✧',
    `┃ 👋 Bem-vindo! ${config.BOT_NAME || 'Anti-Roubo Bot'}`,
    `┃ 📅 Data: ${date}`,
    `┃ ⏰ Hora: ${time}`,
    `┃ 🔑 Prefixo: ${prefix}`,
    `┃ ⚙️  Versão: ${config.VERSION || '9.8.0'}`,
    `┃ 🧑‍💻 Meu dono: ${config.OWNER_DISPLAY || (config.OWNER_NUMBER ? '+' + config.OWNER_NUMBER : 'Dono')}`,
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
      '┃ • /adv motivo, /ver-adv, /limpar-adv',
      '┃ • /hidetag, /link-grupo',
      '╰━━━━━━━━━━━━━━━━━━',
      '',
      '╭━━━〔 ⚙️ PROTEÇÕES 〕━━━╮',
      '┃ • /antilink 1/0 — link comum e invisível',
      '┃ • /antistatus 1/0 — status no grupo/status',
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
      '┃ 🚫 Comandos em sequência/repetidos podem banir do bot.',
      '┃ 🛡️ O dono e os administradores são protegidos.',
      '╰━━━━━━━━━━━━━━━━━━',
      '',
      '💚 Vote na enquete abaixo para escolher uma opção.'
    );
  }

  return lines.join('\n');
}

const pollCache = new Map();

async function sendMenuWithPoll(sock, groupJid, kind = 'memb', quoted = null) {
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

    // Botões interativos (fallback visual além da enquete)
    try {
      await sock.sendMessage(groupJid, {
        text: kind === 'adm' ? '🛡️ *Atalhos do Menu Admin:*' : '💚 *Atalhos do Menu Membro:*',
        footer: config.BOT_NAME || 'Anti-Roubo Bot',
        buttons: options.slice(0, 3).map((opt, i) => ({
          buttonId: `poll_opt:${kind}:${i}`,
          buttonText: { displayText: opt },
          type: 1
        })),
        headerType: 1
      }, quoted ? { quoted } : {});
    } catch {}
  } catch (e) {
    // Se enquete falhar, ainda tenta texto simples
    await sock.sendMessage(groupJid, { text: `${text}\n\n🔘 *Opções:*\n${options.map(o => '• ' + o).join('\n')}` }).catch(() => {});
  }
}

async function handlePollChoice(sock, groupJid, kind, optionName, voterJid) {
  const g = getGroupSettings(groupJid);
  const prefix = g.prefix || '/';
  let meta = null;
  try { meta = await sock.groupMetadata(groupJid); } catch {}
  const voterIsAdmin = (await isAdminInGroup(sock, groupJid, voterJid, null, meta)) || isOwnerJid(voterJid, sock);

  if (!optionName) return;
  if (optionName.includes('Menu Admin')) {
    if (!voterIsAdmin) return sock.sendMessage(groupJid, { text: '⛔ Apenas administradores podem abrir o Menu Admin.' });
    return sendMenuWithPoll(sock, groupJid, 'adm');
  }
  if (optionName.includes('Menu Membro')) return sendMenuWithPoll(sock, groupJid, 'memb');

  if (optionName.includes('Figurinhas')) {
    return sock.sendMessage(groupJid, {
      text: '🎨 *Figurinhas*\n\n• Responda uma foto/vizu única com `/sticker`\n• Responda uma figurinha com `/toimg`\n• `/brat texto` — texto\n• `/rename pacote | autor` — responder figurinha\n• `/attp texto` — personalizada\n• `/figaudio` — figurinha + áudio'
    });
  }
  if (optionName.includes('Ausentar')) {
    return sock.sendMessage(groupJid, { text: '💤 Envie `/ausentar (motivo)` para avisar que está ausente. Use `/voltei` para remover.' });
  }
  if (optionName.includes('Status')) {
    const botAdmin = await isBotAdminInGroup(sock, groupJid, meta);
    return sock.sendMessage(groupJid, {
      text: `📊 *Status do Grupo*\n🔒 Proteção: ${g.guarded ? '🟢 Ativa' : '⚪ Inativa (use /guard GUARD1)'}\n🚨 Emergência: ${g.emergency ? '🔴 ' + g.emergencyReason : '🟢 Inativa'}\n🤖 Bot admin: ${botAdmin ? '🟢 Sim' : '🔴 Não'}`
    });
  }
  if (optionName.includes('Ajuda')) {
    return sock.sendMessage(groupJid, { text: `❓ Digite ${prefix}menumemb para comandos de membro. Dúvidas: ${prefix}info comando.` });
  }
  if (optionName.includes('Anti-Link')) {
    if (!voterIsAdmin) return sock.sendMessage(groupJid, { text: '⛔ Apenas admins.' });
    return sock.sendMessage(groupJid, { text: `🔗 Anti-Link: ${g.antiLink ? '🟢 Ativo' : '⚪ Inativo'}\nInvisível: ${g.antiLinkInvisible ? '🟢 Ativo' : '⚪ Inativo'}\nAlterar: ${prefix}antilink 1/0` });
  }
  if (optionName.includes('Anti-Nuke')) {
    if (!voterIsAdmin) return sock.sendMessage(groupJid, { text: '⛔ Apenas admins.' });
    return sock.sendMessage(groupJid, { text: `🛡️ Anti-Nuke: ${g.antiNuke ? '🟢' : '⚪'}\nAnti-Golpe: ${g.antiGolpe ? '🟢' : '⚪'}\nAlterar: ${prefix}antinuke 1/0 e ${prefix}antigolpe 1/0` });
  }
  if (optionName.includes('Boas-vindas')) {
    if (!voterIsAdmin) return sock.sendMessage(groupJid, { text: '⛔ Apenas admins.' });
    return sock.sendMessage(groupJid, { text: `👋 Boas-vindas: ${g.welcome ? '🟢 Ativo' : '⚪ Inativo'}\nTexto atual: ${g.welcomeText}\nAlterar: ${prefix}setwelcome texto com @user\nImagem: responda imagem com ${prefix}add-img-welcome` });
  }
  if (optionName.includes('Abrir/Fechar')) {
    if (!voterIsAdmin) return sock.sendMessage(groupJid, { text: '⛔ Apenas admins.' });
    const botAdmin = await isBotAdminInGroup(sock, groupJid, meta);
    if (!botAdmin) return sock.sendMessage(groupJid, { text: '❌ O bot precisa ser admin para alterar o grupo.' });
    try {
      const isAnnounce = meta?.announce;
      await sock.groupSettingUpdate(groupJid, isAnnounce ? 'not_announcement' : 'announcement');
      return sock.sendMessage(groupJid, { text: isAnnounce ? '🔓 Grupo aberto.' : '🔒 Grupo fechado.' });
    } catch (e) {
      return sock.sendMessage(groupJid, { text: `❌ Falha: ${e.message}` });
    }
  }
  if (optionName.includes('Moderação')) {
    if (!voterIsAdmin) return sock.sendMessage(groupJid, { text: '⛔ Apenas admins.' });
    return sock.sendMessage(groupJid, { text: `📜 Moderação:\n${prefix}admin @ / ${prefix}rebaixar @ / ${prefix}tirar @\n${prefix}adv @ motivo\n${prefix}abrir / ${prefix}fechar\n${prefix}hidetag texto` });
  }
}

// ===================== AUSÊNCIAS =====================
function checkAbsentMention(groupJid, msg) {
  const g = cmdData.absences[groupJid] || {};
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

// ===================== HANDLER PRINCIPAL =====================
async function handleButtonAction(buttonId, senderJid, senderAltJid, groupJid, opts = {}) {
  if (!buttonId || !buttonId.startsWith('poll_opt:')) return null;
  const { sock, fromMe = false } = opts;
  if (!groupJid || !groupJid.endsWith('@g.us')) return null;

  const [, kind, idxStr] = buttonId.split(':');
  const idx = parseInt(idxStr, 10);
  const options = kind === 'adm'
    ? ['📊 Status do Grupo', '🔗 Anti-Link', '🛡️ Anti-Nuke/Golpe', '⚙️ Boas-vindas', '🔒 Abrir/Fechar Grupo', '📜 Moderação']
    : ['📋 Menu Membro', '🎨 Figurinhas', '💤 Ausentar', '📊 Status', '❓ Ajuda'];

  await handlePollChoice(sock, groupJid, kind, options[idx], senderJid);
  return { handled: true };
}

async function handleCommand(arg1, arg2, arg3, arg4, arg5 = {}) {
  // Suporta tanto handleCommand(ctx) quanto handleCommand(text, senderJid, senderAltJid, groupJid, opts)
  let ctx;
  if (arg1 && typeof arg1 === 'object' && !Array.isArray(arg1)) {
    ctx = arg1;
  } else {
    ctx = {
      text: arg1,
      participant: arg2,
      participantAlt: arg3,
      groupJid: arg4,
      ...arg5,
    };
  }

  const {
    sock,
    msg,
    groupJid,
    text,
    participant,
    participantAlt,
    fromMe = false,
  } = ctx;

  if (!sock || !groupJid || !groupJid.endsWith('@g.us')) return null;

  const clean = String(text || '').trim();
  if (!clean) return null;

  const g = getGroupSettings(groupJid);
  const prefix = g.prefix || config.DEFAULT_PREFIX || '/';
  if (!clean.startsWith(prefix)) return null;

  const rawBody = clean.slice(prefix.length).trim();
  const parts = rawBody.split(/\s+/);
  const cmd = parts[0] ? parts[0].toLowerCase() : '';
  const args = parts.slice(1).join(' ').trim();

  let meta = null;
  try { meta = await sock.groupMetadata(groupJid); } catch {}

  const senderIsOwner = fromMe || (await isOwnerAsyncJid(participant, participantAlt, sock));
  const senderIsBot = fromMe || isBotJid(participant, sock);
  const senderIsAdmin = senderIsOwner || (await isAdminInGroup(sock, groupJid, participant, participantAlt, meta));

  // Prefixo sozinho ou /menu /menumemb
  if (clean === prefix || ['menu', 'menumemb', 'menuppp', 'menu-all', 'menudown', 'menuia', 'menujogos', 'menualteradores', 'menuaniversario', 'menugolds', 'menuefeitos'].includes(cmd)) {
    if (cmd === 'menu-all') {
      await sock.sendMessage(groupJid, { text: '📚 *MENU COMPLETO*\nUse /menumemb para comandos gerais e /menuadm para administração.' }, { quoted: msg });
      return true;
    }
    await sendMenuWithPoll(sock, groupJid, 'memb', msg);
    return true;
  }

  // /menuadm /menuaadm
  if (['menuadm', 'menuadms', 'menuadmin'].includes(cmd)) {
    if (!senderIsAdmin && !senderIsOwner) {
      await sock.sendMessage(groupJid, { text: '⛔ Você não tem autorização para executar comandos.' }, { quoted: msg });
      return true;
    }
    await sendMenuWithPoll(sock, groupJid, 'adm', msg);
    return true;
  }

  // ===== PING / INFO =====
  if (cmd === 'ping') {
    await sock.sendMessage(groupJid, {
      text: `🏓 Pong!\n⚙️ ${config.BOT_NAME || 'Anti-Roubo Bot'} v${config.VERSION || '9.8.0'}\n🔌 Online e protegendo`
    }, { quoted: msg });
    return true;
  }

  if (cmd === 'info') {
    await sock.sendMessage(groupJid, {
      text: `ℹ️ *Ajuda*\nUse ${prefix}menumemb para ver comandos de membro e ${prefix}menuadm para administração.`
    }, { quoted: msg });
    return true;
  }

  // ===== RATE LIMIT (anti-ban) =====
  if (!senderIsOwner && !senderIsBot) {
    const rate = checkRateLimit(participant, text);
    if (rate.blocked) return true;
    if (rate.warn) {
      await sock.sendMessage(groupJid, {
        text: `⚠️ *Aviso ${rate.warn}/2*\nNão mande comandos em sequência ou repetidos. No próximo você será bloqueado do bot.`
      }, { quoted: msg });
      return true;
    }
  }

  // ===== AUSÊNCIA =====
  if (cmd === 'ausentar' || cmd === 'ausente') {
    const u = normalizeJid(participant);
    if (!cmdData.absences[groupJid]) cmdData.absences[groupJid] = {};
    cmdData.absences[groupJid][u] = {
      reason: args || 'Sem motivo informado',
      since: Date.now(),
    };
    saveCmdData();
    const mention = formatMentionObj(participant);
    await sock.sendMessage(groupJid, {
      text: `💤 Ausência registrada para ${mention.text}.\n📝 Motivo: ${args || 'Sem motivo informado'}\nQuando alguém te mencionar, avisarei.`,
      mentions: mention.jid ? [mention.jid] : []
    }, { quoted: msg });
    return true;
  }

  if (cmd === 'voltei' || cmd === 'voltar') {
    const u = normalizeJid(participant);
    if (cmdData.absences[groupJid]?.[u]) {
      delete cmdData.absences[groupJid][u];
      saveCmdData();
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

  // ===== FIGURINHAS / MÍDIA =====
  if (cmd === 'brat') {
    if (!args) {
      await sock.sendMessage(groupJid, { text: '❌ Use: /brat texto' }, { quoted: msg });
      return true;
    }
    try {
      const st = await makeBratSticker(args);
      await sock.sendMessage(groupJid, { sticker: st }, { quoted: msg });
    } catch (e) {
      await sock.sendMessage(groupJid, { text: `❌ Falha ao criar figurinha: ${e.message}` }, { quoted: msg });
    }
    return true;
  }

  if (cmd === 'attp') {
    if (!args) {
      await sock.sendMessage(groupJid, { text: '❌ Use: /attp texto' }, { quoted: msg });
      return true;
    }
    try {
      const st = await makeAttpSticker(args);
      await sock.sendMessage(groupJid, { sticker: st }, { quoted: msg });
    } catch (e) {
      await sock.sendMessage(groupJid, { text: `❌ Falha: ${e.message}` }, { quoted: msg });
    }
    return true;
  }

  if (['sticker', 'fig', 's'].includes(cmd)) {
    const target = getTargetMediaMessage(msg);
    if (!target) {
      await sock.sendMessage(groupJid, { text: '❌ Responda a uma imagem, figurinha ou visualização única com /sticker.' }, { quoted: msg });
      return true;
    }
    try {
      const inner = unwrapMessage(target.message);
      const buffer = await downloadMediaMessage({ ...target, message: inner }, 'buffer', {}, {});
      if (inner.imageMessage) {
        const st = await imageBufferToSticker(buffer);
        await sock.sendMessage(groupJid, { sticker: st }, { quoted: msg });
      } else if (inner.stickerMessage) {
        await sock.sendMessage(groupJid, { sticker: buffer }, { quoted: msg });
      } else if (inner.videoMessage) {
        await sock.sendMessage(groupJid, { video: buffer, gifPlayback: true, caption: '🎬 Vídeo recebido' }, { quoted: msg });
      } else {
        await sock.sendMessage(groupJid, { text: '❌ Tipo não suportado para figurinha.' }, { quoted: msg });
      }
    } catch (e) {
      await sock.sendMessage(groupJid, { text: `❌ Falha: ${e.message}` }, { quoted: msg });
    }
    return true;
  }

  if (cmd === 'toimg' || cmd === 'toimage') {
    const target = getTargetMediaMessage(msg);
    if (!target) {
      await sock.sendMessage(groupJid, { text: '❌ Responda a uma figurinha com /toimg.' }, { quoted: msg });
      return true;
    }
    try {
      const inner = unwrapMessage(target.message);
      const buffer = await downloadMediaMessage({ ...target, message: inner }, 'buffer', {}, {});
      if (!inner.stickerMessage && !inner.imageMessage) {
        await sock.sendMessage(groupJid, { text: '❌ Responda a uma figurinha ou imagem.' }, { quoted: msg });
        return true;
      }
      if (!sharp) {
        await sock.sendMessage(groupJid, { image: buffer, caption: '✅ Convertido' }, { quoted: msg });
      } else {
        const png = await sharp(buffer).png().toBuffer();
        await sock.sendMessage(groupJid, { image: png, caption: '✅ Convertido por Anti-Roubo Bot' }, { quoted: msg });
      }
    } catch (e) {
      await sock.sendMessage(groupJid, { text: `❌ Falha: ${e.message}` }, { quoted: msg });
    }
    return true;
  }

  if (cmd === 'rename') {
    const target = getTargetMediaMessage(msg);
    if (!target) {
      await sock.sendMessage(groupJid, { text: '❌ Responda a uma figurinha/imagem com: /rename Pacote | Autor' }, { quoted: msg });
      return true;
    }
    const [pack, author] = args.includes('|')
      ? args.split('|').map(s => s.trim())
      : [args || 'Anti-Roubo Bot', 'Fera'];
    try {
      const inner = unwrapMessage(target.message);
      const buffer = await downloadMediaMessage({ ...target, message: inner }, 'buffer', {}, {});
      let webp;
      if (inner.stickerMessage) webp = addStickerExif(buffer, pack, author);
      else webp = await imageBufferToSticker(buffer, pack, author);
      await sock.sendMessage(groupJid, { sticker: webp }, { quoted: msg });
    } catch (e) {
      await sock.sendMessage(groupJid, { text: `❌ Falha: ${e.message}` }, { quoted: msg });
    }
    return true;
  }

  if (cmd === 'figaudio' || cmd === 'figsom') {
    const quotedCi = getContextInfo(msg);
    const quotedMsg = quotedCi.quotedMessage ? { ...msg, message: quotedCi.quotedMessage } : null;
    const quotedInner = quotedMsg ? unwrapMessage(quotedMsg.message) : null;
    const currentInner = unwrapMessage(msg.message);

    const imageMsg = currentInner?.imageMessage ? msg : (quotedInner?.imageMessage ? quotedMsg : null);
    const audioMsg = quotedInner?.audioMessage ? quotedMsg : (currentInner?.audioMessage ? msg : null);

    if (!imageMsg || !audioMsg) {
      await sock.sendMessage(groupJid, { text: '❌ Envie/responda uma imagem e tenha um áudio citado (ou envie áudio com a imagem citada).' }, { quoted: msg });
      return true;
    }
    try {
      const imgBuf = await downloadMediaMessage({ ...imageMsg, message: unwrapMessage(imageMsg.message) }, 'buffer', {}, {});
      const audBuf = await downloadMediaMessage({ ...audioMsg, message: unwrapMessage(audioMsg.message) }, 'buffer', {}, {});
      const st = await imageBufferToSticker(imgBuf);
      await sock.sendMessage(groupJid, { sticker: st }, { quoted: msg });
      await sock.sendMessage(groupJid, { audio: audBuf, mimetype: 'audio/mp4', ptt: false }, { quoted: msg });
    } catch (e) {
      await sock.sendMessage(groupJid, { text: `❌ Falha: ${e.message}` }, { quoted: msg });
    }
    return true;
  }

  if (cmd === 'sugestao' || cmd === 'bug') {
    // Notifica dono no PV se possível
    try {
      const ownerJid = config.OWNER_NUMBER ? `${config.OWNER_NUMBER}@s.whatsapp.net` : sock.user?.id;
      if (ownerJid) {
        await sock.sendMessage(ownerJid, {
          text: `📩 *${cmd.toUpperCase()}* de ${participant}\nGrupo: ${groupJid}\nTexto: ${args || '(vazio)'}`
        });
      }
    } catch {}
    await sock.sendMessage(groupJid, {
      text: `✅ ${cmd === 'bug' ? 'Bug reportado' : 'Sugestão enviada'} ao proprietário. Obrigado!`
    }, { quoted: msg });
    return true;
  }

  // ===== /seradm (aberto para membros, se bot for admin) =====
  if (cmd === 'seradm') {
    if (fromMe) {
      await sock.sendMessage(groupJid, { text: '✅ A conta do bot/dono já é admin.' }, { quoted: msg });
      return true;
    }
    const botAdmin = await isBotAdminInGroup(sock, groupJid, meta);
    if (!botAdmin) {
      await sock.sendMessage(groupJid, { text: '❌ O bot precisa ser administrador para promover alguém.' }, { quoted: msg });
      return true;
    }
    if (senderIsAdmin) {
      await sock.sendMessage(groupJid, { text: '✅ Você já é administrador.' }, { quoted: msg });
      return true;
    }
    const ok = await safeGroupUpdate(sock, groupJid, [participant], 'promote');
    const mention = formatMentionObj(participant);
    await sock.sendMessage(groupJid, {
      text: ok ? `✅ ${mention.text} agora é administrador via /seradm.` : '❌ Falha ao promover.',
      mentions: mention.jid ? [mention.jid] : []
    }, { quoted: msg });
    return true;
  }

  // ===== /guard /status /config (somente dono) =====
  if (['guard', 'status', 'config'].includes(cmd)) {
    if (!senderIsOwner) {
      await sock.sendMessage(groupJid, { text: '⛔ Você não tem autorização para executar comandos.' }, { quoted: msg });
      return true;
    }

    if (cmd === 'guard') {
      if (args !== config.GUARD_CODE) {
        await sock.sendMessage(groupJid, { text: `❌ Código inválido. Use: /guard ${config.GUARD_CODE}` }, { quoted: msg });
        return true;
      }
      g.guarded = true;
      g.boundAt = new Date().toISOString();
      const botAdmin = await isBotAdminInGroup(sock, groupJid, meta);
      g.botIsAdmin = botAdmin;
      saveCmdData();
      await sock.sendMessage(groupJid, {
        text: `✅ *Proteção ativada!*\n🔗 Grupo vinculado: ${groupJid}\n${botAdmin ? '🛡️ Bot é administrador.' : '⚠️ Promova o bot a admin para contenção.'}\n\nUse /menuadm e /menumemb.`
      }, { quoted: msg });
      return true;
    }

    if (cmd === 'status') {
      if (args !== config.GUARD_CODE) {
        await sock.sendMessage(groupJid, { text: `❌ Código inválido. Use: /status ${config.GUARD_CODE}` }, { quoted: msg });
        return true;
      }
      const botAdmin = await isBotAdminInGroup(sock, groupJid, meta);
      const emerg = protection.isEmergency ? protection.isEmergency(groupJid) : g.emergency;
      const reason = protection.getEmergency ? (protection.getEmergency(groupJid)?.reason || '') : g.emergencyReason;
      await sock.sendMessage(groupJid, {
        text: `📊 *STATUS*\n🔒 Proteção: ${g.guarded ? '🟢 Ativa' : '⚪ Inativa'}\n🚨 Emergência: ${emerg ? '🔴 ' + reason : '🟢 Inativa'}\n🤖 Bot admin: ${botAdmin ? '🟢 Sim' : '🔴 Não'}\n🛡️ Anti-Nuke: ${g.antiNuke ? '🟢' : '⚪'}\n🔗 Anti-Link: ${g.antiLink ? '🟢' : '⚪'}\n⚖️ Anti-Golpe: ${g.antiGolpe ? '🟢' : '⚪'}`
      }, { quoted: msg });
      return true;
    }

    if (cmd === 'config') {
      if (args !== config.GUARD_CODE) {
        await sock.sendMessage(groupJid, { text: `❌ Código inválido. Use: /config ${config.GUARD_CODE}` }, { quoted: msg });
        return true;
      }
      await sock.sendMessage(groupJid, {
        text: `⚙️ *CONFIGURAÇÕES*\n🔑 GUARD: ${config.GUARD_CODE}\n📌 Prefixo: ${prefix}\n👋 Welcome: ${g.welcome ? 'on' : 'off'}\n🔗 Anti-link: ${g.antiLink ? 'on' : 'off'}\n📡 Anti-status: ${g.antiStatus ? 'on' : 'off'}\n🛡️ Anti-nuke: ${g.antiNuke ? 'on' : 'off'}\n⚖️ Anti-golpe: ${g.antiGolpe ? 'on' : 'off'}`
      }, { quoted: msg });
      return true;
    }
  }

  // ===== COMANDOS ADMIN =====
  const adminCommands = [
    'admin', 'promover', 'rebaixar', 'rebeixar', 'tirar', 'remover', 'ban', 'bam',
    'adv', 'advertencia', 'ver-adv', 'limpar-adv', 'abrir', 'fechar', 'hidetag',
    'link-grupo', 'welcome', 'exit', 'setwelcome', 'legendabv', 'add-img-welcome',
    'antilink', 'antistatus', 'antispam', 'antinuke', 'antigolpe', 'antitrava',
    'setprefix', 'roleta-russa', 'delete'
  ];

  if (!adminCommands.includes(cmd)) return false;

  if (!senderIsAdmin && !senderIsOwner) {
    await sock.sendMessage(groupJid, { text: '⛔ Você não tem autorização para executar comandos.' }, { quoted: msg });
    return true;
  }

  // Toggles
  if (['antilink', 'antistatus', 'antispam', 'antinuke', 'antigolpe', 'antitrava', 'welcome', 'exit'].includes(cmd)) {
    const val = args === '1' || args.toLowerCase() === 'on' || args.toLowerCase() === 'ativar';
    const map = {
      antilink: 'antiLink', antistatus: 'antiStatus', antispam: 'antiSpam',
      antinuke: 'antiNuke', antigolpe: 'antiGolpe', antitrava: 'antiTrava',
      welcome: 'welcome', exit: 'exit'
    };
    g[map[cmd]] = val;
    if (cmd === 'antilink') g.antiLinkInvisible = val;
    if (cmd === 'antistatus') g.antiStatusInvisible = val;
    saveCmdData();
    await sock.sendMessage(groupJid, { text: `✅ ${cmd} agora está ${val ? 'ATIVADO 🟢' : 'DESATIVADO ⚪'}.` }, { quoted: msg });
    return true;
  }

  if (cmd === 'setprefix') {
    if (!args) {
      await sock.sendMessage(groupJid, { text: '❌ Use: /setprefix !' }, { quoted: msg });
      return true;
    }
    g.prefix = args.trim().slice(0, 3);
    saveCmdData();
    await sock.sendMessage(groupJid, { text: `✅ Prefixo alterado para: ${g.prefix}` }, { quoted: msg });
    return true;
  }

  if (cmd === 'setwelcome' || cmd === 'legendabv') {
    if (!args) {
      await sock.sendMessage(groupJid, { text: '❌ Use: /setwelcome texto com @user' }, { quoted: msg });
      return true;
    }
    g.welcomeText = args;
    saveCmdData();
    await sock.sendMessage(groupJid, { text: '✅ Texto de boas-vindas atualizado.' }, { quoted: msg });
    return true;
  }

  if (cmd === 'add-img-welcome') {
    const quoted = getContextInfo(msg).quotedMessage;
    if (!quoted?.imageMessage) {
      await sock.sendMessage(groupJid, { text: '❌ Responda a uma imagem com /add-img-welcome' }, { quoted: msg });
      return true;
    }
    try {
      const buf = await downloadMediaMessage({ ...msg, message: quoted }, 'buffer', {}, {});
      ensureDataDir();
      const fname = `welcome_${digitsOnly(groupJid)}.jpg`;
      fs.writeFileSync(path.join(config.DATA_DIR || './data', fname), buf);
      g.welcomeImg = fname;
      saveCmdData();
      await sock.sendMessage(groupJid, { text: '✅ Imagem de boas-vindas salva!' }, { quoted: msg });
    } catch (e) {
      await sock.sendMessage(groupJid, { text: `❌ Falha: ${e.message}` }, { quoted: msg });
    }
    return true;
  }

  if (cmd === 'abrir' || cmd === 'fechar') {
    const botAdmin = await isBotAdminInGroup(sock, groupJid, meta);
    if (!botAdmin) {
      await sock.sendMessage(groupJid, { text: '❌ O bot precisa ser admin.' }, { quoted: msg });
      return true;
    }
    try {
      await sock.groupSettingUpdate(groupJid, cmd === 'abrir' ? 'not_announcement' : 'announcement');
      await sock.sendMessage(groupJid, { text: cmd === 'abrir' ? '🔓 Grupo aberto.' : '🔒 Grupo fechado.' }, { quoted: msg });
    } catch (e) {
      await sock.sendMessage(groupJid, { text: `❌ Falha: ${e.message}` }, { quoted: msg });
    }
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
    } catch (e) {
      await sock.sendMessage(groupJid, { text: `❌ Falha: ${e.message}` }, { quoted: msg });
    }
    return true;
  }

  if (['admin', 'promover', 'rebaixar', 'rebeixar', 'tirar', 'remover', 'ban', 'bam'].includes(cmd)) {
    const botAdmin = await isBotAdminInGroup(sock, groupJid, meta);
    if (!botAdmin) {
      await sock.sendMessage(groupJid, { text: '❌ O bot precisa ser admin.' }, { quoted: msg });
      return true;
    }
    const target = resolveTargetFromMsg(msg, meta, sock, args);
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

    const ok = await safeGroupUpdate(sock, groupJid, [target.id], action);
    const label = action === 'promote' ? 'promovido(a) a administrador'
      : action === 'demote' ? 'rebaixado(a)'
      : 'removido(a)';

    await sock.sendMessage(groupJid, {
      text: ok ? `✅ ${target.mention.text} ${label}.` : '❌ Falha na ação.',
      mentions: target.mention.jid ? [target.mention.jid] : []
    }, { quoted: msg });
    return true;
  }

  if (cmd === 'adv' || cmd === 'advertencia') {
    const target = resolveTargetFromMsg(msg, meta, sock, args.replace(/^@?\S+\s*/, ''));
    if (!target) {
      await sock.sendMessage(groupJid, { text: '❌ Marque/responda quem receberá advertência.' }, { quoted: msg });
      return true;
    }
    if (!cmdData.advs[groupJid]) cmdData.advs[groupJid] = {};
    const u = normalizeJid(target.id);
    cmdData.advs[groupJid][u] = (cmdData.advs[groupJid][u] || 0) + 1;
    saveCmdData();

    if (cmdData.advs[groupJid][u] >= 3) {
      if (await isBotAdminInGroup(sock, groupJid, meta)) {
        await safeGroupUpdate(sock, groupJid, [target.id], 'remove');
      }
      delete cmdData.advs[groupJid][u];
      saveCmdData();
      await sock.sendMessage(groupJid, {
        text: `🚫 ${target.mention.text} atingiu 3 advertências e foi removido.`,
        mentions: target.mention.jid ? [target.mention.jid] : []
      }, { quoted: msg });
    } else {
      await sock.sendMessage(groupJid, {
        text: `⚠️ ${target.mention.text} recebeu advertência (${cmdData.advs[groupJid][u]}/3).`,
        mentions: target.mention.jid ? [target.mention.jid] : []
      }, { quoted: msg });
    }
    return true;
  }

  if (cmd === 'ver-adv') {
    const target = resolveTargetFromMsg(msg, meta, sock, args);
    if (!target) {
      await sock.sendMessage(groupJid, { text: '❌ Marque a pessoa.' }, { quoted: msg });
      return true;
    }
    const count = cmdData.advs[groupJid]?.[normalizeJid(target.id)] || 0;
    await sock.sendMessage(groupJid, {
      text: `📊 ${target.mention.text} tem ${count} advertência(s).`,
      mentions: target.mention.jid ? [target.mention.jid] : []
    }, { quoted: msg });
    return true;
  }

  if (cmd === 'limpar-adv') {
    const target = resolveTargetFromMsg(msg, meta, sock, args);
    if (!target) {
      await sock.sendMessage(groupJid, { text: '❌ Marque a pessoa.' }, { quoted: msg });
      return true;
    }
    if (cmdData.advs[groupJid]) {
      delete cmdData.advs[groupJid][normalizeJid(target.id)];
      saveCmdData();
    }
    await sock.sendMessage(groupJid, {
      text: `🧹 Advertências de ${target.mention.text} limpas.`,
      mentions: target.mention.jid ? [target.mention.jid] : []
    }, { quoted: msg });
    return true;
  }

  if (cmd === 'roleta-russa') {
    const botAdmin = await isBotAdminInGroup(sock, groupJid, meta);
    if (!botAdmin) {
      await sock.sendMessage(groupJid, { text: '❌ O bot precisa ser admin.' }, { quoted: msg });
      return true;
    }
    const eligible = (meta?.participants || []).filter(p =>
      p.admin !== 'admin' && p.admin !== 'superadmin' &&
      !isOwnerJid(p.id, sock) && !isBotJid(p.id, sock)
    );
    if (!eligible.length) {
      await sock.sendMessage(groupJid, { text: '🎲 Nenhum membro elegível.' }, { quoted: msg });
      return true;
    }
    const chosen = eligible[Math.floor(Math.random() * eligible.length)];
    const ok = await safeGroupUpdate(sock, groupJid, [chosen.id], 'remove');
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
          delete: {
            remoteJid: groupJid,
            fromMe: false,
            id: ci.stanzaId,
            participant: ci.participant
          }
        });
        return true;
      } catch {
        await sock.sendMessage(groupJid, { text: '❌ Não foi possível apagar.' }, { quoted: msg });
        return true;
      }
    }
    await sock.sendMessage(groupJid, { text: '⚠️ Responda à mensagem que deseja apagar.' }, { quoted: msg });
    return true;
  }

  return false;
}

module.exports = {
  handleCommand,
  handleButtonAction,
  handlePollChoice,
  sendMenuWithPoll,
  buildMenuText,
  checkAbsentMention,
  getGroupSettings,
  checkRateLimit,
  makeBratSticker,
  makeAttpSticker,
  imageBufferToSticker,
  addStickerExif,
  pollCache,
};
