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

// ========== HELPERS DE ADMIN ==========

async function isBotAdmin(groupJid) {
  try {
    const meta = await sock.groupMetadata(groupJid);
    const botNumber = (sock.user?.id || '').split(':')[0].split('@')[0];
    const botParticipant = meta.participants.find(p => {
      const pid = (p.id || '').split(':')[0].split('@')[0];
      return pid === botNumber;
    });
    return botParticipant &&
      (botParticipant.admin === 'admin' || botParticipant.admin === 'superadmin');
  } catch (e) {
    logger.warn(`Não foi possível verificar admin: ${e.message}`);
    return false;
  }
}

async function tryDemote(groupJid, jid) {
  try {
    await sock.groupParticipantsUpdate(groupJid, [jid], 'demote');
    logger.info(`⬇️ Rebaixado: ${jid}`);
    return true;
  } catch (e) {
    logger.warn(`Falha ao rebaixar ${jid}: ${e.message}`);
    return false;
  }
}

async function tryPromote(groupJid, jids) {
  if (!jids || jids.length === 0) return false;
  try {
    await sock.groupParticipantsUpdate(groupJid, jids, 'promote');
    logger.info(`⬆️ Promovidos: ${jids.join(', ')}`);
    return true;
  } catch (e) {
    logger.warn(`Falha ao promover ${jids.join(', ')}: ${e.message}`);
    return false;
  }
}

async function tryAdd(groupJid, jid) {
  try {
    await sock.groupParticipantsUpdate(groupJid, [jid], 'add');
    logger.info(`➕ Adicionado de volta: ${jid}`);
    return true;
  } catch (e) {
    logger.warn(`Falha ao readicionar ${jid}: ${e.message}`);
    return false;
  }
}

// ========== HANDLERS DO TELEGRAM ==========

async function onPairRequest(chatId, numberArg) {
  // Aceita qualquer número informado em /pair <número>
  const raw = numberArg || config.PAIRING_NUMBER || '';
  const number = raw.replace(/\D/g, '');

  if (!number) {
    return telegram.send(
      chatId,
      '❌ Informe o número que deseja parear.\n\nExemplo:\n`/pair 5544999564227`'
    );
  }

  if (!/^\d{10,15}$/.test(number)) {
    return telegram.send(
      chatId,
      '❌ Número inválido. Use apenas dígitos com DDI + DDD.\nExemplo: `/pair 5544999564227`'
    );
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
        telegram.sendOwner('⏳ Código expirou. Use /pair <número> para gerar outro.');
      }
    }, 5 * 60 * 1000);
  } catch (error) {
    pairingInProgress = false;
    const msg = error.message || String(error);
    logger.error(`Erro no pareamento para ${number}: ${msg}`);

    if (msg.includes('rate-overlimit') || msg.includes('429')) {
      await telegram.send(
        chatId,
        `⚠️ O WhatsApp retornou *rate-overlimit* para o número ${number}.\n\n` +
          `Isso é um bloqueio temporário do próprio WhatsApp para esse número.\n` +
          `Você pode tentar novamente mais tarde ou usar:\n` +
          `\`/pair <outro_número>\``
      );
    } else if (msg.includes('not-authorized') || msg.includes('bad-request')) {
      await telegram.send(
        chatId,
        `❌ Número rejeitado pelo WhatsApp: \`${msg}\`\n\nVerifique o número e tente novamente.`
      );
    } else {
      await telegram.send(chatId, `❌ Erro: \`${msg}\``);
    }
  }
}

async function onStatusRequest() {
  const lines = ['📊 *STATUS DO BOT ANTI-ROUBO*', ''];
  if (!sock) lines.push('🔌 WhatsApp: ❌ Não inicializado');
  else if (sock.authState.creds.registered) {
    lines.push('🔌 WhatsApp: ✅ Pareado');
    if (sock.user?.id) lines.push(`👤 Conta conectada: ${sock.user.id}`);
  } else lines.push('🔌 WhatsApp: ⚠️ Aguardando pareamento');

  lines.push(`📞 Número padrão (.env): ${config.PAIRING_NUMBER || 'não definido'}`);
  lines.push(`👑 Número autorizado: ${config.OWNER_NUMBER || 'automático (conta pareada)'}`);
  lines.push(`👥 Grupos protegidos: ${store.getGuardedGroups().length}`);
  lines.push(`📋 Incidentes: ${store.getIncidentCount()}`);
  lines.push(`🚨 Emergência: ${protection.isEmergencyMode() ? `ATIVO (${protection.getEmergencyReason()})` : 'Inativo'}`);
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

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr && !sock.authState.creds.registered) {
        logger.info('📱 QR recebido. Aguardando /pair <número> via Telegram.');
        await telegram.sendOwner(
          '📱 *WhatsApp aguardando pareamento*\n\n' +
            'Envie `/pair 5544999564227` (ou qualquer outro número com DDI+DDD) para gerar o código de 8 dígitos.'
        );
      }

      if (connection === 'open') {
        logger.info('✅ Conectado ao WhatsApp');
        logger.info(`👤 sock.user.id: ${sock.user?.id || 'n/d'}`);
        logger.info(`🆔 sock.user.lid: ${sock.user?.lid || 'n/d'}`);
        reconnectAttempts = 0;
        pairingInProgress = false;
        if (pairingTimeout) { clearTimeout(pairingTimeout); pairingTimeout = null; }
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
          await telegram.sendOwner('🚫 *Sessão encerrada (loggedOut)*\n\nApague os arquivos de autenticação e use `/pair <número>`.');
          return;
        }
        if (isRestartRequired) {
          logger.info('♻️ restartRequired. Reconectando imediatamente...');
          await startSock();
          return;
        }
        if (reconnectAttempts < MAX_RECONNECT_ATTEMPTS) {
          reconnectAttempts++;
          const waitMs = Math.min(5000 * reconnectAttempts, 30000);
          logger.warn(`⏳ Reconectando em ${waitMs / 1000}s (${reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS})...`);
          await delay(waitMs);
          await startSock();
        } else {
          logger.error('❌ Máximo de tentativas de reconexão atingido.');
          await telegram.sendOwner('❌ Máximo de tentativas de reconexão atingido.');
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

          const isOwnerMsg = fromMe || (await isOwnerAsync(participant, participantAlt, sock));

          const commandResponse = await handleCommand(text, participant, participantAlt, groupJid, {
            fromMe, sock,
          });
          if (commandResponse) {
            await sock.sendMessage(groupJid, { text: commandResponse }, { quoted: msg });
            continue;
          }

          if (isOwnerMsg) continue;
          if (!store.isGroupGuarded(groupJid)) continue;

          const linkResult = protection.analyzeMessageForLink(text);
          if (linkResult) {
            try {
              await sock.sendMessage(groupJid, {
                delete: { remoteJid: groupJid, fromMe: false, id: msg.key.id, participant: msg.key.participant },
              });
            } catch (e) { logger.warn(`Não foi possível apagar: ${e.message}`); }
            await sock.sendMessage(groupJid, { text: `⚠️ Link suspeito detectado (${linkResult.reason}). Mensagem removida.` });
            continue;
          }

          const spamDetected = protection.trackSpam(groupJid, senderNumber, text);
          if (spamDetected) {
            try {
              await sock.sendMessage(groupJid, {
                delete: { remoteJid: groupJid, fromMe: false, id: msg.key.id, participant: msg.key.participant },
              });
            } catch (e) { logger.warn(`Não foi possível apagar: ${e.message}`); }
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
        if (!store.isGroupGuarded(groupJid)) return;

        try {
          const metadata = await sock.groupMetadata(groupJid);
          store.saveSnapshot(groupJid, metadata.participants);
        } catch (e) { logger.warn(`Snapshot falhou: ${e.message}`); }

        const authorJid = author || null;
        const affected = (participants || []).map(p => (typeof p === 'string' ? p : p.id));

        const authorIsOwner = authorJid ? await isOwnerAsync(authorJid, null, sock) : false;

        let ownerAffected = false;
        for (const p of affected) {
          if (await isOwnerAsync(p, null, sock)) { ownerAffected = true; break; }
        }

        const botIsAdmin = await isBotAdmin(groupJid);

        if (action === 'remove') {
          const emergency = protection.trackRemoval(groupJid, affected.length);
          store.addIncident('PARTICIPANT_REMOVE', {
            groupJid, author: authorJid, participants: affected, emergencyActivated: emergency,
          });

          if (config.OWNER_PROTECTION && ownerAffected && authorJid && !authorIsOwner) {
            protection.setEmergency('owner_removed');
            store.addIncident('OWNER_PROTECTED', { groupJid, action: 'remove', author: authorJid });

            if (botIsAdmin) {
              const ownerJid = sock.user?.id;
              if (ownerJid) await tryAdd(groupJid, ownerJid);
              if (authorJid) await tryDemote(groupJid, authorJid);
            }
            await sock.sendMessage(groupJid, {
              text: '🚨 *TENTATIVA DE GOLPE*: o dono foi removido por um administrador não autorizado. Ação revertida (se o bot tiver permissão).',
            });
            await telegram.sendOwner(`🚨 Dono removido no grupo ${groupJid} por ${authorJid}.`);
          } else if (emergency) {
            await sock.sendMessage(groupJid, {
              text: '🚨 *MODO DE EMERGÊNCIA ATIVADO*: Remoções em massa detectadas. Verifique o grupo imediatamente.',
            });
            await telegram.sendOwner(`🚨 Remoções em massa no grupo ${groupJid}.`);
          }
        }

        if (action === 'promote') {
          protection.handleAdminAction(action, groupJid, authorJid, affected);
          if (authorJid && !authorIsOwner) {
            await sock.sendMessage(groupJid, {
              text: `⚠️ *Alerta*: promoção de administrador executada por ${authorJid}. O proprietário autorizado é ${config.OWNER_NUMBER}@s.whatsapp.net.`,
            });
          }
        }

        if (action === 'demote') {
          protection.handleAdminAction(action, groupJid, authorJid, affected);

          if (config.OWNER_PROTECTION && ownerAffected && authorJid && !authorIsOwner) {
            protection.setEmergency('owner_demoted');
            store.addIncident('OWNER_PROTECTED', { groupJid, action: 'demote', author: authorJid });

            if (botIsAdmin) {
              const ownerJid = sock.user?.id;
              if (ownerJid) await tryPromote(groupJid, [ownerJid]);
              if (authorJid) await tryDemote(groupJid, authorJid);
            }
            await sock.sendMessage(groupJid, {
              text: '🚨 *TENTATIVA DE GOLPE*: o dono foi rebaixado por um administrador não autorizado. Ação revertida (se o bot tiver permissão).',
            });
            await telegram.sendOwner(`🚨 Dono rebaixado no grupo ${groupJid} por ${authorJid}.`);
            return;
          }

          if (authorJid && !authorIsOwner) {
            const result = protection.trackAdminDemotion(groupJid, authorJid, affected);

            if (result.triggered) {
              protection.setEmergency('admin_abuse');
              logger.warn(`🚨 Abuso administrativo detectado: ${result.author} rebaixou ${result.count} em ${config.ADMIN_ABUSE_WINDOW_MS / 1000}s`);

              if (botIsAdmin) {
                await tryDemote(groupJid, result.author);
                await tryPromote(groupJid, result.targets);
              }

              await sock.sendMessage(groupJid, {
                text:
                  `🚨 *MODO DE EMERGÊNCIA ATIVADO* — tentativa de roubo de administração!\n\n` +
                  `👤 Infrator: ${result.author}\n` +
                  `⬇️ Rebaixou: ${result.count} membro(s) em ${config.ADMIN_ABUSE_WINDOW_MS / 1000}s\n` +
                  (botIsAdmin
                    ? `✅ Ação revertida: infrator rebaixado e membros re-promovidos.`
                    : `⚠️ Bot não é admin — não foi possível reverter. Promova o bot a admin.`),
              });

              await telegram.sendOwner(
                `🚨 *Abuso administrativo* no grupo ${groupJid}\n` +
                `Infrator: ${result.author}\nRebaixou ${result.count} membro(s).` +
                (botIsAdmin ? ' Revertido.' : ' Não revertido (bot não é admin).')
              );

              protection.clearAdminTracker(groupJid);
            } else {
              await sock.sendMessage(groupJid, {
                text: `⚠️ *Alerta*: rebaixamento de administrador executada por ${authorJid}. O proprietário autorizado é ${config.OWNER_NUMBER}@s.whatsapp.net.`,
              });
            }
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
logger.info(`📞 Número padrão: ${config.PAIRING_NUMBER || 'não definido (use /pair <número>)'}`);
logger.info(`👑 Número autorizado: ${config.OWNER_NUMBER || 'automático (conta pareada)'}`);
logger.info(`👥 Grupos vinculados: ${store.getGuardedGroups().length}`);

const telegramReady = telegram.setup(config.TELEGRAM_BOT_TOKEN, config.TELEGRAM_OWNER_ID, {
  onPair: onPairRequest,
  onStatus: onStatusRequest,
});

if (!telegramReady) logger.warn('⚠️ Telegram não configurado.');

telegram.sendOwner(
  '🚀 *Bot ANTI-ROUBO iniciado*\n\n' +
    '🔌 Conectando ao WhatsApp...\n' +
    'Use `/pair <número>` para parear qualquer número.'
);

startSock();

process.on('SIGINT', () => { logger.info('🛑 SIGINT'); process.exit(0); });
process.on('SIGTERM', () => { logger.info('🛑 SIGTERM'); process.exit(0); });
process.on('unhandledRejection', (reason) => { logger.error(`unhandledRejection: ${reason}`); });
process.on('uncaughtException', (error) => { logger.error(`uncaughtException: ${error.message}`); if (error.stack) logger.error(error.stack); });
