# Sami Modern ERP — Environments & Deployment

**Model:** the server owns the environment. Each environment is one Git branch + one server
checkout with its own `.env`. Nothing in the code knows a URL, a database name or a secret.

| Environment | Git branch | Backend checkout / URL | `.env` (on the server) | PM2 app | Frontend | Employee portal |
|---|---|---|---|---|---|---|
| development | feature branches | your machine · `http://localhost:3000` | `NODE_ENV=development`, local DB | — | `ng serve` (dev.env.ts → localhost:3000) | `npm start` → `http://localhost:4300` |
| qc | `QC` | `~/htdocs/api-qc.samymodern.io` · `https://api-qc.samymodern.io` | `NODE_ENV=qc`, `PORT=3001`, `DB_DATABASE=qcDB`, `CORS_ORIGINS=https://qc.samymodern.io,https://employee-qc.samymodern.io`, own JWT/OpenAI secrets | `sami-modern-qc` | `npm run build:qc` → FTP to `qc.samymodern.io` | `npm run build:qc` → `employee-qc.samymodern.io` |
| production | `main` (BE) / `master` (FE) | `~/htdocs/api.samymodern.io` · `https://api.samymodern.io` | `NODE_ENV=production`, `PORT=3000`, `DB_DATABASE=prod`, `CORS_ORIGINS=https://samymodern.io,https://employee.samymodern.io` | `sami-modern-be` | `npm run build:prod` → FTP to `samymodern.io` | `npm run build` → `employee.samymodern.io` |

## Backend
- Configuration is centralized in `src/config/*` (`app`, `database`, `jwt`, `swagger`, `ai`) and
  validated at boot (`env.validation.ts`). Required: `DB_HOST DB_PORT DB_USERNAME DB_DATABASE
  JWT_SECRET JWT_REFRESH_SECRET`. No fallback secrets. `synchronize` is never on in production.
- **Isolation guard:** `NODE_ENV=qc` refuses to start unless `DB_DATABASE` contains `qc`;
  `NODE_ENV=production` refuses a database named like `qc|test|dev|staging`.
- `ecosystem.config.js` reads `NODE_ENV` from the checkout's `.env` and names the PM2 app
  accordingly (`sami-modern-be` / `sami-modern-qc`), so both can run on the same VPS. The production checkout tracks `main`, the QC checkout tracks `QC`.
- `deploy.sh` (run inside the checkout): `git pull` of the tracked branch → `npm ci` → `npm run
  build` → `npm run migration:run:prod` (compiled migrations against *this* checkout's DB) →
  `pm2 startOrReload ecosystem.config.js`.
- `OPENAI_API_KEY` lives only in the backend `.env`; the Angular app calls `/ai/chat` on the API.
- Templates: `.env.example` (documents every variable, with the production/qc values in comments).
  Real `.env*` files are git-ignored.

### First-time QC setup (server)
```bash
# MySQL
CREATE DATABASE qcDB CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER 'qcDB'@'127.0.0.1' IDENTIFIED BY '<qc-password>';
GRANT ALL PRIVILEGES ON qcDB.* TO 'qcDB'@'127.0.0.1'; FLUSH PRIVILEGES;

# CloudPanel: Node.js site api-qc.samymodern.io → App Port 3001
cd ~/htdocs/api-qc.samymodern.io
git clone -b QC <repo-url> .
cp .env.example .env && nano .env        # NODE_ENV=qc PORT=3001 DB_*=qcDB CORS_ORIGINS=https://qc.samymodern.io + NEW JWT secrets
node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"   # run twice for the two JWT secrets
chmod +x deploy.sh && ./deploy.sh        # build + migrations + pm2 start sami-modern-qc
npm run seed:prod                        # first time only (compiled seeders → this checkout's DB)
pm2 logs sami-modern-qc --lines 20
```
Production keeps its existing checkout (branch `main`) and `.env` untouched; deploy with `./deploy.sh`.

### Another client on its own server (e.g. mobrix)
Each client has its own branches (`mobrix-qc` → QC site, `mobrix-prod` → production site), its own
server, database, `.env` and PM2 app. Nothing client-specific is in the code: the company and the
first admin come from `SEED_*` in `.env`, the PM2 name from `PM2_APP_NAME`.
```bash
# MySQL (QC name MUST contain "qc"; production name must NOT contain qc/test/dev/staging)
CREATE DATABASE mobrix_qc CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER 'mobrix_qc'@'127.0.0.1' IDENTIFIED BY '<password>';
GRANT ALL PRIVILEGES ON mobrix_qc.* TO 'mobrix_qc'@'127.0.0.1'; FLUSH PRIVILEGES;

git clone -b mobrix-qc <repo-url> . && cp .env.example .env && nano .env
#   NODE_ENV=qc  PORT=...  DB_*=mobrix_qc  CORS_ORIGINS=<mobrix qc UI>,<mobrix qc employee portal>
#   NEW JWT_SECRET / JWT_REFRESH_SECRET (never copy another client's)
#   PM2_APP_NAME=mobrix-qc   DEPLOY_BRANCH=mobrix-qc
#   SEED_COMPANY_CODE / SEED_COMPANY_NAME / SEED_COMPANY_NAME_EN / SEED_CURRENCY / SEED_ADMIN_EMAIL
#   SEED_ADMIN_PASSWORD empty → a random one is printed once by the seed
chmod +x deploy.sh && ./deploy.sh --seed   # first time: build + all migrations + seed + pm2 start
#   → copy the "temporary password" line from the output, log in, change it
./deploy.sh                                # every later deploy (no --seed)
```
Production is the same with `-b mobrix-prod`, `NODE_ENV=production`, `PM2_APP_NAME=mobrix-be`,
`DEPLOY_BRANCH=mobrix-prod` and its own database/secrets. Upload the company logo from the company
settings screen (the Sami logo migration only touches company `SAMI-001`).

## Frontend
`angular.json` configurations swap `src/env/dev.env.ts` for `qc.env.ts` / `prod.env.ts`
(public values only: API URL, labels, currency — never secrets).
```bash
npm start              # development (localhost:3000)
npm run start:qc       # local UI against the QC API
npm run build:qc       # dist/furniture_acc/browser → upload to qc.samymodern.io   (shows the orange "QC ENVIRONMENT" badge)
npm run build:prod     # dist/furniture_acc/browser → upload to samymodern.io      (no badge)
```

## Employee portal («بوابة الموظف»)
A separate Angular PWA (`FE/employee_app`, branches `QC` / `main`) on its own HTTPS subdomain,
talking to the same API (`/api/v1/employee-app/*`). `src/env/env.qc.ts` / `env.prod.ts` hold the API URLs.
```bash
npm run build:qc      # dist/employee_app/browser → upload to employee-qc.samymodern.io  (API api-qc, «QC» badge)
npm run build         # dist/employee_app/browser → upload to employee.samymodern.io     (API api.samymodern.io)
```
- **HTTPS is required** — phones only give the location (attendance) to an HTTPS page.
- **SPA fallback** — every unknown path serves `index.html` (deep links like `/production/<id>`).
- **CORS** — the portal's origin must be in that environment's backend `CORS_ORIGINS` (see the table),
  then `pm2 reload` the API. Without it every portal call fails in the browser.
- `sw.js` caches only the app shell; API calls are never cached, `index.html` is network-first.

## Branch flow
- **Production = `main`** (backend) / **`master`** (frontend). **QC = `QC`** in both repos.
- Work on feature branches → merge into `QC` → QC server `./deploy.sh` (BE) + `npm run build:qc` → FTP (FE)
  → after sign-off merge `QC` into `main`/`master` → production server `./deploy.sh` + `npm run build:prod` → FTP.
- Hotfixes land on `main`/`master` and are merged back into `QC`.

## Verification
- `pm2 logs sami-modern-qc` shows port 3001; `pm2 logs sami-modern-be` shows port 3000.
- `SELECT DATABASE()` through each API (e.g. any list endpoint) hits `qcDB` vs `prod`.
- The QC frontend shows the **QC ENVIRONMENT** badge next to the page title; production does not.
