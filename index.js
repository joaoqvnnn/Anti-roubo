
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

const OWNER_NUMBER = String(
  process.env.OWNER_NUMBER || ''
).replace(/\D/g, '');

if (!OWNER_NUMBER) {
  console.error('Configure OWNER_NUMBER nas variáveis de ambiente.');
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
  autoDemoteOnConfirmedNuke:
    String(process.env.AUTO_DEMOTE_ON_CONFIRMED_NUKE || 'false') === 'true',
  deleteSuspiciousLinks:
    String(process.env.DELETE_SUSPICIOUS_LINKS || 'true') !== 'false',
  emergencyMode: false,
  incidents: [],
  removedSnapshot: []
};

function loadState() {
  try {
    return {
      ...defaults,
      ...JSON.parse(fs.readFileSync(DB_FILE, 'utf8'))
    };
  } catch {
    return { ...defaults };
  }
}

let state = loadState();
const removalEvents = new Map();
const messageFlood = new Map();
let sock;

function saveState() {
  fs.writeFileSync(DB_FILE, JSON.stringify(state, null, 2));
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
    m.documentWithCaptionMessage?.message?.documentMessage?.caption ||
    m.buttonsResponseMessage?.selectedDisplayText ||
    m.listResponseMessage?.title ||
    m.templateButtonReplyMessage?.selectedDisplayText ||
    ''
  );
}

function normalizeForLinkScan(input) {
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
  const normalized = normalizeForLinkScan(text);

  return normalized.match(
    /(?:https?:\/\/|www\.)[^\s<>"']+|(?:[a-z0-9-]+\.)+(?:com|net|org|io|gg|me|app|site|online|xyz|info|br|co|ly|to)(?:\/[^\s<>"']*)?/gi
  ) || [];
}

function isSuspiciousLink(text, allowlist = []) {
  const links = extractLinks(text);

  const allowed = allowlist.map(x =>
    normalizeForLinkScan(x)
      .replace(/^https?:\/\//, '')
      .replace(/^www\./, '')
      .replace(/\/$/, '')
  );

  const blocked = links.filter(link => {
    const host = link
      .replace(/^https?:\/\//, '')
      .replace(/^www\./, '')
      .split(/[/?#]/)[0];

    return !allowed.some(domain =>
      host === domain || host.endsWith(`.${domain}`)
    );
  });

  return {
    suspicious: blocked.length > 0,
    links: blocked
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
  const command = text.trim().split(/\s+/)[0].toLowerCase();

  if (!['/guard', '/status', '/config'].includes(command)) {
    return false;
  }

  if (!isOwner(sender)) {
    await sendText(
      groupId,
      '⛔ Somente o proprietário configurado pode usar os comandos.'
    );
    return true;
  }

  if (command === '/guard') {
    if (state.groupId && state.groupId !== groupId) {
      await sendText(
        groupId,
        'Este bot está vinculado a outro grupo. Ajuste GROUP_ID para trocar.'
      );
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
        ? '🟢 Proteção ativada: monitoramento de remoções, cargos, links e spam.'
        : '🟡 Proteção pausada.'
    );

    return true;
  }

  if (command === '/status') {
    const recent = state.incidents
      .slice(0, 5)
      .map(i => `• ${i.type} — ${i.at}`)
      .join('\n') || 'Nenhum incidente registrado.';

    await sendText(
      groupId,
      `🛡️ STATUS ANTI-ROUBO\n` +
      `Proteção: ${state.enabled ? 'ATIVA' : 'PAUSADA'}\n` +
      `Emergência: ${state.emergencyMode ? 'ATIVA' : 'inativa'}\n` +
      `Grupo: ${state.groupId || 'não vinculado'}\n` +
      `Administradores extras confiáveis: ${state.trustedAdmins.length}\n` +
      `Links permitidos: ${state.allowedLinks.length}\n\n` +
      `Últimos incidentes:\n${recent}`
    );

    return true;
  }

  await sendText(
    groupId,
    `⚙️ CONFIGURAÇÃO\n` +
    `Limite de alerta: ${state.nukeLimit} remoções em ${state.nukeWindowSeconds}s\n` +
    `Rebaixamento automático: ${state.autoDemoteOnConfirmedNuke ? 'ativado' : 'desativado'}\n` +
    `Remoção de links suspeitos: ${state.deleteSuspiciousLinks ? 'ativada' : 'desativada'}\n\n` +
    `Edite data/state.json para configurar trustedAdmins, allowedLinks e blockedLinks.\n` +
    `Atenção: eventos chegam após a ação e a contenção não é garantida.`
  );

  return true;
}

async function handleParticipantUpdate(update) {
  const {
    id: groupId,
    author,
    participants = [],
    action
  } = update;

  if (!state.enabled || groupId !== state.groupId) return;

  const actor = author || '';
  const actorNumber = jidToNumber(actor);

  if (action === 'remove') {
    const now = Date.now();

    const history = (removalEvents.get(actor) || [])
      .filter(t => now - t < state.nukeWindowSeconds * 1000);

    history.push(now);
    removalEvents.set(actor, history);

    for (const participant of participants) {
      state.removedSnapshot =
        state.removedSnapshot.filter(x => x !== participant);
    }

    saveState();

    if (history.length >= state.nukeLimit) {
      state.emergencyMode = true;

      logIncident(
        'POSSÍVEL NUKAR / REMOÇÕES EM SEQUÊNCIA',
        {
          actor: actorNumber || 'não identificado',
          removalsInWindow: history.length,
          removed: participants.map(jidToNumber)
        }
      );

      await ownerAlert(
        `🚨 POSSÍVEL NUKAR\n` +
        `Responsável informado pelo evento: ${actorNumber || 'não identificado'}\n` +
        `Remoções observadas em ${state.nukeWindowSeconds}s: ${history.length}.\n` +
        `O bot entrou em modo de emergência. Verifique o grupo.`
      );

      // Não rebaixa automaticamente com base apenas na quantidade:
      // o evento pode chegar atrasado ou identificar incorretamente o autor.
      if (
        state.autoDemoteOnConfirmedNuke &&
        actor &&
        !isOwner(actor) &&
        !isTrusted(actor) &&
        await botIsAdmin(groupId)
      ) {
        try {
          await sock.groupParticipantsUpdate(
            groupId,
            [actor],
            'demote'
          );

          logIncident(
            'TENTATIVA DE REBAIXAMENTO DO RESPONSÁVEL',
            { actor: actorNumber }
          );

          await ownerAlert(
            `O bot enviou uma solicitação para rebaixar ${actorNumber}. Confirme o resultado no grupo.`
          );
        } catch (error) {
          await ownerAlert(
            `Não foi possível solicitar o rebaixamento: ${error.message}`
          );
        }
      }
    }
  }

  if (action === 'promote') {
    for (const participant of participants) {
      const promoted = participant?.id || participant;

      if (!isOwner(actor)) {
        logIncident(
          'PROMOÇÃO DE ADMINISTRADOR POR OUTRA PESSOA',
          {
            actor: actorNumber || 'não identificado',
            promoted: jidToNumber(promoted)
          }
        );

        await ownerAlert(
          `⚠️ Promoção detectada.\n` +
          `Quem promoveu: ${actorNumber || 'não identificado'}.\n` +
          `Novo ADM: ${jidToNumber(promoted)}.\n` +
          `Ação registrada; nenhuma punição automática foi aplicada.`
        );
      }
    }
  }

  if (action === 'demote') {
    for (const participant of participants) {
      const target = participant?.id || participant;

      if (isOwner(target)) {
        logIncident(
          'REBAIXAMENTO DO PROPRIETÁRIO DETECTADO',
          { actor: actorNumber || 'não identificado' }
        );

        await ownerAlert(
          `🚨 O WhatsApp informou alteração de cargo do proprietário.\n` +
          `Autor: ${actorNumber || 'não identificado'}.\n` +
          `O bot não pode garantir que consiga reverter.`
        );
      }
    }
  }
}

async function handleIncomingMessage(message) {
  const groupId = message.key?.remoteJid;

  if (
    !isGroup(groupId) ||
    groupId !== state.groupId ||
    message.key?.fromMe
  ) {
    return;
  }

  const sender =
    message.key?.participant ||
    message.participant ||
    '';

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
      await sock.sendMessage(groupId, {
        delete: message.key
      });
    } catch {}

    logIncident(
      'SPAM / REPETIÇÃO',
      { sender: jidToNumber(sender) }
    );

    await sendText(
      groupId,
      `⚠️ Mensagens repetidas detectadas de ${jidToNumber(sender)}.`
    );

    return;
  }

  const result = isSuspiciousLink(
    text,
    state.allowedLinks
  );

  const explicitlyBlocked = result.links.some(link =>
    state.blockedLinks.some(domain =>
      link.toLowerCase().includes(domain.toLowerCase())
    )
  );

  if (
    (result.suspicious || explicitlyBlocked) &&
    state.deleteSuspiciousLinks
  ) {
    try {
      await sock.sendMessage(groupId, {
        delete: message.key
      });
    } catch (error) {
      console.error(
        'Não foi possível apagar link:',
        error.message
      );
    }

    logIncident(
      'LINK NÃO AUTORIZADO OU SUSPEITO',
      {
        sender: jidToNumber(sender),
        links: result.links
      }
    );

    await ownerAlert(
      `🔗 Link suspeito detectado de ${jidToNumber(sender)}. O bot tentou apagar a mensagem.`
    );
  }
}

async function start() {
  const {
    state: authState,
    saveCreds
  } = await useMultiFileAuthState(AUTH_DIR);

  sock = makeWASocket({
    auth: authState,
    logger: pino({ level: 'silent' }),
    printQRInTerminal: true,
    markOnlineOnConnect: false
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on(
    'connection.update',
    ({ connection, lastDisconnect }) => {
      if (connection === 'open') {
        console.log(
          'WhatsApp conectado. Adicione o bot ao grupo e conceda administração.'
        );
      }

      if (connection === 'close') {
        const code =
          lastDisconnect?.error?.output?.statusCode;

        if (code !== DisconnectReason.loggedOut) {
          start().catch(console.error);
        } else {
          console.error(
            'Sessão encerrada. Remova auth_info somente se quiser parear novamente.'
          );
        }
      }
    }
  );

  sock.ev.on(
    'group-participants.update',
    update => handleParticipantUpdate(update).catch(console.error)
  );

  sock.ev.on(
    'messages.upsert',
    async ({ messages, type }) => {
      if (type !== 'notify') return;

      for (const message of messages) {
        await handleIncomingMessage(message).catch(console.error);
      }
    }
  );
}

start().catch(error => {
  console.error(error);
  process.exit(1);
});
