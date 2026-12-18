
import 'dotenv/config';

import fs from 'node:fs';
import path from 'node:path';
import pino from 'pino';

import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason
} from '@whiskeysockets/baileys';

// ==========================================
// CONFIGURAÇÕES
// ==========================================

const OWNER_NUMBER = String(process.env.OWNER_NUMBER || '')
  .replace(/\D/g, '');

const PAIRING_NUMBER = String(process.env.PAIRING_NUMBER || '')
  .replace(/\D/g, '');

const GUARD_CODE = String(process.env.GUARD_CODE || 'GUARD1').trim();

const DATA_DIR = './data';
const AUTH_DIR = './auth_info';
const STATE_FILE = path.join(DATA_DIR, 'state.json');

const logger = pino({ level: 'silent' });

if (!OWNER_NUMBER || !PAIRING_NUMBER) {
  console.error('ERRO: configure OWNER_NUMBER e PAIRING_NUMBER no Render.');
  process.exit(1);
}

if (OWNER_NUMBER === PAIRING_NUMBER) {
  console.error('ERRO: o número do proprietário e o número do bot devem ser diferentes.');
  process.exit(1);
}

fs.mkdirSync(DATA_DIR, { recursive: true });

// ==========================================
// ESTADO DO BOT
// ==========================================

const defaultState = {
  groupId: null,
  enabled: true,
  emergencyMode: false,
  trustedAdmins: [],
  allowedLinks: [],
  blockedLinks: [],
  incidents: [],
  removedSnapshot: [],
  spam: {},
  nukeLimit: 8,
  nukeWindowSeconds: 10,
  deleteSuspiciousLinks: true,
  antiSpam: true,
  antiLink: true
};

function loadState() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      const saved = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
      return { ...defaultState, ...saved };
    }
  } catch (error) {
    console.error('Erro ao carregar estado:', error.message);
  }

  return { ...defaultState };
}

let state = loadState();

function saveState() {
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
  } catch (error) {
    console.error('Erro ao salvar estado:', error.message);
  }
}

// ==========================================
// IDENTIFICAÇÃO DOS REMETENTES
// ==========================================

function digits(value) {
  return String(value || '').replace(/\D/g, '');
}

function jidToNumber(jid) {
  if (!jid) return '';

  const value = String(jid);

  // Não tratar LID como número de telefone.
  if (
    value.endsWith('@lid') ||
    value.endsWith('@g.us')
  ) {
    return '';
  }

  if (
    value.endsWith('@s.whatsapp.net') ||
    value.endsWith('@c.us')
  ) {
    return digits(value.split('@')[0].split(':')[0]);
  }

  return '';
}

function getSenderCandidates(message) {
  return [
    message?.key?.participantAlt,
    message?.participantAlt,
    message?.key?.participant,
    message?.participant
  ].filter(Boolean);
}

async function getSenderNumber(message, sock) {
  const candidates = getSenderCandidates(message);

  // Primeiro tenta encontrar um JID que contenha o número real.
  for (const candidate of candidates) {
    const number = jidToNumber(candidate);
    if (number) return number;
  }

  // Se o WhatsApp entregou somente um LID, tenta consultar
  // o mapeamento LID -> número, quando disponível na biblioteca.
  for (const candidate of candidates) {
    if (!String(candidate).endsWith('@lid')) continue;

    try {
      const mapping = sock.signalRepository?.lidMapping;
      const resolver = mapping?.getPNForLID;

      if (typeof resolver === 'function') {
        const pnJid = await resolver.call(mapping, candidate);
        const number = jidToNumber(pnJid);

        if (number) return number;
      }
    } catch (error) {
      console.error('Não foi possível resolver o LID:', error.message);
    }
  }

  return '';
}

async function isOwner(message, sock) {
  const number = await getSenderNumber(message, sock);
  return number === OWNER_NUMBER;
}

// ==========================================
// MENSAGENS
// ==========================================

function getMessageText(message) {
  const content = message?.message;
  if (!content) return '';

  return (
    content.conversation ||
    content.extendedTextMessage?.text ||
    content.imageMessage?.caption ||
    content.videoMessage?.caption ||
    content.documentMessage?.caption ||
    content.buttonsResponseMessage?.selectedButtonId ||
    content.listResponseMessage?.singleSelectReply?.selectedRowId ||
    content.templateButtonReplyMessage?.selectedId ||
    ''
  ).trim();
}

function isGroupMessage(message) {
  return String(message?.key?.remoteJid || '').endsWith('@g.us');
}

async function sendText(sock, groupId, text) {
  if (!groupId) return;

  try {
    await sock.sendMessage(groupId, { text });
  } catch (error) {
    console.error('Erro ao enviar mensagem:', error.message);
  }
}

// ==========================================
// REGISTRO DE INCIDENTES
// ==========================================

function addIncident(type, description, author = '', target = '') {
  state.incidents.unshift({
    type,
    description,
    author,
    target,
    date: new Date().toISOString()
  });

  state.incidents = state.incidents.slice(0, 100);
  saveState();
}

// ==========================================
// COMANDOS ADMINISTRATIVOS
// ==========================================

async function handleCommand(sock, message, groupId, text) {
  const parts = text.trim().split(/\s+/);
  const command = (parts[0] || '').toLowerCase();
  const suppliedCode = parts[1] || '';

  const commands = ['/guard', '/status', '/config'];

  if (!commands.includes(command)) return false;

  console.log('Comando recebido:', command);

  const senderCandidates = getSenderCandidates(message);

  console.log('Identificadores do remetente:', senderCandidates);

  const senderNumber = await getSenderNumber(message, sock);

  console.log('Número identificado:', senderNumber || 'NÃO IDENTIFICADO');
  console.log('Número autorizado configurado:', OWNER_NUMBER);

  const owner = senderNumber === OWNER_NUMBER;

  if (!owner) {
    await sendText(
      sock,
      groupId,
      '⛔ Você não tem autorização para executar comandos.'
    );
    return true;
  }

  if (suppliedCode !== GUARD_CODE) {
    await sendText(
      sock,
      groupId,
      '🔐 Código incorreto. Use o código administrativo configurado.'
    );
    return true;
  }

  // /guard GUARD1
  if (command === '/guard') {
    if (state.groupId && state.groupId !== groupId) {
      await sendText(
        sock,
        groupId,
        '⛔ Este bot já está vinculado a outro grupo.'
      );
      return true;
    }

    state.groupId = groupId;
    state.enabled = true;
    state.emergencyMode = false;

    saveState();

    await sendText(
      sock,
      groupId,
      '🛡️ ANTI-ROUBO ativado neste grupo.\n\n' +
      'O monitoramento está ligado.'
    );

    addIncident('GUARD', 'Proteção ativada pelo proprietário.');
    return true;
  }

  // /status GUARD1
  if (command === '/status') {
    const status = [
      '🛡️ STATUS DO ANTI-ROUBO',
      '',
      `Proteção: ${state.enabled ? 'ATIVADA' : 'DESATIVADA'}`,
      `Modo de emergência: ${state.emergencyMode ? 'ATIVADO' : 'DESATIVADO'}`,
      `Grupo vinculado: ${state.groupId === groupId ? 'SIM' : 'NÃO'}`,
      `Anti-link: ${state.antiLink ? 'ATIVADO' : 'DESATIVADO'}`,
      `Anti-spam: ${state.antiSpam ? 'ATIVADO' : 'DESATIVADO'}`,
      `Incidentes registrados: ${state.incidents.length}`
    ].join('\n');

    await sendText(sock, groupId, status);
    return true;
  }

  // /config GUARD1
  if (command === '/config') {
    const config = [
      '⚙️ CONFIGURAÇÕES DO ANTI-ROUBO',
      '',
      `Proteção: ${state.enabled ? 'ON' : 'OFF'}`,
      `Anti-link: ${state.antiLink ? 'ON' : 'OFF'}`,
      `Anti-spam: ${state.antiSpam ? 'ON' : 'OFF'}`,
      `Excluir links suspeitos: ${state.deleteSuspiciousLinks ? 'SIM' : 'NÃO'}`,
      `Limite de remoções monitoradas: ${state.nukeLimit}`,
      `Janela de monitoramento: ${state.nukeWindowSeconds} segundos`,
      `Administradores confiáveis cadastrados: ${state.trustedAdmins.length}`,
      `Links permitidos: ${state.allowedLinks.length}`,
      `Links bloqueados: ${state.blockedLinks.length}`
    ].join('\n');

    await sendText(sock, groupId, config);
    return true;
  }

  return true;
}

// ==========================================
// ANTI-LINK
// ==========================================

function normalizeText(text) {
  return String(text || '')
    .normalize('NFKC')
    .replace(/[\u200B-\u200F\uFEFF\u2060]/g, '')
    .replace(/[＠]/g, '@')
    .replace(/[．。]/g, '.')
    .toLowerCase();
}

function extractLinks(text) {
  const normalized = normalizeText(text);

  const matches = normalized.match(
    /(?:https?:\/\/|www\.)[^\s<>"']+|(?:chat\.whatsapp\.com|wa\.me)\/[^\s<>"']+/gi
  );

  return matches || [];
}

function getDomain(link) {
  try {
    const prepared = link.startsWith('http')
      ? link
      : `https://${link}`;

    return new URL(prepared).hostname
      .toLowerCase()
      .replace(/^www\./, '');
  } catch {
    return '';
  }
}

function isSuspiciousLink(link) {
  const domain = getDomain(link);

  if (!domain) return true;

  if (state.blockedLinks.includes(domain)) return true;
  if (state.allowedLinks.includes(domain)) return false;

  const shorteners = [
    'bit.ly',
    'tinyurl.com',
    't.co',
    'is.gd',
    'cutt.ly',
    'shorturl.at'
  ];

  if (shorteners.includes(domain)) return true;

  return false;
}

// ==========================================
// ANTI-SPAM
// ==========================================

function checkSpam(sender, text) {
  if (!state.antiSpam || !sender || !text) return false;

  const now = Date.now();
  const key = sender;

  if (!state.spam[key]) {
    state.spam[key] = [];
  }

  state.spam[key] = state.spam[key].filter(
    timestamp => now - timestamp < 10000
  );

  state.spam[key].push(now);

  saveState();

  return state.spam[key].length >= 6;
}

// ==========================================
// VERIFICAÇÃO DE ADMINISTRADORES
// ==========================================

async function isBotAdmin(sock, groupId) {
  try {
    const metadata = await sock.groupMetadata(groupId);
    const botJid = sock.user?.id;

    const botNumber = jidToNumber(botJid);

    return metadata.participants.some(participant => {
      const participantNumber =
        jidToNumber(participant.id) ||
        jidToNumber(participant.phoneNumber);

      return (
        (participant.id === botJid || participantNumber === botNumber) &&
        (participant.admin === 'admin' ||
          participant.admin === 'superadmin')
      );
    });
  } catch (error) {
    console.error('Erro ao verificar administrador do bot:', error.message);
    return false;
  }
}

// ==========================================
// RECEBIMENTO DE MENSAGENS
// ==========================================

async function handleIncomingMessage(sock, message) {
  if (!message?.message) return;
  if (message.key?.fromMe) return;
  if (!isGroupMessage(message)) return;

  const groupId = message.key.remoteJid;
  const text = getMessageText(message);

  const senderCandidates = getSenderCandidates(message);
  const senderNumber = await getSenderNumber(message, sock);

  console.log('Mensagem recebida no grupo:', groupId);
  console.log('Identificadores do remetente:', senderCandidates);
  console.log('Número identificado:', senderNumber || 'NÃO IDENTIFICADO');

  if (!text) return;

  // IMPORTANTE: comandos são tratados antes do filtro do grupo vinculado.
  const commandHandled = await handleCommand(
    sock,
    message,
    groupId,
    text
  );

  if (commandHandled) return;

  if (!state.groupId || groupId !== state.groupId) return;
  if (!state.enabled) return;

  // Anti-link
  if (state.antiLink) {
    const links = extractLinks(text);
    const suspiciousLinks = links.filter(isSuspiciousLink);

    if (suspiciousLinks.length > 0) {
      const botAdmin = await isBotAdmin(sock, groupId);

      if (state.deleteSuspiciousLinks && botAdmin) {
        try {
          await sock.sendMessage(groupId, {
            delete: message.key
          });
        } catch (error) {
          console.error('Não foi possível excluir o link:', error.message);
        }
      }

      addIncident(
        'LINK_SUSPEITO',
        `Link suspeito enviado: ${suspiciousLinks.join(', ')}`,
        senderNumber
      );

      await sendText(
        sock,
        groupId,
        '⚠️ Link suspeito detectado. A mensagem foi registrada.'
      );

      return;
    }
  }

  // Anti-spam
  if (state.antiSpam && checkSpam(senderNumber || message.key.participant, text)) {
    const botAdmin = await isBotAdmin(sock, groupId);

    if (botAdmin) {
      try {
        await sock.sendMessage(groupId, {
          delete: message.key
        });
      } catch (error) {
        console.error('Erro ao excluir spam:', error.message);
      }
    }

    addIncident(
      'SPAM',
      'Possível envio repetitivo de mensagens.',
      senderNumber
    );

    await sendText(
      sock,
      groupId,
      '⚠️ Possível spam detectado. A ocorrência foi registrada.'
    );
  }
}

// ==========================================
// MONITORAMENTO DE PARTICIPANTES
// ==========================================

async function handleParticipantUpdate(sock, update) {
  const groupId = update.id;

  if (!state.groupId || groupId !== state.groupId) return;
  if (!state.enabled) return;

  const action = update.action;
  const authorJid = update.author || '';
  const authorNumber = jidToNumber(authorJid);

  const participants = update.participants || [];

  for (const participant of participants) {
    const targetNumber =
      jidToNumber(participant) ||
      String(participant).split('@')[0];

    if (action === 'remove') {
      addIncident(
        'REMOCAO',
        'Participante removido do grupo.',
        authorNumber,
        targetNumber
      );

      await sendText(
        sock,
        groupId,
        `📋 Remoção registrada.\nAlvo: ${targetNumber}\nAutor informado pelo WhatsApp: ${authorNumber || 'Não identificado'}`
      );
    }

    if (action === 'promote') {
      addIncident(
        'PROMOCAO',
        'Participante promovido a administrador.',
        authorNumber,
        targetNumber
      );

      if (authorNumber && authorNumber !== OWNER_NUMBER) {
        await sendText(
          sock,
          groupId,
          `⚠️ Promoção de administrador detectada.\nAlvo: ${targetNumber}\nAutor: ${authorNumber}\n\nSomente o proprietário está autorizado a promover administradores.`
        );
      } else {
        await sendText(
          sock,
          groupId,
          `📋 Promoção de administrador registrada.\nAlvo: ${targetNumber}`
        );
      }
    }

    if (action === 'demote') {
      addIncident(
        'REBAIXAMENTO',
        'Administrador rebaixado.',
        authorNumber,
        targetNumber
      );

      await sendText(
        sock,
        groupId,
        `⚠️ Rebaixamento de administrador detectado.\nAlvo: ${targetNumber}\nAutor informado: ${authorNumber || 'Não identificado'}`
      );
    }

    if (action === 'add') {
      addIncident(
        'ENTRADA',
        'Participante adicionado ao grupo.',
        authorNumber,
        targetNumber
      );
    }
  }

  // Não rebaixar nem expulsar administradores automaticamente.
  // Eventos do WhatsApp são recebidos após a ação e nem sempre
  // fornecem dados suficientes para identificar o autor.
}

// ==========================================
// CONEXÃO WHATSAPP
// ==========================================

let reconnectTimer = null;
let starting = false;
let currentSocket = null;

async function startBot() {
  if (starting) return;
  starting = true;

  try {
    const { state: authState, saveCreds } =
      await useMultiFileAuthState(AUTH_DIR);

    const sock = makeWASocket({
      auth: authState,
      logger,
      printQRInTerminal: false,
      browser: ['ANTI-ROUBO', 'Chrome', '1.0.0'],
      markOnlineOnConnect: false,
      syncFullHistory: false
    });

    currentSocket = sock;

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      console.log('Evento messages.upsert recebido. Tipo:', type);

      for (const message of messages || []) {
        try {
          await handleIncomingMessage(sock, message);
        } catch (error) {
          console.error('Erro ao processar mensagem:', error.message);
        }
      }
    });

    sock.ev.on('group-participants.update', async update => {
      try {
        await handleParticipantUpdate(sock, update);
      } catch (error) {
        console.error('Erro no monitoramento de participantes:', error.message);
      }
    });

    sock.ev.on('connection.update', async update => {
      const { connection, lastDisconnect } = update;

      if (connection === 'connecting') {
        console.log('Conectando ao WhatsApp...');
      }

      if (connection === 'open') {
        console.log('WhatsApp conectado com sucesso.');
        console.log('ANTI-ROUBO iniciado.');
        console.log('Número autorizado configurado:', OWNER_NUMBER);
        console.log('Número de conexão configurado:', PAIRING_NUMBER);
        starting = false;
      }

      if (connection === 'close') {
        const statusCode =
          lastDisconnect?.error?.output?.statusCode;

        console.log('Conexão encerrada. Código:', statusCode);

        starting = false;

        if (reconnectTimer) {
          clearTimeout(reconnectTimer);
        }

        reconnectTimer = setTimeout(() => {
          startBot();
        }, 3000);
      }
    });

    // Pareamento por número: não utiliza QR Code.
    if (!authState.creds.registered) {
      try {
        console.log('Solicitando código de pareamento...');

        const pairingCode = await sock.requestPairingCode(
          PAIRING_NUMBER
        );

        console.log('');
        console.log('================================');
        console.log('CÓDIGO DE PAREAMENTO DO WHATSAPP');
        console.log(pairingCode);
        console.log('================================');
        console.log('');
      } catch (error) {
        console.error('Erro ao solicitar pareamento:', error.message);
      }
    }

  } catch (error) {
    console.error('Erro ao iniciar o bot:', error);
    starting = false;

    if (reconnectTimer) clearTimeout(reconnectTimer);

    reconnectTimer = setTimeout(startBot, 5000);
  }
}

console.log('Iniciando ANTI-ROUBO...');
console.log('Proprietário autorizado configurado:', OWNER_NUMBER);
console.log('Conta que conecta ao bot configurada:', PAIRING_NUMBER);

startBot();
