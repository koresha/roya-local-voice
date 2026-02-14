#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

echo "[setup] Preparing Roya local environment..."

if [[ ! -f .env ]]; then
  cp .env.example .env
  echo "[setup] Created .env from .env.example"
fi

generate_key() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex 32
  else
    node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
  fi
}

ensure_env_key() {
  local key
  key="$(generate_key)"

  awk -v generated_key="$key" '
    BEGIN { updated = 0 }
    /^ROYA_STORE_KEY=/ {
      if ($0 ~ /replace_with_a_long_random_secret/ || $0 ~ /^ROYA_STORE_KEY=$/) {
        print "ROYA_STORE_KEY=" generated_key
      } else {
        print $0
      }
      updated = 1
      next
    }
    { print }
    END {
      if (updated == 0) {
        print "ROYA_STORE_KEY=" generated_key
      }
    }
  ' .env > .env.tmp

  mv .env.tmp .env
}

ensure_env_key

echo "[setup] Installing npm dependencies..."
npm install

echo "[setup] Done."
echo "[setup] Next:"
echo "  1) npm run dev:secure"
echo "  2) or: source .env && npm run dev"
