import { GetObjectCommand } from '@aws-sdk/client-s3'
import type { File, ConnectedAccount } from '@prisma/client'
import type { Response } from 'express'
import { once } from 'node:events'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { getAuthedGoogleClient } from '../google/google.service.js'
import { createS3Client, getS3ConfigForAccount } from '../s3/s3.service.js'
import { googleDownloadExportMimeTypes, normalizeHeaders, withExtension } from './stream-google-file.js'

type FileWithAccount = File & { connectedAccount: ConnectedAccount }

const compressedMedia = /^(?:video\/|audio\/|image\/(?:jpeg|png|gif|webp|avif)|application\/(?:zip|gzip|x-7z-compressed|x-rar-compressed))/

export async function streamZip(files: FileWithAccount[], res: Response) {
  const { ZipArchive } = await import('archiver')
  if (res.destroyed) return
  const archive = new ZipArchive({ zlib: { level: 4 } })
  const controller = new AbortController()
  const { signal } = controller
  const abort = () => controller.abort()
  res.once('close', abort)

  // Reuse credentials and HTTP connections only within this download.
  const googleClients = new Map<string, Awaited<ReturnType<typeof getAuthedGoogleClient>>>()
  const s3Clients = new Map<string, { bucket: string; client: ReturnType<typeof createS3Client> }>()

  async function open(file: FileWithAccount) {
    const accountId = file.connectedAccountId
    if (file.provider === 's3') {
      let s3 = s3Clients.get(accountId)
      if (!s3) {
        const config = await getS3ConfigForAccount(accountId, file.userId)
        s3 = { client: createS3Client(config), bucket: config.bucket }
        s3Clients.set(accountId, s3)
      }
      const command = new GetObjectCommand({ Bucket: s3.bucket, Key: file.providerFileId })
      const response = await s3.client.send(command, { abortSignal: signal })
      if (!response.Body) throw new Error('S3 returned no file content.')
      return { stream: response.Body as Readable, name: file.name }
    }

    let auth = googleClients.get(accountId)
    if (!auth) {
      auth = await getAuthedGoogleClient(file.connectedAccount)
      googleClients.set(accountId, auth)
    }
    const headers = normalizeHeaders(await auth.getRequestHeaders())
    const target = googleDownloadExportMimeTypes[file.mimeType]
    const suffix = target ? '/export?mimeType=' + encodeURIComponent(target.mimeType) : '?alt=media'
    const response = await fetch('https://www.googleapis.com/drive/v3/files/' + file.providerFileId + suffix, { headers, signal })
    if (!response.ok || !response.body) {
      await response.body?.cancel()
      throw new Error('Google Drive could not download a selected file.')
    }
    return { stream: Readable.from(response.body, { objectMode: false }), name: target ? withExtension(file.name, target.extension) : file.name }
  }

  let output: Promise<void> | undefined
  try {
    for (const file of files) {
      signal.throwIfAborted()
      const { stream, name } = await open(file)
      try {
        signal.throwIfAborted()
        if (!output) {
          res.setHeader('Content-Type', 'application/zip')
          res.setHeader('Content-Disposition', 'attachment; filename="9drive-download.zip"')
          res.setHeader('Cache-Control', 'private, no-store')
          output = pipeline(archive, res)
          output.catch(abort)
        }
        // Archiver consumes entries serially. Opening all provider bodies first
        // ties up sockets and lets later streams time out behind large files.
        stream.once('error', (error) => archive.destroy(error))
        const appended = once(archive, 'entry', { signal })
        archive.append(stream, { name: name.replace(/[\\/]/g, '_'), store: compressedMedia.test(file.mimeType) })
        await appended
      } finally {
        stream.destroy()
      }
    }
    await Promise.all([archive.finalize(), output])
  } catch (error) {
    // Never finish a truncated ZIP as a successful download.
    controller.abort()
    archive.abort()
    archive.destroy()
    if (output) res.destroy()
    throw error
  } finally {
    res.off('close', abort)
    for (const { client } of s3Clients.values()) client.destroy()
  }
}
