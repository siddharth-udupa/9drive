![9Drive cover](https://i.ibb.co.com/35BySv1C/image.png)

<h1 align="center">9Drive</h1>

<p align="center">
  <b>All your free cloud storage, in one drive.</b><br />
  Connect several Google Drive accounts and S3 buckets, then use them as one self-hosted file manager.
</p>

<p align="center">
  <a href="LICENSE"><img alt="License: Apache 2.0" src="https://img.shields.io/badge/license-Apache%202.0-4f46e5" /></a>
  <img alt="Node.js 20+" src="https://img.shields.io/badge/node-20%2B-339933?logo=node.js&logoColor=white" />
  <img alt="PostgreSQL 14+" src="https://img.shields.io/badge/postgresql-14%2B-4169E1?logo=postgresql&logoColor=white" />
  <img alt="Docker ready" src="https://img.shields.io/badge/docker-ready-2496ED?logo=docker&logoColor=white" />
</p>

<p align="center">
  <a href="docs/media/9drive-trailer.mp4">
    <img src="docs/media/9drive-trailer.gif" alt="9Drive trailer: storage meters merge into one 380 GB drive, then the real dashboard connects accounts, routes uploads and shares a file" width="100%" />
  </a>
  <br />
  <sub>▶ 32-second trailer. Click it to open the full-quality MP4 (<code>docs/media/9drive-trailer.mp4</code>).</sub>
</p>

---

## Why 9Drive?

Every Google account comes with 15 GB of free storage. If you have a few accounts, you have plenty of space, but it's split up, and one account always fills up first.

9Drive joins them together. Connect your Google Drive accounts (and any S3-compatible bucket), and you get:

- 📦 **One storage pool.** See the combined quota of every connected account on one dashboard.
- 🧭 **Uploads that pick the right account.** Each file goes to an account that has enough room. You choose the rule: most free space, round-robin, or your own priority order.
- 🗂️ **A normal file manager.** Folders, search, list and grid views, previews, rename, move, and bulk actions.
- 🔗 **Sharing that works.** Public links with a built-in viewer, embeds, and invites for files and folders.
- 🔌 **An upload API.** Send files from scripts or CI with an API key.
- 🏠 **Your own server.** Files stream straight through your backend to your storage. Nothing is written to the server's disk.

## Screenshots

> The screenshots and trailer use made-up demo accounts and files.

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/all-files.webp" alt="All Files page with folders and a file list" /><br /><sub><b>All Files</b>: folders with custom icons and colours, plus every file across your accounts.</sub></td>
    <td width="50%"><img src="docs/screenshots/quota.webp" alt="Quota Tracker with total storage and upload routing" /><br /><sub><b>Quota Tracker</b>: combined storage and the upload routing order.</sub></td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/context-menu.webp" alt="Right-click menu on a file" /><br /><sub><b>Right-click menu</b>: preview, download, rename, move, share, invite.</sub></td>
    <td><img src="docs/screenshots/public-file.webp" alt="Public shared file viewer" /><br /><sub><b>Public link</b>: anyone with the link can view or download the file.</sub></td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/all-files-dark.webp" alt="All Files page in dark mode" /><br /><sub><b>Dark mode</b>, one click from the header.</sub></td>
    <td><img src="docs/screenshots/all-files-grid.webp" alt="All Files page in grid view" /><br /><sub><b>Grid view</b> for browsing visually.</sub></td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/shared.webp" alt="Shared page with invites" /><br /><sub><b>Shared</b>: what you shared, who accepted, and what was shared with you.</sub></td>
    <td><img src="docs/screenshots/settings.webp" alt="Settings page with connected storage accounts" /><br /><sub><b>Settings</b>: connect Google Drive or S3 and manage the Google OAuth credentials.</sub></td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/api.webp" alt="API Management page" /><br /><sub><b>API Keys</b>: create keys and copy ready-made upload examples.</sub></td>
    <td><img src="docs/screenshots/activity.webp" alt="Activity Log page" /><br /><sub><b>Activity Log</b>: a trail of uploads, shares, and changes.</sub></td>
  </tr>
</table>

<p align="center"><img src="docs/screenshots/mobile.webp" alt="9Drive on a phone" width="280" /><br /><sub>It works on phones too, and can be installed as a PWA.</sub></p>

## Features

**Storage**
- Google Drive and S3-compatible storage in one dashboard. S3 works with AWS S3, Cloudflare R2, MinIO, Wasabi, Backblaze B2, or any custom endpoint.
- Combined quota summary plus a per-account Quota Tracker.
- Upload routing policies: *most available*, *round-robin*, or *priority order*.
- Google Drive uploads land in a root folder called `9drive`. A manual **Sync Drive** button brings changes you made in Google Drive back into 9Drive.

**Files**
- Upload by streaming, with a progress panel in the bottom-right corner.
- Virtual folders, which you can nest, colour, and give icons.
- Header search with filters for type, account, size, and date.
- Preview images, videos, PDFs, and Office files. Download, rename, move, delete, recycle bin.

**Sharing and teamwork**
- Public share links with a viewer and an embed mode.
- Invite people to a file or folder as a viewer or editor.
- Activity log.

**For developers**
- An external upload API at `POST /api/v1/uploads` with API keys. Keys are shown once, stored hashed, track when they were last used, and can be revoked.
- In-app API docs with cURL and JavaScript examples.

**Accounts and admin**
- Email/password sign-up (optional reCAPTCHA) or **Continue with Google**, which connects your first Drive automatically.
- Instance administrators can manage global Google OAuth credentials and run supported updates from Settings. PostgreSQL backups and restores use the database operator's tools.

## Quick start

Pick the option that suits you. Docker is the easiest.

### Option A: Docker (recommended)

You only need Docker. PostgreSQL is included.

```bash
git clone https://github.com/siddharth-udupa/9drive.git
cd 9drive
cp .env.docker.example .env      # Windows PowerShell: Copy-Item .env.docker.example .env
# open .env and set POSTGRES_PASSWORD, JWT_ACCESS_SECRET, and TOKEN_ENCRYPTION_KEY to long random strings
docker compose up -d --build
```

Then open **http://localhost:5173** and create an account. 🎉

What happens behind the scenes:
- The backend runs the database migrations on every start, so updating an existing install keeps your data.
- If `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` in `.env` are real values, the Google config is saved automatically. You can also seed it later or configure it in an administrator's Settings.

| Service  | URL                     |
| -------- | ----------------------- |
| Frontend | http://localhost:5173   |
| Backend  | http://localhost:4000   |
| PostgreSQL | internal (`postgres:5432`) |

<details>
<summary><b>Useful Docker commands</b></summary>

```bash
docker compose logs -f backend      # backend logs (also: frontend, postgres)
docker compose exec backend npm run seed:google-config   # re-save Google OAuth config from .env
docker compose down                 # stop
docker compose down -v              # stop and delete the database volume
```

</details>

### Option B: Run locally (for development)

You need **Node.js 20+**, **npm**, and **PostgreSQL 14+** running on your machine.

**1. Run the setup script.** It writes `backend/.env` and `frontend/.env` with secure random keys, installs dependencies, and generates the Prisma client.

```bash
# Linux / macOS
bash ./setup.sh
```

```powershell
# Windows (PowerShell, from the project folder)
powershell -ExecutionPolicy Bypass -File .\setup.ps1
```

Enter your PostgreSQL URL when asked (default `postgresql://postgres@localhost:5432/9drive?schema=public`). You can leave the Google credentials empty for now.

**2. Create the tables and start both apps** in two terminals:

```bash
cd backend
npm run prisma:migrate
npm run dev          # http://localhost:4000
```

```bash
cd frontend
npm run dev          # http://localhost:5173
```

<details>
<summary><b>Prefer to set things up by hand?</b></summary>

```bash
cd backend && npm install
cd ../frontend && npm install
createdb 9drive
```

Create `backend/.env`:

```env
DATABASE_URL="postgresql://postgres@localhost:5432/9drive?schema=public"
APP_PORT=4000
FRONTEND_URL="http://localhost:5173"
JWT_ACCESS_SECRET=""
TOKEN_ENCRYPTION_KEY=""
ACCESS_TOKEN_TTL_SECONDS=900
REFRESH_TOKEN_TTL_DAYS=30
MAX_UPLOAD_BYTES=5368709120
GOOGLE_DIRECT_UPLOADS=false
RECAPTCHA_SECRET_KEY=""

# Only read by `npm run seed:google-config`, which stores them encrypted in the database.
GOOGLE_CLIENT_ID=""
GOOGLE_CLIENT_SECRET=""
GOOGLE_REDIRECT_URI="http://localhost:4000/connected-accounts/google/callback"
```

Fill in both empty keys with separate random values of at least 32 characters before starting the backend. Keep the encryption key for an existing installation so it can read its stored provider credentials.

Create `frontend/.env`:

```env
VITE_API_URL=http://localhost:4000
VITE_RECAPTCHA_SITE_KEY=
```

Then run `npm run prisma:migrate` in `backend/` and start both dev servers as shown above.

To switch an existing local backend to another PostgreSQL database, update
`DATABASE_URL` in `backend/.env` and restart `npm run dev`. If your shell exports
`DATABASE_URL`, unset it before restarting so the backend reads the file. Each
database needs its own schema and contains its own user accounts. Run
`npm run db:migrate:deploy` from `backend/` to apply the committed migrations to
the selected database.

</details>

### Migrating an existing MySQL install to PostgreSQL

The repository now ships a PostgreSQL baseline. Existing MySQL data is moved with the
`migrate:mysql-to-postgres` script, which normalizes emails to lowercase, preserves IDs,
timestamps, bigint and JSON values, and verifies row counts after copying. The old MySQL
migration history is kept under `backend/prisma/migrations-mysql/` for reference.

1. **Stop writes and back up MySQL.**
   ```bash
   mysqldump --single-transaction --routines --triggers \
     -u root -p 9drive > 9drive-mysql-backup.sql
   ```
2. **Create an empty PostgreSQL database** and point `DATABASE_URL` at it.
   ```bash
   createdb 9drive
   export DATABASE_URL="postgresql://postgres@localhost:5432/9drive?schema=public"
   ```
3. **Create the PostgreSQL schema.**
   ```bash
   cd backend
   npm run db:migrate:deploy
   ```
4. **Copy the data.** Keep the old MySQL connection string in `MYSQL_DATABASE_URL`.
   ```bash
   MYSQL_DATABASE_URL="mysql://root@localhost:3306/9drive" \
     npm run migrate:mysql-to-postgres
   ```
   The script refuses to write into a non-empty target. If you are re-running it during a
   maintenance window and intentionally want to erase the target first, add `-- --force`.
5. **Update the app environment** (`DATABASE_URL` / Docker `POSTGRES_*` values), restart,
   and smoke-test login with a mixed-case email, file search, invites, uploads, shares, and
   previews.

Keep the MySQL dump and database until you have verified the PostgreSQL install.

### Your first five minutes

1. Open http://localhost:5173 and **register**, or use **Continue with Google** (this connects your first Drive automatically).
2. Go to **Settings → Connect Drive** to add more Google accounts, or **Connect S3** to add a bucket.
3. Open **Quota Tracker** to see your combined storage and choose an upload routing mode.
4. Go to **All Files**, create a folder, and upload something. Watch the progress panel in the corner.
5. Right-click the file and choose **Share Link**, then open the link in a private window.

## Agent setup procedure

Use this procedure when an AI agent or automation script needs to set up the project non-interactively from a clean checkout. Run the commands from the repository root instead of running the interactive `setup.sh` / `setup.ps1` scripts. A local PostgreSQL 14+ server is assumed; if you prefer Docker, use [Option A](#option-a-docker-recommended) instead.

### Manual setup code (Linux/macOS)

```bash
# 1. Clone the repository
git clone https://github.com/siddharth-udupa/9drive.git
cd 9drive

# 2. Verify prerequisites (Node.js 20+, npm, PostgreSQL client tools)
node --version
npm --version
psql --version

# 3. Create backend/.env with fresh random secrets if it does not exist
if [ ! -f backend/.env ]; then
  cat > backend/.env <<EOF
DATABASE_URL="postgresql://postgres@localhost:5432/9drive?schema=public"
APP_PORT=4000
FRONTEND_URL="http://localhost:5173"
JWT_ACCESS_SECRET="$(node -e "process.stdout.write(require('crypto').randomBytes(32).toString('hex'))")"
TOKEN_ENCRYPTION_KEY="$(node -e "process.stdout.write(require('crypto').randomBytes(32).toString('hex'))")"
ACCESS_TOKEN_TTL_SECONDS=900
REFRESH_TOKEN_TTL_DAYS=30
MAX_UPLOAD_BYTES=5368709120
GOOGLE_DIRECT_UPLOADS=false
RECAPTCHA_SECRET_KEY=""
GOOGLE_CLIENT_ID=""
GOOGLE_CLIENT_SECRET=""
GOOGLE_REDIRECT_URI="http://localhost:4000/connected-accounts/google/callback"
EOF
fi

# 4. Create frontend/.env if it does not exist
if [ ! -f frontend/.env ]; then
  cat > frontend/.env <<EOF
VITE_API_URL=http://localhost:4000
VITE_RECAPTCHA_SITE_KEY=
EOF
fi

# 5. Create the PostgreSQL database (skip if it already exists)
createdb 9drive

# 6. Install dependencies and generate the Prisma client
(cd backend && npm install && npm run prisma:generate)
(cd frontend && npm install)

# 7. Apply the committed database migrations
(cd backend && npm run db:migrate:deploy)
```

Start the backend and frontend in separate terminals (or background processes):

```bash
cd backend && npm run dev      # http://localhost:4000
```

```bash
cd frontend && npm run dev     # http://localhost:5173
```

### Agent checklist

1. Use `https://github.com/siddharth-udupa/9drive.git` as the repository URL. Never commit `backend/.env` or `frontend/.env`.
2. Keep generated secrets in the `.env` files only; do not print them in logs or commit them.
3. Wait for the backend to respond at `http://localhost:4000/health` and the frontend at `http://localhost:5173` before continuing.
4. Google sign-in is optional for local setup. To enable it later, fill `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and `GOOGLE_REDIRECT_URI` in `backend/.env`, then run `cd backend && npm run seed:google-config` (or configure them in **Settings → Google Credentials** as an administrator).
5. After changing code, verify with `cd backend && npm run build` and `cd frontend && npm run build`.
6. On Windows, create the same `.env` files with PowerShell or run `powershell -ExecutionPolicy Bypass -File .\setup.ps1`, then run the equivalent commands above.

## Connecting Google Drive

Google sign-in and Drive access need a free OAuth client from **Google Cloud Console** (not Google Search Console). It takes about 10 minutes, once.

<details>
<summary><b>Step-by-step Google Cloud setup</b></summary>

1. **Create or pick a project** at https://console.cloud.google.com/. The OAuth client and the Drive API must be in the same project.
2. **Enable the Google Drive API**: *APIs & Services → Library → Google Drive API → Enable*. It can take a few minutes to take effect.
3. **Configure the OAuth consent screen**: *APIs & Services → OAuth consent screen*.
   - User type: **External**. Fill in the app name, support email, and developer contact email.
   - Add these scopes:
     ```txt
     https://www.googleapis.com/auth/drive
     https://www.googleapis.com/auth/userinfo.email
     https://www.googleapis.com/auth/userinfo.profile
     ```
     Full Drive access is needed so that Google sign-in can connect the first Drive and so that files you add to the `9drive` folder by hand can be synced.
   - While the app is in **Testing**, add every Google account you'll use under **Test users**.
4. **Create the OAuth client**: *APIs & Services → Credentials → Create Credentials → OAuth client ID → Web application*.
   - Authorized JavaScript origin: `http://localhost:5173`
   - Authorized redirect URI: `http://localhost:4000/connected-accounts/google/callback`
   - Copy the **Client ID** and **Client Secret**.
5. **Give the credentials to 9Drive.** Either way works:
   - **In the app:** log in as the account configured by `SYSTEM_ADMIN_USER_ID`, open **Settings → Google Credentials**, paste the Client ID, Client Secret, and Redirect URI, then click **Save Configuration**.
   - **From the command line:** put `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and `GOOGLE_REDIRECT_URI` in `backend/.env` and run `cd backend && npm run seed:google-config`. With Docker, use `docker compose exec backend npm run seed:google-config`.

Either way, the credentials are encrypted and stored in PostgreSQL as one global config. Google sign-in uses it too.

Google sign-in requires HTTPS or localhost. If you registered with a password, sign in and connect the matching Google account in Settings before using Google to sign in. Incoming email invitations become visible after Google verifies the email on your 9Drive account.

</details>

## Configuration

<details>
<summary><b>Backend environment variables</b> (<code>backend/.env</code>)</summary>

| Variable | What it does |
| --- | --- |
| `DATABASE_URL` | PostgreSQL connection string. |
| `APP_PORT` | Backend port (default `4000`). |
| `FRONTEND_URL` | The frontend's URL. CORS only allows this origin. |
| `JWT_ACCESS_SECRET` | Secret for signing access tokens. At least 32 characters, random. |
| `TOKEN_ENCRYPTION_KEY` | Key for encrypting Google tokens and S3 credentials. At least 32 characters, random. |
| `SYSTEM_ADMIN_USER_ID` | Optional. The trusted 9Drive user's UUID for global Google configuration and system updates. Find your account UUID in the authenticated `/auth/me` response. |
| `S3_ALLOWED_ENDPOINTS` | Optional comma-separated URLs for S3-compatible endpoints approved by the operator. AWS S3 connections use the AWS endpoint when the endpoint field is blank. |
| `ACCESS_TOKEN_TTL_SECONDS` | Access token lifetime (default `900`). |
| `REFRESH_TOKEN_TTL_DAYS` | Refresh token lifetime (default `30`). |
| `MAX_UPLOAD_BYTES` | Largest allowed upload (default 5 GB). |
| `GOOGLE_DIRECT_UPLOADS` | Set to `true` to enable direct browser uploads to Google Drive. Defaults to `false`. |
| `RECAPTCHA_SECRET_KEY` | Optional. Turns on captcha for sign-up, together with the frontend site key. |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` / `GOOGLE_REDIRECT_URI` | Only read by the seed command. The app reads the encrypted copy from the database. |

</details>

<details>
<summary><b>Frontend environment variables</b> (<code>frontend/.env</code>)</summary>

| Variable | What it does |
| --- | --- |
| `VITE_API_URL` | Backend URL. Vite bakes it in at build time, so **rebuild the frontend after changing it**. |
| `VITE_RECAPTCHA_SITE_KEY` | Optional reCAPTCHA site key. Leave it empty to turn captcha off. Also baked in at build time. |

Captcha only turns on when **both** `VITE_RECAPTCHA_SITE_KEY` and `RECAPTCHA_SECRET_KEY` are set.

</details>

### Roll out direct Google Drive uploads

1. Apply the committed PostgreSQL migration with `npm run db:migrate:deploy` in `backend/`. Deploy the backend before deploying the dashboard. With the flag off, the dashboard uses 4 MiB Google Drive chunks through 9Drive.
2. Set `GOOGLE_DIRECT_UPLOADS=true` on a test backend and restart it. Use the intended `FRONTEND_URL`, a connected Google Drive account, and HTTPS or localhost. With Docker, set the flag in the Compose `.env` file and recreate the backend container.
3. In desktop Chrome and your phone browser, upload a file larger than 16 MiB from **All Files**. In the Network panel, confirm that file-body `PUT` requests go to Google and `/uploads/browser` only carries metadata. Check the first chunk's CORS response, verify the file appears once in the chosen folder, and compare its downloaded bytes with the original. Treat the Google session URL as a temporary write credential when collecting diagnostics.
4. Test interruption and reload, mismatched file reselection, duplicate names, and cancellation. If the direct connection stalls, use **Retry through 9Drive** and verify that the upload continues from the provider-confirmed offset. Then enable the flag on the regular deployment. Clearing the flag routes subsequent dashboard attempts through 9Drive.

The dashboard processes up to two files at once. Direct uploads start with chunks of up to 16 MiB, so most photos need one request for the file data. Slow or interrupted transfers reduce the chunk size for the rest of the selection, and fast transfers can increase it again. The dashboard retries temporary setup and verification failures up to three times.

The backend uses its existing Google connection to pin the storage account and destination, open the resumable session, and verify the finished object. If the browser cannot read Drive's response, 9Drive checks the confirmed offset before resuming. Google OAuth credentials stay on the backend. The dashboard shows **Finalizing** until the file is registered in PostgreSQL.

Keep the dashboard open during transfer. After a reload, select the original file when prompted. The app stores pending metadata and SHA-256 block hashes in IndexedDB, and checks the uploaded prefix before resuming a reselected file. The previous tab's writer lease can take up to about two and a half minutes to expire. If Google already has the entire file, reopening the dashboard or running **Sync Drive** can finish registration. A canceled upload stays out of the catalog if its previously issued Google URL finishes late. Cleanup checks the original object on long-running backends and during **Sync Drive**. Files that changed in storage may need review.

Google Drive uploads inherit the destination's permissions. **Copy Link** creates a 9Drive share link. Use the explicit Google sharing action to grant access through Drive itself. Review existing Drive permissions on files uploaded through older versions of the API, which could grant public editing by default. S3 uploads still go through the backend and need a deployment that accepts the whole request for large files. The legacy multipart, resumable and API-key upload paths remain available. For the offset protocol, see [Google Drive resumable uploads](https://developers.google.com/workspace/drive/api/guides/manage-uploads#perform_a_resumable_upload).

### Camera backup with FolderSync

The optional HTTPS listener exposes one flat collection at `/dav/camera/`. It accepts authenticated OPTIONS, HEAD, PROPFIND (depth 0 or 1) and complete, known-length PUT requests. It streams directly to a private Google folder, checks Drive's SHA-256 and records the photo in 9Drive before acknowledging the PUT. A retry uses the same reserved Drive ID. Identical bytes succeed, different content conflicts, and a concurrent writer receives 423. After an interruption retry the whole file. A crashed writer's lease expires after 15 minutes.

Start with a new, private, top-level test folder in 9Drive backed by its own folder under Google's `9drive` directory. Keep the local configuration outside the repository. The listener reads `server.key`, `server.crt` (with the LAN IP in its subject alternative names) and `laptop.json` from one private directory. After building the backend, run `npm run start:webdav -- <private-ip> <directory>` in `backend/` with the intended backend environment. The listener binds only that address on port 8443. Use a DHCP reservation for ongoing use.

| JSON field | Value |
| --- | --- |
| `userId`, `accountId`, `folderId` | 9Drive owner, connected Google account and folder IDs |
| `name`, `providerFolderId`, `rootId` | Exact folder name, Google folder ID and parent Google `9drive` folder ID |
| `username`, `passwordHash` | Endpoint-specific login and lowercase hex SHA-256 of a random 32-byte base64url app password, hashed as typed |

Rotate the password hash and restart the listener to revoke access. On Vercel the optional `WEBDAV_CONFIG` environment variable accepts the same JSON with independent credentials. Verify both deployments use the same database, owner, account and folder before switching. Test PROPFIND and PUT through the deployed URL. Hosted PUTs are capped at 4 MiB or `MAX_UPLOAD_BYTES`, whichever is smaller. The laptop uses `MAX_UPLOAD_BYTES`.

1. Create a [WebDAV account](https://foldersync.io/docs/help/fileprotocols/) in FolderSync with the hostname, HTTPS port and path entered separately. Import the public CA for the LAN endpoint. Keep certificate verification enabled.
2. Configure a [FolderPair V2](https://foldersync.io/docs/help/v2/folderpairsettings/) **To right folder**, from the Android test folder to the WebDAV root. Skip conflicts and overwrites. Disable sync deletions, moving files, temporary filenames, subfolders and automatic sync during testing.
3. Include extensions `jpg`, `jpeg`, `png`, `webp`, `heic`, `heif`, `avif`, `dng`. **Exclude** hidden files and files modified at or before the cutoff. For hosted sync also exclude files larger than 4,194,304 bytes. FolderSync combines include rules with OR, so adding a second include rule for recent files could admit old photos. [Filter rules](https://foldersync.io/docs/help/v2/filters/)
4. Run Analyze and verify exactly the new synthetic images qualify. Confirm a retry creates one private copy. After a successful phone test, use fresh credentials, a verified Camera destination and one new activation cutoff for both Camera pairs. The cutoff uses Android modification time, so later edits can qualify. Repeat Analyze before enabling a [15-minute Wi-Fi schedule](https://foldersync.io/docs/help/v2/scheduling/) and Instant sync. Disable both on the previous pair before switching.

## Deploying to a server

<details>
<summary><b>VPS with Docker, step by step</b></summary>

1. **Install Docker** (Ubuntu/Debian):
   ```bash
   sudo apt update
   sudo apt install -y docker.io docker-compose
   sudo systemctl enable --now docker
   ```
2. **Clone and configure:**
   ```bash
   git clone https://github.com/siddharth-udupa/9drive.git
   cd 9drive
   cp .env.docker.example .env
   nano .env
   ```
   - `FRONTEND_URL`: your public frontend URL, e.g. `https://9drive.yourdomain.com`
   - `VITE_API_URL`: your public backend URL, e.g. `https://api.9drive.yourdomain.com`
   - `GOOGLE_REDIRECT_URI`: e.g. `https://api.9drive.yourdomain.com/connected-accounts/google/callback`
   - Strong random values for `POSTGRES_PASSWORD`, `JWT_ACCESS_SECRET`, and `TOKEN_ENCRYPTION_KEY`
   - Your `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`
3. **Start it:** `docker compose up -d --build`
4. **Update Google Cloud Console:** add your frontend URL under *Authorized JavaScript origins* and your redirect URI under *Authorized redirect URIs*.

Production tips:
- Put the frontend and backend behind an HTTPS reverse proxy.
- Keep PostgreSQL on a private network. Use `pg_dump` and `pg_restore` from the deployment environment for database backups and restores.
- Rebuild the frontend whenever `VITE_API_URL` or `VITE_RECAPTCHA_SITE_KEY` changes.
- Publish the OAuth consent screen when you're ready. Google may ask to verify public apps.

</details>

<details>
<summary><b>Without Docker</b></summary>

```bash
cd backend
npm run build
npm run start:deploy     # = prisma migrate deploy + start the server
```

```bash
cd frontend
npm run build            # serve frontend/dist with any static web server
```

`prisma migrate deploy` never resets data. If Prisma reports migration drift, stop and repair the migration history first. **Never run `prisma migrate reset` in production.**

</details>

<details>
<summary><b>One-click updates (PM2 setups)</b></summary>

On a VPS where the backend runs under PM2, **Settings** has an update button and a live log viewer. When you press it, the backend runs `update.sh` from the project root. If that file doesn't exist, it falls back to `git pull`.

A typical `update.sh` does the same as these manual commands:

```bash
git reset --hard
git pull origin main
cd backend && npm install && npx prisma generate && npm run build && npx prisma migrate deploy
cd ../frontend && npm install && npm run build
pm2 restart 9drive-backend
```

</details>

## Upload API

Create a key under **API Keys** in the app, then send files as `multipart/form-data`. Each upload is routed using the same rules as the dashboard.

```bash
curl -X POST "http://localhost:4000/api/v1/uploads" \
  -H "Authorization: Bearer 9d_live_xxx" \
  -F 'filesMeta=[{"fieldName":"file-0","fileName":"hello.txt","mimeType":"text/plain","sizeBytes":"12"}]' \
  -F "file-0=@hello.txt;type=text/plain"
```

`filesMeta` must come **before** the files. It's a JSON array of `{ fieldName, fileName, mimeType, sizeBytes, folderId? }`, and each `fieldName` matches a file field (`file-0`, `file-1`, …).

<details>
<summary><b>Full REST API overview</b></summary>

Authenticated routes expect `Authorization: Bearer <accessToken>`.

```txt
Health        GET  /health

Auth          POST /auth/register · POST /auth/login · POST /auth/refresh · POST /auth/logout · GET /auth/me
              GET  /auth/google/url · GET /auth/google/callback · POST /auth/google/complete · POST /auth/google/exchange

Accounts      GET  /connected-accounts · DELETE /connected-accounts/:id · POST /connected-accounts/:id/sync-quota
              GET  /connected-accounts/google/connect-url · GET /connected-accounts/google/callback
              POST /connected-accounts/google/complete · POST /connected-accounts/s3

Storage       GET  /storage/summary · GET /storage/breakdown
              GET  /storage/routing-policy · PATCH /storage/routing-policy

Folders       GET  /folders?parentId=<id> · GET /folders?all=1 · GET /folders/recent?limit=4
              POST /folders · PATCH /folders/:id · DELETE /folders/:id

Files         GET  /files · /files?folderId=<id> · /files?q=<search> · GET /files/:id · GET /files/trash
              PATCH /files/:id · PATCH /files/batch · DELETE /files/:id · DELETE /files/batch
              POST /files/batch/restore · DELETE /files/batch/permanent · POST /files/batch-download
              POST /files/sync-google · GET /files/shared-links
              POST /files/:id/share · DELETE /files/:id/share · POST /files/:id/public-permission
              POST /files/:id/preview-token · GET /files/:id/view-url · GET /files/:id/download
              GET  /files/preview/:token

Uploads       POST /uploads
              POST /uploads/resumable/init · PUT /uploads/resumable/chunk/:id · GET /uploads/resumable/status/:id
              POST /uploads/browser · POST /uploads/browser/:id/resume · POST /uploads/browser/:id/reconcile
              PUT /uploads/browser/:id/data · DELETE /uploads/browser/:id

Invites       GET /invites · POST /invites · DELETE /invites/:id
API keys      GET /api-keys · POST /api-keys · DELETE /api-keys/:id
Activity      GET /audit-logs
Public files  GET /public/files/:token · GET /public/files/:token/download · GET /public/files/:token/preview
External API  POST /api/v1/uploads   (API key with the files:upload scope)
```

</details>

## Troubleshooting

<details>
<summary><b>Prisma can't reach a Neon (serverless) database (`P1001`)</b></summary>

Neon databases suspend after a few minutes of inactivity and wake on the next connection, which can take a few seconds. Prisma's default connect timeout is short, and an invalid/unsupported connection-string parameter makes it fail outright.

1. Fix the connection string in `backend/.env`:
   - Use `sslmode=require` (not `full-verify` — that is not a valid sslmode value; use `verify-full` only if you also provide Neon's CA certificate).
   - Drop `channel_binding=require` unless your client/libpq version supports it; prefer `sslmode=require`.
   - For **migrations** (`npm run db:migrate:deploy`), use Neon's **direct** (non-pooled) connection string, not the `-pooler` host.
   - For the running app with the pooled host, add `?pgbouncer=true&connection_limit=1`.
   - Add `connect_timeout=30` so a cold start has time to wake the compute.
   Example:
   ```env
   DATABASE_URL="postgresql://USER:PASSWORD@ep-xxx-xxx.c-4.REGION.aws.neon.tech/neondb?sslmode=require&connect_timeout=30"
   ```
2. Wake the database first: open the Neon console or run `psql "$DATABASE_URL" -c 'select 1'`.
3. Re-run `cd backend && npm run db:migrate:deploy`.

</details>
<details>
<summary><b>"Google Drive API has not been used in project … or it is disabled"</b></summary>

Enable the Google Drive API in the **same** Cloud project as your OAuth client (*APIs & Services → Library*), then wait a few minutes.

</details>

<details>
<summary><b>"Access blocked … Error 403: access_denied"</b></summary>

Your consent screen is in **Testing** mode. Add the Google account under *OAuth consent screen → Test users*.

</details>

<details>
<summary><b>Prisma client generation fails on Windows</b></summary>

A running Node process is locking the file. Stop the backend and frontend dev servers, then run `npx prisma generate` in `backend/`.

</details>

<details>
<summary><b>The frontend still calls the old API URL</b></summary>

Vite bakes `VITE_API_URL` into the build. Rebuild the frontend, or with Docker run `docker compose up -d --build`.

</details>

## Security

- Dashboard uploads can go directly to Google Drive. Relayed and S3 uploads pass through the backend. **File bytes are never stored on the server's disk.**
- Google tokens and S3 credentials are encrypted in PostgreSQL. App refresh tokens, API keys, preview tokens, and auth-handoff tokens are stored only as hashes.
- CORS only allows `FRONTEND_URL`.
- Never commit `.env` files or share `TOKEN_ENCRYPTION_KEY`, `JWT_ACCESS_SECRET`, `RECAPTCHA_SECRET_KEY`, OAuth client secrets, or raw share links you want to keep private.

## Project structure

```txt
backend/    Express 5 + TypeScript API, Prisma (PostgreSQL), Google Drive and S3 integrations
frontend/   React 19 + Vite + Tailwind CSS 4 app (installable PWA)
docs/       README screenshots and trailer
```

Build checks: `cd backend && npm run build` and `cd frontend && npm run build`.

## Star history

[![Star History Chart](https://star-history.dera.page/svg?repos=siddharth-udupa/9drive&type=Date)](https://star-history.dera.page/#siddharth-udupa/9drive&type=Date)

## License

Copyright 2026 Zenhosta

Licensed under the Apache License, Version 2.0. See [LICENSE](LICENSE) for details.

## Acknowledgements

This project was originally based on 9Drive and has since evolved independently with significant architectural changes, new features, and improvements.