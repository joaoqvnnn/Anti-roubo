// store.js — Persistência central do bot (JSON em DATA_DIR)
const fs = require('fs');
const path = require('path');
const config = require('./config');

const DATA_DIR = config.DATA_DIR || './data';

function ensureDir() {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  } catch {}
}

function filePath(name) {
  return path.join(DATA_DIR, name);
}

function loadJson(name, fallback) {
  ensureDir();
  const p = filePath(name);
  if (!fs.existsSync(p)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(p, 'utf-8'));
  } catch {
    return fallback;
  }
}

function saveJson(name, data) {
  ensureDir();
  const p = filePath(name);
  try {
    const tmp = `${p}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
    fs.renameSync(tmp, p);
  } catch (e) {
    // fallback direto
    try { fs.writeFileSync(p, JSON.stringify(data, null, 2)); } catch {}
  }
}

// ===================== ARQUIVOS =====================
const FILES = {
  incidents: 'incidents.json',
  snapshots: 'snapshots.json',
  guarded: 'guarded.json',
  settings: 'settings.json',
  advs: 'advs.json',
  blacklist: 'blacklist.json',
  absences: 'absences.json',
  warnings: 'warnings.json',
  schedules: 'schedules.json',
  customCmds: 'customcmds.json',
  autoResponders: 'autoresponders.json',
  golds: 'golds.json',
  counters: 'counters.json',
  adminHistory: 'admin_history.json',
};

// ===================== IN-MEMORY STATE =====================
let incidents = loadJson(FILES.incidents, []);
let snapshots = loadJson(FILES.snapshots, {});
let guarded = loadJson(FILES.guarded, { groups: {}, lastBound: null });
let settings = loadJson(FILES.settings, {});
let advs = loadJson(FILES.advs, {});
let blacklist = loadJson(FILES.blacklist, {});
let absences = loadJson(FILES.absences, {});
let warnings = loadJson(FILES.warnings, {});
let schedules = loadJson(FILES.schedules, {});
let customCmds = loadJson(FILES.customCmds, {});
let autoResponders = loadJson(FILES.autoResponders, {});
let golds = loadJson(FILES.golds, {});
let counters = loadJson(FILES.counters, {});
let adminHistory = loadJson(FILES.adminHistory, []);

if (!guarded.groups) guarded.groups = {};

// ===================== INCIDENTES =====================
function addIncident(type, details = {}) {
  const incident = {
    id: Date.now(),
    timestamp: new Date().toISOString(),
    type,
    ...details,
  };
  incidents.push(incident);
  if (incidents.length > 1500) incidents = incidents.slice(-1500);
  saveJson(FILES.incidents, incidents);
  return incident;
}

function getIncidents() {
  return incidents;
}

function getIncidentCount() {
  return incidents.length;
}

function getRecentIncidents(limit = 20) {
  return incidents.slice(-Math.max(1, limit));
}

function clearIncidents() {
  incidents = [];
  saveJson(FILES.incidents, incidents);
}

// ===================== SNAPSHOTS =====================
function saveSnapshot(groupJid, participants = []) {
  snapshots[groupJid] = {
    timestamp: new Date().toISOString(),
    participants: (participants || []).map(p => ({
      id: typeof p === 'string' ? p : p.id,
      phoneNumber: typeof p === 'object' ? (p.phoneNumber || null) : null,
      lid: typeof p === 'object' ? (p.lid || null) : null,
      admin: typeof p === 'object' ? (p.admin || null) : null,
      notify: typeof p === 'object' ? (p.notify || p.name || null) : null,
    })),
  };
  saveJson(FILES.snapshots, snapshots);
}

function getSnapshot(groupJid) {
  return snapshots[groupJid] || null;
}

// ===================== GRUPOS PROTEGIDOS =====================
function defaultGroupState() {
  return {
    guarded: true,
    boundAt: new Date().toISOString(),
    emergency: false,
    emergencyReason: '',
    emergencyAt: null,
    botIsAdmin: null,
    botPermissionLostNotified: false,
  };
}

function ensureGroupState(groupJid) {
  if (!guarded.groups[groupJid]) {
    guarded.groups[groupJid] = defaultGroupState();
  }
  return guarded.groups[groupJid];
}

function bindGroup(groupJid) {
  const st = ensureGroupState(groupJid);
  st.guarded = true;
  st.boundAt = new Date().toISOString();
  guarded.lastBound = groupJid;
  saveJson(FILES.guarded, guarded);
  return st;
}

function unbindGroup(groupJid) {
  if (guarded.groups[groupJid]) {
    guarded.groups[groupJid].guarded = false;
  }
  if (guarded.lastBound === groupJid) {
    const active = Object.keys(guarded.groups).filter(g => guarded.groups[g]?.guarded);
    guarded.lastBound = active[active.length - 1] || null;
  }
  saveJson(FILES.guarded, guarded);
}

function isGroupGuarded(groupJid) {
  return Boolean(guarded.groups[groupJid]?.guarded);
}

function getGroupState(groupJid) {
  return guarded.groups[groupJid] || null;
}

function updateGroupState(groupJid, patch = {}) {
  const st = ensureGroupState(groupJid);
  Object.assign(st, patch);
  saveJson(FILES.guarded, guarded);
  return st;
}

function getGuardedGroups() {
  return Object.keys(guarded.groups).filter(g => guarded.groups[g]?.guarded);
}

function getBoundGroup() {
  return guarded.lastBound || null;
}

function setEmergency(groupJid, reason = 'desconhecido', extra = {}) {
  if (!groupJid) return;
  updateGroupState(groupJid, {
    emergency: true,
    emergencyReason: reason,
    emergencyAt: new Date().toISOString(),
    ...extra,
  });
}

function clearEmergency(groupJid) {
  if (!groupJid) return;
  updateGroupState(groupJid, {
    emergency: false,
    emergencyReason: '',
    emergencyAt: null,
  });
}

function isEmergency(groupJid) {
  return Boolean(groupJid && guarded.groups[groupJid]?.emergency);
}

function getEmergency(groupJid) {
  const st = getGroupState(groupJid);
  if (!st?.emergency) return null;
  return {
    active: true,
    reason: st.emergencyReason,
    at: st.emergencyAt,
  };
}

// ===================== CONFIGURAÇÕES POR GRUPO =====================
function defaultSettings() {
  return {
    prefix: config.DEFAULT_PREFIX || '/',

    // Proteção
    antiLink: true,
    antiLinkInvisible: true,
    antiStatus: true,
    antiStatusInvisible: true,
    antiStatusGroup: true,
    antiSpam: true,
    antiFlood: true,
    antiNuke: true,
    antiGolpe: true,
    antiTrava: true,
    antiDelete: false,

    // Anti-mídia
    antiAudio: false,
    antiVideo: false,
    antiImage: false,
    antiSticker: false,
    antiDocument: false,
    antiDiv: false,
    antiEvent: false,
    antiProduct: false,
    autoFig: false,

    // Boas-vindas / saída / apresentação
    welcome: true,
    welcomeText: 'Bem-vindo(a) ao grupo, @user! 💚\nUse o prefixo / para ver o menu.',
    welcomeImg: null,
    exit: true,
    exitText: '@user saiu do grupo.',
    exitImg: null,
    banText: 'Você foi banido(a) deste grupo.',
    apresentacao: false,
    apresentacaoTimeoutMs: 0,
    antiInativosMs: 0,

    // Listas e filtros
    onlyAdmin: false,
    commandLimitMs: 0,
    botBlockedUsers: [],
    antifake: false,
    allowedDDI: [],
    blockedDDI: [],
    blockedDDD: [],
    onlyDDD: null,

    // Mídia/figurinhas proibidas
    figAdv: [],
    figBan: [],

    // Automação
    autoResponder: false,
    contador: false,
    sistemGold: false,

    // Mute
    muteUntil: {},
  };
}

function getSettings(groupJid) {
  if (!settings[groupJid]) {
    settings[groupJid] = defaultSettings();
    saveJson(FILES.settings, settings);
  } else {
    settings[groupJid] = { ...defaultSettings(), ...settings[groupJid] };
  }
  return settings[groupJid];
}

function saveSettings(groupJid, patch = {}) {
  settings[groupJid] = { ...getSettings(groupJid), ...patch };
  saveJson(FILES.settings, settings);
  return settings[groupJid];
}

// ===================== ADVERTÊNCIAS =====================
function getAdvs(groupJid) {
  if (!advs[groupJid]) advs[groupJid] = {};
  return advs[groupJid];
}

function addAdv(groupJid, userJid, reason = '') {
  const g = getAdvs(groupJid);
  if (!g[userJid]) g[userJid] = { count: 0, reasons: [] };
  g[userJid].count += 1;
  g[userJid].reasons.push({ reason, ts: new Date().toISOString() });
  if (g[userJid].reasons.length > 20) g[userJid].reasons = g[userJid].reasons.slice(-20);
  saveJson(FILES.advs, advs);
  return g[userJid].count;
}

function getAdvCount(groupJid, userJid) {
  return getAdvs(groupJid)[userJid]?.count || 0;
}

function clearAdv(groupJid, userJid) {
  const g = getAdvs(groupJid);
  delete g[userJid];
  saveJson(FILES.advs, advs);
}

// ===================== LISTA NEGRA =====================
function getBlacklist(groupJid) {
  if (!blacklist[groupJid]) blacklist[groupJid] = [];
  return blacklist[groupJid];
}

function addBlacklist(groupJid, jid) {
  const list = getBlacklist(groupJid);
  if (!list.includes(jid)) list.push(jid);
  saveJson(FILES.blacklist, blacklist);
}

function removeBlacklist(groupJid, jid) {
  blacklist[groupJid] = getBlacklist(groupJid).filter(j => j !== jid);
  saveJson(FILES.blacklist, blacklist);
}

function isBlacklisted(groupJid, jid) {
  return getBlacklist(groupJid).includes(jid);
}

// ===================== AUSÊNCIAS =====================
function getAbsences(groupJid) {
  if (!absences[groupJid]) absences[groupJid] = {};
  return absences[groupJid];
}

function setAbsence(groupJid, userJid, reason = '') {
  const g = getAbsences(groupJid);
  g[userJid] = { reason: reason || 'Não informado', since: Date.now() };
  saveJson(FILES.absences, absences);
  return g[userJid];
}

function removeAbsence(groupJid, userJid) {
  const g = getAbsences(groupJid);
  if (g[userJid]) {
    delete g[userJid];
    saveJson(FILES.absences, absences);
    return true;
  }
  return false;
}

function getAbsence(groupJid, userJid) {
  return getAbsences(groupJid)[userJid] || null;
}

// ===================== RATE LIMIT / AVISOS =====================
function getWarning(userJid) {
  return warnings[userJid] || { count: 0, blocked: false, lastTs: 0, lastText: '' };
}

function setWarning(userJid, data) {
  warnings[userJid] = { ...getWarning(userJid), ...data };
  saveJson(FILES.warnings, warnings);
  return warnings[userJid];
}

function resetWarning(userJid) {
  delete warnings[userJid];
  saveJson(FILES.warnings, warnings);
}

// ===================== AGENDAMENTOS =====================
function getSchedules(groupJid) {
  if (!schedules[groupJid]) schedules[groupJid] = [];
  return schedules[groupJid];
}

function addSchedule(groupJid, item) {
  const list = getSchedules(groupJid);
  const entry = {
    id: Date.now() + Math.floor(Math.random() * 1000),
    active: true,
    createdAt: new Date().toISOString(),
    ...item,
  };
  list.push(entry);
  saveJson(FILES.schedules, schedules);
  return entry;
}

function removeSchedulesByType(groupJid, type) {
  schedules[groupJid] = getSchedules(groupJid).filter(s => s.type !== type);
  saveJson(FILES.schedules, schedules);
}

function removeScheduleById(groupJid, id) {
  schedules[groupJid] = getSchedules(groupJid).filter(s => s.id !== id);
  saveJson(FILES.schedules, schedules);
}

function saveSchedules() {
  saveJson(FILES.schedules, schedules);
}

// ===================== AUTO-RESPOSTAS =====================
function getAutoResponders(groupJid) {
  if (!autoResponders[groupJid]) autoResponders[groupJid] = {};
  return autoResponders[groupJid];
}

function setAutoResponder(groupJid, trigger, response) {
  getAutoResponders(groupJid)[String(trigger || '').toLowerCase()] = response;
  saveJson(FILES.autoResponders, autoResponders);
}

function deleteAutoResponder(groupJid, trigger) {
  delete getAutoResponders(groupJid)[String(trigger || '').toLowerCase()];
  saveJson(FILES.autoResponders, autoResponders);
}

// ===================== COMANDOS CUSTOMIZADOS =====================
function getCustomCmds(groupJid) {
  if (!customCmds[groupJid]) customCmds[groupJid] = {};
  return customCmds[groupJid];
}

function setCustomCmd(groupJid, name, response) {
  getCustomCmds(groupJid)[String(name || '').toLowerCase().replace(/^\//, '')] = response;
  saveJson(FILES.customCmds, customCmds);
}

function deleteCustomCmd(groupJid, name) {
  delete getCustomCmds(groupJid)[String(name || '').toLowerCase().replace(/^\//, '')];
  saveJson(FILES.customCmds, customCmds);
}

// ===================== GOLDS =====================
function getGolds(groupJid) {
  if (!golds[groupJid]) golds[groupJid] = {};
  return golds[groupJid];
}

function addGold(groupJid, userJid, amount = 1) {
  const g = getGolds(groupJid);
  g[userJid] = (g[userJid] || 0) + amount;
  saveJson(FILES.golds, golds);
  return g[userJid];
}

function removeGold(groupJid, userJid, amount = 1) {
  const g = getGolds(groupJid);
  g[userJid] = Math.max(0, (g[userJid] || 0) - amount);
  saveJson(FILES.golds, golds);
  return g[userJid];
}

function resetGolds(groupJid) {
  golds[groupJid] = {};
  saveJson(FILES.golds, golds);
}

// ===================== CONTADORES =====================
function getCounters(groupJid) {
  if (!counters[groupJid]) counters[groupJid] = {};
  return counters[groupJid];
}

function incCounter(groupJid, userJid) {
  const c = getCounters(groupJid);
  c[userJid] = (c[userJid] || 0) + 1;
  saveJson(FILES.counters, counters);
  return c[userJid];
}

function resetCounter(groupJid) {
  counters[groupJid] = {};
  saveJson(FILES.counters, counters);
}

// ===================== HISTÓRICO ADMIN =====================
function addAdminHistory(entry) {
  adminHistory.push({
    id: Date.now(),
    timestamp: new Date().toISOString(),
    ...entry,
  });
  if (adminHistory.length > 800) adminHistory = adminHistory.slice(-800);
  saveJson(FILES.adminHistory, adminHistory);
}

function getAdminHistory(groupJid = null, limit = 20) {
  const list = groupJid
    ? adminHistory.filter(h => h.groupJid === groupJid)
    : adminHistory;
  return list.slice(-Math.max(1, limit));
}

// ===================== CACHE ANTIDELETE / GOTCHA =====================
const messageCache = new Map();
const lastDeleted = new Map();

function cacheMessage(msg) {
  if (!msg?.key?.id) return;
  messageCache.set(msg.key.id, msg);
  if (messageCache.size > 400) {
    const firstKey = messageCache.keys().next().value;
    messageCache.delete(firstKey);
  }
}

function getCachedMessage(id) {
  return messageCache.get(id) || null;
}

function setLastDeleted(groupJid, info) {
  lastDeleted.set(groupJid, {
    ...info,
    ts: new Date().toISOString(),
  });
}

function getLastDeleted(groupJid) {
  return lastDeleted.get(groupJid) || null;
}

// ===================== UTIL =====================
function exportAllData() {
  return {
    exportedAt: new Date().toISOString(),
    incidents,
    snapshots,
    guarded,
    settings,
    advs,
    blacklist,
    absences,
    warnings,
    schedules,
    customCmds,
    autoResponders,
    golds,
    counters,
    adminHistory,
  };
}

module.exports = {
  // Incidentes
  addIncident, getIncidents, getIncidentCount, getRecentIncidents, clearIncidents,

  // Snapshots
  saveSnapshot, getSnapshot,

  // Grupos
  bindGroup, unbindGroup, isGroupGuarded, getGroupState, updateGroupState,
  getGuardedGroups, getBoundGroup,
  setEmergency, clearEmergency, isEmergency, getEmergency,

  // Configurações
  getSettings, saveSettings,

  // Advertências
  addAdv, getAdvCount, clearAdv, getAdvs,

  // Lista negra
  addBlacklist, removeBlacklist, getBlacklist, isBlacklisted,

  // Ausências
  setAbsence, removeAbsence, getAbsence, getAbsences,

  // Avisos/rate limit
  getWarning, setWarning, resetWarning,

  // Agendamentos
  addSchedule, getSchedules, removeSchedulesByType, removeScheduleById, saveSchedules,

  // Auto-respostas e comandos custom
  getAutoResponders, setAutoResponder, deleteAutoResponder,
  getCustomCmds, setCustomCmd, deleteCustomCmd,

  // Golds / contadores
  getGolds, addGold, removeGold, resetGolds,
  getCounters, incCounter, resetCounter,

  // Histórico admin
  addAdminHistory, getAdminHistory,

  // Cache
  cacheMessage, getCachedMessage, setLastDeleted, getLastDeleted,

  // Export
  exportAllData,
};
