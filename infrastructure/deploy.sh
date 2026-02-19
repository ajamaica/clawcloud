#!/usr/bin/env bash
set -euo pipefail

# Deploy infrastructure files to VPS
# Run from local Mac: ./infrastructure/deploy.sh

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
VPS_HOST="${VPS_HOST:?Set VPS_HOST (e.g. root@your-vps-ip)}"
VPS_KEY="${VPS_KEY:-${HOME}/.ssh/clawcloud_vps}"
VPS_DIR="/data/clawcloud"
DASHBOARD_DIR="${VPS_DIR}/dashboard"

echo "==> Deploying infrastructure to VPS..."

# Ensure base directory exists on VPS
ssh -i "${VPS_KEY}" "${VPS_HOST}" "mkdir -p ${VPS_DIR}/templates ${VPS_DIR}/customers ${DASHBOARD_DIR}"

# Sync templates (NOT defaults.json — VPS has real API keys)
rsync -avz --progress \
  -e "ssh -i ${VPS_KEY}" \
  "${SCRIPT_DIR}/templates/" \
  "${VPS_HOST}:${VPS_DIR}/templates/"

# Sync dashboard
rsync -avz --progress --delete --exclude='node_modules' \
  -e "ssh -i ${VPS_KEY}" \
  "${SCRIPT_DIR}/dashboard/" \
  "${VPS_HOST}:${DASHBOARD_DIR}/"

# ─── Pull Docker image ────────────────────────────────────────────────────
echo "==> Pulling OpenClaw Docker image on VPS..."
ssh -i "${VPS_KEY}" "${VPS_HOST}" "docker pull ghcr.io/openclaw/openclaw:latest"

# ─── Install deps and restart dashboard ───────────────────────────────────
echo "==> Setting up dashboard on VPS..."
ssh -i "${VPS_KEY}" "${VPS_HOST}" "cd ${DASHBOARD_DIR} && npm install --production 2>&1 | tail -3"

# Write shared secret to a root-only environment file (not world-readable like systemd units)
ssh -i "${VPS_KEY}" "${VPS_HOST}" "printf 'VPS_SHARED_SECRET=%s\n' '${VPS_SHARED_SECRET:?Set VPS_SHARED_SECRET env var}' > ${VPS_DIR}/.env && chmod 600 ${VPS_DIR}/.env"

# Create systemd service
ssh -i "${VPS_KEY}" "${VPS_HOST}" "cat > /etc/systemd/system/clawcloud-dashboard.service << 'SERVICEEOF'
[Unit]
Description=ClawCloud Admin Dashboard
After=network.target docker.service

[Service]
Type=simple
WorkingDirectory=/data/clawcloud/dashboard
ExecStart=/usr/bin/node server.js
Restart=always
RestartSec=5
Environment=NODE_ENV=production
EnvironmentFile=/data/clawcloud/.env

[Install]
WantedBy=multi-user.target
SERVICEEOF
systemctl daemon-reload && systemctl enable clawcloud-dashboard && systemctl restart clawcloud-dashboard"

echo ""
echo "==> Deployed successfully!"
echo ""
echo "  Dashboard:  https://admin.\${DOMAIN}"
echo "  Login:      admin / (see defaults.json adminPassword)"
echo ""
echo "  SSH in:     ssh -i ${VPS_KEY} ${VPS_HOST}"
echo ""
