import { Router } from 'express'
import { z } from 'zod'
import { prisma } from '../../config/prisma.js'
import { requireAuth, type AuthRequest } from '../../middleware/auth.middleware.js'
import { encryptText, randomToken } from '../../utils/crypto.js'
import { getAuthedGoogleClient, syncGoogleQuota } from '../google/google.service.js'
import { needsGoogleReconnect } from '../google/google-reconnect.js'
import { completeGoogleOAuth, googleOAuthCallback, oauthChallengeSchema, oauthCompletionSchema, startGoogleOAuth } from '../google/google-oauth-flow.js'
import { syncS3Quota, testS3Connection, validateS3Address } from '../s3/s3.service.js'

export const connectedAccountRouter = Router()

const s3ConnectSchema = z.object({
  name: z.string().trim().min(1).max(191),
  bucket: z.string().trim().min(1).max(191),
  region: z.string().trim().min(1).max(191),
  endpoint: z.string().url().optional().or(z.literal('')),
  accessKeyId: z.string().min(1),
  secretAccessKey: z.string().min(1),
  forcePathStyle: z.boolean().optional(),
  quotaBytes: z.string().regex(/^\d+$/).optional().nullable(),
})

async function syncQuotaForAccount(account: { id: string; provider: string }) {
  if (account.provider === 's3') return syncS3Quota(account.id)
  return syncGoogleQuota(account.id)
}

connectedAccountRouter.get('/', requireAuth, async (req: AuthRequest, res, next) => {
  try {
    const listAccounts = () => prisma.connectedAccount.findMany({
      where: { userId: req.user!.id, status: 'connected' },
      include: { storageAccount: true },
      orderBy: { createdAt: 'desc' },
    })
    const accounts = await listAccounts()
    // Check expired access tokens even when the dashboard has a cached quota.
    // Only a rejected refresh grant marks a Drive as needing sign-in.
    const checks = accounts.filter((account) => !needsGoogleReconnect(account) && (
      !account.storageAccount?.lastSyncedAt ||
      (account.provider === 'google_drive' && account.tokenExpiresAt && account.tokenExpiresAt <= new Date())
    ))
    await Promise.allSettled(checks.map((account) => account.storageAccount?.lastSyncedAt
      ? getAuthedGoogleClient(account)
      : syncQuotaForAccount(account)))
    const syncedAccounts = checks.length ? await listAccounts() : accounts

    return res.json({
      accounts: syncedAccounts.map(({ accessTokenEncrypted: _a, refreshTokenEncrypted: _r, storageAccount, ...account }) => ({
        ...account,
        needsReconnect: needsGoogleReconnect(account),
        storageAccount: storageAccount ? {
          ...storageAccount,
          totalBytes: storageAccount.totalBytes?.toString() ?? null,
          usedBytes: storageAccount.usedBytes.toString(),
          availableBytes: storageAccount.availableBytes?.toString() ?? null,
          trashBytes: storageAccount.trashBytes?.toString() ?? null,
        } : null,
      })),
    })
  } catch (error) {
    return next(error)
  }
})

async function createGoogleConnectUrl(req: AuthRequest) {
  const userId = req.user!.id
  const query = z.object({ providerConfigId: z.string().min(1).optional(), challenge: oauthChallengeSchema }).parse(req.query)
  const config = query.providerConfigId
    ? await prisma.providerConfig.findFirstOrThrow({ where: { id: query.providerConfigId, OR: [{ userId }, { userId: null }], provider: 'google_drive', status: 'active' } })
    : await prisma.providerConfig.findFirstOrThrow({ where: { userId: null, provider: 'google_drive', status: 'active' }, orderBy: { createdAt: 'desc' } })
  return startGoogleOAuth(config, query.challenge, userId)
}

connectedAccountRouter.post('/s3', requireAuth, async (req: AuthRequest, res, next) => {
  try {
    const body = s3ConnectSchema.parse(req.body)
    validateS3Address(body)
    const providerConfig = await prisma.providerConfig.findFirstOrThrow({ where: { provider: 'google_drive', status: 'active' }, orderBy: { createdAt: 'desc' } })
    const providerAccountId = `${body.bucket}:${body.endpoint || body.region}`
    const existingAccount = await prisma.connectedAccount.findUnique({ where: { userId_provider_providerAccountId: { userId: req.user!.id, provider: 's3', providerAccountId } } })
    const account = existingAccount
      ? await prisma.connectedAccount.update({
        where: { id: existingAccount.id },
        data: {
          providerConfigId: providerConfig.id,
          email: `${body.bucket} (S3)`,
          displayName: body.name,
          accessTokenEncrypted: encryptText('s3'),
          refreshTokenEncrypted: encryptText(randomToken()),
          tokenExpiresAt: new Date(Date.now() + 100 * 365 * 24 * 60 * 60 * 1000),
          scopes: [],
          status: 'connected',
        },
      })
      : await prisma.connectedAccount.create({ data: {
        userId: req.user!.id,
        providerConfigId: providerConfig.id,
        provider: 's3',
        providerAccountId,
        email: `${body.bucket} (S3)`,
        displayName: body.name,
        accessTokenEncrypted: encryptText('s3'),
        refreshTokenEncrypted: encryptText(randomToken()),
        tokenExpiresAt: new Date(Date.now() + 100 * 365 * 24 * 60 * 60 * 1000),
        scopes: [],
        status: 'connected',
      } })
    const config = await prisma.s3StorageConfig.upsert({
      where: { connectedAccountId: account.id },
      create: {
        userId: req.user!.id,
        connectedAccountId: account.id,
        name: body.name,
        bucket: body.bucket,
        region: body.region,
        endpoint: body.endpoint || null,
        accessKeyIdEncrypted: encryptText(body.accessKeyId),
        secretAccessKeyEncrypted: encryptText(body.secretAccessKey),
        forcePathStyle: body.forcePathStyle ?? Boolean(body.endpoint),
        quotaBytes: body.quotaBytes ? BigInt(body.quotaBytes) : null,
      },
      update: {
        name: body.name,
        bucket: body.bucket,
        region: body.region,
        endpoint: body.endpoint || null,
        accessKeyIdEncrypted: encryptText(body.accessKeyId),
        secretAccessKeyEncrypted: encryptText(body.secretAccessKey),
        forcePathStyle: body.forcePathStyle ?? Boolean(body.endpoint),
        quotaBytes: body.quotaBytes ? BigInt(body.quotaBytes) : null,
        status: 'active',
      },
    })
    try {
      await testS3Connection(config)
      const quota = await syncS3Quota(account.id)
      return res.status(201).json({
        account: {
          ...account,
          storageAccount: { ...quota, totalBytes: quota.totalBytes?.toString() ?? null, usedBytes: quota.usedBytes.toString(), availableBytes: quota.availableBytes?.toString() ?? null, trashBytes: quota.trashBytes?.toString() ?? null },
        },
      })
    } catch (error) {
      if (!existingAccount) await prisma.connectedAccount.delete({ where: { id: account.id } }).catch(() => undefined)
      throw error
    }
  } catch (error) {
    return next(error)
  }
})

connectedAccountRouter.get('/google/connect-url', requireAuth, async (req: AuthRequest, res, next) => {
  try {
    res.setHeader('Cache-Control', 'no-store')
    return res.json(await createGoogleConnectUrl(req))
  } catch (error) {
    return next(error)
  }
})

connectedAccountRouter.get('/google/connect', requireAuth, async (req: AuthRequest, res, next) => {
  try {
    const { url } = await createGoogleConnectUrl(req)
    res.setHeader('Cache-Control', 'no-store')
    return res.redirect(url)
  } catch (error) {
    return next(error)
  }
})

connectedAccountRouter.get('/google/callback', googleOAuthCallback)

connectedAccountRouter.post('/google/complete', requireAuth, async (req: AuthRequest, res, next) => {
  try {
    const userId = req.user!.id
    const input = oauthCompletionSchema.parse(req.body)
    const google = await completeGoogleOAuth(input, userId).catch(() => null)
    if (!google) return res.status(400).json({ code: 'GOOGLE_OAUTH_FAILED', message: 'Google authorization expired or failed. Start again.' })
    const { connection, providerAccountId } = google
    const identity = { userId, provider: 'google_drive', providerAccountId }
    const account = await prisma.$transaction(async (db) => {
      const existing = await db.connectedAccount.findUnique({ where: { userId_provider_providerAccountId: identity } })
      const refreshTokenEncrypted = google.refreshTokenEncrypted ?? (existing && !needsGoogleReconnect(existing) ? existing.refreshTokenEncrypted : null)
      if (!refreshTokenEncrypted) return null
      const data = { ...connection, refreshTokenEncrypted }
      const account = await db.connectedAccount.upsert({
        where: { userId_provider_providerAccountId: identity }, create: { ...identity, ...data }, update: data,
      })
      await db.user.updateMany({ where: { id: userId, email: connection.email, emailVerifiedAt: null }, data: { emailVerifiedAt: new Date() } })
      return account
    })
    if (!account) return res.status(400).json({ code: 'GOOGLE_OAUTH_FAILED', message: 'Google did not grant offline access. Connect again.' })
    void syncGoogleQuota(account.id).catch(() => undefined)
    return res.json({ status: 'ok' })
  } catch (error) {
    return next(error)
  }
})

connectedAccountRouter.post('/:id/sync-quota', requireAuth, async (req: AuthRequest, res, next) => {
  try {
    const accountId = String(req.params.id)
    const account = await prisma.connectedAccount.findFirstOrThrow({ where: { id: accountId, userId: req.user!.id } })
    const quota = await syncQuotaForAccount(account)
    return res.json({
      quota: {
        ...quota,
        totalBytes: quota.totalBytes?.toString() ?? null,
        usedBytes: quota.usedBytes.toString(),
        availableBytes: quota.availableBytes?.toString() ?? null,
        trashBytes: quota.trashBytes?.toString() ?? null,
      },
    })
  } catch (error) {
    return next(error)
  }
})

connectedAccountRouter.delete('/:id', requireAuth, async (req: AuthRequest, res, next) => {
  try {
    const accountId = String(req.params.id)
    await prisma.connectedAccount.updateMany({ where: { id: accountId, userId: req.user!.id }, data: { status: 'disconnected' } })
    return res.json({ status: 'ok' })
  } catch (error) {
    return next(error)
  }
})
