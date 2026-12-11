import { useEffect, useRef, useState } from 'react'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import { HardDrive } from 'lucide-react'
import { Card } from '@/components/ui/card'
import { apiFetch } from '@/lib/api'
import { setAuthSession, type AuthUser } from '@/lib/auth'
import { readGoogleOAuth } from '@/lib/google-oauth'

type AuthResponse = { accessToken: string; refreshToken: string; user: AuthUser }

export function GoogleAuthPage() {
  const location = useLocation()
  const navigate = useNavigate()
  const [error, setError] = useState('')
  const started = useRef(false)

  useEffect(() => {
    if (started.current) return
    started.current = true
    const params = new URLSearchParams(location.hash.slice(1))
    const state = params.get('state')
    const code = params.get('code')
    window.history.replaceState(window.history.state, '', location.pathname)
    const session = readGoogleOAuth(state)
    const body = JSON.stringify({ state, code, verifier: session?.verifier })

    async function finish() {
      if (session?.flow === 'connect') {
        const success = code && await apiFetch('/connected-accounts/google/complete', { method: 'POST', body }).then(() => true, () => false)
        navigate(`/google-connected?status=${success ? 'success' : 'error'}`, { replace: true })
        return
      }
      if (!session || !code) throw new Error('Google sign-in expired or failed. Start again.')
      const { token } = await apiFetch<{ token: string }>('/auth/google/complete', { method: 'POST', skipAuth: true, body })
      const data = await apiFetch<AuthResponse>('/auth/google/exchange', { method: 'POST', skipAuth: true, body: JSON.stringify({ token }) })
      setAuthSession(data.accessToken, data.refreshToken, data.user)
      navigate('/all-files', { replace: true })
    }

    finish().catch((failure) => setError(failure instanceof Error ? failure.message : 'Google sign-in failed. Please try again.'))
  }, [location, navigate])

  return (
    <main className="flex min-h-screen items-center justify-center bg-slate-50 p-5">
      <Card className="w-full max-w-sm p-6 text-center">
        <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-xl bg-blue-600 text-white"><HardDrive className="h-6 w-6" /></div>
        <h1 className="mt-4 text-xl font-extrabold">Google Sign-in</h1>
        <p className="mt-2 text-sm text-slate-500">{error || 'Completing Google authorization...'}</p>
        {error && <Link className="mt-3 inline-block text-sm text-blue-700 hover:underline" to="/login">Back to sign in</Link>}
      </Card>
    </main>
  )
}
