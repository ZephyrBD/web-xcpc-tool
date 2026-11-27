#!/usr/bin/env bash
# Web XCPC Tool (TS) quick start: install deps and run the server.
# The admin console's assets are embedded at build time, so there is no
# separate frontend build step.
set -euo pipefail
cd "$(dirname "$0")/../.."

if ! command -v bun >/dev/null 2>&1; then
  echo "Bun is not installed. See script/deploy/deploy.md" >&2
  exit 1
fi

cd apps/server
bun install
exec bun run src/index.ts