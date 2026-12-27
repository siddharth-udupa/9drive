import { OAuth2Client } from 'google-auth-library'
import { google, type drive_v3 } from './google-client.js'
import type { ConnectedAccount, ProviderConfig } from '@prisma/client'
import { env } from '../../config/env.js'
import { prisma } from '../../config/prisma.js'
import { decryptText, encryptText } from '../../utils/crypto.js'
import { coalesceQuotaRefresh } from '../storage/quota-refresh.js'
import { GoogleReconnectError, googleReconnectCode, needsGoogleReconnect } from './google-reconnect.js'

const googleDriveFolderMimeType = 'application/vnd.google-apps.folder'
const appFolderName = '9drive'

export function isLoopbackUrl(value: string) {
  try {
    return ['localhost', '127.0.0.1', '::1', '[::1]'].includes(new URL(value).hostname)
  } catch {
    return false
  }
}

export function googleRedirectUriFromRequest(req: { protocol: string; get: (name: string) => string | undefined }) {
  const host = req.get('host')
  return host ? `${req.protocol}://${host}/connected-accounts/google/callback` : undefined
}

// The stored redirectUri is frozen at seed/config-save time and defaults to
// localhost, so it can go stale after deployment. Prefer an explicit env
// override, then heal a loopback stored value from a public request host.
// A loopback env value (e.g. the docker-compose default) never wins over a
// public request host either.
export function resolveGoogleRedirectUri(config: { redirectUri: string }, requestRedirectUri?: string) {
  const publicRequestUri = requestRedirectUri && !isLoopbackUrl(requestRedirectUri) ? requestRedirectUri : undefined
  if (env.GOOGLE_REDIRECT_URI && !(publicRequestUri && isLoopbackUrl(env.GOOGLE_REDIRECT_URI))) {
    return env.GOOGLE_REDIRECT_URI
  }
  if (publicRequestUri && isLoopbackUrl(config.redirectUri)) return publicRequestUri
  return config.redirectUri
}

// Google also refreshes credentials automatically during Drive API calls.
class DriveOAuthClient extends OAuth2Client {
  constructor(config: ProviderConfig, private readonly account?: ConnectedAccount, redirectUri?: string) {
    super(decryptText(config.clientIdEncrypted), decryptText(config.clientSecretEncrypted), redirectUri ?? resolveGoogleRedirectUri(config))
  }

  protected override async refreshTokenNoCache(token?: string | null) {
    try {
      return await super.refreshTokenNoCache(token)
    } catch (error) {
      const failure = error as { response?: { data?: { error?: string } } }
      if (!this.account || failure?.response?.data?.error !== 'invalid_grant') throw error

      // A refresh started before a reconnect must not invalidate the new grant.
      const { id, refreshTokenEncrypted } = this.account
      await prisma.connectedAccount.updateMany({
        where: { id, status: 'connected', refreshTokenEncrypted },
        data: { lastError: googleReconnectCode },
      })
      throw new GoogleReconnectError()
    }
  }
}

export function createOAuthClient(config: ProviderConfig, requestRedirectUri?: string) {
  return new DriveOAuthClient(config, undefined, resolveGoogleRedirectUri(config, requestRedirectUri))
}

export async function getAuthedGoogleClient(account: ConnectedAccount) {
  if (account.status !== 'connected') throw new Error('Reconnect this Google Drive account in Settings.')
  if (needsGoogleReconnect(account)) throw new GoogleReconnectError()
  if (!account.accessTokenEncrypted || !account.refreshTokenEncrypted || !account.tokenExpiresAt) throw new Error('Google account tokens are missing.')
  if (!account.providerConfigId) throw new Error('Google provider config is missing.')
  const config = await prisma.providerConfig.findUniqueOrThrow({ where: { id: account.providerConfigId } })
  const client = new DriveOAuthClient(config, account)
  client.setCredentials({
    access_token: decryptText(account.accessTokenEncrypted),
    refresh_token: decryptText(account.refreshTokenEncrypted),
    expiry_date: account.tokenExpiresAt.getTime(),
  })

  if (account.tokenExpiresAt.getTime() < Date.now() + 60_000) {
    const result = await client.refreshAccessToken()
    const credentials = result.credentials
    if (credentials.access_token) {
      await prisma.connectedAccount.updateMany({
        where: { id: account.id, status: 'connected', refreshTokenEncrypted: account.refreshTokenEncrypted },
        data: {
          accessTokenEncrypted: encryptText(credentials.access_token),
          tokenExpiresAt: new Date(credentials.expiry_date ?? Date.now() + 3600_000),
        },
      })
      client.setCredentials(credentials)
    }
  }

  return client
}

export const syncGoogleQuota = coalesceQuotaRefresh(async (accountId) => {
  const account = await prisma.connectedAccount.findUniqueOrThrow({ where: { id: accountId } })
  const auth = await getAuthedGoogleClient(account)
  const drive = google.drive({ version: 'v3', auth })
  const about = await drive.about.get({ fields: 'storageQuota(limit,usage,usageInDriveTrash)' }, { timeout: 15_000 })
  const quota = about.data.storageQuota
  const total = quota?.limit ? BigInt(quota.limit) : null
  const used = quota?.usage ? BigInt(quota.usage) : 0n
  return prisma.storageAccount.upsert({
    where: { connectedAccountId: accountId },
    create: {
      connectedAccountId: accountId,
      totalBytes: total,
      usedBytes: used,
      availableBytes: total === null ? null : total - used,
      trashBytes: quota?.usageInDriveTrash ? BigInt(quota.usageInDriveTrash) : null,
      lastSyncedAt: new Date(),
    },
    update: {
      totalBytes: total,
      usedBytes: used,
      availableBytes: total === null ? null : total - used,
      trashBytes: quota?.usageInDriveTrash ? BigInt(quota.usageInDriveTrash) : null,
      lastSyncedAt: new Date(),
    },
  })
})

function escapeDriveQueryValue(value: string) {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")
}

export async function ensureGoogleAppFolder(account: ConnectedAccount, client?: drive_v3.Drive, lookupTimeout = 10_000) {
  const drive = client ?? google.drive({ version: 'v3', auth: await getAuthedGoogleClient(account) })
  const queryName = escapeDriveQueryValue(appFolderName)
  const options = { timeout: 10_000 }
  const findFolder = async (timeout: number) => (await drive.files.list({
    q: `name = '${queryName}' and mimeType = '${googleDriveFolderMimeType}' and 'root' in parents and trashed = false`,
    spaces: 'drive',
    fields: 'files(id)',
    orderBy: 'createdTime',
    pageSize: 1,
  }, { timeout })).data.files?.[0]?.id

  const existing = await findFolder(lookupTimeout)
  if (existing) return existing

  // Serialize first-time creation across web, API and sync requests.
  return prisma.$transaction(async (db) => {
    await db.$queryRaw`SELECT id FROM connected_accounts WHERE id = ${account.id} FOR NO KEY UPDATE`
    const folderId = await findFolder(options.timeout) ?? (await drive.files.create({
      requestBody: { name: appFolderName, mimeType: googleDriveFolderMimeType, parents: ['root'] },
      fields: 'id',
    }, options)).data.id
    if (!folderId) throw new Error('Failed to create Google Drive app folder.')
    return folderId
  }, { timeout: 25_000 })
}
