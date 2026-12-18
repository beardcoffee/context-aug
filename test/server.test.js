import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createApp } from '../ui/server.js'

async function start() {
  const root = await mkdtemp(join(tmpdir(), 'ca-server-'))
  await mkdir(join(root, 'context-aug', 'original'), { recursive: true })
  await writeFile(join(root, 'context-aug', 'original', 'context.json'), JSON.stringify({ prompt: [{ id: 'intro', text: 'x', scope: 'shared' }], tools: {} }))
  const server = createApp({ root, port: 0, allowHosts: [] })
  await new Promise(ok => server.listen(0, '127.0.0.1', ok))
  const port = server.address().port
  // The allowlist is built from opts.port; rebuild it with the real one.
  server.close()
  const app = createApp({ root, port, allowHosts: [] })
  await new Promise(ok => app.listen(port, '127.0.0.1', ok))

  return { root, port, app, url: `http://127.0.0.1:${port}` }
}

const post = (url, body, headers = {}) => fetch(`${url}/api/edit`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-context-aug': '1', ...headers },
  body: JSON.stringify(body),
})

test('serves the page, state and edits', async t => {
  const { app, url } = await start()
  t.after(() => app.close())
  const page = await fetch(url)
  assert.equal(page.status, 200)
  assert.match(page.headers.get('content-security-policy'), /default-src 'self'/)
  assert.match(await page.text(), /app\.js/)
  assert.equal((await fetch(`${url}/app.js`)).status, 200)
  assert.equal((await fetch(`${url}/nope`)).status, 404)
  const state = await (await fetch(`${url}/api/state`)).json()
  assert.equal(state.original.prompt[0].id, 'intro')
  const res = await post(url, { op: 'set', id: 'prompt:intro', text: 'y', baseRevision: 0 })
  assert.equal(res.status, 200)
  assert.equal((await res.json()).overrides.revision, 1)
  assert.equal((await post(url, { op: 'set', id: 'prompt:intro', text: 'z', baseRevision: 0 })).status, 409)
  assert.equal((await post(url, { op: 'bogus' })).status, 400)
})

test('refuses cross-site requests and unknown hosts', async t => {
  const { app, url, port } = await start()
  t.after(() => app.close())
  assert.equal((await post(url, { op: 'resetAll' }, { 'x-context-aug': '0' })).status, 403)
  assert.equal((await post(url, { op: 'resetAll' }, { 'content-type': 'text/plain' })).status, 403)
  assert.equal((await post(url, { op: 'resetAll' }, { origin: 'http://evil.example' })).status, 403)
  const res = await new Promise((ok, fail) => {
    import('node:http').then(({ request }) => {
      const req = request({ host: '127.0.0.1', port, path: '/api/state', headers: { host: `evil.example:${port}` } }, ok)
      req.on('error', fail)
      req.end()
    })
  })
  assert.equal(res.statusCode, 421)
  res.resume()
})

test('tells the page when a file changes', async t => {
  const { app, url, root } = await start()
  t.after(() => app.close())
  const controller = new AbortController()
  const res = await fetch(`${url}/api/events`, { signal: controller.signal })
  const reader = res.body.getReader()
  await new Promise(ok => setTimeout(ok, 900))
  await writeFile(join(root, 'context-aug', 'overrides.json'), '{"items":{}}')
  let text = ''
  const deadline = Date.now() + 4000
  while (!text.includes('event: change') && Date.now() < deadline) {
    const { value } = await reader.read()
    text += new TextDecoder().decode(value)
  }
  controller.abort()
  assert.match(text, /event: change/)
})
