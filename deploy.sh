#!/usr/bin/env bash
#
# Deploy the FAMRIX backend for THIS checkout.
# Run from the project root on the server (as the site user):
#   ./deploy.sh           pull, install, build, migrate, start/reload PM2
#   ./deploy.sh --seed    same, then run the seeders (first install of a new database)
#
# Which environment / client this is comes from the checkout itself:
#   - the git branch the site tracks (Sami: `main` / `QC`; mobrix: `mobrix-prod` / `mobrix-qc`)
#   - the site's own `.env` (NODE_ENV, PORT, DB_*, JWT_*, CORS_ORIGINS, PM2_APP_NAME,
#     DEPLOY_BRANCH, SEED_* ...)
# Migrations run as a controlled step here - never automatically inside the app.
#
set -euo pipefail

SEED=0
for arg in "$@"; do
  case "$arg" in
    --seed) SEED=1 ;;
    *) echo "x Unknown option: $arg (use --seed)"; exit 1 ;;
  esac
done

[[ -f .env ]] || { echo "x No .env in $(pwd) - create it from .env.example first"; exit 1; }

# Last value of KEY in .env (quotes and spaces stripped), empty if absent.
env_get() { grep -E "^$1=" .env | tail -1 | cut -d= -f2- | tr -d '[:space:]"'"'" || true; }

NODE_ENV_FILE="$(env_get NODE_ENV)"
NODE_ENV_FILE="${NODE_ENV_FILE:-production}"
case "$NODE_ENV_FILE" in
  production|qc) ;;
  *) echo "x .env has NODE_ENV=${NODE_ENV_FILE} - expected production or qc"; exit 1 ;;
esac

# PM2 app: PM2_APP_NAME from .env (one per client/environment), else the Sami names.
APP="$(env_get PM2_APP_NAME)"
if [[ -z "$APP" ]]; then
  [[ "$NODE_ENV_FILE" == "qc" ]] && APP="sami-modern-qc" || APP="sami-modern-be"
fi

# Guard: never deploy the wrong branch into this checkout (e.g. QC code onto a prod site).
BRANCH="$(git rev-parse --abbrev-ref HEAD)"
EXPECTED="$(env_get DEPLOY_BRANCH)"
if [[ -n "$EXPECTED" && "$BRANCH" != "$EXPECTED" ]]; then
  echo "x This checkout is on '$BRANCH' but .env DEPLOY_BRANCH=$EXPECTED - run: git checkout $EXPECTED"
  exit 1
fi

echo "-> Deploying ${NODE_ENV_FILE} from branch '$BRANCH' (pm2 app: $APP)"

echo "-> Pulling latest code..."
git pull --ff-only

echo "-> Installing dependencies (npm ci)..."
npm ci

echo "-> Building..."
npm run build

echo "-> Applying pending migrations..."
npm run migration:run:prod

if [[ "$SEED" == "1" ]]; then
  echo "-> Seeding (company / admin from SEED_* in .env; existing rows are left alone)..."
  npm run seed:prod
fi

echo "-> Starting/reloading PM2 process $APP..."
pm2 startOrReload ecosystem.config.js --update-env
pm2 save >/dev/null 2>&1 || true

echo "OK Deploy complete ($APP)."
