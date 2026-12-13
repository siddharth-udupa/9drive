import { readFileSync } from 'node:fs'
import { createServer } from 'node:https'
import { join } from 'node:path'
import express from 'express'
import { z } from 'zod'
import { davConfig, webdavRouter } from '../modules/webdav/webdav.routes.js'

const address = z.ipv4().refine(ip => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip)).parse(process.argv[2])
const directory = z.string().min(1).parse(process.argv[3])
const config = davConfig.parse(JSON.parse(readFileSync(join(directory, 'laptop.json'), 'utf8')))
const app = express()
app.disable('x-powered-by')
app.use('/dav/camera', webdavRouter(config, false))
const server = createServer({
  key: readFileSync(join(directory, 'server.key')),
  cert: readFileSync(join(directory, 'server.crt')),
  minVersion: 'TLSv1.2',
}, app)
server.listen(8443, address, () => {
  console.log('9Drive WebDAV listening at https://' + address + ':8443/dav/camera/')
})
