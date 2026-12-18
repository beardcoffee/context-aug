// The mod's pure logic, run with node --test (Node ≥ 22.18 strips the types).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'

import {
  DISABLED_TEXT,
  applyClaudeMd,
  applyPrompt,
  applySkills,
  applyTool,
  disabledTools,
  parseOverrides,
  parseSkills,
  stripToolLines,
  addCall,
  callInput,
  finishCall,
  mcpServer,
  MAX_CALLS,
  VERSION,
} from '../plugins/context-aug/hooks/core.ts'
import type { ToolCall } from '../plugins/context-aug/hooks/core.ts'
import type { Section } from '../plugins/context-aug/hooks/core.ts'

const COMPOSED: Section[] = [
  { id: 'lean_body', text: 'You are Claude Code.', scope: 'shared' },
  { id: 'pronouns', text: 'Use they.', scope: 'shared' },
  { id: 'memory', text: 'Memory index.', scope: 'session' },
  { id: 'env_info_simple', text: 'cwd: /work', scope: 'session' },
]

const LISTING = [
  'The following skills are available for use with the Skill tool:',
  '',
  '- engineering:debug: Structured debugging session.',
  '- pdf: Read and write PDFs.',
  '  Also fills forms.',
  '- init: Initialize a new CLAUDE.md file',
  '',
  'This list is shortened to save room.',
].join('\n')

test('parseOverrides keeps known fields, refuses bad ids and types', () => {
  const o = parseOverrides(JSON.stringify({
    revision: 4,
    bypass: true,
    items: { 'prompt:memory': { removed: true, junk: 1 }, 'tool:Bash': { text: 'Run it.', placement: 'deferred' } },
  }))
  assert.deepEqual(o, {
    version: 3,
    revision: 4,
    bypass: true,
    items: { 'prompt:memory': { removed: true }, 'tool:Bash': { text: 'Run it.', placement: 'deferred' } },
  })
  assert.deepEqual(parseOverrides('{}'), { version: 3, revision: 0, bypass: false, items: {} })
  assert.throws(() => parseOverrides('{'), /invalid JSON/)
  assert.throws(() => parseOverrides('{"items":{"nope":{}}}'), /unknown item id/)
  assert.throws(() => parseOverrides('{"items":{"tool:Bash":{"placement":"up"}}}'), /placement/)
  assert.throws(() => parseOverrides('{"items":{"claude_md":{"text":3}}}'), /must be a string/)
})

test('applyPrompt edits, removes and appends sections, keeping shared ahead of session', () => {
  assert.deepEqual(applyPrompt(COMPOSED, {}), COMPOSED)
  const out = applyPrompt(COMPOSED, {
    'prompt:pronouns': { removed: true },
    'prompt:memory': { text: 'Short memory.' },
    'prompt:custom_notes': { added: true, text: 'Prefer small diffs.' },
    'prompt:custom_empty': { added: true, text: '  ' },
    'prompt:gone': { text: 'not in the engine and not added: ignored' },
  })
  assert.deepEqual(out, [
    { id: 'lean_body', text: 'You are Claude Code.', scope: 'shared' },
    { id: 'memory', text: 'Short memory.', scope: 'session' },
    { id: 'env_info_simple', text: 'cwd: /work', scope: 'session' },
    { id: 'custom_notes', text: 'Prefer small diffs.', scope: 'session' },
  ])
  // A shared section after a session one is sent as session.
  const mixed = applyPrompt([COMPOSED[2]!, COMPOSED[0]!], {})
  assert.equal(mixed[1]?.scope, 'session')
})

test('applyTool rewrites, places and disables', () => {
  const engine = { description: 'Executes a bash command.', deferred: false }
  assert.equal(applyTool('Bash', engine, {}), engine)
  assert.deepEqual(applyTool('Bash', engine, { 'tool:Bash': { text: 'Run a command.' } }), { description: 'Run a command.', deferred: false })
  assert.deepEqual(applyTool('Bash', engine, { 'tool:Bash': { placement: 'deferred' } }), { description: engine.description, deferred: true })
  assert.deepEqual(applyTool('Bash', engine, { 'tool:Bash': { text: '   ' } }), engine)
  assert.deepEqual(applyTool('Bash', engine, { 'tool:Bash': { disabled: true, text: 'x' } }), { description: DISABLED_TEXT, deferred: true })
  const off = disabledTools({ 'tool:WebFetch': { disabled: true }, 'tool:Bash': { text: 'x' } })
  assert.deepEqual([...off], ['WebFetch'])
  assert.equal(stripToolLines('WebFetch\nNotebookEdit: edits\nWebSearch', off), 'NotebookEdit: edits\nWebSearch')
})

test('parseSkills splits the listing into entries, names with colons included', () => {
  assert.deepEqual(parseSkills(LISTING), [
    { name: 'engineering:debug', description: 'Structured debugging session.' },
    { name: 'pdf', description: 'Read and write PDFs.\n  Also fills forms.' },
    { name: 'init', description: 'Initialize a new CLAUDE.md file' },
  ])
})

test('applySkills changes only the edited entries and leaves the rest byte for byte', () => {
  assert.equal(applySkills(LISTING, {}), LISTING)
  assert.equal(applySkills(LISTING, { 'skill:unknown': { removed: true } }), LISTING)
  const out = applySkills(LISTING, { 'skill:pdf': { text: 'PDF tools.' }, 'skill:engineering:debug': { removed: true } })
  assert.equal(out, [
    'The following skills are available for use with the Skill tool:',
    '',
    '- pdf: PDF tools.',
    '- init: Initialize a new CLAUDE.md file',
    '',
    'This list is shortened to save room.',
  ].join('\n'))
  const last = applySkills('- a: one\n- b: two', { 'skill:b': { removed: true } })
  assert.equal(last, '- a: one\n')
})

test('applyClaudeMd keeps, replaces or drops the block', () => {
  assert.equal(applyClaudeMd({}), undefined)
  assert.equal(applyClaudeMd({ claude_md: { text: 'Mine.' } }), 'Mine.')
  assert.equal(applyClaudeMd({ claude_md: { removed: true, text: 'x' } }), null)
})

test('the tool call ledger keeps the newest calls of one session first, with a one-line input', () => {
  assert.equal(mcpServer('mcp__github__create_issue'), 'github')
  assert.equal(mcpServer('Bash'), null)
  assert.equal(callInput({ tool: 'Bash', tool_use_id: 't1', command: 'npm  test\n  --watch' }), 'npm test --watch')
  assert.equal(callInput({ tool: 'mcp__github__create_issue', tool_use_id: 't2', title: 'Bug', labels: ['x'] }), '{"title":"Bug","labels":["x"]}')
  assert.ok(callInput({ tool: 'Bash', command: 'x'.repeat(500) }).length <= 200)
  const call = (id: string, sid = 's1'): ToolCall => ({ id, sid, at: 100, ms: null, tool: 'Bash', server: null, status: 'running', input: '' })
  let list = addCall([], call('a'))
  list = addCall(list, call('b'))
  assert.deepEqual(list.map(c => c.id), ['b', 'a'])
  list = finishCall(list, 'a', 'ok', 350)
  assert.deepEqual(list[1], { ...call('a'), status: 'ok', ms: 250 })
  assert.deepEqual(addCall(list, call('c', 's2')).map(c => c.id), ['c'], 'a new session starts a new ledger')
  for (let i = 0; i < MAX_CALLS + 5; i += 1) list = addCall(list, call(`n${i}`))
  assert.equal(list.length, MAX_CALLS)
  assert.equal(list[0]!.id, `n${MAX_CALLS + 4}`)
})

test('the version the plugin reports matches plugin.json', () => {
  const manifest = JSON.parse(readFileSync(new URL('../plugins/context-aug/.claude-plugin/plugin.json', import.meta.url), 'utf8'))
  assert.equal(VERSION, manifest.version)
})
