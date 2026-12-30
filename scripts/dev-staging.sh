#!/usr/bin/env bash
# Run the app on this computer against the Redstring Cloud staging server.
#
#   npm run dev:staging
#   STAGING_URL=https://other-staging.example npm run dev:staging
#
# The staging server is set up once from the private redstring-cloud repo
# (STAGING.md there). It accepts the app at http://localhost:4001 only.
set -euo pipefail
STAGING_URL="${STAGING_URL:-https://accounts-staging.redstring.io}"
APP_PORT=4001
APP_DIR="$(cd "$(dirname "$0")/.." && pwd)"

if ! curl -fsS --max-time 10 "${STAGING_URL}/health" >/dev/null 2>&1; then
  echo "The staging server at ${STAGING_URL} isn't answering."
  echo "Set it up first: STAGING.md in redstring-cloud, then npm run smoke:staging there."
  exit 1
fi

cat <<INFO

  Redstring against staging: ${STAGING_URL}
  App: http://localhost:${APP_PORT}

  Sign in from Settings › Account. Universes you save to Redstring Cloud go
  to the staging R2 bucket, not production. Stop with Ctrl+C.

INFO

cd "${APP_DIR}"
VITE_ACCOUNTS_URL="${STAGING_URL}" exec npx vite --port "${APP_PORT}" --strictPort --open
