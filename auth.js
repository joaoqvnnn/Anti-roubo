const { useMultiFileAuthState, makeCacheableSignalKeyStore } = require('@whiskeysockets/baileys');
const pino = require('pino');
const config = require('./config');

const logger = pino({ level: 'silent' });

async function createAuthState() {
  const { state, saveCreds } = await useMultiFileAuthState(config.AUTH_DIR);

  // Cache em memória para reduzir I/O (recomendado em produção)
  const auth = {
    creds: state.creds,
    keys: makeCacheableSignalKeyStore(state.keys, logger),
  };

  return { auth, saveCreds, state };
}

module.exports = { createAuthState };
