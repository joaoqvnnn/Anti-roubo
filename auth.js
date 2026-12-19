// auth.js — Persistência de sessão do WhatsApp (Baileys v7)
const fs = require('fs');
const path = require('path');
const {
  useMultiFileAuthState,
  makeCacheableSignalKeyStore,
} = require('@whiskeysockets/baileys');
const pino = require('pino');
const config = require('./config');

const logger = pino({ level: 'silent' });

function ensureAuthDir() {
  const dir = config.AUTH_DIR || './auth_info_baileys';
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

async function createAuthState() {
  const dir = ensureAuthDir();

  const { state, saveCreds } = await useMultiFileAuthState(dir);

  const auth = {
    creds: state.creds,
    keys: makeCacheableSignalKeyStore(state.keys, logger),
  };

  return { auth, saveCreds, state };
}

/**
 * Remove a sessão salva (use apenas quando receber loggedOut).
 */
function clearAuthDir() {
  try {
    const dir = ensureAuthDir();
    for (const file of fs.readdirSync(dir)) {
      const full = path.join(dir, file);
      try {
        if (fs.lstatSync(full).isDirectory()) {
          fs.rmSync(full, { recursive: true, force: true });
        } else {
          fs.unlinkSync(full);
        }
      } catch {}
    }
    return true;
  } catch {
    return false;
  }
}

module.exports = {
  createAuthState,
  clearAuthDir,
  ensureAuthDir,
};
