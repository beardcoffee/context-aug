import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile, mkdir, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { applyEdit, edit, paths, readOverrides, readState, parseOverrides } from '../ui/lib/store.js'

const ORIGINAL = {
  version: 1,
  engineVersion: '2.1.0',
  sessionId: 's1',
  at: 1,
  prompt: [{ id: 'intro', text: 'You are Claude.', scope: 'shared' }],
  tools: { Bash: { description: 'Runs commands.', deferred: false } },
  skills: { listing: '- pdf: PDFs', entries: [{ name: 'pdf', description: 'PDFs' }] },
  claudeMd: 'Be brief.',
}
const EMPTY = { version: 3, revision: 0, bypass: false, items: {} }

async function project() {
  const root = await mkdtemp(join(tmpdir(), 'ca-store-'))
  await mkdir(join(root, 'context-aug', 'original'), { recursive: true })
  await writeFile(paths(root).original, JSON.stringify(ORIGINAL))

  return root
}

test('set keeps text, and saving the original text back is no edit', () => {
  let o = applyEdit(EMPTY, { op: 'set', id: 'tool:Bash', text: 'Run things.' }, ORIGINAL)
  assert.deepEqual(o.items, { 'tool:Bash': { text: 'Run things.' } })
  o = applyEdit(o, { op: 'set', id: 'tool:Bash', text: 'Runs commands.' }, ORIGINAL)
  assert.deepEqual(o.items, {})
})

test('remove, restore, reset, placement, add, bypass, resetAll', () => {
  let o = applyEdit(EMPTY, { op: 'remove', id: 'skill:pdf' }, ORIGINAL)
  assert.deepEqual(o.items['skill:pdf'], { removed: true })
  o = applyEdit(o, { op: 'restore', id: 'skill:pdf' }, ORIGINAL)
  assert.deepEqual(o.items, {})
  assert.throws(() => applyEdit(o, { op: 'remove', id: 'tool:Bash' }, ORIGINAL), /disable it/)
  o = applyEdit(o, { op: 'placement', id: 'tool:Bash', value: 'deferred' }, ORIGINAL)
  assert.deepEqual(o.items['tool:Bash'], { placement: 'deferred' })
  o = applyEdit(o, { op: 'placement', id: 'tool:Bash', value: 'disabled' }, ORIGINAL)
  assert.deepEqual(o.items['tool:Bash'], { disabled: true })
  o = applyEdit(o, { op: 'placement', id: 'tool:Bash', value: 'default' }, ORIGINAL)
  assert.deepEqual(o.items, {})
  o = applyEdit(o, { op: 'add', name: 'House Rules', text: 'x' }, ORIGINAL)
  assert.equal(o.added, 'prompt:custom_house_rules')
  assert.deepEqual(o.items['prompt:custom_house_rules'], { added: true, text: 'x' })
  assert.throws(() => applyEdit(o, { op: 'add', name: 'house rules' }, ORIGINAL), /already exists/)
  o = applyEdit(o, { op: 'remove', id: 'prompt:custom_house_rules' }, ORIGINAL)
  assert.equal(o.items['prompt:custom_house_rules'], undefined)
  o = applyEdit(o, { op: 'set', id: 'claude_md', text: '' }, ORIGINAL)
  o = applyEdit(o, { op: 'bypass', value: true }, ORIGINAL)
  assert.equal(o.bypass, true)
  o = applyEdit(o, { op: 'resetAll' }, ORIGINAL)
  assert.deepEqual(o.items, {})
  assert.equal(o.bypass, true, 'reset all keeps the bypass switch as it is')
  assert.throws(() => applyEdit(o, { op: 'set', id: 'nope', text: '' }, ORIGINAL), /unknown item/)
  assert.throws(() => applyEdit(o, { op: 'zap' }, ORIGINAL), /unknown operation/)
})

test('batch applies several text edits at once and refuses other operations', () => {
  const o = applyEdit(EMPTY, { op: 'batch', ops: [
    { op: 'set', id: 'prompt:intro', text: 'You are Claude. Be brief.' },
    { op: 'set', id: 'tool:Bash', text: 'Runs commands.' },
  ] }, ORIGINAL)
  assert.deepEqual(o.items, { 'prompt:intro': { text: 'You are Claude. Be brief.' } }, 'original text back is no edit')
  assert.throws(() => applyEdit(EMPTY, { op: 'batch', ops: [{ op: 'resetAll' }] }, ORIGINAL), /only set text or placements/)
  assert.throws(() => applyEdit(EMPTY, { op: 'batch', ops: [] }, ORIGINAL), /1 to 500/)
  const off = applyEdit(EMPTY, { op: 'batch', ops: [{ op: 'placement', id: 'tool:Bash', value: 'disabled' }] }, ORIGINAL)
  assert.deepEqual(off.items, { 'tool:Bash': { disabled: true } }, 'a batch can disable tools')
  assert.throws(() => applyEdit(EMPTY, { op: 'batch', ops: [{ op: 'set', id: 'nope', text: '' }] }, ORIGINAL), /unknown item/)
})

test('edit writes atomically, bumps the revision and refuses stale pages', async () => {
  const root = await project()
  const first = await edit(root, { op: 'set', id: 'prompt:intro', text: 'Hi.' }, 0)
  assert.equal(first.overrides.revision, 1)
  const onDisk = parseOverrides(await readFile(paths(root).overrides, 'utf8'))
  assert.deepEqual(onDisk.items, { 'prompt:intro': { text: 'Hi.' } })
  await assert.rejects(edit(root, { op: 'reset', id: 'prompt:intro' }, 0), e => e.status === 409)
  const files = await readdir(join(root, 'context-aug'))
  assert.ok(!files.some(f => f.endsWith('.tmp')), 'no temporary files left')
  // Edits racing from the same server are applied one after another.
  await Promise.all([
    edit(root, { op: 'set', id: 'skill:pdf', text: 'a' }),
    edit(root, { op: 'set', id: 'claude_md', text: 'b' }),
  ])
  const { overrides } = await readOverrides(root)
  assert.equal(overrides.revision, 3)
  assert.equal(Object.keys(overrides.items).length, 3)
})

test('a broken overrides.json is reported and never overwritten', async () => {
  const root = await project()
  await writeFile(paths(root).overrides, '{ nope')
  const state = await readState(root)
  assert.match(state.overridesError, /invalid JSON/)
  await assert.rejects(edit(root, { op: 'resetAll' }), e => e.status === 409)
  assert.equal(await readFile(paths(root).overrides, 'utf8'), '{ nope')
})

test('readState picks the live session and its sent file', async () => {
  const root = await project()
  const dir = paths(root).sessions
  await mkdir(dir, { recursive: true })
  const now = Date.now()
  await writeFile(join(dir, 'old.json'), JSON.stringify({ sessionId: 'old', seenAt: now - 60_000 }))
  await writeFile(join(dir, 'new.json'), JSON.stringify({ sessionId: 'new', seenAt: now }))
  await writeFile(join(dir, 'new.sent.json'), JSON.stringify({ ...ORIGINAL, sessionId: 'new' }))
  const state = await readState(root)
  assert.deepEqual(state.sessions.map(s => [s.sessionId, s.isLive]), [['new', true], ['old', false]])
  assert.equal(state.sent.sessionId, 'new')
  assert.equal((await readState(root, 'old')).session.sessionId, 'old')
})
