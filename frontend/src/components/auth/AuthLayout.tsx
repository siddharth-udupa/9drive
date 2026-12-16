import { useState, type ReactNode } from 'react'
import { Eye, EyeOff } from 'lucide-react'
import { BrandLogo } from '@/components/drive/BrandLogo'
import { Input } from '@/components/ui/input'

export function AuthLayout({ title, children }: { title: string; children: ReactNode }) {
  return (
    <main className="grid min-h-dvh lg:grid-cols-2">
      <section className="flex flex-col px-6 py-8 sm:px-12">
        <div className="flex items-center gap-3 text-2xl font-extrabold tracking-tight"><BrandLogo />9Drive</div>
        <div className="mx-auto my-auto w-full max-w-[392px] py-10">
          <h1 className="text-4xl font-extrabold tracking-[-0.045em]">{title}</h1>
          {children}
        </div>
      </section>
      <section className="drive-art hidden flex-col items-center justify-center overflow-hidden rounded-3xl text-center text-white lg:m-5 lg:ml-0 lg:flex">
        <img src="/drive-folder.svg" alt="" className="w-full max-w-[650px]" />
        <h2 className="px-6 text-3xl font-extrabold tracking-tight xl:text-4xl">All your drives in one place</h2>
        <p className="mt-4 max-w-sm px-6 leading-7 text-blue-100">Find, organize and share files across your Google Drive accounts.</p>
      </section>
    </main>
  )
}

export function PasswordField({ value, onChange, registering = false }: {
  value: string
  onChange: (value: string) => void
  registering?: boolean
}) {
  const [visible, setVisible] = useState(false)
  const Icon = visible ? EyeOff : Eye
  return (
    <div className="grid gap-2 text-sm font-semibold">
      <label htmlFor="password">Password</label>
      <div className="relative">
        <Input id="password" type={visible ? 'text' : 'password'} className="pr-12"
          autoComplete={registering ? 'new-password' : 'current-password'}
          minLength={registering ? 8 : undefined} placeholder={registering ? 'At least 8 characters' : 'Enter your password'}
          value={value} onChange={event => onChange(event.target.value)} required />
        <button type="button" aria-label={visible ? 'Hide password' : 'Show password'}
          className="absolute inset-y-0 right-0 grid w-12 place-items-center rounded-lg text-slate-500"
          onClick={() => setVisible(!visible)}><Icon size={18} /></button>
      </div>
    </div>
  )
}
