// Reads and writes <project>/context-aug/. The UI's only link to the mod
// is this folder: the mod writes original/ and sessions/, the UI writes
// overrides.json. Plain ESM JavaScript, no dependencies.
import { mkdir, readFile, readdir, rename, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

export const DIR = 'context-aug'
/** A session that hasn't written its file for this long is shown as gone. */
export const LIVE_MS = 15_000
export const DISABLED_TEXT = 'Disabled in this session. Do not call this tool.'

const ID = /^(?:prompt:[A-Za-z0-9_.-]+|tool:[A-Za-z0-9_.:-]+|skill:[^\s]+|claude_md)$/
const EMPTY = { version: 3, revision: 0, bypass: false, items: {} }

export class EditError extends Error {
  constructor(message, status = 400) {
    super(message)
    this.status = status
  }
}

export function paths(root) {
  const dir = join(root, DIR)

  return {
    dir,
    overrides: join(dir, 'overrides.json'),
    original: join(dir, 'original', 'context.json'),
    sessions: join(dir, 'sessions'),
  }
}

// ── overrides.json (the same rules as the mod's parseOverrides)

export function parseOverrides(text) {
  let raw
  try {
    raw = JSON.parse(text)
  } catch (err) {
    throw new Error(`invalid JSON: ${err.message}`)
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('expected an object')
  const rawItems = raw.items ?? {}
  if (rawItems === null || typeof rawItems !== 'object' || Array.isArray(rawItems)) throw new Error('"items" must be an object')
  const items = {}
  for (const [id, v] of Object.entries(rawItems)) {
    if (!ID.test(id)) throw new Error(`unknown item id "${id}"`)
    if (v === null || typeof v !== 'object') throw new Error(`"${id}" must be an object`)
    const one = {}
    if (v.text !== undefined) {
      if (typeof v.text !== 'string') throw new Error(`"${id}".text must be a string`)
      one.text = v.text
    }
    if (v.removed === true) one.removed = true
    if (v.disabled === true) one.disabled = true
    if (v.added === true) one.added = true
    if (v.placement !== undefined) {
      if (v.placement !== 'loaded' && v.placement !== 'deferred') throw new Error(`"${id}".placement must be "loaded" or "deferred"`)
      one.placement = v.placement
    }
    items[id] = one
  }

  return { version: 3, revision: Number.isFinite(raw.revision) ? raw.revision : 0, bypass: raw.bypass === true, items }
}

async function readText(path) {
  try {
    return await readFile(path, 'utf8')
  } catch (err) {
    if (err.code === 'ENOENT') return null
    throw err
  }
}

async function readJson(path) {
  const text = await readText(path)
  if (text === null) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

/** `{ overrides, error }`: a missing file is empty overrides; a broken one is reported, never overwritten. */
export async function readOverrides(root) {
  const text = await readText(paths(root).overrides)
  if (text === null) return { overrides: structuredClone(EMPTY), error: null }
  try {
    return { overrides: parseOverrides(text), error: null }
  } catch (err) {
    return { overrides: null, error: err.message }
  }
}

/** Writes through a temporary file and a rename, so the mod never reads half a file. */
export async function writeAtomic(path, text) {
  await mkdir(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`
  await writeFile(tmp, text, 'utf8')
  await rename(tmp, path)
}

// ── What the page shows

export async function readSessions(root, now = Date.now()) {
  const dir = paths(root).sessions
  let names = []
  try {
    names = await readdir(dir)
  } catch {
    return []
  }
  const list = []
  for (const name of names) {
    if (!name.endsWith('.json') || name.endsWith('.sent.json') || name.endsWith('.calls.json')) continue
    const status = await readJson(join(dir, name))
    if (!status || typeof status.sessionId !== 'string') continue
    const seenAt = Number(status.seenAt) || 0
    if (now - seenAt > 24 * 3600_000) continue
    list.push({ ...status, isLive: !status.ended && now - seenAt < LIVE_MS })
  }
  list.sort((a, b) => Number(b.isLive) - Number(a.isLive) || b.seenAt - a.seenAt)

  return list.slice(0, 12)
}

/** Everything the page needs for one view: the session is the one asked for, else the newest live one. */
export async function readState(root, sessionId) {
  const { overrides, error } = await readOverrides(root)
  const original = await readJson(paths(root).original)
  const sessions = await readSessions(root)
  const session = sessions.find(s => s.sessionId === sessionId) ?? sessions[0] ?? null
  const safe = session && /^[A-Za-z0-9_-]+$/.test(session.sessionId)
  const sent = safe ? await readJson(join(paths(root).sessions, `${session.sessionId}.sent.json`)) : null
  const ledger = safe ? await readJson(join(paths(root).sessions, `${session.sessionId}.calls.json`)) : null
  const calls = Array.isArray(ledger?.calls) ? ledger.calls : []

  return { root, overrides, overridesError: error, original, sessions, session, sent, calls, disabledText: DISABLED_TEXT }
}

/** Changes whenever a file the page shows changes. */
export async function signature(root) {
  const p = paths(root)
  const parts = []
  for (const path of [p.overrides, p.original]) {
    try {
      const s = await stat(path)
      parts.push(`${s.mtimeMs}:${s.size}`)
    } catch {
      parts.push('-')
    }
  }
  try {
    for (const name of (await readdir(p.sessions)).sort()) {
      const s = await stat(join(p.sessions, name))
      parts.push(`${name}:${s.mtimeMs}`)
    }
  } catch {
    parts.push('no-sessions')
  }

  return parts.join('|')
}

// ── Edits

/** The engine's own text for an item, or undefined when it isn't known. */
export function originalText(original, id) {
  if (!original) return undefined
  if (id === 'claude_md') return original.claudeMd ?? undefined
  if (id.startsWith('prompt:')) return original.prompt?.find(s => s.id === id.slice(7))?.text
  if (id.startsWith('tool:')) {
    const tool = original.tools?.[id.slice(5)]

    return tool && tool.captured !== false ? tool.description : undefined
  }
  if (id.startsWith('skill:')) return original.skills?.entries?.find(e => e.name === id.slice(6))?.description

  return undefined
}

function slug(name) {
  return String(name ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40)
}

function checkId(id) {
  if (typeof id !== 'string' || !ID.test(id)) throw new EditError(`unknown item "${id}"`)
}

/**
 * One edit operation applied to overrides (pure). The same operations are the
 * seam for letting Claude edit its own context later (docs/FORMAT.md).
 */
export function applyEdit(overrides, op, original) {
  const next = structuredClone(overrides)
  const items = next.items
  const item = id => (items[id] ??= {})
  switch (op?.op) {
    case 'set': {
      checkId(op.id)
      if (typeof op.text !== 'string') throw new EditError('text must be a string')
      const one = item(op.id)
      // Saving the engine's own text back is no edit at all.
      if (!one.added && op.text === originalText(original, op.id)) delete one.text
      else one.text = op.text
      break
    }
    case 'reset':
      checkId(op.id)
      delete items[op.id]
      break
    case 'remove':
      checkId(op.id)
      if (op.id.startsWith('tool:')) throw new EditError('a tool cannot be removed; disable it instead')
      if (items[op.id]?.added) delete items[op.id]
      else item(op.id).removed = true
      break
    case 'restore':
      checkId(op.id)
      if (items[op.id]) delete items[op.id].removed
      break
    case 'placement': {
      checkId(op.id)
      if (!op.id.startsWith('tool:')) throw new EditError('only tools have a placement')
      const one = item(op.id)
      delete one.placement
      delete one.disabled
      if (op.value === 'loaded' || op.value === 'deferred') one.placement = op.value
      else if (op.value === 'disabled') one.disabled = true
      else if (op.value !== 'default') throw new EditError('placement must be default, loaded, deferred or disabled')
      break
    }
    case 'add': {
      const name = slug(op.name)
      if (!name) throw new EditError('give the section a name')
      const id = `prompt:custom_${name}`
      if (items[id] || originalText(original, id) !== undefined) throw new EditError(`a section named "${name}" already exists`)
      items[id] = { added: true, text: typeof op.text === 'string' ? op.text : '' }
      next.added = id
      break
    }
    case 'bypass':
      next.bypass = op.value === true
      break
    case 'resetAll':
      next.items = {}
      break
    case 'batch': {
      // Several edits saved as one revision: the System prompt document, an MCP server's switch.
      if (!Array.isArray(op.ops) || op.ops.length === 0 || op.ops.length > 500) throw new EditError('batch needs 1 to 500 operations')
      let out = next
      for (const one of op.ops) {
        if (one?.op !== 'set' && one?.op !== 'placement') throw new EditError('a batch can only set text or placements')
        out = applyEdit(out, one, original)
      }

      return out
    }
    default:
      throw new EditError(`unknown operation "${op?.op}"`)
  }
  for (const [id, one] of Object.entries(next.items)) if (Object.keys(one).length === 0) delete next.items[id]

  return next
}

let chain = Promise.resolve()

/**
 * Applies one edit to overrides.json. `baseRevision` (optional) must match the
 * file's revision, so an edit made from a stale page doesn't undo another one.
 */
export function edit(root, op, baseRevision) {
  const run = async () => {
    const { overrides, error } = await readOverrides(root)
    if (error) throw new EditError(`overrides.json can't be read (${error}); fix or delete it first`, 409)
    if (baseRevision !== undefined && baseRevision !== null && baseRevision !== overrides.revision) {
      throw new EditError('overrides.json changed since this page loaded it; reload and try again', 409)
    }
    const original = await readJson(paths(root).original)
    const next = applyEdit(overrides, op, original)
    const added = next.added
    delete next.added
    next.revision = overrides.revision + 1
    await writeAtomic(paths(root).overrides, `${JSON.stringify(next, null, 2)}\n`)

    return { overrides: next, ...(added ? { added } : {}) }
  }
  const result = chain.then(run, run)
  chain = result.catch(() => {})

  return result
}
