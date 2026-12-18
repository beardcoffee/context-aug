// Run with: claude plugin test <path to this mod>
import type { On } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'

import { DISABLED_TEXT } from '../hooks/core'
import type { ContextDoc, Section } from '../hooks/core'

const ROOT = '/work'
const DIR = `${ROOT}/context-aug/`
const START = Date.UTC(2026, 11, 1, 12, 0, 0)
const START_INPUT = { surface: 'terminal', isInteractive: true, cwd: ROOT } as const
const AT_PROMPT = { origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 120 } } as const

// Section ids as Claude Code 2.1.352 composes a short (lean) prompt.
const COMPOSED: Section[] = [
  { id: 'lean_body', text: 'You are Claude Code.', scope: 'shared' },
  { id: 'memory', text: 'Memory index.', scope: 'session' },
]
const COMPOSED_2_1_352: Section[] = [
  'lean_body', 'pronouns', 'action_caution', 'user_privacy', 'session_guidance', 'memory',
  'env_info_simple', 'context_management', 'act_dont_rederive', 'total_tokens',
].map((id, i) => ({ id, text: `Section ${id}.`, scope: i === 0 ? ('shared' as const) : ('session' as const) }))
const COMPOSE_INPUT = {
  model: 'claude-opus-5-5',
  promptModel: 'claude-opus-5-5',
  surfaces: ['terminal'] as const,
  tools: ['Bash', 'Read'],
  outputStyle: null,
  traits: ['lean'] as const,
}
const ORIGIN = { kind: 'engine' } as const
const PROVIDER = { plugin: 'engine', tier: 'core' } as const
const LISTING = 'Skills:\n\n- pdf: Read PDFs.\n- init: Make a CLAUDE.md.'

const USAGE = {
  startedAt: 0,
  context: {
    tokens: 10_000,
    window: 200_000,
    percent: 5,
    breakdown: {
      categories: [{ name: 'System prompt', tokens: 3_000, color: 'promptBorder', isDeferred: false, kind: 'used' as const }],
      totalTokens: 10_000,
      maxTokens: 200_000,
      rawMaxTokens: 200_000,
      autocompactSource: 'auto' as const,
      percentage: 5,
      gridRows: [],
      model: 'claude-opus-5-5',
      memoryFiles: [],
      mcpTools: [],
      agents: [],
      isAutoCompactEnabled: true,
      autoCompactThreshold: 167_000,
      apiUsage: null,
    },
  },
  rateLimits: [],
  cost: { usd: 0 },
}

/** Stubs the engine. `files` is context-aug/ by relative path; writes land there too. */
function engine(on: On, files: Record<string, string>, opts: { folder?: boolean; composed?: Section[] } = {}) {
  const folder = opts.folder ?? true
  const statuses: Array<string | undefined> = []
  const toasts: string[] = []
  const mtimes: Record<string, number> = {}
  const clock = mock.clock(on, { now: START })
  const rel = (path: string) => (path.startsWith(DIR) ? path.slice(DIR.length) : `\0${path}`)
  const touch = (name: string) => {
    mtimes[name] = (mtimes[name] ?? 0) + 1
  }
  // Claude Code 2.1.348 and later run every session.start hook against an implementation.
  on('session.start', () => ({ cwd: ROOT }))
  on('session.root', () => ({ value: ROOT }))
  on('session.cwd', () => ({ value: ROOT }))
  on('session.id', () => ({ value: 's1' }))
  on('session.version', () => ({ value: { version: '2.1.352', base: '2.1.352' } }))
  on('session.usage', () => ({ value: USAGE }))
  on('command.register', ($, e) => ({ value: { command: e.name } }))
  on('ui.invalidate', () => ({ value: undefined }))
  on('classic.SessionStart', () => ({}))
  // The project opted in when <root>/context-aug/ exists.
  on('fs.exists', ($, e) => ({ value: e.path === DIR.slice(0, -1) ? folder : files[rel(e.path)] !== undefined }))
  on('fs.stat', ($, e) => {
    const text = files[rel(e.path)]
    if (text === undefined) return { deny: `ENOENT: ${e.path}` }

    return { value: { kind: 'file' as const, size: text.length, mtimeMs: mtimes[rel(e.path)] ?? 0, isLink: false } }
  })
  on('fs.read', ($, e) => {
    const text = files[rel(e.path)]

    return text === undefined ? { deny: `ENOENT: ${e.path}` } : { value: text }
  })
  on('fs.write', ($, e) => {
    if (!folder && !e.path.startsWith(DIR)) throw new Error(`wrote outside the folder: ${e.path}`)
    files[rel(e.path)] = e.text
    touch(rel(e.path))

    return { value: undefined }
  })
  on('ui.status', ($, e) => {
    statuses.push(e.text)

    return { value: undefined }
  })
  on('ui.toast', ($, e) => {
    toasts.push(e.text)

    return { value: undefined }
  })
  on('tool.list', () => ({
    value: [
      { name: 'Bash', description: 'Executes a bash command.', mcp: false },
      { name: 'mcp__docs__guide', description: 'Docs guide.', mcp: true },
    ],
  }))
  on('prompt.compose', () => ({ sections: opts.composed ?? COMPOSED }))
  on('tool.describe', ($, e) => ({ description: e.description, ...(e.isDeferred ? { isDeferred: true } : {}) }))
  on('prompt.context', ($, e) => ({ blocks: e.blocks }))
  on('prompt.attachment', ($, e) => ({ text: e.text }))
  on('tool.call', () => ({ result: 'ran' }))
  on('turn.start', ($, e) => ({ turnId: e.turnId }))
  on('turn.complete', ($, e) => ({ text: e.answer }))
  on('session.end', ($, e) => ({ sessionId: e.sessionId }))

  /** Moves the clock in ticks, letting each one finish. */
  const run = async (ms: number) => {
    for (let t = 0; t < ms; t += 500) {
      await clock.advance(500)
      for (let i = 0; i < 20; i += 1) await clock.settle()
    }
  }
  /** Writes overrides.json the way the UI does; a string goes in as written. */
  const save = (overrides: unknown) => {
    files['overrides.json'] = typeof overrides === 'string' ? overrides : JSON.stringify(overrides)
    touch('overrides.json')
  }

  return { files, statuses, toasts, run, save }
}

const OVERRIDES = {
  version: 3,
  revision: 2,
  bypass: false,
  items: {
    'prompt:memory': { removed: true },
    'prompt:lean_body': { text: 'Be brief.' },
    'tool:Bash': { text: 'Run a command.' },
    'tool:WebFetch': { disabled: true },
    'skill:pdf': { text: 'PDF tools.' },
    claude_md: { text: 'My rules.' },
  },
}

test('edits apply to every part, and the originals are recorded untouched', async ($, on) => {
  const { files, run, statuses } = engine(on, { 'overrides.json': JSON.stringify(OVERRIDES) })
  await $.session.start(START_INPUT)
  expect(statuses[statuses.length - 1]).toBe('context-aug · 6 edits')

  expect((await $.prompt.compose(COMPOSE_INPUT)).sections).toEqual([{ id: 'lean_body', text: 'Be brief.', scope: 'shared' }])
  expect(await $.tool.describe({ tool: 'Bash', description: 'Executes a bash command.', provider: PROVIDER })).toEqual({
    description: 'Run a command.',
    isDeferred: false,
  })
  expect((await $.tool.describe({ tool: 'WebFetch', description: 'Fetches a URL.', provider: PROVIDER })).description).toBe(DISABLED_TEXT)
  expect((await $.tool.call({ tool: 'WebFetch', url: 'https://example.com', prompt: 'x' })).deny).toMatch(/WebFetch is disabled/)
  expect((await $.prompt.attachment({ type: 'skill_listing', text: LISTING, origin: ORIGIN })).text).toBe('Skills:\n\n- pdf: PDF tools.\n- init: Make a CLAUDE.md.')
  expect((await $.prompt.context({ blocks: [{ name: 'claudeMd', text: 'Engine CLAUDE.md' }] })).blocks).toEqual([{ name: 'claudeMd', text: 'My rules.' }])

  await run(500)
  const original = JSON.parse(files['original/context.json'] ?? 'null') as ContextDoc
  expect(original.prompt).toEqual(COMPOSED)
  expect(original.tools.Bash).toEqual({ description: 'Executes a bash command.', deferred: false })
  expect(original.tools.mcp__docs__guide).toMatchObject({ captured: false, summary: 'Docs guide.', mcp: true })
  expect(original.skills?.entries).toEqual([
    { name: 'pdf', description: 'Read PDFs.' },
    { name: 'init', description: 'Make a CLAUDE.md.' },
  ])
  expect(original.claudeMd).toBe('Engine CLAUDE.md')
  expect(files['original/prompt/memory.md']).toBe('Memory index.')
  const sent = JSON.parse(files['sessions/s1.sent.json'] ?? 'null') as ContextDoc
  expect(sent.prompt).toEqual([{ id: 'lean_body', text: 'Be brief.', scope: 'shared' }])
  expect(JSON.parse(files['sessions/s1.json'] ?? 'null')).toMatchObject({ sessionId: 's1', appliedRevision: 2, edits: 6, bypass: false })
})

test('bypass sends the engine text; a changed file applies only while idle', async ($, on) => {
  const { run, save, statuses } = engine(on, { 'overrides.json': JSON.stringify(OVERRIDES) })
  await $.session.start(START_INPUT)
  await $.turn.start({ text: 'go', turnId: 't1' })
  save({ ...OVERRIDES, revision: 3, bypass: true })
  await run(1000)
  // Busy: still the edits.
  expect((await $.prompt.compose(COMPOSE_INPUT)).sections).toEqual([{ id: 'lean_body', text: 'Be brief.', scope: 'shared' }])
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await run(500)
  expect((await $.prompt.compose(COMPOSE_INPUT)).sections).toEqual(COMPOSED)
  expect((await $.tool.call({ tool: 'WebFetch', url: 'https://example.com', prompt: 'x' })).deny).toBeUndefined()
  expect(statuses[statuses.length - 1]).toBe('context-aug · bypassed (6 edits kept)')
})

test('a broken overrides.json keeps the edits already loaded and says why', async ($, on) => {
  const { run, save, statuses, toasts } = engine(on, { 'overrides.json': JSON.stringify(OVERRIDES) })
  await $.session.start(START_INPUT)
  save('{ not json')
  await run(500)
  expect(toasts[0]).toMatch(/^context-aug: ignoring context-aug\/overrides\.json: invalid JSON/)
  expect(statuses[statuses.length - 1]).toMatch(/^context-aug ✗ overrides\.json: invalid JSON/)
  expect((await $.prompt.compose(COMPOSE_INPUT)).sections).toEqual([{ id: 'lean_body', text: 'Be brief.', scope: 'shared' }])
})

test('/context-aug bypass on writes overrides.json and applies at once', async ($, on) => {
  const { files } = engine(on, {})
  await $.session.start(START_INPUT)
  const shown = await $.command.run({ command: 'context-aug', args: 'bypass on', ...AT_PROMPT })
  expect(shown.text).toMatch(/^Bypass on/)
  expect(JSON.parse(files['overrides.json'] ?? '{}')).toMatchObject({ revision: 1, bypass: true })
  const status = await $.command.run({ command: 'context-aug', args: '', ...AT_PROMPT })
  expect(status.text).toMatch(/Bypass is ON/)
})

test('the system prompt is recorded when Claude Code never composes it, and earlier parts are kept', async ($, on) => {
  // A resumed conversation keeps its recorded prompt, so no prompt.compose comes; the mod asks for one.
  const earlier: ContextDoc = {
    version: 1,
    engineVersion: '2.1.352',
    sessionId: 's0',
    at: 1,
    prompt: null,
    tools: {},
    skills: { listing: LISTING, entries: [{ name: 'pdf', description: 'Read PDFs.' }, { name: 'init', description: 'Make a CLAUDE.md.' }] },
    claudeMd: 'Old CLAUDE.md',
  }
  const { files, run } = engine(on, { 'original/context.json': JSON.stringify(earlier) })
  await $.session.start(START_INPUT)
  await $.tool.describe({ tool: 'Bash', description: 'Executes a bash command.', provider: PROVIDER })
  await run(500)
  const original = JSON.parse(files['original/context.json'] ?? 'null') as ContextDoc
  expect(original.prompt).toEqual(COMPOSED)
  expect(original.claudeMd).toBe('Old CLAUDE.md')
  expect(original.carried).toEqual(['skills', 'claudeMd'])
  expect(files['original/system_prompt.md']).toBe('You are Claude Code.\n\nMemory index.')
  expect(JSON.parse(files['sessions/s1.json'] ?? 'null')).toMatchObject({ promptNote: null })
})

test('without a context-aug/ folder the plugin writes nothing and changes nothing', async ($, on) => {
  const { files, run, statuses } = engine(on, {}, { folder: false })
  await $.session.start(START_INPUT)
  expect((await $.prompt.compose(COMPOSE_INPUT)).sections).toEqual(COMPOSED)
  expect(await $.tool.describe({ tool: 'Bash', description: 'Executes a bash command.', provider: PROVIDER })).toEqual({
    description: 'Executes a bash command.',
  })
  await run(3000)
  expect(Object.keys(files)).toEqual([])
  expect(statuses).toEqual([])
  const shown = await $.command.run({ command: 'context-aug', args: 'bypass on', ...AT_PROMPT })
  expect(shown.text).toMatch(/off in this project/)
  expect(Object.keys(files)).toEqual([])
})

test('the prompt is recorded with 2.1.352 section ids when only the mod asks for it', async ($, on) => {
  const { files, run } = engine(on, {}, { composed: COMPOSED_2_1_352 })
  await $.session.start(START_INPUT)
  await run(500)
  const original = JSON.parse(files['original/context.json'] ?? 'null') as ContextDoc
  expect(original.prompt?.map(section => section.id)).toEqual(COMPOSED_2_1_352.map(section => section.id))
  expect(files['original/prompt/env_info_simple.md']).toBe('Section env_info_simple.')
  expect(JSON.parse(files['sessions/s1.json'] ?? 'null')).toMatchObject({ promptHooks: 'running', promptNote: null })
})

test('tool calls go in sessions/<id>.calls.json, newest first, with MCP calls marked by server', async ($, on) => {
  const overrides = { version: 3, revision: 1, bypass: false, items: { 'tool:WebFetch': { disabled: true } } }
  const { files, run } = engine(on, { 'overrides.json': JSON.stringify(overrides) })
  await $.session.start(START_INPUT)
  await run(500)
  expect((await $.tool.call({ tool: 'Bash', command: 'npm test' } as never)).result).toBe('ran')
  await run(500)
  await $.tool.call({ tool: 'mcp__docs__guide', topic: 'index' } as never)
  await $.tool.call({ tool: 'WebFetch', url: 'https://example.com', prompt: 'x' })
  await run(500)
  const ledger = JSON.parse(files['sessions/s1.calls.json'] ?? 'null') as { calls: Array<Record<string, unknown>> }
  expect(ledger.calls.map(call => [call.tool, call.server, call.status])).toEqual([
    ['WebFetch', null, 'denied'],
    ['mcp__docs__guide', 'docs', 'ok'],
    ['Bash', null, 'ok'],
  ])
  expect(ledger.calls[2]).toMatchObject({ input: 'npm test', sid: 's1' })
})
