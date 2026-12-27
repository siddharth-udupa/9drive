import type { Prisma } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { GoogleReconnectError, needsGoogleReconnect } from '../google/google-reconnect.js'
import { syncGoogleQuota } from '../google/google.service.js'
import { syncS3Quota } from '../s3/s3.service.js'

// Virtual folders can span accounts. A Drive parent ID is only valid on its own account.
export function providerFolderForAccount(folder: { connectedAccountId: string | null; providerFolderId: string | null } | null, accountId: string) {
  return folder?.connectedAccountId === accountId ? folder.providerFolderId : null
}

export async function lockUploadRouting(db: Prisma.TransactionClient, userId: string) {
  await db.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR NO KEY UPDATE`
}

export async function refreshStaleUploadQuotas(userId: string, accountId?: string | null) {
  const accounts = await prisma.connectedAccount.findMany({
    where: { userId, provider: { in: ['google_drive', 's3'] }, status: 'connected', ...(accountId ? { id: accountId } : {}) },
    select: {
      id: true, provider: true, lastError: true, updatedAt: true,
      storageAccount: { select: { lastSyncedAt: true } },
    },
  })

  const staleBefore = Date.now() - 5 * 60_000
  const stale = accounts.filter((account) => !needsGoogleReconnect(account) && (account.storageAccount?.lastSyncedAt?.getTime() ?? 0) < staleBefore)
  await Promise.all(stale.map(async (account) => {
    try {
      if (account.provider === 's3') await syncS3Quota(account.id)
      else await syncGoogleQuota(account.id)
    } catch (error) {
      if (error instanceof GoogleReconnectError) {
        console.warn('[upload] Google Drive reconnect required', { accountId: account.id, code: error.code })
        return
      }
      console.warn('[upload] quota refresh failed', { accountId: account.id })
      await prisma.connectedAccount.updateMany({
        where: { id: account.id, userId, status: 'connected', updatedAt: account.updatedAt },
        data: { lastError: 'Storage quota refresh failed.' },
      }).catch(() => undefined)
    }
  }))
}

export async function selectUploadAccount(
  db: Prisma.TransactionClient,
  userId: string,
  sizeBytes: bigint,
  targetAccountId?: string | null,
  batchReservations = new Map<string, bigint>(),
) {
  const accounts = await db.connectedAccount.findMany({
    where: { userId, provider: { in: ['google_drive', 's3'] }, status: 'connected', ...(targetAccountId ? { id: targetAccountId } : {}) },
    include: { storageAccount: true },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  })
  const reservations = await db.uploadSession.groupBy({
    by: ['targetConnectedAccountId'],
    where: { userId, status: 'uploading', reservationExpiresAt: { gt: new Date() } },
    _sum: { sizeBytes: true },
  })
  const reservedBytes = new Map(reservations.map((row) => [row.targetConnectedAccountId, row._sum.sizeBytes ?? 0n]))
  const eligible = accounts.filter((account) => !needsGoogleReconnect(account)).map((account) => {
    const available = account.storageAccount?.availableBytes
    const reserved = (reservedBytes.get(account.id) ?? 0n) + (batchReservations.get(account.id) ?? 0n)
    return { account, available: available == null ? null : available - reserved }
  }).filter(({ available }) => available === null || available >= sizeBytes)

  if (eligible.length === 0 && accounts.some(needsGoogleReconnect)) throw new GoogleReconnectError()
  if (eligible.length === 0 || targetAccountId) return eligible[0]?.account ?? null

  // Before a user saves a routing preference, the default needs no write.
  const policy = await db.uploadRoutingPolicy.findUnique({
    where: { userId },
    select: { mode: true, priorityAccountIds: true, roundRobinCursor: true },
  })
  if (policy?.mode === 'priority' || policy?.mode === 'round_robin') {
    const priority = Array.isArray(policy.priorityAccountIds) ? policy.priorityAccountIds : []
    const positions = new Map(priority.map((id, index) => [id, index]))
    const ordered = eligible.sort((a, b) => (positions.get(a.account.id) ?? priority.length) - (positions.get(b.account.id) ?? priority.length))
    if (policy.mode === 'priority') return ordered[0].account

    const selected = ordered[policy.roundRobinCursor % ordered.length].account
    await db.uploadRoutingPolicy.update({ where: { userId }, data: { roundRobinCursor: (policy.roundRobinCursor + 1) % 2_147_483_647 } })
    return selected
  }

  return eligible.sort((a, b) => {
    if (a.available === null && b.available === null) return Number(b.account.provider === 's3') - Number(a.account.provider === 's3')
    if (a.available === null) return a.account.provider === 's3' ? -1 : 1
    if (b.available === null) return b.account.provider === 's3' ? 1 : -1
    if (a.available === b.available) return 0
    return a.available > b.available ? -1 : 1
  })[0].account
}

export async function selectAccount(userId: string, sizeBytes: bigint, batchReservations = new Map<string, bigint>(), targetAccountId?: string | null) {
  await refreshStaleUploadQuotas(userId, targetAccountId)
  return prisma.$transaction(async (db) => {
    await lockUploadRouting(db, userId)
    const account = await selectUploadAccount(db, userId, sizeBytes, targetAccountId, batchReservations)
    if (account) batchReservations.set(account.id, (batchReservations.get(account.id) ?? 0n) + sizeBytes)
    return account
  })
}
