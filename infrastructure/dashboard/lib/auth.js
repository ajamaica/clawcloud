/**
 * Authentication middleware.
 * Gateway cookie verification (HMAC) and admin basic auth.
 */

const crypto = require('crypto');
const { getCachedDefaults } = require('./cache');

/** Verify a gateway_session HMAC cookie. Returns the gateway token or null. */
function verifyGatewaySession(cookie) {
  if (!cookie) return null;
  const dot = cookie.indexOf('.');
  if (dot === -1) return null;
  const payload = cookie.slice(0, dot);
  const sig = cookie.slice(dot + 1);
  const secret = process.env.VPS_SHARED_SECRET || '';
  if (!secret) return null;
  const expected = crypto.createHmac('sha256', secret).update(payload).digest('hex').slice(0, 32);
  if (sig.length !== expected.length) return null;
  try {
    if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  } catch { return null; }
  try {
    const { t, e } = JSON.parse(Buffer.from(payload, 'base64url').toString());
    if (Date.now() > e) return null;
    return t;
  } catch { return null; }
}

/** Admin basic auth middleware. */
function requireAdmin(req, res, next) {
  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith('Basic ')) {
    res.setHeader('WWW-Authenticate', 'Basic realm="ClawCloud Admin"');
    return res.status(401).send('Authentication required');
  }
  const decoded = Buffer.from(auth.split(' ')[1], 'base64').toString();
  const colon = decoded.indexOf(':');
  const user = decoded.substring(0, colon);
  const pass = decoded.substring(colon + 1);
  const defaults = getCachedDefaults();
  if (!defaults.adminPassword) {
    return res.status(500).send('Admin password not configured in defaults.json');
  }
  // Timing-safe comparison for both username and password to prevent timing attacks.
  try {
    const userBuf = Buffer.from(user);
    const expectedUser = Buffer.from('admin');
    const passBuf = Buffer.from(pass);
    const expectedPass = Buffer.from(defaults.adminPassword);
    const userMatch = userBuf.length === expectedUser.length && crypto.timingSafeEqual(userBuf, expectedUser);
    const passMatch = passBuf.length === expectedPass.length && crypto.timingSafeEqual(passBuf, expectedPass);
    if (!userMatch || !passMatch) {
      res.setHeader('WWW-Authenticate', 'Basic realm="ClawCloud Admin"');
      return res.status(401).send('Invalid credentials');
    }
  } catch {
    res.setHeader('WWW-Authenticate', 'Basic realm="ClawCloud Admin"');
    return res.status(401).send('Invalid credentials');
  }
  next();
}

module.exports = { requireAdmin, verifyGatewaySession };
