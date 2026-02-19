/**
 * Provisioning routes — creates new agent containers.
 */

const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const router = express.Router();

const { requireAdmin } = require('../lib/auth');
const { getCachedDefaults, CUSTOMERS_DIR, TEMPLATES_DIR, PORT_START, cacheUser, getAllCachedUsers } = require('../lib/cache');
const { removeContainer, containerExists, runContainer } = require('../lib/docker');
const { regenerateCaddy } = require('../lib/caddy');

// ─── Device pairing auto-approval ─────────────────────────────────────────

function autoApproveDevicePairing(customerId) {
  const devicesDir = path.join(CUSTOMERS_DIR, customerId, 'devices');
  const pendingPath = path.join(devicesDir, 'pending.json');
  const pairedPath = path.join(devicesDir, 'paired.json');

  try {
    if (!fs.existsSync(pendingPath)) return;
    const pending = JSON.parse(fs.readFileSync(pendingPath, 'utf8'));
    if (!pending || Object.keys(pending).length === 0) return;

    let paired = {};
    try { paired = JSON.parse(fs.readFileSync(pairedPath, 'utf8')); } catch {}

    const now = Date.now();
    for (const [, req] of Object.entries(pending)) {
      const role = req.role || 'operator';
      const scopes = req.scopes || ['operator.admin', 'operator.approvals', 'operator.pairing'];
      paired[req.deviceId] = {
        deviceId: req.deviceId, publicKey: req.publicKey,
        displayName: req.displayName, platform: req.platform,
        clientId: req.clientId, clientMode: req.clientMode,
        role, roles: req.roles || [role], scopes,
        remoteIp: req.remoteIp,
        tokens: { [role]: { token: crypto.randomUUID().replace(/-/g, ''), role, scopes, createdAtMs: now } },
        createdAtMs: now, approvedAtMs: now,
      };
    }

    fs.writeFileSync(pairedPath, JSON.stringify(paired, null, 2));
    fs.writeFileSync(pendingPath, JSON.stringify({}, null, 2));
    spawnSync('chown', ['1000:1000', pairedPath, pendingPath], { timeout: 5000 });
  } catch (e) {
    console.error(`Auto-approve pairing for ${customerId}:`, e.message);
  }
}

// Retry auto-approval 5 times at staggered intervals (8s–60s) because newly
// provisioned containers take variable time to start and write pending.json.
// A single attempt would miss devices that register after initial boot delay.
function scheduleAutoApproval(customerId) {
  for (const delay of [8000, 15000, 30000, 45000, 60000]) {
    setTimeout(() => autoApproveDevicePairing(customerId), delay);
  }
}

// ─── Port allocation ──────────────────────────────────────────────────────

function nextPort() {
  const users = getAllCachedUsers();
  const usedPorts = new Set(users.map(u => u.container_port).filter(Boolean));
  let port = PORT_START;
  while (usedPorts.has(port)) port++;
  return port;
}

// ─── Core provisioning logic ──────────────────────────────────────────────

function provisionCustomer({ customerId, template, extraReplacements = {}, gatewayToken }) {
  const defaults = getCachedDefaults();
  const customerDir = path.join(CUSTOMERS_DIR, customerId);
  const containerName = `clawcloud-${customerId}`;

  // Create directories
  fs.mkdirSync(path.join(customerDir, 'workspace'), { recursive: true });
  fs.mkdirSync(path.join(customerDir, 'agents', 'main', 'agent'), { recursive: true });

  // Write openclaw.json from template.
  // Values are JSON-escaped so characters like " and \ don't break the JSON structure.
  // JSON.stringify adds surrounding quotes — .slice(1, -1) strips them, leaving only
  // the escaped interior (e.g. \" for quotes, \\ for backslashes).
  const jsonEscape = (v) => JSON.stringify(String(v)).slice(1, -1);

  let config = fs.readFileSync(path.join(TEMPLATES_DIR, template), 'utf8');
  config = config.replace(/\{\{MODEL\}\}/g, jsonEscape(defaults.model));
  config = config.replace(/\{\{MAX_CONCURRENT\}\}/g, String(defaults.maxConcurrent));
  config = config.replace(/\{\{SUBAGENT_MAX_CONCURRENT\}\}/g, String(defaults.subagentMaxConcurrent));
  config = config.replace(/\{\{GATEWAY_TOKEN\}\}/g, jsonEscape(gatewayToken));
  config = config.replace(/\{\{CUSTOMER_ID\}\}/g, jsonEscape(customerId));
  config = config.replace(/\{\{DOMAIN\}\}/g, jsonEscape(defaults.domain || 'localhost'));
  for (const [placeholder, value] of Object.entries(extraReplacements)) {
    config = config.replace(new RegExp(`\\{\\{${placeholder}\\}\\}`, 'g'), jsonEscape(value));
  }
  fs.writeFileSync(path.join(customerDir, 'openclaw.json'), config);

  // Write auth-profiles.json with the real OpenRouter API key.
  const authProfileData = {
    version: 1,
    profiles: {
      'openrouter:default': {
        type: 'api_key',
        provider: 'openrouter',
        key: defaults.openrouterKey || '',
      },
    },
    lastGood: { openrouter: 'openrouter:default' },
  };
  fs.writeFileSync(
    path.join(customerDir, 'agents', 'main', 'agent', 'auth-profiles.json'),
    JSON.stringify(authProfileData, null, 2)
  );

  // Fix ownership
  spawnSync('chown', ['-R', '1000:1000', customerDir], { timeout: 5000 });

  // Allocate port & start container
  const hostPort = nextPort();
  const subdomain = `agent-${customerId}`;
  const dockerImage = defaults.dockerImage || 'ghcr.io/openclaw/openclaw:latest';

  runContainer({ containerName, hostPort, customerDir, dockerImage });

  return { containerName, hostPort, subdomain, dockerImage };
}

// ─── Routes ───────────────────────────────────────────────────────────────

router.post('/api/provision', requireAdmin, async (req, res) => {
  const { agentName, existingCustomerId } = req.body;

  if (!agentName) {
    return res.status(400).json({ error: 'agentName is required' });
  }
  if (agentName.trim().length === 0) {
    return res.status(400).json({ error: 'Agent name cannot be empty' });
  }

  let customerId;
  if (existingCustomerId) {
    // Validate to prevent shell injection — must match safe customer ID pattern
    if (!/^[a-z0-9][a-z0-9-]*[a-z0-9]$/.test(existingCustomerId) && !/^[a-z0-9]$/.test(existingCustomerId)) {
      return res.status(400).json({ error: 'Invalid customer ID format' });
    }
    customerId = existingCustomerId;
    const containerName = `clawcloud-${customerId}`;
    removeContainer(containerName);
    const customerDir = path.join(CUSTOMERS_DIR, customerId);
    if (fs.existsSync(customerDir)) {
      const archiveDir = path.join(CUSTOMERS_DIR, `_archived_${customerId}_${Date.now()}`);
      fs.renameSync(customerDir, archiveDir);
    }
  } else {
    const randomSuffix = crypto.randomBytes(2).toString('hex');
    customerId = agentName.toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '') + '-' + randomSuffix;
    const customerDir = path.join(CUSTOMERS_DIR, customerId);
    if (fs.existsSync(customerDir)) {
      return res.status(409).json({ error: 'Customer directory already exists' });
    }
    if (containerExists(`clawcloud-${customerId}`)) {
      return res.status(409).json({ error: `Container already exists` });
    }
  }

  const gatewayToken = crypto.randomBytes(16).toString('hex');

  try {
    const { subdomain, hostPort, containerName, dockerImage } = provisionCustomer({
      customerId,
      template: 'openclaw-web.json.template',
      gatewayToken,
    });

    const defaults = getCachedDefaults();

    const profile = {
      agent_name: agentName,
      customer_id: customerId,
      subdomain,
      gateway_token: gatewayToken,
      container_port: hostPort,
      container_name: containerName,
      docker_image: dockerImage,
      model: defaults.model,
      container_status: 'running',
      created_at: new Date().toISOString(),
    };

    // Cache + auto-persist to disk
    cacheUser(profile);

    // Regenerate Caddy with new user
    regenerateCaddy();
    scheduleAutoApproval(customerId);

    res.json({
      success: true,
      customerId,
      subdomain: `${subdomain}.${defaults.domain || 'localhost'}`,
      gatewayToken,
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

module.exports = router;
module.exports.scheduleAutoApproval = scheduleAutoApproval;
module.exports.provisionCustomer = provisionCustomer;
