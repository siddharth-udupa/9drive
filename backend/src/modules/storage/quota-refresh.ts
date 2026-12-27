// Each process runs at most one refresh per account at a time. A commit during
// a scan may be missing from its snapshot, so later callers share the next scan.
export function coalesceQuotaRefresh<T>(refresh: (accountId: string) => Promise<T>) {
  const pending = new Map<string, { started: boolean; promise: Promise<T> }>()

  return (accountId: string): Promise<T> => {
    const current = pending.get(accountId)
    if (current && !current.started) return current.promise

    async function run(): Promise<T> {
      next.started = true
      try {
        return await refresh(accountId)
      } finally {
        if (pending.get(accountId) === next) pending.delete(accountId)
      }
    }

    // A failed scan rejects its own callers, but the queued scan still runs.
    const promise = current ? current.promise.then(run, run) : Promise.resolve().then(run)
    const next = { started: false, promise }
    pending.set(accountId, next)
    return promise
  }
}
