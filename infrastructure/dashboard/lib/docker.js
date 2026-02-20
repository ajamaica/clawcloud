/**
 * Docker container management helpers.
 * Uses spawnSync with array arguments to prevent shell injection.
 */

const { spawnSync } = require('child_process');

/** Check if Docker is available on this host. */
let _dockerAvailable = null;
function isDockerAvailable() {
  if (_dockerAvailable !== null) return _dockerAvailable;
  try {
    const result = spawnSync('docker', ['info'], { encoding: 'utf8', timeout: 5000 });
    _dockerAvailable = result.status === 0;
  } catch {
    _dockerAvailable = false;
  }
  if (!_dockerAvailable) console.warn('Docker not available — container operations will be no-ops');
  return _dockerAvailable;
}

/** Run a docker command with array args (no shell interpolation). */
function dockerSpawn(args, timeout = 15000) {
  if (!isDockerAvailable()) throw new Error('Docker is not available on this host');
  const result = spawnSync('docker', args, {
    encoding: 'utf8',
    timeout,
    maxBuffer: 10 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  return (result.stdout || '').trim();
}

/** Run a host command with array args (no shell interpolation). */
function hostSpawn(cmd, args, timeout = 15000) {
  const result = spawnSync(cmd, args, { encoding: 'utf8', timeout });
  return (result.stdout || '').trim();
}

/** Get system memory info via /proc/meminfo (no shell needed). */
function getMemoryInfo() {
  try {
    const out = hostSpawn('cat', ['/proc/meminfo']);
    const total = parseInt((out.match(/MemTotal:\s+(\d+)/) || [])[1]) || 0;
    const available = parseInt((out.match(/MemAvailable:\s+(\d+)/) || [])[1]) || 0;
    const totalMB = Math.round(total / 1024);
    const availableMB = Math.round(available / 1024);
    return { totalMB, usedMB: totalMB - availableMB, availableMB };
  } catch {
    return { totalMB: 0, usedMB: 0, availableMB: 0 };
  }
}

/** Get disk usage via df with safe args. */
function getDiskInfo() {
  try {
    const out = hostSpawn('df', ['-h', '/']);
    const lines = out.split('\n');
    if (lines.length < 2) return { total: '?', used: '?', percent: '?' };
    const parts = lines[1].split(/\s+/);
    return { total: parts[1] || '?', used: parts[2] || '?', percent: parts[4] || '?' };
  } catch {
    return { total: '?', used: '?', percent: '?' };
  }
}

/** Count running Docker containers. */
function getRunningContainerCount() {
  try {
    const out = dockerSpawn(['ps', '-q'], 5000);
    return out ? out.split('\n').length : 0;
  } catch {
    return 0;
  }
}

function getContainerInfo(containerName) {
  try {
    const fmt = '{{.State.Status}}\t{{.State.StartedAt}}\t{{.Config.Image}}';
    const out = dockerSpawn(['inspect', '--format', fmt, containerName], 5000);
    const [status, startedAt, image] = out.split('\t');
    return { status, startedAt, image };
  } catch {
    return { status: 'not found', startedAt: null, image: null };
  }
}

function containerExists(containerName) {
  try {
    const out = dockerSpawn([
      'ps', '-a', '--filter', `name=^${containerName}$`, '--format', '{{.Names}}'
    ], 5000);
    return out === containerName;
  } catch {
    return false;
  }
}

function startContainer(containerName) {
  return dockerSpawn(['start', containerName]);
}

function stopContainer(containerName) {
  return dockerSpawn(['stop', containerName]);
}

function restartContainerByName(containerName) {
  return dockerSpawn(['restart', containerName]);
}

function removeContainer(containerName) {
  try { dockerSpawn(['stop', containerName]); } catch {}
  try { dockerSpawn(['rm', containerName]); } catch {}
}

function getLogs(containerName, lines = 100) {
  try {
    return dockerSpawn(['logs', '--tail', String(lines), containerName]);
  } catch {
    return '';
  }
}

function runContainer({ containerName, hostPort, customerDir, dockerImage }) {
  return dockerSpawn([
    'run', '-d',
    '--name', containerName,
    '--restart', 'unless-stopped',
    '-p', `${hostPort}:18789`,
    '-v', `${customerDir}:/home/node/.openclaw`,
    '-v', `${customerDir}/workspace:/home/node/.openclaw/workspace`,
    dockerImage,
  ]);
}

module.exports = {
  getContainerInfo, containerExists,
  startContainer, stopContainer, restartContainerByName, removeContainer,
  getLogs, runContainer,
  getMemoryInfo, getDiskInfo, getRunningContainerCount,
};
