import { ApiError, apiFetch } from '@/lib/api'
import { getPendingUpload, savePendingUpload, type PendingUpload } from '@/lib/browser-upload-storage'
import { uploadRequest } from '@/lib/upload-request'

const mib = 1024 * 1024
const maxDirectChunkSize = 16 * mib
const relayChunkSize = 4 * mib
const hashBlockSize = 4 * mib
const chunkTimeoutMs = 105_000

// Learn from earlier files in the same selection so a slow connection doesn't
// have to time out once per photo. Keep non-final chunks aligned to 256 KiB.
export class DirectChunkSizer {
  size = maxDirectChunkSize

  observe(chunkSize: number, sent: number, confirmed: number, elapsedMs: number) {
    if (chunkSize !== this.size) return // Another transfer already adjusted the limit.
    if (confirmed < sent || elapsedMs > chunkTimeoutMs / 2) {
      const limit = confirmed < sent ? this.size / 4 : this.size / 2
      this.size = Math.max(256 * 1024, limit)
    } else if (sent === this.size && elapsedMs < 10_000) {
      this.size = Math.min(maxDirectChunkSize, this.size * 2)
    }
  }
}

// Share the two slots across batches. A manual retry gets the next available slot.
export function createUploadQueue() {
  const waiting: (() => void)[] = []
  let active = 0
  return async (run: () => Promise<void>, priority = false) => {
    if (active >= 2) {
      await new Promise<void>((resolve) => {
        if (priority) waiting.unshift(resolve)
        else waiting.push(resolve)
      })
    } else {
      active += 1
    }
    try {
      await run()
    } finally {
      const next = waiting.shift()
      if (next) next()
      else active -= 1
    }
  }
}

type Transport = 'direct' | 'relay'
export type UploadView = {
  sessionId: string
  status: 'ready' | 'expired' | 'completed' | 'canceled'
  offset: string
  provider: 'google_drive' | 's3' | null
  transport: Transport | null
  writerLeaseMs: number
  sameWriter?: boolean
  uploadUrl?: string
  cleanupMessage?: string
}

export class OriginalFileRequired extends Error {}
export class DirectTransferFailed extends Error {}

export function newUploadId() {
  if (crypto.randomUUID) return crypto.randomUUID()
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

export function confirmedBytes(view: UploadView, total: number) {
  const offset = Number(view.offset)
  if (!/^\d+$/.test(view.offset) || !Number.isSafeInteger(offset) || offset < 0 || offset > total) {
    throw new Error('9Drive returned an invalid upload position.')
  }
  return offset
}

function settled(view: UploadView) {
  return view.status === 'completed' || view.status === 'canceled'
}

function sessionPath(record: PendingUpload) {
  return `/uploads/browser/${record.sessionId}`
}

async function startUpload(record: PendingUpload, signal: AbortSignal) {
  signal.throwIfAborted()
  record.startRequested = true
  await savePendingUpload(record)
  const view = await retryMetadata(signal, () => apiFetch<UploadView>('/uploads/browser', {
    method: 'POST', signal, cache: 'no-store',
    body: JSON.stringify({
      requestId: record.requestId, fileName: record.fileName, mimeType: record.mimeType,
      sizeBytes: String(record.size), folderId: record.folderId, targetAccountId: record.targetAccountId,
    }),
  }))
  record.sessionId = view.sessionId
  signal.throwIfAborted()
  await savePendingUpload(record)
  return view
}

export function checkBrowserUpload(record: PendingUpload, signal: AbortSignal, expectFinal = false) {
  return retryMetadata(signal, () => apiFetch<UploadView>(`${sessionPath(record)}/reconcile`, {
    method: 'POST', signal, cache: 'no-store',
    body: expectFinal ? JSON.stringify({ complete: true }) : undefined,
  }), expectFinal)
}

export async function cancelBrowserUpload(record: PendingUpload, signal: AbortSignal) {
  if (!record.sessionId) {
    // A start response can be lost after the backend has reserved storage.
    const lookup = await startUpload(record, signal)
    if (settled(lookup)) return lookup
  }
  return retryMetadata(signal, () => apiFetch<UploadView>(sessionPath(record), { method: 'DELETE', signal, cache: 'no-store' }))
}

async function pause(attempt: number, signal: AbortSignal) {
  signal.throwIfAborted()
  await new Promise<void>((resolve, reject) => {
    const abort = () => {
      window.clearTimeout(timer)
      reject(signal.reason)
    }
    const timer = window.setTimeout(() => {
      signal.removeEventListener('abort', abort)
      resolve()
    }, 400 * 2 ** attempt + Math.random() * 300)
    signal.addEventListener('abort', abort, { once: true })
  })
}

function isTransient(error: unknown) {
  if (error instanceof ApiError && error.code === 'DATABASE_SCHEMA_ERROR') return false
  return !(error instanceof ApiError) || error.status >= 500 || error.status === 408 || error.status === 429 ||
    error.code === 'UPLOAD_BUSY' ||
    // Older servers return a generic 400 even for transaction timeouts.
    (error.status === 400 && error.code === 'DATABASE_ERROR')
}

// Only replay idempotent operations. Interrupted data PUTs must first be
// reconciled against the provider, even if the browser sent the entire body.
async function retryMetadata(signal: AbortSignal, request: () => Promise<UploadView>, expectFinal = false) {
  for (let attempt = 0; ; attempt += 1) {
    signal.throwIfAborted()
    try {
      const status = await request()
      if (!expectFinal || settled(status) || status.status === 'expired' || attempt >= 3) return status
    } catch (error) {
      signal.throwIfAborted()
      if (attempt >= 3 || !isTransient(error)) throw error
    }
    await pause(attempt, signal)
  }
}

async function hashBlock(file: File, index: number) {
  const bytes = await file.slice(index * hashBlockSize, (index + 1) * hashBlockSize).arrayBuffer()
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

async function verifyPrefix(record: PendingUpload, file: File, offset: number, signal: AbortSignal, renewIfNeeded: () => Promise<void>) {
  if (!offset) return
  if (!crypto.subtle) throw new OriginalFileRequired('This browser needs HTTPS to verify the original file after reopening the page.')
  for (let block = 0; block < Math.ceil(offset / hashBlockSize); block += 1) {
    signal.throwIfAborted()
    if (!record.hashes[block] || record.hashes[block] !== await hashBlock(file, block)) {
      throw new OriginalFileRequired('The selected file does not match the bytes already in Google Drive. Select the original file.')
    }
    await renewIfNeeded()
  }
}

async function rememberBlocks(record: PendingUpload, file: File, start: number, end: number, signal: AbortSignal) {
  if (!crypto.subtle) return
  let changed = false
  for (let block = Math.floor(start / hashBlockSize); block < Math.ceil(end / hashBlockSize); block += 1) {
    if (record.hashes[block]) continue
    const hash = await hashBlock(file, block)
    signal.throwIfAborted()
    record.hashes[block] = hash
    changed = true
  }
  if (changed) await savePendingUpload(record)
}

function directUrl(grant: UploadView) {
  let url: URL
  try {
    url = new URL(grant.uploadUrl ?? '')
  } catch {
    throw new DirectTransferFailed('The Google Drive upload link could not be opened.')
  }
  if (url.protocol !== 'https:' || url.port || url.username || url.password || url.hash
    || !['www.googleapis.com', 'upload.googleapis.com'].includes(url.hostname)
    || url.pathname !== '/upload/drive/v3/files' || !url.searchParams.get('upload_id')) {
    throw new DirectTransferFailed('The Google Drive upload link could not be opened.')
  }
  return url.href
}

function directOffset(xhr: XMLHttpRequest, fileSize: number) {
  // A CORS response can expose the status while withholding the Range header.
  const match = /^range:\s*bytes=0-(\d+)\s*$/im.exec(xhr.getAllResponseHeaders())
  if (!match) return null
  const offset = Number(match[1]) + 1
  return Number.isSafeInteger(offset) && offset > 0 && offset <= fileSize ? offset : null
}

type TransferOptions = {
  record: PendingUpload
  file: File
  originalFile: boolean
  writerId: string
  signal: AbortSignal
  through9Drive?: boolean
  directChunks?: DirectChunkSizer
  onProgress: (bytes: number, stage?: 'uploading' | 'finalizing' | 'verifying') => void
}

async function resumeUpload(record: PendingUpload, writerId: string, signal: AbortSignal, options: { transport?: Transport; renew?: boolean; recoverToRoot?: boolean } = {}) {
  return retryMetadata(signal, () => apiFetch<UploadView>(`${sessionPath(record)}/resume`, {
    method: 'POST', signal, cache: 'no-store', body: JSON.stringify({ writerId, ...options }),
  }))
}

export function recoverBrowserUpload(record: PendingUpload, writerId: string, signal: AbortSignal) {
  return resumeUpload(record, writerId, signal, { recoverToRoot: true })
}

function relayChunk(options: TransferOptions, body: Blob, start = 0, range?: string) {
  return apiFetch<UploadView>(`${sessionPath(options.record)}/data`, {
    method: 'PUT', signal: options.signal, body, cache: 'no-store',
    headers: {
      'Content-Type': 'application/octet-stream', 'X-Upload-Writer': options.writerId,
      ...(range ? { 'Content-Range': range } : {}),
    },
    uploadTimeoutMs: range ? chunkTimeoutMs : undefined,
    onUploadProgress: (loaded) => options.onProgress(start + loaded, start + loaded >= options.file.size ? 'finalizing' : 'uploading'),
  })
}

async function transferS3(options: TransferOptions) {
  try {
    return await relayChunk(options, options.file)
  } catch (error) {
    options.signal.throwIfAborted()
    if (error instanceof ApiError && error.status === 413) {
      throw new Error('This server rejected the S3 upload size. Use a backend deployment that accepts the whole file.')
    }
    if (!isTransient(error)) throw error
    const view = await checkBrowserUpload(options.record, options.signal, true)
    if (settled(view)) return view
    throw new Error('S3 has no confirmed file yet. Retry to send the file again.')
  }
}

export async function transferBrowserUpload(options: TransferOptions) {
  const { record, file, writerId, signal, onProgress } = options
  if (file.name !== record.fileName || file.size !== record.size) throw new OriginalFileRequired('Select a file with the original name and size to resume this upload.')
  if (!record.sessionId) {
    const started = await startUpload(record, signal)
    if (settled(started)) return started
  }

  const resumeOptions = options.through9Drive ? { transport: 'relay' as const } : undefined
  let grant = await resumeUpload(record, writerId, signal, resumeOptions)
  if (settled(grant)) return grant
  if (grant.provider === 's3') return transferS3(options)

  let leaseEnds = performance.now() + grant.writerLeaseMs
  const renewIfNeeded = async () => {
    if (performance.now() + chunkTimeoutMs + 12_000 < leaseEnds) return
    const renewed = await resumeUpload(record, writerId, signal, { renew: true })
    if (settled(renewed)) return renewed
    leaseEnds = performance.now() + renewed.writerLeaseMs
  }

  async function verifyPosition(view: UploadView) {
    const offset = confirmedBytes(view, file.size)
    if (options.originalFile && view.sameWriter) return offset
    if (offset > 0) {
      onProgress(offset, 'verifying')
      const latest = await getPendingUpload(record.requestId)
      if (latest?.userId === record.userId && latest.sessionId === record.sessionId) record.hashes = latest.hashes
      await verifyPrefix(record, file, offset, signal, async () => { await renewIfNeeded() })
    }
    signal.throwIfAborted()
    record.hashes = record.hashes.slice(0, Math.ceil(offset / hashBlockSize))
    await savePendingUpload(record)
    return offset
  }

  let offset = await verifyPosition(grant)
  const directChunks = options.directChunks ?? new DirectChunkSizer()
  let noProgress = 0
  let restarted = false
  for (;;) {
    signal.throwIfAborted()
    const renewed = await renewIfNeeded()
    if (renewed) return renewed
    const direct = grant.transport === 'direct'
    const chunkSize = direct ? directChunks.size : relayChunkSize
    const end = Math.min(file.size, offset + chunkSize)
    let elapsedMs = 0
    let status: UploadView | undefined
    let nextOffset: number | null = null
    let expectFinal = offset === file.size

    if (!expectFinal) {
      await rememberBlocks(record, file, offset, end, signal)
      onProgress(offset)
      const range = `bytes ${offset}-${end - 1}/${file.size}`
      const chunk = file.slice(offset, end, 'application/octet-stream')
      const startedAt = performance.now()
      try {
        if (direct) {
          const xhr = await uploadRequest(directUrl(grant), {
            body: chunk, signal, timeoutMs: chunkTimeoutMs,
            headers: new Headers({ 'Content-Type': 'application/octet-stream', 'Content-Range': range }),
            onProgress: (loaded) => onProgress(offset + loaded, offset + loaded >= file.size ? 'finalizing' : 'uploading'),
          })
          if (xhr.status === 308) nextOffset = directOffset(xhr, file.size)
          expectFinal = xhr.status === 200 || xhr.status === 201
        } else {
          status = await relayChunk(options, chunk, offset, range)
        }
      } catch (error) {
        signal.throwIfAborted()
        if (error instanceof DirectTransferFailed || (!direct && !isTransient(error)
          && (!(error instanceof ApiError) || error.code !== 'UPLOAD_OFFSET_CHANGED'))) throw error
      }
      elapsedMs = performance.now() - startedAt
    }

    if (expectFinal) onProgress(file.size, 'finalizing')
    if (!status && (nextOffset === null || nextOffset <= offset || nextOffset > end || nextOffset === file.size)) {
      status = await checkBrowserUpload(record, signal, expectFinal)
    }
    if (status?.status === 'canceled') return status
    if (status?.status === 'expired') {
      if (restarted) throw new Error('The Google Drive session expired again. Retry to start a fresh session.')
      grant = await resumeUpload(record, writerId, signal, resumeOptions)
      if (settled(grant)) return grant
      restarted = true
      leaseEnds = performance.now() + grant.writerLeaseMs
      offset = await verifyPosition(grant)
      noProgress = 0
      continue
    }

    const confirmed = status ? confirmedBytes(status, file.size) : nextOffset!
    if (direct && end > offset) directChunks.observe(chunkSize, end - offset, confirmed - offset, elapsedMs)
    if (status?.status === 'completed') return status
    if (confirmed < offset || confirmed > end) throw new Error('Google Drive reported a different position. Retry to check the confirmed bytes.')
    if (confirmed === offset) {
      if (noProgress >= 2) {
        if (direct && offset < file.size) throw new DirectTransferFailed('Google Drive confirmed no new bytes. Retry here or send the remaining bytes through 9Drive.')
        throw new Error('Storage has not confirmed the upload yet. Retry to check the status.')
      }
      await pause(noProgress, signal)
      noProgress += 1
    } else {
      noProgress = 0
      offset = confirmed
      onProgress(offset, offset === file.size ? 'finalizing' : 'uploading')
    }
  }
}
