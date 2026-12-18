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
const { normalizeJid, resolveSenderNumber, isOwner } = require('./utils');

const logger = pino({ level: 'info' });

let sock = null;
let reconnectAttempts = 0;
const MAX_RECONNECT_ATTEMPTS = 5;

async function startSock() {
  try {
    const { auth, saveCreds } = await createAuthState();
    const { version } = await fetchLatestBaileysVersion();

    sock = makeWASocket({
      version,
      auth,
      logger,
      printQRInTerminal: false, // QR não é método principal
      browser: ['Anti-Roubo Bot', 'Chrome', '1.0.0'],
      syncFullHistory: false,
    });

    // Persistência de credenciais
    sock.ev.on('creds.update', saveCreds);

    // Evento de conexão
    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr && !sock.authState.creds.registered) {
        // Solicita código de pareamento (uma única vez)
        try {
          const code = await sock.requestPairingCode(config.PAIRING_NUMBER);
          logger.info(`🔑 Código de pareamento: ${code}`);
          logger.info('📱 No WhatsApp: Configurações → Dispositivos vinculados → Vincular com número de telefone');
        } catch (error) {
          logger.error('❌ Falha ao solicitar código de pareamento:', error.message);
          // Não solicita novamente imediatamente; aguarda reconexão
        }
      }

      if (connection === 'open') {
        logger.info('✅ Conectado ao WhatsApp');
        reconnectAttempts = 0;
      }

      if (connection === 'close') {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

        if (shouldReconnect && reconnectAttempts < MAX_RECONNECT_ATTEMPTS) {
          reconnectAttempts++;
          const waitMs = Math.min(5000 * reconnectAttempts, 30000);
          logger.warn(`🔌 Conexão fechada. Reconectando em ${waitMs / 1000}s (tentativa ${reconnectAttempts})...`);
          await delay(waitMs);
          await startSock();
        } else if (!shouldReconnect) {
          logger.error('🚫 Sessão encerrada (loggedOut). Remova a pasta de autenticação e pareie novamente.');
        } else {
          logger.error('❌ Número máximo de tentativas de reconexão atingido.');
        }
      }
    });

    // ========== EVENTOS DE MENSAGEM ==========
    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify') return;

      for (const msg of messages) {
        if (!msg.message) continue;

        const groupJid = msg.key.remoteJid;
        if (!groupJid || !groupJid.endsWith('@g.us')) continue; // apenas grupos

        // Extrai texto (pode vir de vários tipos de mensagem)
        const text =
          msg.message.conversation ||
          msg.message.extendedTextMessage?.text ||
          msg.message.imageMessage?.caption ||
          msg.message.videoMessage?.caption ||
          '';

        // Identificação do remetente (inclui LID)
        const participant = msg.key.participant;
        const participantAlt = msg.key.participantAlt;

        const senderNumber = resolveSenderNumber(participant, participantAlt);

        // ========== COMANDOS ==========
        const commandResponse = handleCommand(text, participant, participantAlt, groupJid);
        if (commandResponse) {
          await sock.sendMessage(groupJid, { text: commandResponse });
          continue;
        }

        // ========== PROTEÇÃO (apenas se não for comando) ==========
        // Anti-link
        const linkResult = protection.analyzeMessageForLink(text);
        if (linkResult) {
          // Tenta apagar a mensagem (requer ser admin)
          try {
            await sock.sendMessage(groupJid, {
              delete: { remoteJid: groupJid, fromMe: false, id: msg.key.id, participant: msg.key.participant },
            });
          } catch (e) {
            logger.warn('Não foi possível apagar mensagem suspeita:', e.message);
          }
          await sock.sendMessage(groupJid, {
            text: `⚠️ Link suspeito detectado (${linkResult.reason}). Mensagem removida.`,
          });
          continue;
        }

        // Anti-spam
        const spamDetected = protection.trackSpam(groupJid, senderNumber, text);
        if (spamDetected) {
          try {
            await sock.sendMessage(groupJid, {
              delete: { remoteJid: groupJid, fromMe: false, id: msg.key.id, participant: msg.key.participant },
            });
          } catch (e) {
            logger.warn('Não foi possível apagar mensagem de spam:', e.message);
          }
          await sock.sendMessage(groupJid, {
            text: `🚫 Spam detectado. Mensagem removida.`,
          });
        }
      }
    });

    // ========== EVENTOS DE PARTICIPANTES ==========
    sock.ev.on('group-participants.update', async (update) => {
      const { id: groupJid, action, author, participants } = update;

      // Registra snapshot após qualquer mudança
      try {
        const metadata = await sock.groupMetadata(groupJid);
        store.saveSnapshot(groupJid, metadata.participants);
      } catch (e) {
        logger.warn('Não foi possível salvar snapshot:', e.message);
      }

      // Autor (pode ser null)
      const authorJid = author || null;

      if (action === 'remove') {
        // Anti-nuke
        const emergency = protection.trackRemoval(groupJid, participants.length);
        store.addIncident('PARTICIPANT_REMOVE', {
          groupJid,
          author: authorJid,
          participants: participants.map(p => p.id),
          emergencyActivated: emergency,
        });

        if (emergency) {
          await sock.sendMessage(groupJid, {
            text: '🚨 *MODO DE EMERGÊNCIA ATIVADO*: Remoções em massa detectadas. Verifique o grupo imediatamente.',
          });
        }
      }

      if (action === 'promote' || action === 'demote') {
        protection.handleAdminAction(action, groupJid, authorJid, participants.map(p => p.id));

        // Alerta se a ação não foi executada pelo proprietário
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
          participants: participants.map(p => p.id),
        });
      }
    });

    // ========== EVENTO DE ERRO ==========
    sock.ev.on('connection.update', ({ lastDisconnect }) => {
      if (lastDisconnect?.error) {
        logger.error('Erro de conexão:', lastDisconnect.error.message);
      }
    });

  } catch (error) {
    logger.error('❌ Erro fatal ao iniciar socket:', error);
    process.exit(1);
  }
}

// Inicia o bot
logger.info('🚀 Iniciando bot ANTI-ROUBO...');
logger.info(`📞 Número de pareamento: ${config.PAIRING_NUMBER}`);
logger.info(`👑 Número autorizado: ${config.OWNER_NUMBER}`);
startSock();

// Tratamento de sinais para encerramento gracioso
process.on('SIGINT', () => {
  logger.info('🛑 Encerrando bot...');
  process.exit(0);
});
process.on('SIGTERM', () => {
  logger.info('🛑 Encerrando bot...');
  process.exit(0);
});
