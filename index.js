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
const { resolveSenderNumber, isOwnerAsync } = require('./utils');
const telegram = require('./telegram');

const logger = pino({ level: 'info' });

let sock = null;
let reconnectAttempts = 0;
const MAX_RECONNECT_ATTEMPTS = 5;

let pairingInProgress = false;
let pairingTimeout = null;

// ========== HANDLERS DO TELEGRAM ==========

async function onPairRequest(chatId, numberArg) {
  const number = (numberArg || config.PAIRING_NUMBER || '').replace(/\D/g, '');

  if (!number || !/^\d{10,15}$/.test(number)) {
    return telegram.send(chatId, '❌ Número inválido. Exemplo: /pair 5544999564227');
  }

  if (!sock) {
    return telegram.send(chatId, '❌ Bot ainda inicializando. Aguarde alguns segundos e tente novamente.');
  }

  if (sock.authState.creds.registered) {
    return telegram.send(chatId, '✅ O bot já está pareado e conectado ao WhatsApp.');
  }

  if (pairingInProgress) {
    return telegram.send(chatId, '⏳ Já existe um pareamento em andamento. Aguarde o código.');
  }

  pairingInProgress = true;

  await telegram.send(chatId, `📲 Solicitando código de pareamento para ${number}...`);

  try {
    const code = await sock.requestPairingCode(number);

    if (!code) {
      pairingInProgress = false;
      return telegram.send(chatId, '❌ O WhatsApp retornou um código vazio. Tente novamente.');
    }

    await telegram.send(
      chatId,
      `🔑 *Código de pareamento:*\n\`${code}\`\n\n` +
        `📱 *Como usar:*\n` +
        `1. Abra o WhatsApp no número ${number}\n` +
        `2. Configurações → Dispositivos vinculados\n` +
        `3. Vincular com número de telefone\n` +
        `4. Digite o código acima\n\n` +
        `⏳ O código expira em ~5 minutos.`
    );

    if (pairingTimeout) clearTimeout(pairingTimeout);
    pairingTimeout = setTimeout(() => {
      if (pairingInProgress) {
        pairingInProgress = false;
        telegram.sendOwner('⏳ O tempo para usar o código expirou. Use /pair para gerar um novo.');
      }
    }, 5 * 60 * 1000);
  } catch (error) {
    pairingInProgress = false;
    const msg = error.message || String(error);
    logger.error(`Erro no pareamento: ${msg}`);

    if (msg.includes('rate-overlimit') || msg.includes('429')) {
      const waitMin = 15 + Math.floor(Math.random() * 25);
      await telegram.send(
        chatId,
        `⏳ *Rate limit atingido pelo WhatsApp*\n\n` +
          `Muitas tentativas em pouco tempo. Aguarde cerca de *${waitMin} minutos* antes de tentar novamente.\n\n` +
          `⚠️ Não reinicie o bot neste período — isso prolonga o bloqueio.`
      );
    } else if (msg.includes('not-authorized') || msg.includes('bad-request')) {
      await telegram.send(
        chatId,
        `❌ Número rejeitado pelo WhatsApp: \`${msg}\`\n\nVerifique se o número está correto e tente novamente.`
      );
    } else {
      await telegram.send(chatId, `❌ Erro: \`${msg}\``);
    }
  }
}

async function onStatusRequest() {
  const lines = ['📊 *STATUS DO BOT ANTI-ROUBO*', ''];

  if (!sock) {
    lines.push('🔌 WhatsApp: ❌ Não inicializado');
  } else if (sock.authState.creds.registered) {
    lines.push('🔌 WhatsApp: ✅ Pareado');
    if (sock.user?.id) lines.push(`👤 Conta: ${sock.user.id}`);
  } else {
    lines.push('🔌 WhatsApp: ⚠️ Aguardando pareamento');
  }

  lines.push(`📞 Número configurado: ${config.PAIRING_NUMBER}`);
  lines.push(`👑 Número autorizado: ${config.OWNER_NUMBER}`);
  lines.push(`📋 Incidentes registrados: ${store.getIncidentCount()}`);

  return lines.join('\n');
}

// ========== WHATSAPP ==========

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
      markOnlineOnConnect: false,
    });

    sock.ev.on('creds.update', saveCreds);

    // ========== CONEXÃO ==========
    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr && !sock.authState.creds.registered) {
        logger.info('📱 QR recebido. Aguardando /pair via Telegram.');
        await telegram.sendOwner(
          '📱 *WhatsApp aguardando pareamento*\n\n' +
            'Envie /pair para gerar o código de 8 dígitos.\n\n' +
            `📞 Número configurado: ${config.PAIRING_NUMBER}`
        );
      }

      if (connection === 'open') {
        logger.info('✅ Conectado ao WhatsApp');
        logger.info(`👤 sock.user.id: ${sock.user?.id || 'n/d'}`);
        logger.info(`🆔 sock.user.lid: ${sock.user?.lid || 'n/d'}`);
        reconnectAttempts = 0;
        pairingInProgress = false;
        if (pairingTimeout) {
          clearTimeout(pairingTimeout);
          pairingTimeout = null;
        }
        await telegram.sendOwner('✅ *WhatsApp conectado com sucesso!*');
      }

      if (connection === 'close') {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const reasonMsg = lastDisconnect?.error?.message || 'sem detalhes';
        logger.warn(`🔌 Conexão fechada. Código: ${statusCode}. Motivo: ${reasonMsg}`);

        const isLoggedOut = statusCode === DisconnectReason.loggedOut;
        const isRestartRequired = statusCode === DisconnectReason.restartRequired;

        if (isLoggedOut) {
          logger.error('🚫 Sessão encerrada (loggedOut).');
          await telegram.sendOwner(
            '🚫 *Sessão encerrada (loggedOut)*\n\n' +
              'Apague os arquivos de autenticação no servidor e use /pair para parear novamente.'
          );
          return;
        }

        if (isRestartRequired) {
          logger.info('♻️ restartRequired recebido. Reconectando imediatamente...');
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
          logger.error('❌ Número máximo de tentativas de reconexão atingido.');
          await telegram.sendOwner('❌ Máximo de tentativas de reconexão atingido. O bot parou.');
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

          const fromMe = Boolean(msg.key.fromMe);

          const text =
            msg.message.conversation ||
            msg.message.extendedTextMessage?.text ||
            msg.message.imageMessage?.caption ||
            msg.message.videoMessage?.caption ||
            '';

          if (!text) continue;

          const participant = msg.key.participant || (fromMe ? sock.user?.id : undefined);
          const participantAlt = msg.key.participantAlt || (fromMe ? sock.user?.lid : undefined);
          const senderNumber = resolveSenderNumber(participant, participantAlt);

          // Verifica se é o proprietário (inclui fromMe e resolução de LID)
          const isOwnerMsg = fromMe || (await isOwnerAsync(participant, participantAlt, sock));

          // ===== COMANDOS =====
          const commandResponse = await handleCommand(text, participant, participantAlt, groupJid, {
            fromMe,
            sock,
          });
          if (commandResponse) {
            await sock.sendMessage(groupJid, { text: commandResponse }, { quoted: msg });
            continue;
          }

          // Não aplica proteção contra mensagens do proprietário/bot
          if (isOwnerMsg) continue;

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
        const affected = (participants || []).map((p) => (typeof p === 'string' ? p : p.id));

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

          // Reconhece o proprietário mesmo quando o autor vem como LID
          const ownerAction = authorJid ? await isOwnerAsync(authorJid, null, sock) : false;

          if (authorJid && !ownerAction) {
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

  } catch (error) {
    logger.error(`❌ Erro fatal ao iniciar socket: ${error.message || error}`);
    if (error && error.stack) logger.error(error.stack);
    await telegram.sendOwner(`❌ Erro fatal ao iniciar: ${error.message}`);
    process.exit(1);
  }
}

// ========== INICIALIZAÇÃO ==========

logger.info('🚀 Iniciando bot ANTI-ROUBO...');
logger.info(`📞 Número de pareamento: ${config.PAIRING_NUMBER}`);
logger.info(`👑 Número autorizado: ${config.OWNER_NUMBER}`);

const telegramReady = telegram.setup(config.TELEGRAM_BOT_TOKEN, config.TELEGRAM_OWNER_ID, {
  onPair: onPairRequest,
  onStatus: onStatusRequest,
});

if (!telegramReady) {
  logger.warn('⚠️ Telegram não configurado. Você não conseguirá parear via Telegram.');
}

telegram.sendOwner(
  '🚀 *Bot ANTI-ROUBO iniciado*\n\n' +
    `📞 Número: ${config.PAIRING_NUMBER}\n` +
    '🔌 Conectando ao WhatsApp...'
);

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
