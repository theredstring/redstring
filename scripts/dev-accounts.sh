#!/usr/bin/env bash
#
# Try accounts locally: starts the Redstring Cloud test server (fake Google,
# GitHub and Stripe, local database and storage) and this app pointed at it,
# then opens the browser. Nothing leaves your machine. Ctrl-C stops both.
#
#   npm run dev:accounts            # fake sign-in (test people Ada and Bob)
#   npm run dev:accounts -- --real  # your real Google and GitHub sign-in, still all local
#
# --real needs wrangler.local.toml and .dev.vars in redstring-cloud, with the
# client IDs and secrets of your own OAuth apps (REAL_SIGN_IN.md).
#
# The server is the private redstring-cloud repo. It's looked for next to this
# one (../redstring-cloud); set REDSTRING_CLOUD_DIR to use another folder.
set -euo pipefail

cd "$(dirname "$0")/.."
APP_DIR="${PWD}"
CLOUD_DIR="${REDSTRING_CLOUD_DIR:-${APP_DIR}/../redstring-cloud}"
REAL=0
[ "${1:-}" = "--real" ] && REAL=1
if [ "${REAL}" = 1 ]; then SERVER_PORT=8787; else SERVER_PORT=8788; fi
APP_PORT=4001
SERVER_URL="http://localhost:${SERVER_PORT}"
APP_URL="http://localhost:${APP_PORT}"
LOG_DIR="${TMPDIR:-/tmp}/redstring-dev-accounts"
mkdir -p "${LOG_DIR}"
SERVER_LOG="${LOG_DIR}/server.log"

red() { printf '\033[31m%s\033[0m\n' "$*"; }
bold() { printf '\033[1m%s\033[0m\n' "$*"; }
fail() { red "✗ $*"; exit 1; }

# --- Checks ----------------------------------------------------------------
[ -d "${CLOUD_DIR}" ] || fail "No accounts server at ${CLOUD_DIR}. Put redstring-cloud next to this repo, or run with REDSTRING_CLOUD_DIR=/path/to/redstring-cloud."
[ -f "${CLOUD_DIR}/wrangler.e2e.toml" ] || fail "${CLOUD_DIR} doesn't look like redstring-cloud (no wrangler.e2e.toml)."
if [ "${REAL}" = 1 ]; then
  [ -f "${CLOUD_DIR}/wrangler.local.toml" ] || fail "--real needs ${CLOUD_DIR}/wrangler.local.toml. See REAL_SIGN_IN.md."
  [ -f "${CLOUD_DIR}/.dev.vars" ] || fail "--real needs ${CLOUD_DIR}/.dev.vars with your Google and GitHub client IDs and secrets. See REAL_SIGN_IN.md."
fi
[ -d "${CLOUD_DIR}/node_modules" ] || fail "The server's packages aren't installed. Run: (cd \"${CLOUD_DIR}\" && npm ci)"
[ -d "${APP_DIR}/node_modules" ] || fail "This app's packages aren't installed. Run: npm ci"

port_busy() { lsof -nP -iTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1; }
port_busy "${SERVER_PORT}" && fail "Port ${SERVER_PORT} is already in use (another accounts server?). Stop it and try again."
port_busy "${APP_PORT}" && fail "Port ${APP_PORT} is already in use (another Redstring dev server?). Sign-in only returns to ${APP_URL}, so stop it and try again."

# --- Stop both on exit -----------------------------------------------------
PIDS=()
cleanup() {
  trap - INT TERM EXIT
  echo
  bold "Stopping…"
  for pid in "${PIDS[@]:-}"; do
    [ -n "$pid" ] && kill -- -"$pid" 2>/dev/null || kill "$pid" 2>/dev/null || true
  done
  wait 2>/dev/null || true
}
trap cleanup INT TERM EXIT

# Run a command in its own process group, so Ctrl-C stops everything it starts.
start_group() {
  if command -v setsid >/dev/null 2>&1; then setsid "$@" & else set -m; "$@" & set +m; fi
  PIDS+=("$!")
}

# --- Server ----------------------------------------------------------------
export WRANGLER_SEND_METRICS=false
bold "Preparing the local accounts database…"
# Fake mode serves test Stripe's checkout and billing portal from the local
# server, so paying and cancelling can be clicked through by hand.
if [ "${REAL}" = 1 ]; then MIGRATE=db:migrate:local; SERVE="dev:local"; else MIGRATE=db:migrate:e2e; SERVE="dev:e2e -- --var FAKE_STRIPE_PAGES:local"; fi
(cd "${CLOUD_DIR}" && echo y | npm run --silent "${MIGRATE}" >"${LOG_DIR}/migrate.log" 2>&1) \
  || fail "Database setup failed. Details: ${LOG_DIR}/migrate.log"

bold "Starting the accounts server on ${SERVER_URL}…"
start_group bash -c "cd \"${CLOUD_DIR}\" && exec npm run --silent ${SERVE} >\"${SERVER_LOG}\" 2>&1"

for _ in $(seq 1 60); do
  curl -fsS "${SERVER_URL}/health" >/dev/null 2>&1 && break
  sleep 1
done
curl -fsS "${SERVER_URL}/health" >/dev/null 2>&1 || fail "The accounts server didn't start within a minute. Details: ${SERVER_LOG}"

FREE_MB=$(curl -fsS "${SERVER_URL}/v1/config" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const p=JSON.parse(s).plans.find(x=>x.id==="free");console.log(Math.round(p.max_bytes/1048576))}catch{console.log("?")}})')

# --- App -------------------------------------------------------------------
bold "Starting Redstring on ${APP_URL}…"
start_group bash -c "cd \"${APP_DIR}\" && VITE_ACCOUNTS_URL=\"${SERVER_URL}\" exec npx vite --port ${APP_PORT} --strictPort"

for _ in $(seq 1 90); do
  curl -fsS "${APP_URL}" >/dev/null 2>&1 && break
  sleep 1
done
curl -fsS "${APP_URL}" >/dev/null 2>&1 || fail "Redstring didn't start within 90 seconds."

if command -v open >/dev/null 2>&1; then open "${APP_URL}"; elif command -v xdg-open >/dev/null 2>&1; then xdg-open "${APP_URL}" >/dev/null 2>&1; fi

echo
bold "Ready: ${APP_URL}"
if [ "${REAL}" = 1 ]; then
cat <<EOF

  Real sign-in: Continue with Google or GitHub goes to Google's or GitHub's
  own page and signs you in with your account. Accounts, universes and
  sessions stay in this machine's local database (redstring-cloud/.wrangler).
  Payments are off in this mode.

  Free plan on this server: ${FREE_MB} MB.

EOF
else
cat <<EOF

  Settings › Account (or onboarding, after the download step):
    Continue with Google or GitHub opens a fake sign-in page.
    Pick "Continue as Ada" or "Continue as Bob" (two separate test people).
    "Cancel" tests a cancelled sign-in.

  Redstring Cloud slot: open a universe's Storage in the left panel and
  press Save here. Source of Truth makes the cloud its primary, and the
  History button lists earlier versions to restore or open as a copy.
  Signing out asks whether to keep or remove your cloud universes here.
  Ada and Bob can't see or save each other's cloud universes.

  To link: sign in with Google, then press Link next to GitHub in
  Sign-in methods. A GitHub test person who already has their own account
  shows the "already signs in to a different account" refusal.

  Plans: Get Cloud opens a test checkout page; press Pay (test). Manage
  billing opens a test portal where Cancel plan (test) drops you to Free.
  Free plan on this server: ${FREE_MB} MB.

  What the server holds right now (accounts, plans, usage):
    (cd "${CLOUD_DIR}" && npm run inspect:e2e)
  Run the hourly cleanup the hosted server does (it sends due notices and
  deletes read-only universes whose time is up):
    curl -X POST "${SERVER_URL}/__fake/sweep"
  A downgrade: with Cloud and three universes, Cancel plan in the test
  portal. Settings › Account then asks which universe keeps Cloud.
  Move the server's clock forward 183 days (any number of days works):
    curl -X POST "${SERVER_URL}/__fake/clock" -H 'Content-Type: application/json' -d '{"advance_ms": 15811200000}'
  Back to now:
    curl -X POST "${SERVER_URL}/__fake/clock" -H 'Content-Type: application/json' -d '{"reset": true}'
  Emails the server would have sent (nothing is really sent):
    curl "${SERVER_URL}/__fake/outbox"
  Make email fail, to see that nothing is deleted then (and "ok" to undo):
    curl -X POST "${SERVER_URL}/__fake/email" -H 'Content-Type: application/json' -d '{"mode": "down"}'

EOF
fi
cat <<EOF
  Server log: ${SERVER_LOG}
  Ctrl-C stops both.

EOF

wait
