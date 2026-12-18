#!/usr/bin/env node
// The context-aug UI: a local page over <project>/context-aug/.
// Usage: node ui/server.js [project dir]  (or npm start -- [project dir]) [--port 4310] [--host 127.0.0.1]
// No dependencies; Node 18 or newer.
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { existsSync, mkdirSync, statSync } from 'node:fs'
import { resolve, join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

import { EditError, edit, readState, signature } from './lib/store.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const PUBLIC = join(HERE, 'public')
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/app.css': ['app.css', 'text/css; charset=utf-8'],
}
const POLL_MS = 800
const MAX_BODY = 8 * 1024 * 1024

export function parseArgs(argv, env = process.env) {
  const opts = {
    // npm runs scripts in the package folder; INIT_CWD is the folder `npm start` was typed in.
    root: env.CONTEXT_AUG_ROOT ?? env.INIT_CWD ?? process.cwd(),
    port: Number(env.CONTEXT_AUG_PORT ?? 4310),
    host: env.CONTEXT_AUG_HOST ?? '127.0.0.1',
    allowHosts: [],
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--port') opts.port = Number(argv[++i])
    else if (arg === '--host') opts.host = argv[++i]
    else if (arg === '--allow-host') opts.allowHosts.push(argv[++i])
    else if (arg === '-h' || arg === '--help') opts.help = true
    else if (!arg.startsWith('--')) opts.root = arg
  }
  opts.root = resolve(opts.root)

  return opts
}

const SECURITY_HEADERS = {
  'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
}

function send(res, status, body, type = 'application/json; charset=utf-8') {
  res.writeHead(status, { ...SECURITY_HEADERS, 'content-type': type })
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body))
}

function readBody(req) {
  return new Promise((ok, fail) => {
    const chunks = []
    let size = 0
    req.on('data', chunk => {
      size += chunk.length
      if (size > MAX_BODY) {
        fail(new EditError('request too large', 413))
        req.destroy()
      } else chunks.push(chunk)
    })
    req.on('end', () => ok(Buffer.concat(chunks).toString('utf8')))
    req.on('error', fail)
  })
}

export function createApp(opts) {
  const port = opts.port
  // DNS rebinding: answer only to the names this server is reached by.
  const hosts = new Set([`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`, ...opts.allowHosts])
  const clients = new Set()
  let lastSig = null
  let timer = null

  const poll = async () => {
    try {
      const sig = await signature(opts.root)
      if (lastSig !== null && sig !== lastSig) for (const res of clients) res.write('event: change\ndata: {}\n\n')
      lastSig = sig
    } catch {
      // Try again next time.
    }
  }

  const server = createServer(async (req, res) => {
    try {
      if (!hosts.has(req.headers.host ?? '')) return send(res, 421, { error: 'unknown host' })
      const url = new URL(req.url ?? '/', 'http://localhost')

      if (req.method === 'GET' && STATIC[url.pathname]) {
        const [file, type] = STATIC[url.pathname]

        return send(res, 200, await readFile(join(PUBLIC, file)), type)
      }
      if (req.method === 'GET' && url.pathname === '/api/state') {
        return send(res, 200, await readState(opts.root, url.searchParams.get('session')))
      }
      if (req.method === 'GET' && url.pathname === '/api/events') {
        res.writeHead(200, { ...SECURITY_HEADERS, 'content-type': 'text/event-stream', connection: 'keep-alive' })
        res.write('retry: 2000\n\n')
        clients.add(res)
        const keepalive = setInterval(() => res.write(': ping\n\n'), 20_000)
        req.on('close', () => {
          clearInterval(keepalive)
          clients.delete(res)
        })

        return
      }
      if (req.method === 'POST' && url.pathname === '/api/edit') {
        // A cross-site page can't send this header or this content type without a preflight, which is never answered.
        if (req.headers['x-context-aug'] !== '1' || !(req.headers['content-type'] ?? '').startsWith('application/json')) {
          return send(res, 403, { error: 'forbidden' })
        }
        const origin = req.headers.origin
        if (origin && !hosts.has(origin.replace(/^https?:\/\//, ''))) return send(res, 403, { error: 'bad origin' })
        let body
        try {
          body = JSON.parse(await readBody(req))
        } catch (err) {
          throw err instanceof EditError ? err : new EditError('invalid JSON')
        }
        const { baseRevision, ...op } = body ?? {}
        const result = await edit(opts.root, op, baseRevision)
        await poll()

        return send(res, 200, result)
      }

      return send(res, 404, { error: 'not found' })
    } catch (err) {
      if (err instanceof EditError) return send(res, err.status, { error: err.message })
      console.error(err)

      return send(res, 500, { error: 'server error' })
    }
  })

  server.on('listening', () => {
    poll()
    timer = setInterval(poll, POLL_MS)
  })
  server.on('close', () => {
    clearInterval(timer)
    for (const res of clients) res.end()
  })

  return server
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) {
    console.log('Usage: node ui/server.js [project dir] [--port 4310] [--host 127.0.0.1] [--allow-host name:port]')
    process.exit(0)
  }
  const here = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const root = resolve(opts.root)
  if (root === here) {
    console.error('Name the project to edit: npm start -- <project path>')
    process.exit(1)
  }
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    console.error(`No such folder: ${root}`)
    process.exit(1)
  }
  opts.root = root
  // The plugin is off in a project until it has this folder: starting the UI turns it on.
  const folder = join(root, 'context-aug')
  const isNew = !existsSync(folder)
  mkdirSync(folder, { recursive: true })
  const server = createApp(opts)
  server.listen(opts.port, opts.host, () => {
    console.log(`context-aug UI: http://localhost:${opts.port}`)
    console.log(`project: ${root}`)
    console.log(isNew ? `Made ${folder}: context-aug is now on in this project.` : `Files in ${folder}`)
    console.log('To turn it off in this project, delete that folder.')
  })
}
