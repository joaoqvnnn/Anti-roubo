
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import pino from 'pino';

import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason
} from '@whiskeysockets/baileys';

// ========================================
// CONFIGURAÇÃO
// ========================================

const OWNER_NUMBER = String(process.env.OWNER_NUMBER || '').replace(/\D/g, '');
const PAIRING_NUMBER = String(process.env.PAIRING_NUMBER || '').replace(/\D/g, '');
const GUARD_CODE = String(process.env.GUARD_CODE || 'GUARD1').trim();

const AUTH_DIR = './auth_info_parana';
const DATA_DIR = './data';
const STATE_FILE = path.join(DATA_DIR, 'state.json');

const logger = pino({ level: 'silent' });

if (!OWNER_NUMBER || !PAIRING_NUMBER) {
  console.error('ERRO: configure OWNER_NUMBER e PAIRING_NUMBER.');
  process.exit(1);
}

if (OWNER_NUMBER !== PAIRING_NUMBER) {
  console.warn('Aviso: número autorizado e número conectado são diferentes.');
}

fs.mkdirSync(DATA_DIR, { recursive: true });

// ========================================
// ESTADO
// ========================================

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

// ========================================
// IDENTIFICAÇÃO
// ========================================

function digits(value) {
  return String(value || '').replace(/\D/g, '');
}

function jidToNumber(jid) {
  if (!jid) return '';

  const value = String(jid);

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
  if (message?.key?.fromMe) {
    const ownNumber = jidToNumber(sock.user?.id);
    if (ownNumber) return ownNumber;
  }

  const candidates = getSenderCandidates(message);

  for (const candidate of candidates) {
    const number = jidToNumber(candidate);
    if (number) return number;
  }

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
      console.error('Erro ao resolver LID:', error.message);
    }
  }

  return '';
}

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

// ========================================
// INCIDENTES
// ========================================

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

// ========================================
// COMANDOS
// ========================================

async function handleCommand(sock, message, groupId, text) {
  const parts = text.trim().split(/\s+/);
  const command = (parts[0] || '').toLowerCase();
  const suppliedCode = parts[1] || '';

  const commands = ['/guard', '/status', '/config'];

  if (!commands.includes(command)) return false;

  const candidates = getSenderCandidates(message);
  const senderNumber = await getSenderNumber(message, sock);

  console.log('Comando recebido:', command);
  console.log('Identificadores:', candidates);
  console.log('Número identificado:', senderNumber || 'NÃO IDENTIFICADO');
  console.log('Número autorizado:', OWNER_NUMBER);
  console.log('fromMe:', Boolean(message.key?.fromMe));

  if (senderNumber !== OWNER_NUMBER) {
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
      '🔐 Código incorreto. Confira o código administrativo.'
    );
    return true;
  }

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

    addIncident('GUARD', 'Proteção ativada pelo proprietário.');

    await sendText(
      sock,
      groupId,
      '🛡️ ANTI-ROUBO ativado neste grupo.\n\nMonitoramento iniciado.'
    );

    return true;
  }

  if (command === '/status') {
    const status = [
      '🛡️ STATUS DO ANTI-ROUBO',
      '',
      `Proteção: ${state.enabled ? 'ATIVADA' : 'DESATIVADA'}`,
      `Modo de emergência: ${state.emergencyMode ? 'ATIVADO' : 'DESATIVADO'}`,
      `Grupo vinculado: ${state.groupId === groupId ? 'SIM' : 'NÃO'}`,
      `Anti-link: ${state.antiLink ? 'ATIVADO' : 'DESATIVADO'}`,
      `Anti-spam: ${state.antiSpam ? 'ATIVADO' : 'DESATIVADO'}`,
      `Incidentes: ${state.incidents.length}`
    ].join('\n');

    await sendText(sock, groupId, status);
    return true;
  }

  if (command === '/config') {
    const config = [
      '⚙️ CONFIGURAÇÕES DO ANTI-ROUBO',
      '',
      `Proteção: ${state.enabled ? 'ON' : 'OFF'}`,
      `Anti-link: ${state.antiLink ? 'ON' : 'OFF'}`,
      `Anti-spam: ${state.antiSpam ? 'ON' : 'OFF'}`,
      `Excluir links suspeitos: ${state.deleteSuspiciousLinks ? 'SIM' : 'NÃO'}`,
      `Limite de remoções monitoradas: ${state.nukeLimit}`,
      `Janela: ${state.nukeWindowSeconds} segundos`,
      `Administradores confiáveis: ${state.trustedAdmins.length}`,
      `Links permitidos: ${state.allowedLinks.length}`,
      `Links bloqueados: ${state.blockedLinks.length}`
    ].join('\n');

    await sendText(sock, groupId, config);
    return true;
  }

  return true;
}

// ========================================
// ANTI-LINK
// ========================================

function normalizeText(text) {
  return String(text || '')
    .normalize('NFKC')
    .replace(/[\u200B-\u200F\uFEFF\u2060]/g, '')
    .replace(/[＠]/g, '@')
    .replace(/[．。]/g, '.')
    .toLowerCase();
}

function extractLinks(text) {
  return normalizeText(text).match(
    /(?:https?:\/\/|www\.)[^\s<>"']+|(?:chat\.whatsapp\.com|wa\.me)\/[^\s<>"']+/gi
  ) || [];
}

function getDomain(link) {
  try {
    const prepared = link.startsWith('http') ? link : `https://${link}`;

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

  return shorteners.includes(domain);
}

// ========================================
// ANTI-SPAM
// ========================================

function checkSpam(sender, text) {
  if (!state.antiSpam || !sender || !text) return false;

  const now = Date.now();

  if (!state.spam[sender]) {
    state.spam[sender] = [];
  }

  state.spam[sender] = state.spam[sender].filter(
    timestamp => now - timestamp < 10000
  );

  state.spam[sender].push(now);
  saveState();

  return state.spam[sender].length >= 6;
}

// ========================================
// ADMINISTRADOR DO BOT
// ========================================

async function isBotAdmin(sock, groupId) {
  try {
    const metadata = await sock.groupMetadata(groupId);
    const botNumber = jidToNumber(sock.user?.id);

    return metadata.participants.some(participant => {
      const number =
        jidToNumber(participant.id) ||
        jidToNumber(participant.phoneNumber);

      return (
        number === botNumber &&
        (
          participant.admin === 'admin' ||
          participant.admin === 'superadmin'
        )
      );
    });
  } catch (error) {
    console.error('Erro ao verificar administrador:', error.message);
    return false;
  }
}

// ========================================
// MENSAGENS RECEBIDAS
// ========================================

async function handleIncomingMessage(sock, message) {
  if (!message?.message) return;
  if (!isGroupMessage(message)) return;

  const groupId = message.key.remoteJid;
  const text = getMessageText(message);

  if (!text) return;

  const isCommand = /^\/(guard|status|config)(\s|$)/i.test(text);

  if (message.key?.fromMe && !isCommand) return;

  const senderNumber = await getSenderNumber(message, sock);

  console.log('Mensagem recebida no grupo:', groupId);
  console.log('Remetente identificado:', senderNumber || 'NÃO IDENTIFICADO');

  const handled = await handleCommand(sock, message, groupId, text);
  if (handled) return;

  if (!state.groupId || groupId !== state.groupId) return;
  if (!state.enabled || message.key?.fromMe) return;

  if (state.antiLink) {
    const links = extractLinks(text);
    const suspicious = links.filter(isSuspiciousLink);

    if (suspicious.length > 0) {
      const botAdmin = await isBotAdmin(sock, groupId);

      if (state.deleteSuspiciousLinks && botAdmin) {
        try {
          await sock.sendMessage(groupId, { delete: message.key });
        } catch (error) {
          console.error('Erro ao excluir link:', error.message);
        }
      }

      addIncident(
        'LINK_SUSPEITO',
        `Link suspeito: ${suspicious.join(', ')}`,
        senderNumber
      );

      await sendText(
        sock,
        groupId,
        '⚠️ Link suspeito detectado. A ocorrência foi registrada.'
      );

      return;
    }
  }

  if (state.antiSpam && checkSpam(senderNumber, text)) {
    const botAdmin = await isBotAdmin(sock, groupId);

    if (botAdmin) {
      try {
        await sock.sendMessage(groupId, { delete: message.key });
      } catch (error) {
        console.error('Erro ao excluir spam:', error.message);
      }
    }

    addIncident('SPAM', 'Possível envio repetitivo de mensagens.', senderNumber);

    await sendText(
      sock,
      groupId,
      '⚠️ Possível spam detectado. A ocorrência foi registrada.'
    );
  }
}

// ========================================
// MONITORAMENTO DE PARTICIPANTES
// ========================================

async function handleParticipantUpdate(sock, update) {
  const groupId = update.id;

  if (!state.groupId || groupId !== state.groupId) return;
  if (!state.enabled) return;

  const action = update.action;
  const authorNumber = jidToNumber(update.author || '');

  for (const participant of update.participants || []) {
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
        `📋 Remoção registrada.\nAlvo: ${targetNumber}\nAutor informado: ${authorNumber || 'Não identificado'}`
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
          `⚠️ Promoção de administrador detectada.\nAlvo: ${targetNumber}\nAutor: ${authorNumber}\n\nSomente o proprietário está autorizado.`
        );
      } else {
        await sendText(
          sock,
          groupId,
          `📋 Promoção registrada.\nAlvo: ${targetNumber}`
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
        `⚠️ Rebaixamento detectado.\nAlvo: ${targetNumber}\nAutor informado: ${authorNumber || 'Não identificado'}`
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
}

// ========================================
// CONEXÃO E PAREAMENTO
// ========================================

let reconnectTimer = null;
let starting = false;

async function startBot() {
  if (starting) return;
  starting = true;

  let pairingRequested = false;
  let pairingTimer = null;

  try {
    const { state: authState, saveCreds } =
      await useMultiFileAuthState(AUTH_DIR);

    const sock = makeWASocket({
      auth: authState,
      logger,
      printQRInTerminal: false,
      browser: ['ANTI-ROUBO', 'Chrome', '1.0.0'],
      markOnlineOnConnect: false,
      syncFullHistory: false,
      emitOwnEvents: true,
      connectTimeoutMs: 60000,
      defaultQueryTimeoutMs: 60000
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      console.log('Evento de mensagens. Tipo:', type);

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
        console.error('Erro no monitoramento:', error.message);
      }
    });

    sock.ev.on('connection.update', async update => {
      const { connection, lastDisconnect, qr } = update;

      console.log('Atualização da conexão:', {
        connection,
        qrReceived: Boolean(qr),
        statusCode: lastDisconnect?.error?.output?.statusCode,
        error: lastDisconnect?.error?.message
      });

      if (
        (connection === 'connecting' || Boolean(qr)) &&
        !authState.creds.registered &&
        !pairingRequested
      ) {
        pairingRequested = true;

        pairingTimer = setTimeout(async () => {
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
            console.error(
              'Erro ao solicitar pareamento:',
              error.message
            );
          }
        }, 2000);
      }

      if (connection === 'open') {
        if (pairingTimer) clearTimeout(pairingTimer);

        console.log('WhatsApp conectado com sucesso.');
        console.log('ANTI-ROUBO iniciado.');
        console.log('Conta conectada:', jidToNumber(sock.user?.id));
        console.log('Proprietário autorizado:', OWNER_NUMBER);

        starting = false;
      }

      if (connection === 'close') {
        if (pairingTimer) clearTimeout(pairingTimer);

        const statusCode =
          lastDisconnect?.error?.output?.statusCode;

        console.log('Conexão encerrada. Código:', statusCode);
        console.log(
          'Detalhe:',
          lastDisconnect?.error?.message || 'Sem detalhe'
        );

        starting = false;

        if (statusCode === DisconnectReason.loggedOut) {
          console.error(
            'WhatsApp desconectado da sessão. É necessário novo pareamento.'
          );
          return;
        }

        if (reconnectTimer) clearTimeout(reconnectTimer);

        reconnectTimer = setTimeout(() => {
          startBot();
        }, 3000);
      }
    });

  } catch (error) {
    console.error('Erro ao iniciar o bot:', error);
    starting = false;

    if (reconnectTimer) clearTimeout(reconnectTimer);

    reconnectTimer = setTimeout(startBot, 5000);
  }
}

// ========================================
// INICIAR
// ========================================

console.log('Iniciando ANTI-ROUBO...');
console.log('Número de conexão:', PAIRING_NUMBER);
console.log('Número autorizado:', OWNER_NUMBER);

startBot();
