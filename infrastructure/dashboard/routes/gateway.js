/**
 * Gateway auth route — validates cookies for Caddy forward_auth.
 */

const express = require('express');
const router = express.Router();

const { verifyGatewaySession } = require('../lib/auth');
const { findUserByGatewayToken } = require('../lib/cache');

router.all('/validate', (req, res) => {
  const cookies = req.headers.cookie || '';
  const match = cookies.match(/gateway_session=([^;]+)/);
  const gatewayToken = verifyGatewaySession(match?.[1]);
  if (!gatewayToken) return res.status(401).send('Access denied');

  const user = findUserByGatewayToken(gatewayToken);
  if (!user) return res.status(401).send('Access denied');

  const { getCachedDefaults } = require('../lib/cache');
  const domain = getCachedDefaults().domain || 'localhost';
  const host = req.headers['x-forwarded-host'] || req.headers.host || '';
  const expectedHost = `${user.subdomain}.${domain}`;
  if (host !== expectedHost) return res.status(401).send('Access denied');

  res.status(200).send('OK');
});

module.exports = router;
