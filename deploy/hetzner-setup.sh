#!/usr/bin/env bash
# One-command install/update of Felt on an Ubuntu/Debian server (e.g. Hetzner).
# Usage:  bash hetzner-setup.sh <admin-username> <admin-password>   (or set ADMIN_USERNAME / ADMIN_PASSWORD)
# Runs Felt as a systemd service on port 3100 and serves it over HTTPS via Caddy at https://<ip>.sslip.io
# (or set DOMAIN=poker.example.com). Re-run any time to update.
set -euo pipefail
ADMIN_USERNAME="${ADMIN_USERNAME:-${1:-house}}"; ADMIN_PASSWORD="${ADMIN_PASSWORD:-${2:-}}"
REPO="${REPO:-https://github.com/vladigan/felt-poker.git}"
DIR=/opt/felt; PORT="${PORT:-3100}"
IP=$(curl -4 -s https://ifconfig.me || hostname -I | awk '{print $1}')
DOMAIN="${DOMAIN:-${IP//./-}.sslip.io}"

if ! command -v node >/dev/null || [ "$(node -v | cut -c2- | cut -d. -f1)" -lt 20 ]; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash - && apt-get install -y nodejs
fi
apt-get install -y git build-essential >/dev/null
if [ -d "$DIR/.git" ]; then git -C "$DIR" pull --ff-only; else git clone "$REPO" "$DIR"; fi
cd "$DIR" && npm install --omit=dev
mkdir -p /var/lib/felt
id felt >/dev/null 2>&1 || useradd --system --home /var/lib/felt felt
chown -R felt:felt /var/lib/felt "$DIR"
git config --system --add safe.directory "$DIR" || true

ENVF=/etc/felt.env
if [ ! -f "$ENVF" ]; then
  [ -n "$ADMIN_PASSWORD" ] || { echo "Pass the admin password on first install"; exit 1; }
  printf 'PORT=%s\nDATA_DIR=/var/lib/felt\nADMIN_USERNAME=%s\nADMIN_PASSWORD=%s\nRAKE_PCT=5\nRAKE_CAP_BB=3\n# WEBHOOK_URL=\n' \
    "$PORT" "${ADMIN_USERNAME:-house}" "$ADMIN_PASSWORD" > "$ENVF"
  chmod 600 "$ENVF"
fi

cat > /etc/systemd/system/felt.service <<UNIT
[Unit]
Description=Felt poker
After=network.target
[Service]
EnvironmentFile=$ENVF
WorkingDirectory=$DIR
ExecStart=/usr/bin/node server.js
User=felt
Restart=always
[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload && systemctl enable --now felt && systemctl restart felt

if ! command -v caddy >/dev/null; then
  apt-get install -y debian-keyring debian-archive-keyring apt-transport-https curl gnupg >/dev/null
  curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/gpg.key | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt > /etc/apt/sources.list.d/caddy-stable.list
  apt-get update >/dev/null && apt-get install -y caddy
fi
mkdir -p /etc/caddy/conf.d
grep -q 'import conf.d' /etc/caddy/Caddyfile 2>/dev/null || echo 'import conf.d/*' >> /etc/caddy/Caddyfile
printf '%s {\n  reverse_proxy localhost:%s\n}\n' "$DOMAIN" "$PORT" > /etc/caddy/conf.d/felt.caddy
command -v ufw >/dev/null && ufw status | grep -q active && ufw allow 80,443/tcp || true
systemctl reload caddy || systemctl restart caddy
sleep 2; systemctl is-active felt && echo "Felt is live: https://$DOMAIN"
