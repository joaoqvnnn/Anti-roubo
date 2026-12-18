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
const { resolveSenderNumber, isOwner } = require('./utils');

const logger = pino({ level: 'info' });

let sock = null;
let reconnectAttempts = 0;
const MAX_RECONNECT_ATTEMPTS = 5;
let pairingCodeRequested = false; // evita solicitações duplicadas do código

/**
 * Solicita o código de pareamento uma única vez.
 * Só é chamado quando o socket está pronto (evento qr ou connection=connecting)
 * e a sessão ainda não está registrada.
 */
async function requestPairingOnce() {
  if (pairingCodeRequested) return;
  if (sock.authState.creds.registered) return; // já pareado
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
    // Não reseta a flag imediatamente: aguarda uma reconexão natural
    // para evitar loop de requisições que pode acionar rate limit.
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
      browser: ['Chrome', 'Chrome', '1.0.0'], // rótulo canônico (evita 400 bad-request)
      syncFullHistory: false,
      shouldSyncHistoryMessage: () => false,
      markOnlineOnConnect: false,
    });

    // Persistência de credenciais
    sock.ev.on('creds.update', saveCreds);

    // ========== CONEXÃO ==========
    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;

      // Dispara pareamento quando o socket sinaliza disponibilidade
      if (qr && !sock.authState.creds.registered) {
        await requestPairingOnce();
      }
      if (connection === 'connecting' && !sock.authState.creds.registered) {
        // Fallback: alguns servidores não emitem 'qr' antes do registering
        await requestPairingOnce();
      }

      if (connection === 'open') {
        logger.info('✅ Conectado ao WhatsApp');
        reconnectAttempts = 0;
        pairingCodeRequested = false; // permite novo pareamento em caso de logout futuro
      }

      if (connection === 'close') {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const reasonMsg = lastDisconnect?.error?.message || 'sem detalhes';

        logger.warn(`🔌 Conexão fechada. Código: ${statusCode}. Motivo: ${reasonMsg}`);

        const isLoggedOut = statusCode === DisconnectReason.loggedOut;
        const isRestartRequired = statusCode === DisconnectReason.restartRequired;

        if (isLoggedOut) {
          logger.error('🚫 Sessão encerrada (loggedOut). Remova a pasta de autenticação do disco e pareie novamente.');
          return; // não reconecta em logout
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

        // Snapshot após qualquer mudança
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

          if (authorJid && !isOwner(authorJid, null)) {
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

    // ========== ERROS ==========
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

// Encerramento gracioso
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
