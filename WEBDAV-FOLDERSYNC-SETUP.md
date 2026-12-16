# 9Drive WebDAV and FolderSync setup

This guide is reusable for any 9Drive user and any connected Google Drive account in the 9Drive instance you operate. Use your own login, connected account, folder IDs, password, LAN IP and certificate. It configures the current laptop HTTPS WebDAV endpoint for Android FolderSync. The endpoint maps `/dav/camera/` to one top-level virtual folder named Camera. The current implementation accepts image files only and supports jpg, jpeg, png, webp, heic, heif, avif and dng.

## Before you start

- Use the laptop 9Drive backend and database that contain the intended 9Drive account, Google Drive connection, and destination folder.
- Confirm the laptop and phone are on the same trusted Wi-Fi network.
- Create a DHCP reservation for the laptop so its LAN IP remains stable.
- Have OpenSSL available on the laptop.

The HTTPS listener binds to one private IPv4 address on port 8443. It serves only `/dav/camera/`. Keep the listener and its private configuration directory running and backed up.

## 1. Prepare the destination in the 9Drive website

1. Sign in to the 9Drive website that is connected to the backend you will run on the laptop.
2. Open **All Files** and create a top-level virtual folder named **Camera**. Top-level is required by this implementation.
3. Wait for the folder to appear, then open it. In Google Drive, confirm there is a matching folder inside the account's `9drive` folder. Keep it private and do not share it.
4. The WebDAV configuration needs five IDs: the 9Drive user ID, connected Google account ID, 9Drive folder ID, Google Camera folder ID, and Google `9drive` root folder ID. The website currently does not display all these IDs. Read them from the same PostgreSQL database using Prisma in the backend. Do not use IDs from another deployment or database.

Run the following from `backend/`, replacing the two values with your own 9Drive login email and the email of the Google Drive account connected to that 9Drive user. This query reads only your matching account and Camera folder IDs. It does not print tokens.

```sh
node --import tsx --input-type=module -e '
import { prisma } from "./src/config/prisma.ts";
const email = "YOUR_9DRIVE_LOGIN_EMAIL";
const accountEmail = "YOUR_CONNECTED_GOOGLE_EMAIL";
const user = await prisma.user.findUniqueOrThrow({ where: { email }, select: { id: true, email: true } });
const folders = await prisma.folder.findMany({
  where: { userId: user.id, name: "Camera", parentId: null, deletedAt: null, provider: "google_drive" },
  select: { id: true, name: true, connectedAccountId: true, providerFolderId: true },
});
const accounts = await prisma.connectedAccount.findMany({
  where: { userId: user.id, provider: "google_drive", status: "connected", email: accountEmail },
  select: { id: true, email: true },
});
console.log(JSON.stringify({ user, folders, accounts }, null, 2));
await prisma.$disconnect();
'
```

The Google root ID is not stored on a virtual folder. Get it from Google Drive by opening the `9drive` folder and copying its ID from the folder URL, or resolve it with the Google Drive API using the connected account. Do not guess it. If the website folder has no `providerFolderId` or `connectedAccountId`, reopen **All Files** to trigger folder provisioning, then query again.

## 2. Create the certificate and private config directory

Choose the laptop's stable LAN IPv4 address. Replace `10.0.0.25` below with that reserved address. Commands assume Bash or Zsh and run from the repository root.

```sh
umask 077
mkdir -p "$HOME/9drive-webdav-camera"
cd "$HOME/9drive-webdav-camera"

# Private certificate authority. Keep ca.key on the laptop and never copy it to Android.
openssl req -x509 -newkey rsa:3072 -nodes -days 1825 \
  -keyout ca.key -out camera-ca.crt \
  -subj "/CN=9Drive Camera WebDAV CA" \
  -addext "basicConstraints=critical,CA:TRUE,pathlen:0" \
  -addext "keyUsage=critical,keyCertSign,cRLSign"

# HTTPS server certificate, valid only for the chosen LAN IP.
openssl req -newkey rsa:2048 -nodes -keyout server.key -out server.csr \
  -subj "/CN=10.0.0.25"
printf 'subjectAltName=IP:10.0.0.25\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n' > server.ext
openssl x509 -req -in server.csr -CA camera-ca.crt -CAkey ca.key \
  -CAcreateserial -days 365 -extfile server.ext -out server.crt
```

Use your actual reserved IP in both certificate commands. If that IP changes, issue a new server certificate and update FolderSync. Copy only `camera-ca.crt` to the phone. Do not copy `ca.key`, `server.key`, or the JSON config.

Create a dedicated WebDAV username and password. Generate a 32-byte random password, then hash the exact password text using SHA-256. Store the password securely for FolderSync. Generate a lowercase hexadecimal hash without printing the plaintext password to the terminal:

```sh
node -e 'const c=require("node:crypto"); const p=c.randomBytes(32).toString("base64url"); require("node:fs").writeFileSync("dav-password.txt",p,{mode:0o600,flag:"wx"}); require("node:fs").writeFileSync("dav-password-hash.txt",c.createHash("sha256").update(p).digest("hex"),{mode:0o600,flag:"wx"})'
```

Create `laptop.json` in the private directory. Fill IDs from step 1 and your Google Drive root ID. The JSON `passwordHash` is the contents of `dav-password-hash.txt`. Keep the JSON file mode 600.

```json
{
  "name": "Camera",
  "username": "CHOOSE_A_WEBDAV_USERNAME",
  "passwordHash": "LOWERCASE_SHA256_HASH",
  "userId": "9DRIVE_USER_ID",
  "accountId": "CONNECTED_GOOGLE_ACCOUNT_ID",
  "folderId": "9DRIVE_VIRTUAL_FOLDER_ID",
  "providerFolderId": "GOOGLE_CAMERA_FOLDER_ID",
  "rootId": "GOOGLE_9DRIVE_ROOT_FOLDER_ID"
}
```

The root ID must be the physical Google Drive `9drive` folder. The provider folder ID must be the physical Google Drive Camera folder directly inside that root. FolderSync credentials are independent of 9Drive login credentials.

## 3. Start the laptop listener

From the repository's `backend/` directory, use the environment for the intended 9Drive deployment and run:

```sh
npm run build
npm run start:webdav -- 10.0.0.25 "$HOME/9drive-webdav-camera"
```

Replace `10.0.0.25` with the reserved address. The listener uses the backend's `DATABASE_URL`, Google encryption key and OAuth configuration. Check that this environment points at the same database where you created Camera. The listener is separate from the normal backend process and must remain running. Open TCP port 8443 on the laptop firewall for the private Wi-Fi network only.

From another device on that Wi-Fi, the endpoint is:

```text
https://10.0.0.25:8443/dav/camera/
```

Do not use plain HTTP. Do not expose port 8443 to the public internet.

## 4. Add the WebDAV account in FolderSync

On Android, first copy `camera-ca.crt` to a location accessible to FolderSync. In FolderSync:

1. Open **Accounts**, tap **Add account**, then choose **WebDAV**.
2. Fill these fields.

| Field | Value |
|---|---|
| Account name | Any label you choose, such as Camera backup |
| Login name | The username you chose in `laptop.json` |
| Password | Contents of the private `dav-password.txt` |
| Server address | Reserved laptop IP, such as `10.0.0.25` |
| Port | `8443` |
| Path | `/dav/camera/` |
| NTLM Domain | Blank |
| Client certificate (.p12) | Blank |
| CA certificate | Select `camera-ca.crt` |
| Allow self-signed certificate | Off |
| Allow insecure cipher suites | Off |
| Use HTTP 1.1 only | On |

3. Tap **Test**. Continue only when FolderSync says the credentials are valid.

## 5. Create the Camera FolderPair

1. Choose **Folderpairs → Create folderPair**.
2. Set sync type to **To right folder**.
3. Choose **Internal Storage** for the left account and select `/storage/emulated/0/DCIM/Camera/`.
4. Choose the WebDAV account you created for the right account and select `/`. This WebDAV root maps to the Camera virtual folder configured in `laptop.json`.
5. Leave scheduling off during the first run.
6. In **Sync options**, set **Overwrite old files** to **Never**, and conflicting files to **Skip file**. Turn off **Sync deletions**, **Move files to target folder**, and **Use temp-file scheme**.
7. Add filters for the files you want. The server accepts image extensions jpg, jpeg, png, webp, heic, heif, avif and dng. Exclude hidden files and subfolders in FolderSync.
8. For a first-time backup, add **Exclude → File older than** and choose the activation date and time. Run **Analyze files** and inspect the list before syncing. FolderSync's cutoff uses Android modification time. An old image edited later can pass the cutoff.
9. Sync one new test photo. Confirm it appears in the Camera folder in both the 9Drive website and Google Drive, then run sync again. The second run should transfer zero files.
10. After the test succeeds, enable a 15-minute Wi-Fi schedule and Instant sync if desired. Allow FolderSync to use the network type you use. Android may classify some Wi-Fi networks as metered.

## Other virtual folders and file types

The current backend has one fixed path, `/dav/camera/`, and its configuration requires a top-level virtual folder named Camera. It accepts image files only. Creating additional FolderSync accounts or FolderPairs does not map them to other 9Drive folders.

To separately sync Screenshots, Documents, or other file types, the WebDAV implementation must first add configurable paths and destinations, support for the required file types, and a way to create and manage multiple endpoint credentials. Until that is implemented, do not point another pair at this endpoint expecting a different destination.

## Troubleshooting and revocation

- **Certificate error:** Confirm the CA certificate is imported, the server certificate contains the exact IP in its subject alternative name, and FolderSync connects using that IP.
- **Connection timeout:** Confirm phone and laptop share Wi-Fi, the listener is running, the IP reservation is correct, and firewall TCP 8443 is allowed on the private network.
- **401:** Check username and password. The stored hash is SHA-256 of the exact password characters.
- **Folder changed or unavailable:** Check that the database, user, connected Google account, virtual folder ID, provider folder ID, and root ID all match the active deployment. The destination must remain top-level, active and private.
- **Upload fails for a video or document:** The current endpoint only accepts the listed image extensions.
- **Revoke access:** Change `username` or `passwordHash` in `laptop.json` and restart the listener. Keep the private key and password out of source control.
