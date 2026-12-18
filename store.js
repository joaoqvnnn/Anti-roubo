const fs = require('fs');
const path = require('path');
const config = require('./config');

function ensureDir() {
  if (!fs.existsSync(config.DATA_DIR)) fs.mkdirSync(config.DATA_DIR, { recursive: true });
}

function loadJson(file, fallback) {
  ensureDir();
  if (!fs.existsSync(file)) return fallback;
  try { return JSON.parse(fs.readFileSync(file, 'utf-8')); } catch { return fallback; }
}

function saveJson(file, data) {
  ensureDir();
  try { fs.writeFileSync(file, JSON.stringify(data, null, 2)); } catch {}
}

const INCIDENTS_FILE = path.join(config.DATA_DIR, 'incidents.json');
const SNAPSHOT_FILE = path.join(config.DATA_DIR, 'snapshots.json');
const GUARDED_FILE = path.join(config.DATA_DIR, 'guarded.json');

let incidents = loadJson(INCIDENTS_FILE, []);
let snapshots = loadJson(SNAPSHOT_FILE, {});
let guarded = loadJson(GUARDED_FILE, { groups: {}, lastBound: null });

// ===== Incidentes =====
function addIncident(type, details = {}) {
  const incident = {
    id: Date.now(),
    timestamp: new Date().toISOString(),
    type,
    ...details
  };
  incidents.push(incident);
  if (incidents.length > 1000) incidents = incidents.slice(-1000);
  saveJson(INCIDENTS_FILE, incidents);
  return incident;
}
function getIncidents() { return incidents; }
function getIncidentCount() { return incidents.length; }

// ===== Snapshots =====
function saveSnapshot(groupJid, participants = []) {
  snapshots[groupJid] = {
    timestamp: new Date().toISOString(),
    participants: participants.map(p => ({
      id: typeof p === 'string' ? p : p.id,
      phoneNumber: typeof p === 'object' ? (p.phoneNumber || null) : null,
      admin: typeof p === 'object' ? (p.admin || null) : null
    }))
  };
  saveJson(SNAPSHOT_FILE, snapshots);
}
function getSnapshot(groupJid) { return snapshots[groupJid] || null; }

// ===== Grupos protegidos e estado por grupo =====
if (!guarded.groups) guarded.groups = {};

function ensureGroupState(groupJid) {
  if (!guarded.groups[groupJid]) {
    guarded.groups[groupJid] = {
      guarded: true,
      boundAt: new Date().toISOString(),
      emergency: false,
      emergencyReason: '',
      emergencyAt: null,
      botIsAdmin: null,
      botPermissionLostNotified: false
    };
  }
  return guarded.groups[groupJid];
}

function bindGroup(groupJid) {
  const st = ensureGroupState(groupJid);
  st.guarded = true;
  st.boundAt = new Date().toISOString();
  guarded.lastBound = groupJid;
  saveJson(GUARDED_FILE, guarded);
  return st;
}

function isGroupGuarded(groupJid) {
  return Boolean(guarded.groups[groupJid]?.guarded);
}

function getGroupState(groupJid) {
  return guarded.groups[groupJid] || null;
}

function updateGroupState(groupJid, patch) {
  const st = ensureGroupState(groupJid);
  Object.assign(st, patch);
  saveJson(GUARDED_FILE, guarded);
  return st;
}

function getGuardedGroups() {
  return Object.keys(guarded.groups).filter(g => guarded.groups[g]?.guarded);
}

function getBoundGroup() {
  return guarded.lastBound || null;
}

function setEmergency(groupJid, reason) {
  if (!groupJid) return;
  updateGroupState(groupJid, {
    emergency: true,
    emergencyReason: reason || 'desconhecido',
    emergencyAt: new Date().toISOString()
  });
}

function clearEmergency(groupJid) {
  if (!groupJid) return;
  updateGroupState(groupJid, { emergency: false, emergencyReason: '', emergencyAt: null });
}

function isEmergency(groupJid) {
  return Boolean(groupJid && guarded.groups[groupJid]?.emergency);
}

module.exports = {
  addIncident,
  getIncidents,
  getIncidentCount,
  saveSnapshot,
  getSnapshot,
  bindGroup,
  isGroupGuarded,
  getGroupState,
  updateGroupState,
  getGuardedGroups,
  getBoundGroup,
  setEmergency,
  clearEmergency,
  isEmergency
};
