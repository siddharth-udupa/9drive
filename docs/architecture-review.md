# 9Drive architecture and performance review

Reviewed against commit `6a4d6d5`. The highest priority was a report of intermittent database errors during a batch upload. This review covers the React dashboard and PWA, Express routes, session and API-key checks, Prisma models and migrations, Google Drive, S3, WebDAV, public sharing, invites, audit logging and deployment configuration.

## Upload diagnosis

The old API mapped some Prisma transaction timeouts, connection failures and write conflicts to HTTP 400 with code `DATABASE_ERROR`. The browser treated that response as final. If the failure happened after Drive accepted a chunk or PostgreSQL committed a transaction, the user could see an error even though some or all of the work had succeeded. A lost database response could also leave a session busy until its 150-second operation lease expired.

Tests reproduce these failure modes by injecting errors before and after writes. The original incident has no correlated server logs in this review. Its exact error code, timing and provider remain unconfirmed.

### Recovery now in place

1. [Error handling](../backend/src/middleware/error.middleware.ts) maps recognized temporary failures to HTTP 503 with code `DATABASE_UNAVAILABLE`. The dashboard also handles the older generic 400 while versions roll out. Explicit validation, length and schema errors stop retries.
2. [Upload transactions](../backend/src/modules/uploads/upload-transaction.ts) retry a guarded database write once after a randomized 100–300 ms delay. Reservation uses a per-user request ID and fingerprint. Completion locks and checks the session before creating the file, charging quota or writing the browser upload audit record. Lease cleanup targets only its own operation ID, including when acquisition returned an error.
3. [The browser](../frontend/src/lib/browser-upload.ts) retries temporary metadata failures up to three times with backoff. After an ambiguous data transfer, it checks what storage accepted. Drive can resume at a confirmed offset. S3 requires a confirmed complete object or an explicit retry of the whole file. A failed cancellation has its own action. The batch retry button queues eligible failures through the existing two-file limit.
4. [Legacy uploads](../backend/src/modules/uploads/legacy-upload.store.ts) and Drive sync use the same user lock and account-scoped object identity. The multipart API, including API-key uploads, can reuse a record imported by sync. A resumable status check can register a finished Drive object after a lost final response. Submitting a new multipart request still starts a new upload.

The upload data path stays streaming. No database schema, OAuth scopes or direct-upload defaults changed.

## Architecture and changes

Keep the current modular Express application and PostgreSQL catalog. Routing, folder changes and finalization share consistency rules that are easy to enforce in one transaction. Treat remote calls as separate operations whose results may need reconciliation. The main sources of excess work were repeated reads, per-file writes and provider requests on ordinary page loads.

| Area | Finding and change |
| --- | --- |
| Dashboard | [DriveLayout](../frontend/src/layouts/DriveLayout.tsx) derives quota totals from connected accounts. [All Files](../frontend/src/pages/AllFilesPage.tsx) indexes one folder list, cancels outdated requests and refreshes file rows independently. Search and pagination reuse the folder list. Changes made in another tab may require a reload or sync. |
| React rendering | [Route splitting](../frontend/src/App.tsx) defers page modules. [Upload actions and progress](../frontend/src/context/UploadContext.tsx) now have separate subscriptions. Unchanged progress rows retain their identity, keeping progress updates out of most of the dashboard. |
| Authentication and SDK startup | Session validation still checks revocation and ownership on each protected request, fetching only required fields. [Google SDK imports](../backend/src/modules/google/google-client.ts) load Drive and OAuth clients directly. Check these generated import paths during SDK upgrades. |
| Folders | Listing folders previously attempted remote creation. Reads now use only PostgreSQL. Normal creation still tries Drive immediately. [Sync repair](../backend/src/modules/google/google-folder-repair.service.ts) processes parents first and skips locked folders and active reservations for that account. Descendant traversal uses a parent index and terminates on cycles. |
| Drive sync | [Reconciliation](../backend/src/modules/google/google-file-sync.service.ts) groups up to 25 parent IDs per query, keeps page tokens separate and imports new objects in batches. It rechecks registrations under the user lock and stops before the deletion pass if Drive reports an incomplete search. Earlier page imports can remain committed. |
| Quota and S3 | [Quota refreshes](../backend/src/modules/storage/quota-refresh.ts) share work per account in one process. Changes during a scan queue one follow-up scan. S3 validates the proposed credentials and reads quota before saving account, credentials and quota together. Object keys fit the catalog's 191-character limit while the full display name remains separate. |
| Provider integrity | S3 no longer depends on a Google OAuth configuration. [Configuration deletion](../backend/src/modules/provider-configs/provider-config.routes.ts) blocks deletion while a Drive account depends on it and detaches legacy S3 links before the foreign-key cascade can remove account records. |
| Recycle Bin and activity | The dashboard requests 100 trash rows per page, matching the batch limit. [File routes](../backend/src/modules/files/file.routes.ts) apply a stable secondary sort and batch the audit insert for changed rows. Older callers can still request an unpaginated list. Batch audit logging remains best effort. |
| Downloads | [ZIP streaming](../backend/src/modules/files/stream-zip.ts) opens one source at a time, reuses clients within the request, avoids recompressing common compressed media and aborts the response on an interrupted source. Google-native documents use their export formats. |

## Results and limits

| Metric | Baseline | Revised | Evidence |
| --- | ---: | ---: | --- |
| Initial JavaScript, before compression | 458.55 kB | 325.21 kB | Production build, entry script plus all JavaScript module preloads in the HTML |
| CommonJS modules loaded by the compiled Express app | 1,490 | 585 | Fresh Node process after importing the app, before starting the server |
| All Files initial data requests | 6 | 4 | Code paths for a normal mount, excluding session validation and background events |
| All Files search change | 3 requests | 1 request | File list only after the folder index loads |
| Trash or restore 100 matching files | 102 Prisma calls | 2 Prisma calls | Previous read, update and individual audit writes versus returning update and bulk insert, excluding authentication |
| Import a page of 1,000 new Drive objects | 1 transaction per object | 1 transaction per page | Mocked page with one concurrent registration inserted the remaining 999 rows once |
| Traverse a 5,000-folder chain | 271.03 ms | 1.76 ms | Node 22.22.1, reversed input, one warm-up and median of five in-memory runs |

The initial JavaScript reduction is about 29%. Route chunks still load on demand and the PWA can precache them in the background. These measurements describe startup assets, code paths and isolated operations. They do not predict network transfer time, production latency or database throughput.

Both applications passed `npm run build` and `npm test`. The 30 backend and 16 frontend tests include a 112-photo queue, lost acknowledgements, cancellation, quota contention, sync completeness, failed S3 reconnects, Google exports and interrupted ZIPs. The tests use in-process database and provider substitutes. The authorized local PostgreSQL service refused connections. Real row-lock behavior, query plans, browser rendering, live provider transfers and deployment remain unverified.

## Remaining findings in priority order

1. **High — public Google editing.** The owner-only [public-permission endpoint](../backend/src/modules/files/file.routes.ts) creates an `anyone` permission with the `writer` role. Revoking a 9Drive share only disables the application link. The dashboard compares a display label with a provider ID, which can hide the separate Google action. Review existing Google grants, require explicit edit consent and add separate Drive revocation before exposing that action more widely. No sharing policy or remote permissions changed in this review.
2. **High — concurrent permanent deletion and restore.** The permanent-delete route reads trashed rows, calls storage, then deletes catalog rows. A restore can race between those steps. Introduce a persistent deletion state with recovery for interrupted deletes, and reject restores while deletion is in progress. Test the interleaving before changing destructive behavior.
3. **Medium — catalog consistency.** The [schema](../backend/prisma/schema.prisma) indexes provider file IDs but does not enforce account-scoped uniqueness. Audit existing duplicates and dependent shares before adding a constraint. Folder repair and first-time Drive root creation still hold row locks during bounded provider calls. A database rollback after remote creation can leave an unmapped folder. Use recoverable provider IDs for a future repair workflow.
4. **Medium — large accounts.** Sync retains an account-sized snapshot and updates changed rows individually. S3 quota refresh lists the bucket, and separate application processes cannot share scans. Measure scan duration and memory before introducing incremental sync or scheduled reconciliation. Examine query plans for trash ordering, activity ordering, name search and the storage breakdown aggregate on representative data.
5. **Medium — downloads and sharing.** Authenticated downloads still call `response.blob()` in the browser. Large archives can exhaust client memory. Evaluate a short-lived download authorization with a browser-managed transfer. Invite roles are stored separately from owner-scoped file routes. Define and test each role's allowed operations before expanding access.
6. **Operations.** The [admin update route](../backend/src/modules/system/system.routes.ts) can start a host update script or Git pull and reads the update log synchronously. Isolate deployment privileges and bound log reads. The backend Docker build generates Prisma twice during its build step. Check static asset compression and immutable caching at the deployed proxy, keeping the service worker and HTML revalidatable.

## Release checks

Deploy the backend before the dashboard. This patch needs no new migration. In a test environment, interrupt a multi-file transfer during finalization, run a concurrent sync, retry cancellation, and compare downloaded bytes with the originals. Verify one catalog row per object, one quota charge and no abandoned leases. Include S3, Drive relay and the optional direct Drive path.

Track failure counts by upload stage and Prisma code, transaction duration, pool wait time and the proportion of uploads requiring manual retries. Correlate these with provider confirmation times. Keep credentials, share tokens, resumable URLs, file contents and raw request bodies out of logs.
