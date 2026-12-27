import { useEffect, useState } from 'react'
import { RotateCcw, Trash2, ShieldAlert, FileText, CheckCircle2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { PageHeader } from '@/components/drive/PageHeader'
import { apiFetch, formatBytes, formatDate } from '@/lib/api'

const PAGE_SIZE = 100 // Matches the restore and permanent deletion batch limit.

type TrashFile = {
  id: string
  name: string
  mimeType: string
  sizeBytes: string
  provider: string
  deletedAt: string | null
  connectedAccount: {
    email: string
    provider: string
  }
}

export function TrashPage() {
  const [files, setFiles] = useState<TrashFile[]>([])
  const [page, setPage] = useState(1)
  const [total, setTotal] = useState(0)
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE))
  const [requestedPage, setRequestedPage] = useState<number | null>(1)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [pending, setPending] = useState<string | null>(null)
  const loading = Boolean(pending) || requestedPage !== null
  const [message, setMessage] = useState('')
  const [messageType, setMessageType] = useState<'success' | 'error' | ''>('')

  useEffect(() => {
    if (requestedPage === null) return
    const controller = new AbortController()
    const path = `/files/trash?page=${requestedPage}&pageSize=${PAGE_SIZE}`
    apiFetch<{ files: TrashFile[]; total?: number }>(path, { signal: controller.signal })
      .then((data) => {
        if (controller.signal.aborted) return
        const count = data.total ?? data.files.length
        const lastPage = Math.max(1, Math.ceil(count / PAGE_SIZE))
        if (requestedPage > lastPage) {
          setRequestedPage(lastPage)
          return
        }
        // Older backends return all rows. Keep selections within the batch limit.
        const start = (requestedPage - 1) * PAGE_SIZE
        const visible = data.total === undefined ? data.files.slice(start, start + PAGE_SIZE) : data.files
        setFiles(visible)
        setTotal(count)
        setPage(requestedPage)
        setSelectedIds((prev) => new Set(visible.filter((file) => prev.has(file.id)).map((file) => file.id)))
        setRequestedPage(null)
      })
      .catch((error) => {
        if (controller.signal.aborted) return
        setMessage(error instanceof Error ? error.message : 'Failed to load trash')
        setMessageType('error')
        setRequestedPage(null)
      })
    return () => controller.abort()
  }, [requestedPage])

  function changePage(nextPage: number) {
    if (loading) return
    setSelectedIds(new Set())
    setMessage('')
    setRequestedPage(nextPage)
    window.scrollTo({ top: 0 })
  }

  function toggleSelect(id: string) {
    const next = new Set(selectedIds)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    setSelectedIds(next)
  }

  function toggleSelectAll() {
    if (selectedIds.size === files.length) {
      setSelectedIds(new Set())
    } else {
      setSelectedIds(new Set(files.map((f) => f.id)))
    }
  }

  async function changeFiles(action: 'restore' | 'delete', ids: string[], rowId?: string) {
    if (loading || ids.length === 0) return
    if (action === 'delete' && !confirm(`Are you sure you want to permanently delete ${ids.length} file(s)? This action cannot be undone.`)) return
    setPending(action + ':' + (rowId ?? 'selection'))
    setMessage('')
    try {
      const body = JSON.stringify({ fileIds: ids })
      const result = action === 'restore'
        ? await apiFetch<{ restored: number }>('/files/batch/restore', { method: 'POST', body })
        : await apiFetch<{ deleted: number; failed: { fileId: string }[] }>('/files/batch/permanent', { method: 'DELETE', body })
      const failed = 'failed' in result ? result.failed : []
      const count = 'restored' in result ? result.restored : result.deleted
      const removed = new Set(ids)
      for (const failure of failed) removed.delete(failure.fileId)
      const remaining = files.filter((file) => !removed.has(file.id))
      setFiles(remaining)
      setSelectedIds((prev) => new Set([...prev].filter((id) => !removed.has(id))))
      const nextTotal = Math.max(0, total - removed.size)
      setTotal(nextTotal)
      // Refill this page or step back if the last page was emptied.
      const lastPage = Math.max(1, Math.ceil(nextTotal / PAGE_SIZE))
      if (page < totalPages || page > lastPage || count !== removed.size) {
        setRequestedPage(Math.min(page, lastPage))
      }
      const summary = action === 'restore' ? `Successfully restored ${count} file(s).` : `Permanently deleted ${count} file(s).`
      setMessage(failed.length ? `${summary} ${failed.length} file(s) could not be deleted and remain in the recycle bin.` : summary)
      setMessageType(failed.length ? 'error' : 'success')
      window.dispatchEvent(new Event('9drive:storage-changed'))
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Failed to update the recycle bin')
      setMessageType('error')
    } finally {
      setPending(null)
    }
  }

  return (
    <>
      <PageHeader
        title="Recycle Bin"
        description="Manage deleted files. Restore them to active folders or delete them permanently."
        actions={
          selectedIds.size > 0 ? (
            <>
              <Button variant="outline" onClick={() => changeFiles('restore', Array.from(selectedIds))} disabled={loading} loading={pending === 'restore:selection'}>
                {pending !== 'restore:selection' && <RotateCcw className="h-4 w-4" />} Restore Selected ({selectedIds.size})
              </Button>
              <Button variant="danger" onClick={() => changeFiles('delete', Array.from(selectedIds))} disabled={loading} loading={pending === 'delete:selection'}>
                {pending !== 'delete:selection' && <Trash2 className="h-4 w-4" />} Delete Selected ({selectedIds.size})
              </Button>
            </>
          ) : null
        }
      />

      {message ? (
        <p
          className={`mt-5 rounded-xl p-3 text-sm flex items-center gap-2 ${
            messageType === 'success' ? 'bg-emerald-50 text-emerald-700' : 'bg-red-50 text-red-700'
          }`}
        >
          {messageType === 'success' ? <CheckCircle2 className="h-4 w-4" /> : <ShieldAlert className="h-4 w-4" />}
          {message}
        </p>
      ) : null}

      <Card className="mt-8 overflow-hidden" aria-busy={loading}>
        {requestedPage !== null && files.length === 0 ? (
          <p role="status" className="p-12 text-center text-sm text-slate-500">Loading recycle bin…</p>
        ) : files.length === 0 && messageType === 'error' && message ? (
          <div className="p-12 text-center"><Button variant="outline" onClick={() => changePage(Math.min(page, totalPages))}>Try again</Button></div>
        ) : files.length === 0 ? (
          <div className="flex flex-col items-center justify-center p-12 text-center">
            <Trash2 className="h-12 w-12 text-slate-400 mb-3" />
            <p className="text-base font-bold">Trash is empty</p>
            <p className="text-sm text-slate-500 mt-1">Deleted files will appear here.</p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 text-sm font-semibold text-slate-500">
                  <th className="p-4 w-12">
                    <input
                      type="checkbox"
                      disabled={loading}
                      aria-label="Select all files on this page"
                      checked={selectedIds.size === files.length && files.length > 0}
                      onChange={toggleSelectAll}
                      className="rounded border-slate-300"
                    />
                  </th>
                  <th className="p-4">Name</th>
                  <th className="p-4">Account</th>
                  <th className="p-4">Size</th>
                  <th className="p-4">Deleted At</th>
                  <th className="p-4 text-right">Actions</th>
                </tr>
              </thead>
              <tbody>
                {files.map((file) => (
                  <tr key={file.id} className="border-b border-slate-100 hover:bg-slate-50/50 transition">
                    <td className="p-4">
                      <input
                        type="checkbox"
                        disabled={loading}
                        aria-label={`Select ${file.name}`}
                        checked={selectedIds.has(file.id)}
                        onChange={() => toggleSelect(file.id)}
                        className="rounded border-slate-300"
                      />
                    </td>
                    <td className="p-4">
                      <div className="flex items-center gap-3">
                        <FileText className="h-5 w-5 text-slate-400 shrink-0" />
                        <span className="font-medium truncate max-w-xs sm:max-w-md block" title={file.name}>
                          {file.name}
                        </span>
                      </div>
                    </td>
                    <td className="p-4 text-sm text-slate-500">
                      {file.connectedAccount.email} ({file.provider})
                    </td>
                    <td className="p-4 text-sm font-semibold">{formatBytes(file.sizeBytes)}</td>
                    <td className="p-4 text-sm text-slate-500">
                      {file.deletedAt ? formatDate(file.deletedAt) : '—'}
                    </td>
                    <td className="p-4 text-right">
                      <div className="flex items-center justify-end gap-2">
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => changeFiles('restore', [file.id], file.id)}
                          loading={pending === 'restore:' + file.id}
                          disabled={loading}
                          title="Restore"
                        >
                          {pending !== 'restore:' + file.id && <RotateCcw className="h-4 w-4" />}
                        </Button>
                        <Button
                          variant="danger"
                          size="sm"
                          onClick={() => changeFiles('delete', [file.id], file.id)}
                          loading={pending === 'delete:' + file.id}
                          disabled={loading}
                          title="Delete Permanently"
                        >
                          {pending !== 'delete:' + file.id && <Trash2 className="h-4 w-4 text-red-500" />}
                        </Button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {totalPages > 1 && files.length > 0 && (
          <div className="flex flex-col gap-3 border-t border-slate-200/60 p-4 sm:flex-row sm:items-center sm:justify-between">
            <p className="text-xs font-semibold text-slate-500">
              Showing {((page - 1) * PAGE_SIZE + 1).toLocaleString()}–{((page - 1) * PAGE_SIZE + files.length).toLocaleString()} of {total.toLocaleString()} files
            </p>
            <div className="flex items-center gap-2">
              <Button variant="outline" size="sm" disabled={loading || page <= 1} onClick={() => changePage(page - 1)}>Previous</Button>
              <span className="text-xs font-bold text-slate-600">Page {page} of {totalPages}</span>
              <Button variant="outline" size="sm" disabled={loading || page >= totalPages} onClick={() => changePage(page + 1)}>Next</Button>
            </div>
          </div>
        )}
      </Card>
    </>
  )
}
