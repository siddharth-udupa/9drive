import { useRef, useState } from 'react'

export function usePendingAction(onError: (message: string) => void) {
  const running = useRef(false)
  const [pending, setPending] = useState<string | null>(null)

  async function run(key: string, action: () => Promise<void>) {
    // Also guard shortcuts and repeated submits before React renders disabled controls.
    if (running.current) return
    running.current = true
    setPending(key)
    try {
      await action()
    } catch (error) {
      onError(error instanceof Error ? error.message : 'Action failed. Please try again.')
    } finally {
      running.current = false
      setPending(null)
    }
  }

  return { pending, run }
}
