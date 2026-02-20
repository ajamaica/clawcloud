/**
 * ClawCloud VPS Server — thin entry point.
 * Mounts route modules, initializes cache from disk, runs cleanup.
 */

const express = require('express');
const path = require('path');

const app = express();
const PORT = parseInt(process.env.PORT, 10) || 9000;

// ─── Body parsing ────────────────────────────────────────────────────────

app.use(express.json({ limit: '10mb' }));

// ─── CORS ────────────────────────────────────────────────────────────────

function getAllowedOrigins() {
  const { getCachedDefaults } = require('./lib/cache');
  const defaults = getCachedDefaults();
  const domain = defaults.domain || 'localhost';
  return new Set([`https://${domain}`, `https://www.${domain}`]);
}

function setCORS(req, res) {
  const origin = req.headers.origin;
  if (getAllowedOrigins().has(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
  }
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
}

app.options('*', (req, res) => {
  setCORS(req, res);
  res.status(204).end();
});

app.use((req, res, next) => {
  setCORS(req, res);
  next();
});

// ─── Route modules ───────────────────────────────────────────────────────

const provisionRouter = require('./routes/provision');
const gatewayRouter = require('./routes/gateway');
const adminRouter = require('./routes/admin');
const { requireAdmin } = require('./lib/auth');

// Admin-authenticated routes
app.use(provisionRouter);                       // POST /api/provision
app.use('/api/gateway', gatewayRouter);          // /api/gateway/validate

// Admin routes (basic auth)
app.use('/api', requireAdmin, adminRouter);      // /api/health, /api/customers/*, /api/settings, etc.
app.use(requireAdmin, express.static(path.join(__dirname, 'public')));

// ─── Cache initialization ────────────────────────────────────────────────
// Load profiles from local JSON file into memory on startup.

const fs = require('fs');
const { rebuildUserCaches, loadProfilesFromDisk, BASE_DIR, CUSTOMERS_DIR, TEMPLATES_DIR } = require('./lib/cache');

function ensureDataDirs() {
  for (const dir of [BASE_DIR, CUSTOMERS_DIR, TEMPLATES_DIR]) {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
      console.log(`Created data directory: ${dir}`);
    }
  }
}

function initializeCache() {
  ensureDataDirs();
  const profiles = loadProfilesFromDisk();
  rebuildUserCaches(profiles);
  console.log(`Cache initialized: ${profiles.length} profiles loaded from profiles.json`);
}

// ─── Idle container cleanup ──────────────────────────────────────────────
// Stops containers after 1 hour of inactivity (based on container start time).

const { getAllCachedUsers } = require('./lib/cache');
const { getContainerInfo } = require('./lib/docker');
const { deprovisionUser } = require('./routes/admin');

const CLEANUP_INTERVAL_MS = 5 * 60 * 1000;
const IDLE_INACTIVITY_MS = 60 * 60 * 1000;

async function cleanupIdleContainers() {
  try {
    const users = getAllCachedUsers();
    const now = Date.now();

    for (const user of users) {
      try {
        const containerName = user.container_name || `clawcloud-${user.customer_id}`;
        const info = getContainerInfo(containerName);

        if (info.status !== 'running') continue;

        const startedAt = info.startedAt ? new Date(info.startedAt).getTime() : now;
        const idleMs = now - startedAt;

        if (idleMs < IDLE_INACTIVITY_MS) continue;

        console.log(`Cleanup: ${user.customer_id} idle ${Math.round(idleMs / 60000)}min — deprovisioning`);
        deprovisionUser(user.customer_id);
      } catch (e) {
        console.error(`Cleanup failed for ${user.customer_id}:`, e.message);
      }
    }
  } catch (e) {
    console.error('Cleanup interval error:', e.message);
  }
}

// ─── Start ───────────────────────────────────────────────────────────────

app.listen(PORT, '0.0.0.0', () => {
  console.log(`ClawCloud VPS running on http://0.0.0.0:${PORT}`);
  initializeCache();
  setInterval(cleanupIdleContainers, CLEANUP_INTERVAL_MS);
  console.log(`Idle cleanup: every ${CLEANUP_INTERVAL_MS / 60000}min, idle threshold ${IDLE_INACTIVITY_MS / 60000}min`);
});
