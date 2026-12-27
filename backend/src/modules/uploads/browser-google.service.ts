import type { ConnectedAccount, UploadSession } from '@prisma/client'
import { google, type drive_v3 } from '../google/google-client.js'
import { decryptText } from '../../utils/crypto.js'
import { getAuthedGoogleClient } from '../google/google.service.js'
import { GoogleReconnectError } from '../google/google-reconnect.js'
import { folderChanged, googleOffset, googleUploadUri, UploadError } from './browser-upload.protocol.js'

export const uploadMarker = '9driveUploadId'
export const objectFields = 'id,name,mimeType,size,trashed,parents,appProperties,md5Checksum,createdTime,modifiedTime'
export const googleRequestOptions = { timeout: 15_000 }
export const uploadMetadataOptions = { timeout: 30_000 }

type GoogleErrorData = { error?: string | { errors?: { reason?: string }[] } }

function googleFailure(status?: number, data?: GoogleErrorData) {
  const reason = typeof data?.error === 'object' ? data.error.errors?.[0]?.reason : data?.error
  if (reason === 'invalid_grant' || reason === 'authError' || status === 401) {
    return new UploadError(409, 'UPLOAD_RECONNECT_ACCOUNT', 'Reconnect this Google Drive account in Settings, then retry the upload.')
  }
  if (reason === 'storageQuotaExceeded' || status === 507) {
    return new UploadError(409, 'UPLOAD_PROVIDER_QUOTA', 'Google Drive is out of space. Free up storage on the selected account and retry.')
  }
  if (status === 429 || reason === 'rateLimitExceeded' || reason === 'userRateLimitExceeded' || reason === 'dailyLimitExceeded') {
    return new UploadError(503, 'UPLOAD_PROVIDER_RATE_LIMITED', 'Google Drive is limiting requests. Wait briefly and retry.')
  }
  if (status === 403) return new UploadError(409, 'UPLOAD_PROVIDER_ACCESS_DENIED', 'Google Drive denied access. Check permissions on the destination and reconnect if needed.')
  if (status === 412) return new UploadError(409, 'UPLOAD_OBJECT_CHANGED', 'The file changed in Google Drive during the request.')
  return new UploadError(502, 'UPLOAD_PROVIDER_UNAVAILABLE', 'Google Drive could not confirm the upload. Retry to check its status.')
}

export async function googleUploadRequest<T>(request: () => Promise<T>, missing?: 'object' | 'folder' | 'conflict'): Promise<T | null> {
  try {
    return await request()
  } catch (error) {
    const { response } = error as { response?: { status?: number; data?: GoogleErrorData } }
    if (response?.status === 404 && missing === 'object') return null
    if (response?.status === 404 && missing === 'folder') throw folderChanged()
    if (response?.status === 409 && missing === 'conflict') return null
    if (error instanceof UploadError || error instanceof GoogleReconnectError) throw error
    throw googleFailure(response?.status, response?.data)
  }
}

export async function browserGoogleClient(account: ConnectedAccount) {
  if (!account.accessTokenEncrypted || !account.refreshTokenEncrypted || !account.tokenExpiresAt || !account.providerConfigId) {
    throw googleFailure(401)
  }
  const auth = await googleUploadRequest(() => getAuthedGoogleClient(account))
  if (!auth) throw googleFailure(401)
  return { auth, drive: google.drive({ version: 'v3', auth }) }
}

export function driveUploadMetadata(session: UploadSession): drive_v3.Schema$File {
  if (!session.expectedProviderFileId || !session.providerParentId) throw folderChanged()
  return {
    id: session.expectedProviderFileId,
    name: session.fileName,
    mimeType: session.mimeType,
    parents: [session.providerParentId],
    appProperties: { [uploadMarker]: session.id },
  }
}

export function matchesDriveUpload(session: UploadSession, file: drive_v3.Schema$File) {
  const size = file.size ?? (session.sizeBytes === 0n && file.mimeType === session.mimeType ? '0' : null)
  return file.id === session.expectedProviderFileId && file.appProperties?.[uploadMarker] === session.id
    && size === session.sizeBytes.toString() && file.trashed === false
    && Boolean(file.mimeType && !file.mimeType.startsWith('application/vnd.google-apps.'))
}

export async function readDriveUpload(drive: drive_v3.Drive, fileId: string) {
  return (await readDriveUploadDetails(drive, fileId))?.file ?? null
}

export async function readDriveUploadDetails(drive: drive_v3.Drive, fileId: string) {
  const result = await googleUploadRequest(() => drive.files.get({ fileId, fields: objectFields }, uploadMetadataOptions), 'object')
  if (!result) return null
  const headers = result.headers as Headers | Record<string, string | string[] | undefined>
  const etag = typeof headers.get === 'function' ? headers.get('etag') : (headers as Record<string, string | string[] | undefined>).etag
  return { file: result.data, etag: typeof etag === 'string' ? etag : null }
}

export function readDriveSessionUri(session: UploadSession) {
  try {
    return googleUploadUri(session.googleSessionUriEncrypted && decryptText(session.googleSessionUriEncrypted))
  } catch {
    throw new UploadError(502, 'UPLOAD_INVALID_PROVIDER_SESSION', 'The Google Drive upload session could not be read.')
  }
}

async function driveSessionFetch(uri: string, init: RequestInit) {
  // Neither fetch errors nor Google response bodies belong in application logs or responses.
  try {
    return await fetch(uri, { ...init, redirect: 'manual', signal: init.signal ?? AbortSignal.timeout(20_000) })
  } catch {
    throw googleFailure()
  }
}

async function sessionFailure(response: Response) {
  return googleFailure(response.status, await response.json().catch(() => undefined) as GoogleErrorData | undefined)
}

export async function openDriveSession(session: UploadSession, token: string, origin?: string) {
  const response = await driveSessionFetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json; charset=UTF-8',
      'X-Upload-Content-Type': session.mimeType,
      'X-Upload-Content-Length': session.sizeBytes.toString(),
      ...(origin ? { Origin: origin } : {}),
    },
    body: JSON.stringify(driveUploadMetadata(session)),
  })
  if (response.status === 409) {
    await response.body?.cancel()
    return null
  }
  if (response.status === 404) {
    await response.body?.cancel()
    throw folderChanged()
  }
  if (!response.ok) throw await sessionFailure(response)
  await response.body?.cancel()
  return googleUploadUri(response.headers.get('Location'))
}

export type DriveSessionState = { state: 'ready'; offset: bigint } | { state: 'complete' | 'expired' }

async function driveSessionState(response: Response, total: bigint): Promise<DriveSessionState> {
  if (response.status === 308) {
    await response.body?.cancel()
    return { state: 'ready', offset: googleOffset(response.headers.get('Range'), total) }
  }
  if (response.status === 200 || response.status === 201 || response.status === 404 || response.status === 410) {
    await response.body?.cancel()
    return { state: response.ok ? 'complete' : 'expired' }
  }
  throw await sessionFailure(response)
}

export async function probeDriveSession(session: UploadSession, token: string) {
  const response = await driveSessionFetch(readDriveSessionUri(session), {
    method: 'PUT',
    headers: { Authorization: `Bearer ${token}`, 'Content-Range': `bytes */${session.sizeBytes}` },
    body: new Uint8Array(0),
  })
  return driveSessionState(response, session.sizeBytes)
}

export async function sendDriveRelayChunk(session: UploadSession, token: string, range: string, data: Buffer, signal: AbortSignal) {
  const response = await driveSessionFetch(readDriveSessionUri(session), {
    method: 'PUT',
    headers: { Authorization: `Bearer ${token}`, 'Content-Range': range, 'Content-Type': 'application/octet-stream' },
    body: new Uint8Array(data.buffer, data.byteOffset, data.byteLength) as Uint8Array<ArrayBuffer>,
    signal: AbortSignal.any([signal, AbortSignal.timeout(45_000)]),
  })
  return driveSessionState(response, session.sizeBytes)
}
