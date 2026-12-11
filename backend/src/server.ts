import { app } from './app.js'
import { env } from './config/env.js'
import { sweepCanceledBrowserUploads } from './modules/uploads/browser-upload.service.js'

export = app

if (!process.env.VERCEL) {
  const port = process.env.PORT ? Number(process.env.PORT) : env.APP_PORT
  app.listen(port, () => {
    console.log(`Backend running on port ${port}`)
  })
  const cleanup = setInterval(() => {
    void sweepCanceledBrowserUploads().catch(() => console.warn('[upload] canceled upload cleanup failed'))
  }, 5 * 60_000)
  cleanup.unref()
}
