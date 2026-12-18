// index.js
const makeWASocket = require('@whiskeysockets/baileys').default;
const {
  DisconnectReason,
  delay,
  fetchLatestBaileysVersion,
} = require('@whiskeysockets/baileys');
const pino = require('pino');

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

/**
 * Resolve um JID LID para PN usando o mapeamento interno do Baileys.
 * Retorna o PN (ex: 5544999564227@s.whatsapp.net) ou null se não houver mapeamento.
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

/**
 * Verifica se o autor de uma ação administrativa é o proprietário.
 * Tenta resolver LID → PN quando necessário.
 */
async function isOwnerAuthor(authorJid) {
  if (!authorJid) return false;

  // 1) Tenta direto (se já for PN)
  if (authorJid.endsWith('@s.whatsapp.net')) {
    return resolveSenderNumber(authorJid, null) === config.OWNER_NUMBER;
  }

  // 2) Se for LID, tenta resolver para PN via mapeamento do Baileys
  if (authorJid.endsWith('@lid')) {
    const pnJid = await resolveLidToPn(authorJid);
    if (pnJid) {
      return resolveSenderNumber(pnJid, null) === config.OWNER_NUMBER;
    }
  }

  return false;
}

/**
 * Solicita o código de pareamento uma única vez, apenas quando o evento
 * 'qr' é emitido e a sessão ainda não está registrada.
 */
async function requestPairingOnce() {
  if (pairingCodeRequested) return;
  if (sock.authState.creds.registered) return;

  pairingCodeRequested = true;

  try {
    logger.info('📲 Solicitando código de pareamento ao WhatsApp...');
    const code = await sock.requestPairingCode(config.PAIRING_NUMBER);

    if (!code) {
      logger.error('❌ requestPairingCode retornou vazio.');
      return;
    }

    logger.info(`🔑 Código de pareamento: ${code}`);
    logger.info('📱 No WhatsApp: Configurações → Dispositivos vinculados → Vincular com número de telefone');
    logger.info('⏳ O código expira em poucos minutos. Não reinicie o serviço durante o pareamento.');
  } catch (error) {
    logger.error(`❌ Falha ao solicitar código de pareamento: ${error.message || error}`);
    if (error && error.stack) logger.error(error.stack);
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
      shouldSyncHistoryMessage: () => false,
      markOnlineOnConnect: false,
    });

    sock.ev.on('creds.update', saveCreds);

    // ========== CONEXÃO ==========
    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;

      // *** CORREÇÃO PRINCIPAL: solicita o código APENAS quando o QR é emitido ***
      if (qr && !sock.authState.creds.registered) {
        await requestPairingOnce();
      }

      if (connection === 'open') {
        logger.info('✅ Conectado ao WhatsApp');
        reconnectAttempts = 0;
        pairingCodeRequested = false;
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

          // ===== COMANDOS =====
          const commandResponse = handleCommand(text, participant, participantAlt, groupJid);
          if (commandResponse) {
            await sock.sendMessage(groupJid, { text: commandResponse }, { quoted: msg });
            continue;
          }

          // ===== ANTI-LINK =====
          const linkResult = protection.analyzeMessageForLink(text);
          if (linkResult) {
            try {
              await sock.sendMessage(groupJid, {
                delete: {
                  remoteJid: groupJid,
                  fromMe: false,
                  id: msg.key.id,
                  participant: msg.key.participant,
                },
              });
            } catch (e) {
              logger.warn(`Não foi possível apagar mensagem suspeita: ${e.message}`);
            }

            await sock.sendMessage(groupJid, {
              text: `⚠️ Link suspeito detectado (${linkResult.reason}). Mensagem removida.`,
            });
            continue;
          }

          // ===== ANTI-SPAM =====
          const spamDetected = protection.trackSpam(groupJid, senderNumber, text);
          if (spamDetected) {
            try {
              await sock.sendMessage(groupJid, {
                delete: {
                  remoteJid: groupJid,
                  fromMe: false,
                  id: msg.key.id,
                  participant: msg.key.participant,
                },
              });
            } catch (e) {
              logger.warn(`Não foi possível apagar mensagem de spam: ${e.message}`);
            }

            await sock.sendMessage(groupJid, {
              text: '🚫 Spam detectado. Mensagem removida.',
            });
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
          store.addIncident('PARTICIPANT_REMOVE', {
            groupJid,
            author: authorJid,
            participants: affected,
            emergencyActivated: emergency,
          });

          if (emergency) {
            await sock.sendMessage(groupJid, {
              text: '🚨 *MODO DE EMERGÊNCIA ATIVADO*: Remoções em massa detectadas. Verifique o grupo imediatamente.',
            });
          }
        }

        if (action === 'promote' || action === 'demote') {
          protection.handleAdminAction(action, groupJid, authorJid, affected);

          // *** MELHORIA: verificação de proprietário com resolução de LID ***
          if (authorJid && !(await isOwnerAuthor(authorJid))) {
            const label = action === 'promote' ? 'promoção' : 'rebaixamento';
            await sock.sendMessage(groupJid, {
              text: `⚠️ *Alerta*: ${label} de administrador executada por ${authorJid}. O proprietário autorizado é ${config.OWNER_NUMBER}@s.whatsapp.net.`,
            });
          }
        }

        if (action === 'add') {
          store.addIncident('PARTICIPANT_ADD', {
            groupJid,
            author: authorJid,
            participants: affected,
          });
        }
      } catch (err) {
        logger.error(`Erro ao processar atualização de participantes: ${err.message}`);
      }
    });

    sock.ev.on('connection.update', ({ lastDisconnect }) => {
      if (lastDisconnect?.error) {
        logger.error(`Erro de conexão: ${lastDisconnect.error.message}`);
      }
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

process.on('SIGINT', () => {
  logger.info('🛑 Encerrando bot (SIGINT)...');
  process.exit(0);
});
process.on('SIGTERM', () => {
  logger.info('🛑 Encerrando bot (SIGTERM)...');
  process.exit(0);
});
process.on('unhandledRejection', (reason) => {
  logger.error(`unhandledRejection: ${reason}`);
});
process.on('uncaughtException', (error) => {
  logger.error(`uncaughtException: ${error.message}`);
  if (error.stack) logger.error(error.stack);
});
