const fs = require('fs');
const path = require('path');
const config = require('./config');

const DATA_FILE = path.join(config.DATA_DIR, 'incidents.json');
const SNAPSHOT_FILE = path.join(config.DATA_DIR, 'snapshots.json');
const GUARDED_FILE = path.join(config.DATA_DIR, 'guarded.json');

function ensureDir() {
  if (!fs.existsSync(config.DATA_DIR)) {
    fs.mkdirSync(config.DATA_DIR, { recursive: true });
  }
}

function loadJson(file, fallback) {
  ensureDir();
  if (!fs.existsSync(file)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch {
    return fallback;
  }
}

function saveJson(file, data) {
  ensureDir();
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}

// ===== Incidentes =====
let incidents = loadJson(DATA_FILE, []);

function addIncident(type, details) {
  const incident = {
    id: Date.now(),
    timestamp: new Date().toISOString(),
    type,
    ...details,
  };
  incidents.push(incident);
  if (incidents.length > 500) incidents = incidents.slice(-500);
  saveJson(DATA_FILE, incidents);
  return incident;
}

function getIncidents() { return incidents; }
function getIncidentCount() { return incidents.length; }

// ===== Snapshots =====
let snapshots = loadJson(SNAPSHOT_FILE, {});

function saveSnapshot(groupJid, participants) {
  snapshots[groupJid] = {
    timestamp: new Date().toISOString(),
    participants: participants.map(p => ({
      id: p.id,
      phoneNumber: p.phoneNumber || null,
      admin: p.admin || null,
    })),
  };
  saveJson(SNAPSHOT_FILE, snapshots);
}

function getSnapshot(groupJid) { return snapshots[groupJid] || null; }

// ===== Grupos protegidos (vinculados via /guard) =====
let guarded = loadJson(GUARDED_FILE, { groups: [], lastBound: null });

function bindGroup(groupJid) {
  if (!guarded.groups.includes(groupJid)) guarded.groups.push(groupJid);
  guarded.lastBound = groupJid;
  saveJson(GUARDED_FILE, guarded);
}

function unbindGroup(groupJid) {
  guarded.groups = guarded.groups.filter(g => g !== groupJid);
  if (guarded.lastBound === groupJid) {
    guarded.lastBound = guarded.groups[guarded.groups.length - 1] || null;
  }
  saveJson(GUARDED_FILE, guarded);
}

function isGroupGuarded(groupJid) {
  return guarded.groups.includes(groupJid);
}

function getGuardedGroups() { return guarded.groups; }
function getBoundGroup() { return guarded.lastBound; }

module.exports = {
  addIncident, getIncidents, getIncidentCount,
  saveSnapshot, getSnapshot,
  bindGroup, unbindGroup, isGroupGuarded, getGuardedGroups, getBoundGroup,
};
