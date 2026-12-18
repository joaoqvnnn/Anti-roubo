const makeWASocket = require('@whiskeysockets/baileys').default;
const { DisconnectReason, delay, fetchLatestBaileysVersion } = require('@whiskeysockets/baileys');
const pino = require('pino');

const config = require('./config');
const { createAuthState } = require('./auth');
const { handleCommand } = require('./commands');
const protection = require('./protection');
const store = require('./store');
const { resolveSenderNumber, isOwnerAsync, isBotSync } = require('./utils');
const telegram = require('./telegram');

const logger = pino({ level: 'info' });

let sock = null;
let reconnectAttempts = 0;
const MAX_RECONNECT_ATTEMPTS = 5;

let pairingInProgress = false;
let pairingTimeout = null;
let permissionCheckTimer = null;

// ========== HELPERS DE GRUPO / ADMIN ==========

function extractParticipantInfo(p) {
  if (typeof p === 'string') return { id: p, admin: null, phoneNumber: null, lid: null };
  return {
    id: p.id || p.jid || '',
    admin: p.admin || null,
    phoneNumber: p.phoneNumber || null,
    lid: p.lid || null
  };
}

function findBotParticipant(meta) {
  const botPn = (sock.user?.id || '').split(':')[0].split('@')[0];
  const botLid = (sock.user?.lid || '').split(':')[0].split('@')[0];
  return (meta.participants || []).map(extractParticipantInfo).find(p => {
    const id = (p.id || '').split(':')[0].split('@')[0];
    const lid = (p.lid || '').split(':')[0].split('@')[0];
    const phone = (p.phoneNumber || '').split(':')[0].split('@')[0];
    return id === botPn || id === botLid || lid === botPn || lid === botLid || phone === botPn;
  });
}

async function getGroupMeta(groupJid) {
  try { return await sock.groupMetadata(groupJid); }
  catch (e) { return null; }
}

async function verifyBotPermissions(groupJid, notify = true) {
  if (!sock || !sock.user) return;
  const meta = await getGroupMeta(groupJid);
  if (!meta) return;

  const botP = findBotParticipant(meta);
  const isAdmin = Boolean(botP && (botP.admin === 'admin' || botP.admin === 'superadmin'));
  const st = store.getGroupState(groupJid);
  const wasAdmin = st?.botIsAdmin;

  store.updateGroupState(groupJid, { botIsAdmin: isAdmin });

  if (wasAdmin === true && isAdmin === false && notify) {
    store.addIncident('BOT_PERMISSION_LOST', { groupJid });
    await sock.sendMessage(groupJid, {
      text: '⚠️ *ALERTA*: o bot perdeu o cargo de administrador. As ações de contenção (apagar mensagens, rebaixar infratores) estão temporariamente desativadas.'
    });
    await telegram.sendOwner(`⚠️ O bot perdeu admin no grupo ${groupJid}.`);
  } else if (wasAdmin === false && isAdmin === true && notify) {
    await telegram.sendOwner(`✅ O bot voltou a ser admin no grupo ${groupJid}.`);
  }
  return isAdmin;
}

async function tryDemote(groupJid, jid) {
  if (!jid) return false;
  try {
    await sock.groupParticipantsUpdate(groupJid, [jid], 'demote');
    logger.info(`⬇️ Rebaixado: ${jid}`);
    return true;
  } catch (e) { logger.warn(`Falha ao rebaixar ${jid}: ${e.message}`); return false; }
}

async function tryPromote(groupJid, jids) {
  const list = (jids || []).filter(Boolean);
  if (!list.length) return false;
  try {
    await sock.groupParticipantsUpdate(groupJid, list, 'promote');
    logger.info(`⬆️ Promovidos: ${list.join(', ')}`);
    return true;
  } catch (e) { logger.warn(`Falha ao promover: ${e.message}`); return false; }
}

async function tryAdd(groupJid, jid) {
  if (!jid) return false;
  try {
    await sock.groupParticipantsUpdate(groupJid, [jid], 'add');
    logger.info(`➕ Readicionado: ${jid}`);
    return true;
  } catch (e) { logger.warn(`Falha ao readicionar ${jid}: ${e.message}`); return false; }
}

async function tryRemove(groupJid, jid) {
  if (!jid) return false;
  try {
    await sock.groupParticipantsUpdate(groupJid, [jid], 'remove');
    logger.info(`➖ Removido: ${jid}`);
    return true;
  } catch (e) { logger.warn(`Falha ao remover ${jid}: ${e.message}`); return false; }
}

async function deleteMessage(groupJid, msg) {
  try {
    await sock.sendMessage(groupJid, {
      delete: {
        remoteJid: groupJid,
        fromMe: false,
        id: msg.key.id,
        participant: msg.key.participant
      }
    });
    return true;
  } catch (e) {
    logger.warn(`Não foi possível apagar mensagem: ${e.message}`);
    return false;
  }
}

// ========== TELEGRAM ==========

async function onPairRequest(chatId, numberArg) {
  const raw = numberArg || config.PAIRING_NUMBER || '';
  const number = raw.replace(/\D/g, '');
  if (!number) return telegram.send(chatId, '❌ Informe o número: `/pair 5544999564227`');
  if (!/^\d{10,15}$/.test(number)) return telegram.send(chatId, '❌ Número inválido. Use DDI+DDD.');
  if (!sock) return telegram.send(chatId, '❌ Bot inicializando. Aguarde.');
  if (sock.authState.creds.registered) return telegram.send(chatId, '✅ Bot já pareado.');
  if (pairingInProgress) return telegram.send(chatId, '⏳ Pareamento em andamento.');

  pairingInProgress = true;
  await telegram.send(chatId, `📲 Solicitando código para ${number}...`);
  try {
    const code = await sock.requestPairingCode(number);
    if (!code) { pairingInProgress = false; return telegram.send(chatId, '❌ Código vazio.'); }

    await telegram.send(chatId,
      `🔑 *Código:*\n\`${code}\`\n\n` +
      `1. WhatsApp do número ${number}\n` +
      `2. Configurações → Dispositivos vinculados\n` +
      `3. Vincular com número de telefone\n` +
      `4. Digite o código\n\n⏳ Expira em ~5 minutos.`
    );

    if (pairingTimeout) clearTimeout(pairingTimeout);
    pairingTimeout = setTimeout(() => {
      if (pairingInProgress) {
        pairingInProgress = false;
        telegram.sendOwner('⏳ Código expirou. Use /pair <número>.');
      }
    }, 5 * 60 * 1000);
  } catch (error) {
    pairingInProgress = false;
    const msg = error.message || String(error);
    logger.error(`Erro no pareamento: ${msg}`);
    if (msg.includes('rate-overlimit') || msg.includes('429')) {
      await telegram.send(chatId,
        `⚠️ O WhatsApp retornou *rate-overlimit* para ${number}.\n\nÉ um bloqueio temporário do próprio WhatsApp. Tente outro número com \`/pair <número>\` ou aguarde.`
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
    if (sock.user?.id) lines.push(`👤 Conta: ${sock.user.id}`);
  } else lines.push('🔌 WhatsApp: ⚠️ Aguardando pareamento');
  lines.push(`👥 Grupos protegidos: ${store.getGuardedGroups().length}`);
  lines.push(`📋 Incidentes: ${store.getIncidentCount()}`);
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
      markOnlineOnConnect: false
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async update => {
      const { connection, lastDisconnect, qr } = update;

      if (qr && !sock.authState.creds.registered) {
        logger.info('📱 QR recebido. Aguardando /pair <número> via Telegram.');
        await telegram.sendOwner(
          '📱 *WhatsApp aguardando pareamento*\n\nEnvie `/pair <número com DDI+DDD>` para gerar o código de 8 dígitos.'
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

        // Verifica permissões nos grupos já vinculados ao conectar
        for (const g of store.getGuardedGroups()) await verifyBotPermissions(g, false);

        // Inicia verificação periódica de permissões
        if (permissionCheckTimer) clearInterval(permissionCheckTimer);
        permissionCheckTimer = setInterval(async () => {
          if (!sock || !sock.user) return;
          for (const g of store.getGuardedGroups()) await verifyBotPermissions(g, true);
        }, config.BOT_PERMISSION_CHECK_MS);
      }

      if (connection === 'close') {
        if (permissionCheckTimer) { clearInterval(permissionCheckTimer); permissionCheckTimer = null; }
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const reasonMsg = lastDisconnect?.error?.message || 'sem detalhes';
        logger.warn(`🔌 Conexão fechada. Código: ${statusCode}. Motivo: ${reasonMsg}`);

        if (statusCode === DisconnectReason.loggedOut) {
          logger.error('🚫 Sessão encerrada (loggedOut).');
          await telegram.sendOwner('🚫 *Sessão encerrada (loggedOut)*. Apague os arquivos de autenticação e use `/pair <número>`.');
          return;
        }
        if (statusCode === DisconnectReason.restartRequired) {
          logger.info('♻️ restartRequired. Reconectando...');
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
          logger.error('❌ Máximo de reconexões atingido.');
          await telegram.sendOwner('❌ Máximo de reconexões atingido. O bot parou.');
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
          const isBotMsg = fromMe || isBotSync(participant, participantAlt, sock);

          // Comandos sempre respondem
          const commandResponse = await handleCommand(text, participant, participantAlt, groupJid, { fromMe, sock });
          if (commandResponse) {
            await sock.sendMessage(groupJid, { text: commandResponse }, { quoted: msg });
            continue;
          }

          // Não aplica proteções contra dono/bot
          if (isOwnerMsg || isBotMsg) continue;
          if (!store.isGroupGuarded(groupJid)) continue;

          // 6. Anti-link
          const linkResult = protection.analyzeMessageForLink(text, senderNumber || participant);
          if (linkResult) {
            await deleteMessage(groupJid, msg);
            await sock.sendMessage(groupJid, {
              text: `⚠️ Link suspeito detectado (${linkResult.reason}). Mensagem removida.`
            });
            continue;
          }

          // 7. Anti-spam
          const spam = protection.trackSpam(groupJid, senderNumber || participant, text);
          if (spam.triggered) {
            await deleteMessage(groupJid, msg);
            if (spam.severe) {
              const st = store.getGroupState(groupJid);
              if (st?.botIsAdmin) {
                await tryRemove(groupJid, participant);
                await sock.sendMessage(groupJid, {
                  text: `🚫 Spam reincidente (${spam.strike} strikes). Participante removido.`
                });
              } else {
                await sock.sendMessage(groupJid, {
                  text: `🚫 Spam reincidente (${spam.strike} strikes). O bot não é admin para remover.`
                });
              }
            } else {
              await sock.sendMessage(groupJid, {
                text: `🚫 Spam detectado (strike ${spam.strike}/${config.SPAM_STRIKE_LIMIT}). Mensagem removida.`
              });
            }
          }
        } catch (err) {
          logger.error(`Erro ao processar mensagem: ${err.message}`);
        }
      }
    });

    // ========== PARTICIPANTES ==========
    sock.ev.on('group-participants.update', async update => {
      try {
        const { id: groupJid, action, author, participants } = update;
        if (!groupJid || !groupJid.endsWith('@g.us')) return;

        // Atualiza snapshot e checa permissões sempre que houver mudança no grupo
        let meta = await getGroupMeta(groupJid);
        if (meta) store.saveSnapshot(groupJid, meta.participants);

        const isGuarded = store.isGroupGuarded(groupJid);
        const authorJid = author || null;
        const affectedRaw = (participants || []).map(extractParticipantInfo);
        const affectedIds = affectedRaw.map(p => p.id).filter(Boolean);
        const affectedAreAdmins = affectedRaw.map(p => p.admin === 'admin' || p.admin === 'superadmin');

        const authorIsOwner = authorJid ? await isOwnerAsync(authorJid, null, sock) : false;
        const authorIsBot = authorJid ? isBotSync(authorJid, null, sock) : false;

        // Verifica se dono/bot estão entre os afetados
        let ownerAffected = false;
        let botAffected = false;
        for (const p of affectedRaw) {
          if (await isOwnerAsync(p.id, p.phoneNumber, sock)) ownerAffected = true;
          if (isBotSync(p.id, p.lid, sock)) botAffected = true;
        }

        // 2. Autoconsciência: se bot foi afetado ou perdeu admin
        if (action === 'demote' && botAffected) {
          store.updateGroupState(groupJid, { botIsAdmin: false });
          store.addIncident('BOT_PERMISSION_LOST', { groupJid, author: authorJid });
          await sock.sendMessage(groupJid, {
            text: '⚠️ *ALERTA*: o bot foi rebaixado de administrador. Ações de contenção ficarão limitadas.'
          });
          await telegram.sendOwner(`⚠️ Bot rebaixado no grupo ${groupJid} por ${authorJid}.`);
        }
        if (action === 'remove' && botAffected) {
          store.addIncident('BOT_PERMISSION_LOST', { groupJid, reason: 'bot_removed', author: authorJid });
          await telegram.sendOwner(`🚨 O bot foi REMOVIDO do grupo ${groupJid} por ${authorJid}.`);
          return;
        }
        if (action === 'promote' && botAffected) {
          store.updateGroupState(groupJid, { botIsAdmin: true });
        }

        if (!isGuarded) return;

        const st = store.getGroupState(groupJid);
        const botIsAdmin = st?.botIsAdmin === true;

        // Atualiza estado do bot se possível
        if (meta) {
          const botP = findBotParticipant(meta);
          const nowAdmin = Boolean(botP && (botP.admin === 'admin' || botP.admin === 'superadmin'));
          store.updateGroupState(groupJid, { botIsAdmin: nowAdmin });
        }

        // ===== ENTRADA =====
        if (action === 'add') {
          store.addIncident('PARTICIPANT_ADD', {
            groupJid, author: authorJid, participants: affectedIds
          });
        }

        // ===== REMOÇÃO (3. Anti-Nuke) =====
        if (action === 'remove') {
          // Proprietário removido
          if (config.OWNER_PROTECTION && ownerAffected && authorJid && !authorIsOwner && !authorIsBot) {
            store.setEmergency(groupJid, 'owner_removed');
            store.addIncident('ROBBERY_ATTEMPT', {
              groupJid, type: 'owner_removed', author: authorJid, targets: affectedIds
            });

            if (botIsAdmin) {
              if (authorJid) await tryDemote(groupJid, authorJid);
            }
            await sock.sendMessage(groupJid, {
              text: `🚨 *TENTATIVA DE ROUBO DO GRUPO*: o proprietário foi removido por ${authorJid}.${botIsAdmin ? ' Infrator rebaixado.' : ' Bot sem permissão para rebaixar o infrator.'}`
            });
            await telegram.sendOwner(`🚨 Proprietário removido no grupo ${groupJid} por ${authorJid}.`);
            return;
          }

          const nuke = protection.trackRemoval(groupJid, authorJid, affectedIds, affectedAreAdmins);
          store.addIncident('PARTICIPANT_REMOVE', {
            groupJid,
            author: authorJid,
            participants: affectedIds,
            emergencyActivated: nuke.triggered
          });

          if (nuke.triggered && authorJid && !authorIsOwner && !authorIsBot) {
            logger.warn(`🚨 Anti-Nuke ativado no grupo ${groupJid}. Autor: ${nuke.actor}`);
            if (botIsAdmin) {
              await tryDemote(groupJid, nuke.actor);
              await tryPromote(groupJid, nuke.targets.filter(t => affectedAreAdmins[affectedIds.indexOf(t)]));
            }
            await sock.sendMessage(groupJid, {
              text:
                `🚨 *MODO DE EMERGÊNCIA ATIVADO* — remoções em massa!\n\n` +
                `👤 Responsável: ${nuke.actor}\n` +
                `📊 Motivo: ${nuke.reason}\n` +
                (botIsAdmin ? `✅ Contenção aplicada: responsável rebaixado.` : `⚠️ Bot não é admin — não foi possível conter.`)
            });
            await telegram.sendOwner(`🚨 Anti-Nuke no grupo ${groupJid}. Autor: ${nuke.actor} (${nuke.reason}).`);
          }

          // Ataque coordenado
          const coord = protection.trackCoordinatedAction(groupJid, 'remove', authorJid, affectedIds);
          if (coord.triggered) {
            store.addIncident('ROBBERY_ATTEMPT', { groupJid, type: 'coordinated_remove', actors: coord.actors });
            await sock.sendMessage(groupJid, {
              text: `🚨 *ATAQUE COORDENADO DETECTADO*: múltiplas remoções administrativas em sequência. Atores: ${coord.actors.join(', ')}`
            });
            await telegram.sendOwner(`🚨 Ataque coordenado (remoções) no grupo ${groupJid}. Atores: ${coord.actors.join(', ')}`);
          }
          return;
        }

        // ===== PROMOÇÃO (4) =====
        if (action === 'promote') {
          store.addIncident('ADMIN_PROMOTE', { groupJid, author: authorJid, participants: affectedIds });

          if (authorJid && !authorIsOwner && !authorIsBot) {
            store.addIncident('UNAUTHORIZED_PROMOTE', {
              groupJid, author: authorJid, participants: affectedIds
            });

            await sock.sendMessage(groupJid, {
              text:
                `⚠️ *PROMOÇÃO NÃO AUTORIZADA*: ${authorJid} promoveu ${affectedIds.join(', ')} sem autorização do proprietário.\n` +
                `👑 Proprietário autorizado: ${config.OWNER_NUMBER || 'conta pareada'}.`
            });
            await telegram.sendOwner(`⚠️ Promoção não autorizada no grupo ${groupJid} por ${authorJid}.`);

            // Contenção: em emergência ou reincidência, desfaz a promoção
            const coord = protection.trackCoordinatedAction(groupJid, 'promote', authorJid, affectedIds);
            if ((store.isEmergency(groupJid) || coord.triggered) && botIsAdmin) {
              await tryDemote(groupJid, affectedIds[0]);
              await sock.sendMessage(groupJid, {
                text: `🛡️ *Contenção aplicada*: promoção suspeita revertida.`
              });
            }
          }
          return;
        }

        // ===== REBAIXAMENTO (4 e 1) =====
        if (action === 'demote') {
          store.addIncident('ADMIN_DEMOTE', { groupJid, author: authorJid, participants: affectedIds });

          // 1. Proprietário rebaixado
          if (config.OWNER_PROTECTION && ownerAffected && authorJid && !authorIsOwner && !authorIsBot) {
            store.setEmergency(groupJid, 'owner_demoted');
            store.addIncident('ROBBERY_ATTEMPT', {
              groupJid, type: 'owner_demoted', author: authorJid, targets: affectedIds
            });

            if (botIsAdmin) {
              if (sock.user?.id) await tryPromote(groupJid, [sock.user.id]);
              if (authorJid) await tryDemote(groupJid, authorJid);
            }
            await sock.sendMessage(groupJid, {
              text: `🚨 *TENTATIVA DE ROUBO DO GRUPO*: o proprietário foi rebaixado por ${authorJid}.${botIsAdmin ? ' Posição restaurada e infrator rebaixado.' : ' Bot sem permissão para restaurar.'}`
            });
            await telegram.sendOwner(`🚨 Proprietário rebaixado no grupo ${groupJid} por ${authorJid}.`);
            return;
          }

          if (authorJid && !authorIsOwner && !authorIsBot) {
            const abuse = protection.trackAdminDemotion(groupJid, authorJid, affectedIds);
            if (abuse.triggered) {
              logger.warn(`🚨 Abuso administrativo detectado: ${abuse.author}`);
              if (botIsAdmin) {
                await tryDemote(groupJid, abuse.author);
                await tryPromote(groupJid, abuse.targets);
              }
              await sock.sendMessage(groupJid, {
                text:
                  `🚨 *MODO DE EMERGÊNCIA ATIVADO* — roubo de administração!\n` +
                  `👤 Infrator: ${abuse.author}\n` +
                  `⬇️ Rebaixou ${abuse.count} admin(s).\n` +
                  (botIsAdmin ? `✅ Contenção: infrator rebaixado e admins restaurados.` : `⚠️ Bot não é admin — não foi possível reverter.`)
              });
              await telegram.sendOwner(`🚨 Abuso administrativo no grupo ${groupJid} por ${abuse.author}.`);
            } else {
              await sock.sendMessage(groupJid, {
                text: `⚠️ *Alerta*: rebaixamento administrativo executado por ${authorJid}. Proprietário: ${config.OWNER_NUMBER || 'conta pareada'}.`
              });
            }

            const coord = protection.trackCoordinatedAction(groupJid, 'demote', authorJid, affectedIds);
            if (coord.triggered) {
              store.addIncident('ROBBERY_ATTEMPT', { groupJid, type: 'coordinated_demote', actors: coord.actors });
              await telegram.sendOwner(`🚨 Ataque coordenado (rebaixamentos) no grupo ${groupJid}.`);
            }
          }
        }

      } catch (err) {
        logger.error(`Erro ao processar atualização de participantes: ${err.message}`);
      }
    });

  } catch (error) {
    logger.error(`❌ Erro fatal ao iniciar socket: ${error.message || error}`);
    if (error.stack) logger.error(error.stack);
    await telegram.sendOwner(`❌ Erro fatal: ${error.message}`);
    process.exit(1);
  }
}

// ========== INICIALIZAÇÃO ==========
logger.info('🚀 Iniciando bot ANTI-ROUBO...');
logger.info(`📞 Número de pareamento: ${config.PAIRING_NUMBER || 'via /pair'}`);
logger.info(`👑 Número autorizado: ${config.OWNER_NUMBER || 'conta pareada'}`);
logger.info(`👥 Grupos vinculados: ${store.getGuardedGroups().length}`);

const telegramReady = telegram.setup(config.TELEGRAM_BOT_TOKEN, config.TELEGRAM_OWNER_ID, {
  onPair: onPairRequest,
  onStatus: onStatusRequest
});
if (!telegramReady) logger.warn('⚠️ Telegram não configurado.');

telegram.sendOwner('🚀 *Bot ANTI-ROUBO iniciado*\n\n🔌 Conectando ao WhatsApp...');

startSock();

process.on('SIGINT', () => { logger.info('🛑 SIGINT'); process.exit(0); });
process.on('SIGTERM', () => { logger.info('🛑 SIGTERM'); process.exit(0); });
process.on('unhandledRejection', r => logger.error(`unhandledRejection: ${r}`));
process.on('uncaughtException', e => { logger.error(`uncaughtException: ${e.message}`); if (e.stack) logger.error(e.stack); });
