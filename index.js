
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import pino from 'pino';
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason
} from 'baileys';

const ROOT = process.cwd();
const DATA_DIR = path.join(ROOT, 'data');
const AUTH_DIR = path.join(ROOT, 'auth_info');
const DB_FILE = path.join(DATA_DIR, 'state.json');

fs.mkdirSync(DATA_DIR, { recursive: true });

const OWNER_NUMBER = String(process.env.OWNER_NUMBER || '').replace(/\D/g, '');
const PAIRING_NUMBER = String(process.env.PAIRING_NUMBER || '').replace(/\D/g, '');
const GUARD_CODE = String(process.env.GUARD_CODE || '').trim().toUpperCase();

if (!OWNER_NUMBER || !PAIRING_NUMBER || !GUARD_CODE) {
  console.error('Configure OWNER_NUMBER, PAIRING_NUMBER e GUARD_CODE no Render.');
  process.exit(1);
}

const defaults = {
  groupId: process.env.GROUP_ID || '',
  enabled: false,
  trustedAdmins: [],
  allowedLinks: [],
  blockedLinks: [],
  nukeLimit: Math.max(2, Number(process.env.NUKE_LIMIT || 5)),
  nukeWindowSeconds: Math.max(3, Number(process.env.NUKE_WINDOW_SECONDS || 10)),
  deleteSuspiciousLinks: process.env.DELETE_SUSPICIOUS_LINKS !== 'false',
  emergencyMode: false,
  incidents: [],
  removedSnapshot: []
};

function loadState() {
  try {
    const saved = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    return { ...defaults, ...saved };
  } catch {
    return { ...defaults };
  }
}

let state = loadState();
const removalEvents = new Map();
const messageFlood = new Map();

let sock;
let starting = false;
let reconnecting = false;
let pairingRequested = false;

function saveState() {
  const temp = DB_FILE + '.tmp';
  fs.writeFileSync(temp, JSON.stringify(state, null, 2));
  fs.renameSync(temp, DB_FILE);
}

function logIncident(type, details = {}) {
  state.incidents.unshift({
    at: new Date().toISOString(),
    type,
    ...details
  });

  state.incidents = state.incidents.slice(0, 200);
  saveState();
}

function jidToNumber(jid = '') {
  return String(jid).split('@')[0].split(':')[0].replace(/\D/g, '');
}

function isOwner(jid) {
  return jidToNumber(jid) === OWNER_NUMBER;
}

function isTrusted(jid) {
  return isOwner(jid) ||
    state.trustedAdmins.includes(jidToNumber(jid));
}

function isGroup(jid) {
  return typeof jid === 'string' && jid.endsWith('@g.us');
}

function getParticipantId(participant) {
  if (typeof participant === 'string') return participant;
  return participant?.id || participant?.jid || '';
}

function unwrapMessage(message) {
  let current = message;

  for (let i = 0; i < 6 && current; i++) {
    const next =
      current.ephemeralMessage?.message ||
      current.viewOnceMessage?.message ||
      current.viewOnceMessageV2?.message ||
      current.documentWithCaptionMessage?.message ||
      current.deviceSentMessage?.message;

    if (!next) break;
    current = next;
  }

  return current || {};
}

function getMessageText(message) {
  const m = unwrapMessage(message);

  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    m.documentMessage?.caption ||
    m.buttonsResponseMessage?.selectedDisplayText ||
    m.listResponseMessage?.title ||
    m.templateButtonReplyMessage?.selectedDisplayText ||
    ''
  );
}

function normalizeText(input) {
  return String(input || '')
    .normalize('NFKC')
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\uFE00-\uFE0F]/g, '')
    .replace(/[。．｡]/g, '.')
    .replace(/[：﹕]/g, ':')
    .replace(/[／⁄∕]/g, '/')
    .replace(/[＠]/g, '@')
    .toLowerCase();
}

function extractLinks(text) {
  return normalizeText(text).match(
    /(?:https?:\/\/|www\.)[^\s<>"']+|(?:[a-z0-9-]+\.)+(?:com|net|org|io|gg|me|app|site|online|xyz|info|br|co|ly|to)(?:\/[^\s<>"']*)?/gi
  ) || [];
}

function cleanHost(link) {
  return String(link)
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .split(/[/?#]/)[0]
    .replace(/:\d+$/, '')
    .replace(/\.$/, '');
}

function domainMatches(host, domain) {
  const clean = cleanHost(domain);
  return Boolean(clean) && (host === clean || host.endsWith('.' + clean));
}

function inspectLinks(text) {
  const links = extractLinks(text);
  const allowed = state.allowedLinks || [];
  const blocked = state.blockedLinks || [];

  const suspicious = [];
  const explicitlyBlocked = [];

  for (const link of links) {
    const host = cleanHost(link);

    if (blocked.some(domain => domainMatches(host, domain))) {
      explicitlyBlocked.push(link);
      continue;
    }

    if (!allowed.some(domain => domainMatches(host, domain))) {
      suspicious.push(link);
    }
  }

  return {
    links,
    suspicious,
    explicitlyBlocked,
    blocked: [...new Set([...suspicious, ...explicitlyBlocked])]
  };
}

async function sendText(jid, text) {
  if (!jid || !sock) return;

  try {
    await sock.sendMessage(jid, { text });
  } catch (error) {
    console.error('Falha ao enviar mensagem:', error.message);
  }
}

async function ownerAlert(text) {
  await sendText(
    `${OWNER_NUMBER}@s.whatsapp.net`,
    `🛡️ ANTI-ROUBO\n${text}`
  );
}

async function getGroupMetadata(groupId = state.groupId) {
  if (!groupId || !sock) return null;

  try {
    return await sock.groupMetadata(groupId);
  } catch {
    return null;
  }
}

async function botIsAdmin(groupId) {
  const metadata = await getGroupMetadata(groupId);
  const myNumber = jidToNumber(sock?.user?.id);

  return Boolean(
    metadata?.participants?.some(p =>
      jidToNumber(p.id) === myNumber &&
      (p.admin === 'admin' || p.admin === 'superadmin')
    )
  );
}

async function handleCommand(groupId, sender, text) {
  const parts = text.trim().split(/\s+/);
  const command = parts[0].toLowerCase();
  const suppliedCode = String(parts[1] || '').trim().toUpperCase();

  if (!['/guard', '/status', '/config'].includes(command)) {
    return false;
  }

  if (!isOwner(sender)) {
    await sendText(groupId, '⛔ Você não tem autorização para executar comandos.');
    return true;
  }

  if (suppliedCode !== GUARD_CODE) {
    await sendText(groupId, '🔐 Código administrativo inválido ou ausente.');
    return true;
  }

  if (command === '/guard') {
    if (state.groupId && state.groupId !== groupId) {
      await sendText(groupId, 'Este bot já está vinculado a outro grupo.');
      return true;
    }

    state.groupId = groupId;
    state.enabled = !state.enabled;
    state.emergencyMode = false;

    if (state.enabled) {
      const metadata = await getGroupMetadata(groupId);
      state.removedSnapshot =
        (metadata?.participants || []).map(p => p.id);
    }

    saveState();

    await sendText(
      groupId,
      state.enabled
        ? '🟢 ANTI-ROUBO ativado. Monitoramento iniciado.'
        : '🟡 Proteção pausada.'
    );

    return true;
  }

  if (command === '/status') {
    const recent = state.incidents.slice(0, 5)
      .map(i => `• ${i.type} — ${i.at}`)
      .join('\n') || 'Nenhum incidente registrado.';

    await sendText(
      groupId,
      `🛡️ STATUS ANTI-ROUBO\n` +
      `Proteção: ${state.enabled ? 'ATIVA' : 'PAUSADA'}\n` +
      `Emergência: ${state.emergencyMode ? 'ATIVA' : 'inativa'}\n` +
      `Grupo: ${state.groupId || 'não vinculado'}\n` +
      `Links permitidos: ${state.allowedLinks.length}\n\n` +
      `Últimos incidentes:\n${recent}`
    );

    return true;
  }

  await sendText(
    groupId,
    `⚙️ CONFIGURAÇÃO\n` +
    `Alerta: ${state.nukeLimit} remoções em ${state.nukeWindowSeconds}s\n` +
    `Exclusão de links: ${state.deleteSuspiciousLinks ? 'ativada' : 'desativada'}\n` +
    `Links permitidos: ${state.allowedLinks.length}\n` +
    `Links bloqueados: ${state.blockedLinks.length}\n` +
    `Administradores confiáveis extras: ${state.trustedAdmins.length}\n\n` +
    `As listas podem ser editadas em data/state.json.`
  );

  return true;
}

async function handleParticipantUpdate(update) {
  const { id: groupId, author, participants = [], action } = update;

  if (!state.enabled || groupId !== state.groupId) return;

  const actor = author || '';
  const actorNumber = jidToNumber(actor);

  if (action === 'remove') {
    const now = Date.now();
    const history = (removalEvents.get(actor) || [])
      .filter(t => now - t < state.nukeWindowSeconds * 1000);

    history.push(now);
    removalEvents.set(actor, history);

    for (const item of participants) {
      const id = getParticipantId(item);
      state.removedSnapshot = state.removedSnapshot.filter(x => x !== id);
    }

    saveState();

    if (history.length >= state.nukeLimit) {
      state.emergencyMode = true;

      logIncident('POSSÍVEL NUKAR / REMOÇÕES EM SEQUÊNCIA', {
        actor: actorNumber || 'não identificado',
        removalsInWindow: history.length,
        removed: participants.map(p => jidToNumber(getParticipantId(p)))
      });

      await ownerAlert(
        `🚨 POSSÍVEL NUKAR\n` +
        `Responsável informado: ${actorNumber || 'não identificado'}\n` +
        `Remoções observadas em ${state.nukeWindowSeconds}s: ${history.length}.\n` +
        `Modo de emergência ativado.`
      );
    }
  }

  if (action === 'promote') {
    for (const item of participants) {
      const promoted = getParticipantId(item);

      if (!isOwner(actor)) {
        logIncident('PROMOÇÃO DE ADMINISTRADOR POR OUTRA PESSOA', {
          actor: actorNumber || 'não identificado',
          promoted: jidToNumber(promoted)
        });

        await ownerAlert(
          `⚠️ Promoção detectada.\n` +
          `Quem promoveu: ${actorNumber || 'não identificado'}.\n` +
          `Novo administrador: ${jidToNumber(promoted)}.\n` +
          `Ação registrada para análise.`
        );
      }
    }
  }

  if (action === 'demote') {
    for (const item of participants) {
      const target = getParticipantId(item);

      if (isOwner(target)) {
        logIncident('REBAIXAMENTO DO PROPRIETÁRIO DETECTADO', {
          actor: actorNumber || 'não identificado'
        });

        await ownerAlert(
          `🚨 Alteração de cargo do proprietário detectada.\n` +
          `Autor informado: ${actorNumber || 'não identificado'}.\n` +
          `O bot não pode garantir a reversão.`
        );
      }
    }
  }

  if (action === 'add') {
    const metadata = await getGroupMetadata(groupId);
    const current = (metadata?.participants || []).map(p => p.id);
    state.removedSnapshot = [...new Set([...state.removedSnapshot, ...current])];
    saveState();
  }
}

async function handleIncomingMessage(message) {
  const groupId = message.key?.remoteJid;

  if (
    !isGroup(groupId) ||
    groupId !== state.groupId ||
    message.key?.fromMe
  ) return;

  const sender = message.key?.participant || message.participant || '';
  const text = getMessageText(message.message);

  if (!text) return;

  if (await handleCommand(groupId, sender, text)) return;
  if (!state.enabled || isTrusted(sender)) return;

  const now = Date.now();
  const floodKey = `${sender}:${text.slice(0, 160)}`;

  const recent = (messageFlood.get(floodKey) || [])
    .filter(t => now - t < 8000);

  recent.push(now);
  messageFlood.set(floodKey, recent);

  if (recent.length >= 4) {
    try {
      await sock.sendMessage(groupId, { delete: message.key });
    } catch {}

    logIncident('SPAM / REPETIÇÃO', {
      sender: jidToNumber(sender)
    });

    await sendText(
      groupId,
      `⚠️ Repetição de mensagens detectada de ${jidToNumber(sender)}.`
    );

    return;
  }

  const linkResult = inspectLinks(text);

  if (linkResult.blocked.length && state.deleteSuspiciousLinks) {
    try {
      await sock.sendMessage(groupId, { delete: message.key });
    } catch (error) {
      console.error('Falha ao tentar apagar link:', error.message);
    }

    logIncident('LINK NÃO AUTORIZADO OU BLOQUEADO', {
      sender: jidToNumber(sender),
      links: linkResult.blocked
    });

    await ownerAlert(
      `🔗 Link suspeito detectado de ${jidToNumber(sender)}.\n` +
      `O bot tentou apagar a mensagem.`
    );
  }
}

async function start() {
  if (starting) return;
  starting = true;

  try {
    const { state: authState, saveCreds } =
      await useMultiFileAuthState(AUTH_DIR);

    sock = makeWASocket({
      auth: authState,
      logger: pino({ level: 'silent' }),
      printQRInTerminal: false,
      markOnlineOnConnect: false,
      syncFullHistory: false
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async update => {
      const { connection, lastDisconnect, qr } = update;

      if (qr && !authState.creds.registered && !pairingRequested) {
        pairingRequested = true;

        try {
          const code = await sock.requestPairingCode(PAIRING_NUMBER);

          console.log('');
          console.log('====================================');
          console.log('CÓDIGO DE PAREAMENTO DO WHATSAPP');
          console.log(code);
          console.log('====================================');
          console.log('Digite o código no WhatsApp da conta conectada.');
          console.log('');
        } catch (error) {
          pairingRequested = false;
          console.error('Erro ao gerar código de pareamento:', error.message);
        }
      }

      if (connection === 'open') {
        console.log('WhatsApp conectado com sucesso.');
        console.log('ANTI-ROUBO iniciado.');
        pairingRequested = false;
      }

      if (connection === 'close') {
        const code = lastDisconnect?.error?.output?.statusCode;

        console.log('Conexão encerrada. Código:', code);
        starting = false;

        if (code === DisconnectReason.loggedOut) {
          console.error('Sessão encerrada pelo WhatsApp. Será necessário parear novamente.');
          return;
        }

        if (!reconnecting) {
          reconnecting = true;

          setTimeout(() => {
            reconnecting = false;
            start().catch(console.error);
          }, 3000);
        }
      }
    });

    sock.ev.on('group-participants.update', update => {
      handleParticipantUpdate(update).catch(console.error);
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify') return;

      for (const message of messages) {
        try {
          await handleIncomingMessage(message);
        } catch (error) {
          console.error('Erro ao processar mensagem:', error.message);
        }
      }
    });

    starting = false;

  } catch (error) {
    starting = false;
    console.error('Erro ao iniciar o bot:', error);

    if (!reconnecting) {
      reconnecting = true;
      setTimeout(() => {
        reconnecting = false;
        start().catch(console.error);
      }, 5000);
    }
  }
}

process.on('uncaughtException', error => {
  console.error('Erro não tratado:', error);
});

process.on('unhandledRejection', error => {
  console.error('Promessa rejeitada:', error);
});

start().catch(console.error);
