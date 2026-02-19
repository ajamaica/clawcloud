/**
 * Admin API routes — customer management, container control, settings.
 * Protected by basic auth middleware applied in server.js.
 */

const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const router = express.Router();

const { getCachedDefaults, writeDefaults, readDefaults, CUSTOMERS_DIR, getAllCachedUsers, findUserByCustomerId, uncacheUser, cacheUser } = require('../lib/cache');
const { getContainerInfo, startContainer, stopContainer, restartContainerByName, removeContainer, getLogs, getMemoryInfo, getDiskInfo, getRunningContainerCount } = require('../lib/docker');
const { regenerateCaddy } = require('../lib/caddy');
const { provisionCustomer } = require('./provision');

// ─── Input validation helpers ────────────────────────────────────────────

const CUSTOMER_ID_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;

/** Validate customer ID format and resolve a safe config path within CUSTOMERS_DIR. */
function safeCustomerPath(customerId, ...segments) {
  if (!CUSTOMER_ID_RE.test(customerId)) return null;
  const full = path.resolve(path.join(CUSTOMERS_DIR, customerId, ...segments));
  const base = path.resolve(CUSTOMERS_DIR);
  if (!full.startsWith(base + path.sep)) return null;
  return full;
}

// ─── Health ───────────────────────────────────────────────────────────────

router.get('/health', (req, res) => {
  res.json({
    memory: getMemoryInfo(),
    disk: getDiskInfo(),
    containersRunning: getRunningContainerCount(),
  });
});

// ─── Customer management ──────────────────────────────────────────────────

router.get('/customers', (req, res) => {
  const users = getAllCachedUsers();
  const customers = users.map(u => {
    const info = getContainerInfo(u.container_name || `clawcloud-${u.customer_id}`);
    return {
      id: u.customer_id,
      container: u.container_name || `clawcloud-${u.customer_id}`,
      status: info.status,
      startedAt: info.startedAt,
      model: u.model || '?',
      created: u.created_at || '?',
      image: u.docker_image || info.image || '?',
      port: u.container_port || null,
      subdomain: u.subdomain ? `${u.subdomain}.${getCachedDefaults().domain || 'localhost'}` : null,
    };
  });
  res.json(customers);
});

router.post('/customers', (req, res) => {
  const { customerId, botToken, appToken } = req.body;
  if (!customerId || !botToken || !appToken) {
    return res.status(400).json({ error: 'customerId, botToken, and appToken are required' });
  }
  if (!/^[a-z0-9][a-z0-9-]*[a-z0-9]$/.test(customerId)) {
    return res.status(400).json({ error: 'Customer ID must be lowercase alphanumeric with hyphens, min 2 chars' });
  }
  if (!botToken.startsWith('xoxb-')) return res.status(400).json({ error: 'Bot token must start with xoxb-' });
  if (!appToken.startsWith('xapp-')) return res.status(400).json({ error: 'App token must start with xapp-' });

  const customerDir = path.join(CUSTOMERS_DIR, customerId);
  if (fs.existsSync(customerDir)) {
    return res.status(409).json({ error: `Customer '${customerId}' already exists` });
  }

  try {
    const defaults = getCachedDefaults();
    const gatewayToken = crypto.randomBytes(16).toString('hex');
    const { hostPort, subdomain, containerName, dockerImage } = provisionCustomer({
      customerId,
      template: 'openclaw.json.template',
      extraReplacements: { APP_TOKEN: appToken, BOT_TOKEN: botToken },
      gatewayToken,
    });

    cacheUser({
      customer_id: customerId,
      agent_name: customerId,
      subdomain,
      gateway_token: gatewayToken,
      container_port: hostPort,
      container_name: containerName,
      docker_image: dockerImage,
      model: defaults.model,
      container_status: 'running',
      created_at: new Date().toISOString(),
    });
    regenerateCaddy();

    res.json({ success: true, customerId, container: `clawcloud-${customerId}`, port: hostPort, subdomain: `${subdomain}.${defaults.domain || 'localhost'}` });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.delete('/customers/:id', async (req, res) => {
  const customerId = req.params.id;
  const user = findUserByCustomerId(customerId);
  if (!user) return res.status(404).json({ error: 'Customer not found' });

  try {
    await deprovisionUser(customerId);
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ─── Container actions ────────────────────────────────────────────────────

router.post('/customers/:id/stop', (req, res) => {
  const user = findUserByCustomerId(req.params.id);
  if (!user) return res.status(404).json({ error: 'Customer not found' });
  stopContainer(user.container_name || `clawcloud-${req.params.id}`);
  res.json({ success: true, status: 'stopped' });
});

router.post('/customers/:id/start', (req, res) => {
  const user = findUserByCustomerId(req.params.id);
  if (!user) return res.status(404).json({ error: 'Customer not found' });
  startContainer(user.container_name || `clawcloud-${req.params.id}`);
  res.json({ success: true, status: 'running' });
});

router.post('/customers/:id/restart', (req, res) => {
  const user = findUserByCustomerId(req.params.id);
  if (!user) return res.status(404).json({ error: 'Customer not found' });
  restartContainerByName(user.container_name || `clawcloud-${req.params.id}`);
  res.json({ success: true, status: 'running' });
});

router.get('/customers/:id/logs', (req, res) => {
  const user = findUserByCustomerId(req.params.id);
  if (!user) return res.status(404).json({ error: 'Customer not found' });
  const lines = Math.max(1, Math.min(parseInt(req.query.lines) || 100, 1000));
  const logs = getLogs(user.container_name || `clawcloud-${req.params.id}`, lines);
  res.json({ logs });
});

// ─── Config ───────────────────────────────────────────────────────────────

router.get('/customers/:id/config', (req, res) => {
  const configPath = safeCustomerPath(req.params.id, 'openclaw.json');
  if (!configPath) return res.status(400).json({ error: 'Invalid customer ID' });
  try {
    const config = fs.readFileSync(configPath, 'utf8');
    res.json({ config });
  } catch (e) {
    if (e.code === 'ENOENT') return res.status(404).json({ error: 'Config not found' });
    res.status(500).json({ error: 'Failed to read config' });
  }
});

router.put('/customers/:id/config', (req, res) => {
  const configPath = safeCustomerPath(req.params.id, 'openclaw.json');
  if (!configPath) return res.status(400).json({ error: 'Invalid customer ID' });
  if (!req.body.config || typeof req.body.config !== 'string') {
    return res.status(400).json({ error: 'config field is required' });
  }
  if (req.body.config.length > 1024 * 1024) {
    return res.status(413).json({ error: 'Config too large (max 1MB)' });
  }
  try {
    JSON.parse(req.body.config);
  } catch (e) {
    return res.status(400).json({ error: 'Invalid JSON: ' + e.message });
  }
  try {
    fs.writeFileSync(configPath, req.body.config);
    res.json({ success: true });
  } catch (e) {
    if (e.code === 'ENOENT') return res.status(404).json({ error: 'Config not found' });
    res.status(500).json({ error: 'Failed to write config' });
  }
});

// ─── Settings ─────────────────────────────────────────────────────────────

router.get('/settings', (req, res) => {
  const defaults = getCachedDefaults();
  const masked = { ...defaults };
  const keysToMask = ['openrouterKey'];
  for (const k of keysToMask) {
    if (masked[k] && masked[k].length > 14) {
      masked[k] = masked[k].substring(0, 10) + '...' + masked[k].slice(-4);
    }
  }
  res.json(masked);
});

router.put('/settings', (req, res) => {
  const current = readDefaults();
  const updates = req.body;
  const allowed = ['model', 'maxConcurrent', 'subagentMaxConcurrent', 'dockerImage', 'adminPassword', 'openrouterKey', 'domain'];
  for (const key of allowed) {
    if (updates[key] !== undefined) current[key] = updates[key];
  }
  writeDefaults(current);
  res.json({ success: true });
});

// ─── Caddy ────────────────────────────────────────────────────────────────

router.post('/caddy/regenerate', (req, res) => {
  regenerateCaddy();
  res.json({ success: true });
});

router.get('/customers/:id/subdomain', (req, res) => {
  const user = findUserByCustomerId(req.params.id);
  if (!user) return res.status(404).json({ error: 'Customer not found' });
  res.json({
    subdomain: user.subdomain ? `${user.subdomain}.${getCachedDefaults().domain || 'localhost'}` : null,
    port: user.container_port || null,
  });
});

// ─── Deprovision ──────────────────────────────────────────────────────────

function deprovisionUser(customerId) {
  if (!CUSTOMER_ID_RE.test(customerId)) throw new Error('Invalid customer ID');
  const user = findUserByCustomerId(customerId);
  const containerName = user?.container_name || `clawcloud-${customerId}`;
  console.log(`Deprovisioning: ${customerId} (${containerName})`);

  removeContainer(containerName);

  const customerDir = safeCustomerPath(customerId);
  if (customerDir && fs.existsSync(customerDir)) {
    const archiveDir = path.join(CUSTOMERS_DIR, `_archived_${customerId}_${Date.now()}`);
    fs.renameSync(customerDir, archiveDir);
  }

  uncacheUser(customerId);
  regenerateCaddy();

  console.log(`Deprovisioned ${customerId}`);
}

module.exports = router;
module.exports.deprovisionUser = deprovisionUser;
