export const DRIVE_CHUNK_ALIGNMENT = 256n * 1024n
export const RELAY_CHUNK_BYTES = 4n * 1024n * 1024n
export const DRIVE_SESSION_MS = 7 * 24 * 60 * 60_000

export class UploadError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message)
  }
}

export function uploadBusy() {
  return new UploadError(409, 'UPLOAD_BUSY', 'This upload is in use. Retry when the other request finishes or its upload lease expires.')
}

export function folderChanged() {
  return new UploadError(409, 'UPLOAD_FOLDER_CHANGED', 'The upload destination changed. You can recover a finished upload to All Files or start again in another folder.')
}

export function googleOffset(range: string | null, total: bigint) {
  if (range === null) return 0n
  const match = /^bytes=0-(\d{1,19})$/i.exec(range)
  if (!match || BigInt(match[1]) >= total) {
    throw new UploadError(502, 'UPLOAD_INVALID_PROVIDER_OFFSET', 'Google Drive returned an invalid upload offset. Retry to check the upload status.')
  }
  return BigInt(match[1]) + 1n
}

export function relayRange(header: string | undefined, length: bigint, total: bigint) {
  const match = header && /^bytes (\d{1,19})-(\d{1,19})\/(\d{1,19})$/.exec(header)
  if (!match) throw new UploadError(400, 'INVALID_CONTENT_RANGE', 'Send one upload chunk with a valid Content-Range header.')
  const [first, last, size] = match.slice(1).map(BigInt)
  if (size !== total || last < first || last >= total || last - first + 1n !== length
    || length > RELAY_CHUNK_BYTES || (last + 1n < total && length % DRIVE_CHUNK_ALIGNMENT !== 0n)) {
    throw new UploadError(400, 'INVALID_CONTENT_RANGE', 'The chunk range, length or alignment does not match this upload.')
  }
  return { first, last }
}

export function googleUploadUri(value: string | null) {
  const url = value && URL.canParse(value) ? new URL(value) : null
  if (!url || url.protocol !== 'https:' || url.port || url.username || url.password || url.hash
    || !['www.googleapis.com', 'upload.googleapis.com'].includes(url.hostname)
    || url.pathname !== '/upload/drive/v3/files' || !url.searchParams.get('upload_id')) {
    throw new UploadError(502, 'UPLOAD_INVALID_PROVIDER_SESSION', 'Google Drive returned an invalid upload session.')
  }
  return url.href
}
