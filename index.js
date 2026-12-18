// index.js
const makeWASocket = require('@whiskeysockets/baileys').default;
const {
  DisconnectReason,
  delay,
  fetchLatestBaileysVersion,
} = require('@whiskeysockets/baileys');
const pino = require('pino');
const { proto } = require('@whiskeysockets/baileys');

const config = require('./config');
const { createAuthState } = require('./auth');
const { handleCommand } = require('./commands');
const protection = require('./protection');
const store = require('./store');
const { resolveSenderNumber } = require('./utils');

const logger = pino({ level: 'info' });

let sock = null;
let reconnectAttempts = 0;
const MAX_RECONNECT_ATTEMPTS = 5;

let pairingCodeRequested = false;
let pairingRequestInProgress = false;
let pairingRetryCount = 0;
let lastPairingAttemptAt = 0;

const PAIRING_MIN_INTERVAL_MS = 30_000; // 30 segundos entre tentativas
const PAIRING_MAX_RETRIES = 5;
const PAIRING_BACKOFF_BASE_MS = 60_000; // 1 minuto de base para backoff

/**
 * Resolve um JID LID para PN usando o mapeamento interno do Baileys.
 */
async function resolveLidToPn(jid) {
  if (!jid || !jid.endsWith('@lid')) return null;
  try {
    const pnJid = await sock.signalRepository.lidMapping.getPNForLID(jid);
    return pnJid || null;
  } catch {
    return null;
  }
}

async function isOwnerAuthor(authorJid) {
  if (!authorJid) return false;
  if (authorJid.endsWith('@s.whatsapp.net')) {
    return resolveSenderNumber(authorJid, null) === config.OWNER_NUMBER;
  }
  if (authorJid.endsWith('@lid')) {
    const pnJid = await resolveLidToPn(authorJid);
    if (pnJid) return resolveSenderNumber(pnJid, null) === config.OWNER_NUMBER;
  }
  return false;
}

/**
 * Solicita o código de pareamento com controle de rate limit.
 * - Respeita intervalo mínimo de 30s entre tentativas.
 * - Aplica backoff exponencial em caso de rate-overlimit.
 * - Limita o número de tentativas para não piorar o bloqueio.
 */
async function requestPairingWithBackoff() {
  if (pairingCodeRequested || pairingRequestInProgress) return;
  if (sock.authState.creds.registered) return;

  // Respeita o intervalo mínimo entre tentativas
  const now = Date.now();
  const elapsed = now - lastPairingAttemptAt;
  if (elapsed < PAIRING_MIN_INTERVAL_MS) {
    const waitMs = PAIRING_MIN_INTERVAL_MS - elapsed;
    logger.info(`⏳ Aguardando ${Math.ceil(waitMs / 1000)}s antes de solicitar o código (intervalo mínimo)...`);
    await delay(waitMs);
  }

  if (pairingRetryCount >= PAIRING_MAX_RETRIES) {
    logger.error(`❌ Número máximo de tentativas de pareamento (${PAIRING_MAX_RETRIES}) atingido. Aguarde o bloqueio expirar e reinicie o serviço manualmente.`);
    return;
  }

  pairingRequestInProgress = true;
  lastPairingAttemptAt = Date.now();

  try {
    logger.info(`📲 Solicitando código de pareamento ao WhatsApp (tentativa ${pairingRetryCount + 1}/${PAIRING_MAX_RETRIES})...`);
    const code = await sock.requestPairingCode(config.PAIRING_NUMBER);

    if (!code) {
      logger.error('❌ requestPairingCode retornou vazio.');
      pairingRequestInProgress = false;
      return;
    }

    pairingCodeRequested = true;
    logger.info(`🔑 Código de pareamento: ${code}`);
    logger.info('📱 No WhatsApp: Configurações → Dispositivos vinculados → Vincular com número de telefone');
    logger.info('⏳ O código expira em poucos minutos. Não reinicie o serviço durante o pareamento.');
  } catch (error) {
    pairingRequestInProgress = false;
    const msg = error.message || String(error);
    const statusCode = error.output?.statusCode;

    if (msg.includes('rate-overlimit') || statusCode === 429) {
      pairingRetryCount++;
      const backoffMs = PAIRING_BACKOFF_BASE_MS * Math.pow(2, pairingRetryCount - 1); // 1min, 2min, 4min...
      logger.warn(`⏳ Rate limit atingido (tentativa ${pairingRetryCount}/${PAIRING_MAX_RETRIES}). Aguardando ${Math.ceil(backoffMs / 60000)} minuto(s) antes de tentar novamente...`);
      await delay(backoffMs);
      await requestPairingWithBackoff();
    } else {
      logger.error(`❌ Falha ao solicitar código de pareamento: ${msg}`);
      if (error && error.stack) logger.error(error.stack);
    }
  }
}

async function startSock() {
  try {
    const { auth, saveCreds } = await createAuthState();
    const { version } = await fetchLatestBaileysVersion();

    logger.info(`📦 Baileys versão WA: ${JSON.stringify(version)}`);

    sock = makeWASocket({
      version,
      auth,
      logger,
      printQRInTerminal: false,
      browser: ['Chrome', 'Chrome', '1.0.0'],
      syncFullHistory: false,
      // *** CORREÇÃO: permite sync de histórico essencial (LID mappings) ***
      shouldSyncHistoryMessage: ({ syncType }) => {
        // Rejeita apenas FULL history, mas permite INITIAL_BOOTSTRAP, RECENT, ON_DEMAND
        return syncType !== proto.HistorySync.HistorySyncType.FULL;
      },
      markOnlineOnConnect: false,
    });

    sock.ev.on('creds.update', saveCreds);

    // ========== CONEXÃO ==========
    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr && !sock.authState.creds.registered) {
        // Reseta contadores ao receber um novo QR (nova janela de pareamento)
        pairingRetryCount = 0;
        pairingCodeRequested = false;
        await requestPairingWithBackoff();
      }

      if (connection === 'open') {
        logger.info('✅ Conectado ao WhatsApp');
        reconnectAttempts = 0;
        pairingCodeRequested = false;
        pairingRetryCount = 0;
      }

      if (connection === 'close') {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const reasonMsg = lastDisconnect?.error?.message || 'sem detalhes';
        logger.warn(`🔌 Conexão fechada. Código: ${statusCode}. Motivo: ${reasonMsg}`);

        const isLoggedOut = statusCode === DisconnectReason.loggedOut;
        const isRestartRequired = statusCode === DisconnectReason.restartRequired;

        if (isLoggedOut) {
          logger.error('🚫 Sessão encerrada (loggedOut). Remova a pasta de autenticação do disco e pareie novamente.');
          return;
        }

        if (isRestartRequired) {
          logger.info('♻️ restartRequired recebido. Reconectando imediatamente...');
          pairingCodeRequested = false;
          await startSock();
          return;
        }

        if (reconnectAttempts < MAX_RECONNECT_ATTEMPTS) {
          reconnectAttempts++;
          const waitMs = Math.min(5000 * reconnectAttempts, 30000);
          logger.warn(`⏳ Reconectando em ${waitMs / 1000}s (tentativa ${reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS})...`);
          await delay(waitMs);
          await startSock();
        } else {
          logger.error('❌ Número máximo de tentativas de reconexão atingido. Encerrando.');
          process.exit(1);
        }
      }
    });

    // ========== MENSAGENS ==========
    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify') return;

      for (const msg of messages) {
        try {
          if (!msg.message) continue;
          const groupJid = msg.key.remoteJid;
          if (!groupJid || !groupJid.endsWith('@g.us')) continue;

          const text =
            msg.message.conversation ||
            msg.message.extendedTextMessage?.text ||
            msg.message.imageMessage?.caption ||
            msg.message.videoMessage?.caption ||
            '';

          if (!text) continue;

          const participant = msg.key.participant;
          const participantAlt = msg.key.participantAlt;
          const senderNumber = resolveSenderNumber(participant, participantAlt);

          const commandResponse = handleCommand(text, participant, participantAlt, groupJid);
          if (commandResponse) {
            await sock.sendMessage(groupJid, { text: commandResponse }, { quoted: msg });
            continue;
          }

          const linkResult = protection.analyzeMessageForLink(text);
          if (linkResult) {
            try {
              await sock.sendMessage(groupJid, {
                delete: { remoteJid: groupJid, fromMe: false, id: msg.key.id, participant: msg.key.participant },
              });
            } catch (e) {
              logger.warn(`Não foi possível apagar mensagem suspeita: ${e.message}`);
            }
            await sock.sendMessage(groupJid, { text: `⚠️ Link suspeito detectado (${linkResult.reason}). Mensagem removida.` });
            continue;
          }

          const spamDetected = protection.trackSpam(groupJid, senderNumber, text);
          if (spamDetected) {
            try {
              await sock.sendMessage(groupJid, {
                delete: { remoteJid: groupJid, fromMe: false, id: msg.key.id, participant: msg.key.participant },
              });
            } catch (e) {
              logger.warn(`Não foi possível apagar mensagem de spam: ${e.message}`);
            }
            await sock.sendMessage(groupJid, { text: '🚫 Spam detectado. Mensagem removida.' });
          }
        } catch (err) {
          logger.error(`Erro ao processar mensagem: ${err.message}`);
        }
      }
    });

    // ========== PARTICIPANTES ==========
    sock.ev.on('group-participants.update', async (update) => {
      try {
        const { id: groupJid, action, author, participants } = update;

        try {
          const metadata = await sock.groupMetadata(groupJid);
          store.saveSnapshot(groupJid, metadata.participants);
        } catch (e) {
          logger.warn(`Não foi possível salvar snapshot: ${e.message}`);
        }

        const authorJid = author || null;
        const affected = (participants || []).map(p => (typeof p === 'string' ? p : p.id));

        if (action === 'remove') {
          const emergency = protection.trackRemoval(groupJid, affected.length);
          store.addIncident('PARTICIPANT_REMOVE', { groupJid, author: authorJid, participants: affected, emergencyActivated: emergency });
          if (emergency) await sock.sendMessage(groupJid, { text: '🚨 *MODO DE EMERGÊNCIA ATIVADO*: Remoções em massa detectadas. Verifique o grupo imediatamente.' });
        }

        if (action === 'promote' || action === 'demote') {
          protection.handleAdminAction(action, groupJid, authorJid, affected);
          if (authorJid && !(await isOwnerAuthor(authorJid))) {
            const label = action === 'promote' ? 'promoção' : 'rebaixamento';
            await sock.sendMessage(groupJid, {
              text: `⚠️ *Alerta*: ${label} de administrador executada por ${authorJid}. O proprietário autorizado é ${config.OWNER_NUMBER}@s.whatsapp.net.`,
            });
          }
        }

        if (action === 'add') {
          store.addIncident('PARTICIPANT_ADD', { groupJid, author: authorJid, participants: affected });
        }
      } catch (err) {
        logger.error(`Erro ao processar atualização de participantes: ${err.message}`);
      }
    });

    sock.ev.on('connection.update', ({ lastDisconnect }) => {
      if (lastDisconnect?.error) logger.error(`Erro de conexão: ${lastDisconnect.error.message}`);
    });

  } catch (error) {
    logger.error(`❌ Erro fatal ao iniciar socket: ${error.message || error}`);
    if (error && error.stack) logger.error(error.stack);
    process.exit(1);
  }
}

// ========== INICIALIZAÇÃO ==========
logger.info('🚀 Iniciando bot ANTI-ROUBO...');
logger.info(`📞 Número de pareamento: ${config.PAIRING_NUMBER}`);
logger.info(`👑 Número autorizado: ${config.OWNER_NUMBER}`);
logger.info(`📂 AUTH_DIR: ${config.AUTH_DIR}`);
logger.info(`📂 DATA_DIR: ${config.DATA_DIR}`);

startSock();

process.on('SIGINT', () => { logger.info('🛑 Encerrando bot (SIGINT)...'); process.exit(0); });
process.on('SIGTERM', () => { logger.info('🛑 Encerrando bot (SIGTERM)...'); process.exit(0); });
process.on('unhandledRejection', (reason) => { logger.error(`unhandledRejection: ${reason}`); });
process.on('uncaughtException', (error) => { logger.error(`uncaughtException: ${error.message}`); if (error.stack) logger.error(error.stack); });
