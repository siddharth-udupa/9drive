import { useRef, useState } from 'react'
import { CheckCircle, ChevronDown, Upload, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useUpload, type UploadProgressFile } from '@/context/UploadContext'
import { formatBytes } from '@/lib/api'
import { cn } from '@/lib/utils'

const labels: Record<UploadProgressFile['status'], string> = {
  queued: 'Waiting', uploading: 'Uploading', verifying: 'Checking file', finalizing: 'Finalizing',
  'needs-file': 'Paused', error: 'Needs attention', done: 'Done', canceling: 'Canceling', canceled: 'Canceled',
}

function barColor(status: UploadProgressFile['status']) {
  if (status === 'done') return 'bg-emerald-500'
  if (status === 'error') return 'bg-red-500'
  return 'bg-blue-600'
}

export function UploadProgressPanel() {
  const { files, open, setOpen, retryUpload, cancelUpload, recoverToRoot } = useUpload()
  const [collapsed, setCollapsed] = useState(false)
  const picker = useRef<HTMLInputElement>(null)
  const selection = useRef<{ id: string; through9Drive?: boolean } | null>(null)
  if (!files.length) return null

  function retry(file: UploadProgressFile, through9Drive?: boolean) {
    if (file.hasFile) {
      void retryUpload(file.id, undefined, through9Drive)
      return
    }
    selection.current = { id: file.id, through9Drive }
    picker.current?.click()
  }

  const complete = files.every((file) => file.status === 'done' || file.status === 'canceled')
  const attention = files.some((file) => file.status === 'error' || file.status === 'needs-file')
  const canceled = files.every((file) => file.status === 'canceled')
  const finalizing = files.some((file) => file.status === 'finalizing')
  const weight = files.reduce((sum, file) => sum + Math.max(file.size, 1), 0)
  const percent = complete && !canceled ? 100 : Math.round(files.reduce((sum, file) => sum + file.percent * Math.max(file.size, 1), 0) / weight)
  const title = canceled ? 'Uploads canceled' : complete ? 'Uploads complete' : attention ? 'Uploads need attention' : finalizing ? 'Finalizing uploads' : 'Uploading files'
  const Icon = complete && !canceled ? CheckCircle : Upload

  if (!open) {
    return (
      <Button aria-label="Show upload progress" onClick={() => setOpen(true)} className="fixed right-5 bottom-5 z-[70] shadow-lg">
        <Icon className="h-4 w-4" /> Uploads
      </Button>
    )
  }

  return (
    <section aria-label="Upload progress" className="glass-popover fixed inset-x-3 bottom-3 z-[70] max-h-[70dvh] overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl shadow-slate-900/20 sm:inset-x-auto sm:bottom-5 sm:right-5 sm:w-[min(420px,calc(100vw-2.5rem))]">
      <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3">
        <p aria-live="polite" className="flex items-center gap-2 text-sm font-extrabold text-slate-950">
          <Icon className={cn('h-5 w-5', complete && !canceled ? 'text-emerald-500' : 'text-blue-600')} />{title}
        </p>
        <div className="flex items-center gap-1">
          <Button variant="ghost" size="icon" aria-label={collapsed ? 'Expand uploads' : 'Collapse uploads'} aria-expanded={!collapsed} className="h-8 w-8" onClick={() => setCollapsed(!collapsed)}>
            <ChevronDown className={cn('h-4 w-4 transition-transform', collapsed && 'rotate-180')} />
          </Button>
          <Button variant="ghost" size="icon" aria-label="Hide uploads" className="h-8 w-8" onClick={() => setOpen(false)}><X className="h-4 w-4" /></Button>
        </div>
      </div>
      <input ref={picker} type="file" hidden onChange={(event) => {
        const file = event.currentTarget.files?.[0]
        const pick = selection.current
        event.currentTarget.value = ''
        selection.current = null
        if (file && pick) void retryUpload(pick.id, file, pick.through9Drive)
      }} />
      {!collapsed && (
        <div className="p-4">
          {!complete && <progress aria-label="Total upload progress" value={percent} max={100} className="h-2 w-full accent-blue-600" />}
          <div className="grid max-h-[min(16rem,50dvh)] gap-3 overflow-y-auto pr-1 text-slate-950">
            {files.map((file) => (
              <div key={file.id} className="grid gap-1 rounded-xl bg-slate-50 p-3">
                <div className="flex min-w-0 items-center justify-between gap-3 text-sm">
                  <p className="min-w-0 truncate font-semibold" title={file.name}>{file.name}</p>
                  {file.status !== 'canceled' && <span className="shrink-0 text-xs text-slate-500">{file.percent}%</span>}
                </div>
                <div className="flex items-center justify-between gap-3 text-xs text-slate-500">
                  <span>{formatBytes(file.size)}</span>
                  <span>{labels[file.status]}</span>
                </div>
                {file.status !== 'canceled' && (
                  <div className="h-1.5 rounded-full bg-slate-200">
                    <div className={cn('h-full rounded-full', barColor(file.status))} style={{ width: `${file.percent}%` }} />
                  </div>
                )}
                {file.message && <p className="text-xs text-slate-600">{file.message}</p>}
                {file.status !== 'done' && file.status !== 'canceled' && file.status !== 'canceling' && (
                  <div className="mt-1 flex flex-wrap items-center justify-end gap-1">
                    {file.status === 'needs-file' && <Button size="sm" onClick={() => retry(file)}>{file.hasFile ? 'Resume' : 'Choose file'}</Button>}
                    {file.status === 'error' && (
                      <Button size="sm" onClick={() => void retryUpload(file.id)}>{file.hasFile ? 'Retry' : 'Check status'}</Button>
                    )}
                    {file.canRelay && <Button size="sm" variant="outline" onClick={() => retry(file, true)}>Retry through 9Drive</Button>}
                    {file.canRecover && <Button size="sm" variant="outline" onClick={() => void recoverToRoot(file.id)}>Recover to All Files</Button>}
                    <Button size="sm" variant="ghost" onClick={() => void cancelUpload(file.id)}>Cancel</Button>
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  )
}
