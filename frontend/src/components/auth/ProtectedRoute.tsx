import { useEffect, useState, useSyncExternalStore } from 'react'
import { Navigate, Outlet } from 'react-router-dom'
import { Button } from '@/components/ui/button'
import { apiFetch } from '@/lib/api'
import { getAccessToken, getStoredUser, subscribeToSession, updateStoredUser, type AuthUser } from '@/lib/auth'

function currentSession() {
  return getAccessToken() ? getStoredUser()?.id ?? 'unknown' : null
}

export function ProtectedRoute() {
  const session = useSyncExternalStore(subscribeToSession, currentSession)
  return session ? <SessionCheck key={session} /> : <Navigate to="/login" replace />
}

function SessionCheck() {
  const [state, setState] = useState<'checking' | 'ready' | 'failed'>('checking')

  useEffect(() => {
    if (state !== 'checking') return
    const controller = new AbortController()
    apiFetch<{ user: AuthUser }>('/auth/me', { signal: controller.signal })
      .then(({ user }) => {
        if (controller.signal.aborted) return
        updateStoredUser(user)
        setState('ready')
      })
      .catch(() => {
        if (!controller.signal.aborted) setState('failed')
      })
    return () => controller.abort()
  }, [state])

  if (state === 'ready') return <Outlet />
  return (
    <main className="grid min-h-screen place-content-center gap-3 text-center text-sm">
      {state === 'checking' ? <p role="status">Checking your session…</p> : <>
        <p role="alert">Couldn’t verify your session. Please try again.</p>
        <Button onClick={() => setState('checking')}>Try again</Button>
      </>}
    </main>
  )
}
