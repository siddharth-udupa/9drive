import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ApiError } from '@/lib/api'
import { getStoredUser } from '@/lib/auth'
import {
  cancelBrowserUpload, checkBrowserUpload, confirmedBytes, createUploadQueue, DirectChunkSizer, DirectTransferFailed, newUploadId,
  OriginalFileRequired, recoverBrowserUpload, transferBrowserUpload, type UploadView,
} from '@/lib/browser-upload'
import { getPendingUploads, removePendingUpload, savePendingUploads, type PendingUpload } from '@/lib/browser-upload-storage'

type FileStatus = 'queued' | 'uploading' | 'verifying' | 'finalizing' | 'needs-file' | 'error' | 'done' | 'canceling' | 'cancel-failed' | 'canceled'

export type UploadProgressFile = {
  id: string
  name: string
  size: number
  percent: number
  status: FileStatus
  hasFile: boolean
  message?: string
  canRelay?: boolean
  canRecover?: boolean
}

type UploadJob = { record: PendingUpload; file?: File; originalFile?: File; directChunks?: DirectChunkSizer }
type RunOptions = { through9Drive?: boolean; recover?: boolean; checkOnly?: boolean }
type UploadProgress = {
  files: UploadProgressFile[]
  open: boolean
}
type UploadActions = {
  setOpen: (open: boolean) => void
  uploadFiles: (files: File[], folderId: string | null, targetAccountId?: string | null) => Promise<void>
  retryUpload: (id: string, file?: File, through9Drive?: boolean) => Promise<void>
  recoverToRoot: (id: string) => Promise<void>
  cancelUpload: (id: string) => Promise<void>
  stopUploads: () => void
}

const UploadActionsContext = createContext<UploadActions | null>(null)
const UploadProgressContext = createContext<UploadProgress | null>(null)

function progressRow({ record, file }: UploadJob, status: FileStatus): UploadProgressFile {
  return { id: record.requestId, name: record.fileName, size: record.size, percent: 0, status, hasFile: Boolean(file) }
}

export function UploadProvider({ userId, children }: { userId: string; children: ReactNode }) {
  const [files, setFiles] = useState<UploadProgressFile[]>([])
  const [open, setOpen] = useState(false)
  const jobs = useRef(new Map<string, UploadJob>())
  const operations = useRef(new Map<string, AbortController>())
  const [enqueue] = useState(createUploadQueue)
  const refreshTimer = useRef<number | undefined>(undefined)
  const writer = useRef<string | null>(null)
  const stopped = useRef(false)

  function ownsSession() {
    return !stopped.current && Boolean(userId) && getStoredUser()?.id === userId
  }

  function stopUploads() {
    stopped.current = true
    window.clearTimeout(refreshTimer.current)
    refreshTimer.current = undefined
    for (const controller of operations.current.values()) controller.abort()
    operations.current.clear()
  }

  function refreshDashboard() {
    window.clearTimeout(refreshTimer.current)
    refreshTimer.current = undefined
    if (!ownsSession()) return
    window.dispatchEvent(new Event('9drive:upload-completed'))
    window.dispatchEvent(new Event('9drive:storage-changed'))
  }

  function patch(id: string, fields: Partial<UploadProgressFile>) {
    setFiles((rows) => {
      const index = rows.findIndex((row) => row.id === id)
      if (index < 0) return rows
      const row = rows[index]
      if (Object.entries(fields).every(([key, value]) => row[key as keyof UploadProgressFile] === value)) return rows
      const next = rows.slice()
      next[index] = { ...row, ...fields }
      return next
    })
  }

  function release(id: string, controller: AbortController) {
    if (operations.current.get(id) === controller) operations.current.delete(id)
    if (!operations.current.size && refreshTimer.current !== undefined) refreshDashboard()
  }

  async function applyResult(job: UploadJob, view: UploadView, signal: AbortSignal) {
    signal.throwIfAborted()
    const { requestId: id, size } = job.record
    if (view.status === 'completed' || view.status === 'canceled') {
      patch(id, {
        status: view.status === 'completed' ? 'done' : 'canceled', percent: view.status === 'completed' ? 100 : 0,
        hasFile: false, message: view.cleanupMessage, canRelay: false, canRecover: false,
      })
      jobs.current.delete(id)
      if (view.status === 'completed' && refreshTimer.current === undefined) {
        refreshTimer.current = window.setTimeout(refreshDashboard, 5_000)
      }
      await removePendingUpload(id)
      return
    }
    patch(id, {
      status: 'needs-file', percent: size ? Math.min(99, Math.floor(100 * confirmedBytes(view, size) / size)) : 0,
      message: view.status === 'expired' ? 'Choose the original file to restart this expired session.' : 'Choose the original file to resume.',
      hasFile: Boolean(job.file),
    })
  }

  async function run(job: UploadJob, options: RunOptions = {}) {
    const id = job.record.requestId
    if (!ownsSession() || !jobs.current.has(id) || operations.current.has(id)) return
    const controller = new AbortController()
    operations.current.set(id, controller)
    const retry = Boolean(job.record.startRequested && !options.checkOnly)
    if (retry) patch(id, { status: 'queued', message: undefined })
    try {
      await enqueue(async () => {
        if (!controller.signal.aborted && ownsSession()) await execute(job, options, controller.signal)
      }, retry)
    } finally {
      release(id, controller)
    }
  }

  async function execute(job: UploadJob, options: RunOptions, signal: AbortSignal) {
    const { requestId: id, size } = job.record
    writer.current ??= newUploadId()
    patch(id, { status: options.recover || options.checkOnly ? 'finalizing' : 'uploading', message: undefined, canRelay: false, canRecover: false })
    try {
      let result: UploadView
      if (options.recover) {
        result = await recoverBrowserUpload(job.record, writer.current, signal)
      } else if (options.checkOnly || !job.file) {
        if (!job.record.sessionId) {
          patch(id, { status: 'needs-file', message: 'Choose the original file to continue.' })
          return
        }
        result = await checkBrowserUpload(job.record, signal)
      } else {
        result = await transferBrowserUpload({
          record: job.record, file: job.file, originalFile: job.originalFile === job.file,
          writerId: writer.current, signal, through9Drive: options.through9Drive, directChunks: job.directChunks,
          onProgress: (bytes, status = 'uploading') => {
            if (!signal.aborted) patch(id, { status, percent: size ? Math.min(99, Math.floor(100 * bytes / size)) : 0 })
          },
        })
      }
      await applyResult(job, result, signal)
    } catch (error) {
      if (signal.aborted) return
      const needsFile = error instanceof OriginalFileRequired
      if (needsFile) job.file = undefined
      patch(id, {
        status: needsFile ? 'needs-file' : 'error', hasFile: Boolean(job.file),
        message: error instanceof Error ? error.message : 'The upload was interrupted. Retry to check its status.',
        canRelay: error instanceof DirectTransferFailed,
        canRecover: error instanceof ApiError && error.code === 'UPLOAD_FOLDER_CHANGED' && Boolean(job.record.sessionId),
      })
    }
  }

  useEffect(() => {
    const scope = new AbortController()
    stopped.current = false
    function onStorageChange() {
      if (getStoredUser()?.id !== userId) stopUploads()
    }
    window.addEventListener('storage', onStorageChange)
    void getPendingUploads(userId).then(async (records) => {
      if (scope.signal.aborted || !ownsSession()) return
      const pending = records.filter(({ requestId }) => !jobs.current.has(requestId)).sort((a, b) => a.createdAt - b.createdAt)
      for (const record of pending) jobs.current.set(record.requestId, { record })
      if (!pending.length) return
      setFiles((rows) => [...pending.map((record) => progressRow({ record }, 'queued')), ...rows])
      setOpen(true)
      for (const record of pending) {
        const job = jobs.current.get(record.requestId)
        if (job && !scope.signal.aborted) await run(job, { checkOnly: true })
      }
    })
    return () => {
      scope.abort()
      stopUploads()
      window.removeEventListener('storage', onStorageChange)
    }
  }, [userId])

  async function uploadFiles(selected: File[], folderId: string | null, targetAccountId: string | null = null) {
    if (!selected.length || !ownsSession()) return
    const directChunks = new DirectChunkSizer()
    const batch = selected.map((file): UploadJob => ({
      file, originalFile: file, directChunks,
      record: {
        requestId: newUploadId(), userId, fileName: file.name, mimeType: file.type || 'application/octet-stream',
        size: file.size, folderId: folderId || null, targetAccountId, createdAt: Date.now(), hashes: [],
      },
    }))
    for (const job of batch) jobs.current.set(job.record.requestId, job)
    setFiles((rows) => [...rows.filter((row) => row.status !== 'done' && row.status !== 'canceled'), ...batch.map((job) => progressRow(job, 'queued'))])
    setOpen(true)
    await savePendingUploads(batch.map(({ record }) => record))
    await Promise.all(batch.map((job) => run(job)))
  }

  async function retryUpload(id: string, file?: File, through9Drive?: boolean) {
    const job = jobs.current.get(id)
    if (!job || operations.current.has(id)) return
    if (file) job.file = file
    patch(id, { hasFile: Boolean(job.file) })
    await run(job, { through9Drive })
  }

  async function recoverToRoot(id: string) {
    const job = jobs.current.get(id)
    if (job) await run(job, { recover: true })
  }

  async function cancelUpload(id: string) {
    const job = jobs.current.get(id)
    if (!job || !ownsSession()) return
    const active = operations.current.get(id)
    active?.abort()
    if (!job.record.startRequested && !job.record.sessionId) {
      jobs.current.delete(id)
      patch(id, { status: 'canceled', hasFile: false, percent: 0 })
      await removePendingUpload(id)
      return
    }
    const controller = new AbortController()
    operations.current.set(id, controller)
    patch(id, { status: 'canceling', message: undefined, canRelay: false, canRecover: false })
    try {
      const result = await cancelBrowserUpload(job.record, controller.signal)
      await applyResult(job, result, controller.signal)
    } catch (error) {
      if (controller.signal.aborted) return
      if (!job.record.sessionId && error instanceof ApiError && error.code !== 'DATABASE_ERROR' && ([400, 404, 413].includes(error.status)
        || error.code === 'NO_ACCOUNT_WITH_ENOUGH_SPACE' || error.code === 'UPLOAD_RECONNECT_ACCOUNT' || error.code === 'GOOGLE_DRIVE_RECONNECT_REQUIRED')) {
        jobs.current.delete(id)
        await removePendingUpload(id)
        patch(id, { status: 'canceled', hasFile: false, percent: 0 })
      } else {
        patch(id, { status: 'cancel-failed', message: 'Cancellation could not be confirmed. Retry when you are back online.' })
      }
    } finally {
      release(id, controller)
    }
  }

  // Actions only use the current user's queue, refs and stable state setters.
  // Progress updates should only notify the panel, not the entire dashboard.
  const actions = useMemo(() => ({
    setOpen, uploadFiles, retryUpload, recoverToRoot, cancelUpload, stopUploads,
  }), [userId, enqueue])

  return (
    <UploadActionsContext.Provider value={actions}>
      <UploadProgressContext.Provider value={{ files, open }}>
        {children}
      </UploadProgressContext.Provider>
    </UploadActionsContext.Provider>
  )
}

export function useUploadActions() {
  const context = useContext(UploadActionsContext)
  if (!context) throw new Error('useUploadActions requires an UploadProvider')
  return context
}

export function useUploadProgress() {
  const context = useContext(UploadProgressContext)
  if (!context) throw new Error('useUploadProgress requires an UploadProvider')
  return context
}
