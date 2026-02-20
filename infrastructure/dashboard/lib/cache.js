/**
 * In-memory cache with local JSON file persistence.
 * On startup, loads profiles from profiles.json. On any change
 * (provision, deprovision, update), writes back to disk automatically.
 */

const fs = require('fs');
const path = require('path');

const BASE_DIR = process.env.DATA_DIR || '/data/clawcloud';
const DEFAULTS_PATH = path.join(BASE_DIR, 'defaults.json');
const CUSTOMERS_DIR = path.join(BASE_DIR, 'customers');
const TEMPLATES_DIR = path.join(BASE_DIR, 'templates');
const CADDYFILE = process.env.CADDYFILE_PATH || '/etc/caddy/Caddyfile';
const PROFILES_PATH = path.join(BASE_DIR, 'profiles.json');
const PORT_START = 18001;

// ─── Defaults cache ─────────────────────────────────────────────────────

let _defaultsCache = null;

function readDefaults() {
  try {
    return JSON.parse(fs.readFileSync(DEFAULTS_PATH, 'utf8'));
  } catch {
    return {};
  }
}

function getCachedDefaults() {
  if (!_defaultsCache) {
    const fromDisk = readDefaults();
    // Environment variables override defaults.json — enables App Platform deployment
    // without requiring the file on disk.
    if (process.env.ADMIN_PASSWORD) fromDisk.adminPassword = process.env.ADMIN_PASSWORD;
    if (process.env.DOMAIN) fromDisk.domain = process.env.DOMAIN;
    if (process.env.OPENROUTER_KEY) fromDisk.openrouterKey = process.env.OPENROUTER_KEY;
    if (process.env.MODEL) fromDisk.model = process.env.MODEL;
    if (process.env.DOCKER_IMAGE) fromDisk.dockerImage = process.env.DOCKER_IMAGE;
    _defaultsCache = fromDisk;
  }
  return _defaultsCache;
}

function invalidateDefaultsCache() {
  _defaultsCache = null;
}

function writeDefaults(data) {
  fs.writeFileSync(DEFAULTS_PATH, JSON.stringify(data, null, 2) + '\n');
  invalidateDefaultsCache();
}

// ─── Profile persistence ─────────────────────────────────────────────────

function loadProfilesFromDisk() {
  try {
    if (!fs.existsSync(PROFILES_PATH)) return [];
    return JSON.parse(fs.readFileSync(PROFILES_PATH, 'utf8'));
  } catch (e) {
    console.error('Failed to load profiles.json:', e.message);
    return [];
  }
}

/** Atomic write: write to .tmp then rename to prevent corruption on crash. */
function saveProfilesToDisk() {
  try {
    const profiles = getAllCachedUsers();
    const tmp = PROFILES_PATH + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(profiles, null, 2) + '\n');
    fs.renameSync(tmp, PROFILES_PATH);
  } catch (e) {
    console.error('Failed to save profiles.json:', e.message);
  }
}

// ─── User index cache ────────────────────────────────────────────────────

const _gatewayTokenIndex = new Map();
const _customerIdIndex = new Map();

/** Rebuild all user indexes from an array of profile objects. */
function rebuildUserCaches(profiles) {
  _gatewayTokenIndex.clear();
  _customerIdIndex.clear();
  for (const u of profiles) {
    if (u.gateway_token) _gatewayTokenIndex.set(u.gateway_token, u);
    if (u.customer_id) _customerIdIndex.set(u.customer_id, u);
  }
}

/** Add or update a single user in the cache. */
function cacheUser(profile) {
  // Remove old entries for this user
  for (const [k, v] of _gatewayTokenIndex) { if (v.customer_id === profile.customer_id) { _gatewayTokenIndex.delete(k); break; } }
  _customerIdIndex.delete(profile.customer_id);

  // Add new entries
  if (profile.gateway_token) _gatewayTokenIndex.set(profile.gateway_token, profile);
  if (profile.customer_id) _customerIdIndex.set(profile.customer_id, profile);
  saveProfilesToDisk();
}

/** Remove a user from the cache. */
function uncacheUser(customerId) {
  const user = _customerIdIndex.get(customerId);
  if (!user) return;
  if (user.gateway_token) _gatewayTokenIndex.delete(user.gateway_token);
  _customerIdIndex.delete(customerId);
  saveProfilesToDisk();
}

function findUserByGatewayToken(token) { return _gatewayTokenIndex.get(token) || null; }
function findUserByCustomerId(id) { return _customerIdIndex.get(id) || null; }
function getAllCachedUsers() { return Array.from(_customerIdIndex.values()); }

module.exports = {
  BASE_DIR, DEFAULTS_PATH, CUSTOMERS_DIR, TEMPLATES_DIR, CADDYFILE, PROFILES_PATH, PORT_START,
  getCachedDefaults, invalidateDefaultsCache, writeDefaults, readDefaults,
  rebuildUserCaches, cacheUser, uncacheUser,
  loadProfilesFromDisk, saveProfilesToDisk,
  findUserByGatewayToken, findUserByCustomerId,
  getAllCachedUsers,
};
