import { useState, type ComponentProps, type ReactNode } from 'react'
import { usePendingAction } from '@/lib/use-pending-action'
import { X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

export function DummyModal({ open, title, description, children, onClose, className, busy }: { busy?: boolean; open: boolean; title: string; description: string; children: ReactNode; onClose: () => void; className?: string }) {
  if (!open) return null

  return (
    <div className="fixed inset-0 z-[60] flex items-end justify-center p-0 sm:items-center sm:p-4">
      <button className="absolute inset-0 bg-slate-950/60 backdrop-blur-sm" disabled={busy} aria-label="Close modal" onClick={onClose} />
      <div className={cn('glass-popover relative max-h-[calc(100dvh-2rem)] w-full overflow-y-auto rounded-t-3xl border border-slate-200 bg-white dark:bg-slate-900 dark:border-slate-800 p-5 shadow-2xl shadow-slate-950/20 sm:max-w-md sm:rounded-2xl', className)}>
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0">
            <h2 className="text-xl font-extrabold tracking-tight">{title}</h2>
            <p className="mt-1 text-sm text-slate-500">{description}</p>
          </div>
          <Button variant="outline" size="icon" disabled={busy} aria-label="Close modal" onClick={onClose}>
            <X className="h-5 w-5" />
          </Button>
        </div>
        <div className="mt-5">{children}</div>
      </div>
    </div>
  )
}

type ActionModalProps = Omit<ComponentProps<typeof DummyModal>, 'children' | 'busy'> & {
  children?: ReactNode
  submitLabel: string
  danger?: boolean
  onSubmit: () => Promise<void>
}

export function ActionModal({ children, submitLabel, danger, onSubmit, ...modal }: ActionModalProps) {
  const [error, setError] = useState('')
  const { pending, run } = usePendingAction(setError)
  const busy = Boolean(pending)

  function close() {
    setError('')
    modal.onClose()
  }

  return (
    <DummyModal {...modal} busy={busy} onClose={close}>
      <form onSubmit={(event) => {
        event.preventDefault()
        setError('')
        void run('submit', onSubmit)
      }}>
        <fieldset disabled={busy} className="grid min-w-0 gap-4">
          {children}
          {error && <p role="alert" className="text-sm text-red-600 dark:text-red-400">{error}</p>}
          <div className="grid gap-3 sm:flex sm:justify-end">
            <Button type="button" variant="outline" onClick={close}>Cancel</Button>
            <Button type="submit" variant={danger ? 'danger' : 'default'} loading={busy}>{submitLabel}</Button>
          </div>
        </fieldset>
      </form>
    </DummyModal>
  )
}
