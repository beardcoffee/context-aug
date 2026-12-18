import { atom, read, update } from 'claude-code'
import type { EngineInterface, InvalidatableEventName, Register } from 'claude-code'

import type * as Contract from '../types'
import type { Captured, WindowSnapshot } from '../types'
import {
  EMPTY_OVERRIDES,
  FEATURES,
  VERSION,
  applyClaudeMd,
  applyPrompt,
  applySkills,
  applyTool,
  addCall,
  approxTokens,
  callInput,
  countEdits,
  disabledTools,
  fileName,
  finishCall,
  isMainPrompt,
  mcpServer,
  parseOverrides,
  parseSkills,
  sha256,
  stripToolLines,
  toolId,
  MAIN_OPENERS,
} from './core'
import type { ContextDoc, Overrides, Section, ToolCall, ToolText } from './core'

// The $.state contract copies core.ts's shapes; tsc fails here when they drift.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false
type Assert<T extends true> = T
export type ContractMatchesCore = [
  Assert<Same<Contract.Overrides, Overrides>>,
  Assert<Same<Contract.Section, Section>>,
  Assert<Same<Contract.ToolText, ToolText>>,
  Assert<Same<Contract.ToolCall, ToolCall>>,
]

// ── Layout and timing

/**
 * Everything lives under `<project root>/context-aug/`. The mod is opt-in per
 * project: until that folder exists (the UI makes it), it writes nothing and
 * changes nothing, so a plugin enabled for every project stays out of the way.
 */
const DIR = 'context-aug'
const OVERRIDES = 'overrides.json'
const ORIGINAL = 'original'
const SESSIONS = 'sessions'
/** The flusher: load changed overrides (idle only), write originals, report this session. */
const TICK_MS = 500
/** A measurement of the window at most this often, after something moved it. */
const MEASURE_MS = 2000
/** The session file is rewritten at least this often, so the UI can tell it is alive. */
const HEARTBEAT_MS = 5000
/** How often to ask Claude Code for the system prompt while none has been recorded. */
const ASK_MS = 30_000
/** How often to look whether the project's context-aug/ folder was made or removed. */
const ACTIVE_MS = 2000

const NOTHING: Captured = { prompt: null, tools: {}, skills: null, claudeMd: null }

const overridesAtom = atom({ plugin: 'context-aug', key: 'overrides' } as const, EMPTY_OVERRIDES as Overrides)
const stampAtom = atom({ plugin: 'context-aug', key: 'stamp' } as const, '')
const loadErrorAtom = atom({ plugin: 'context-aug', key: 'loadError' } as const, null as string | null)
const originalAtom = atom({ plugin: 'context-aug', key: 'original' } as const, NOTHING)
const sentAtom = atom({ plugin: 'context-aug', key: 'sent' } as const, NOTHING)
const busyAtom = atom({ plugin: 'context-aug', key: 'busy' } as const, 0)
const windowAtom = atom({ plugin: 'context-aug', key: 'window' } as const, null as WindowSnapshot | null)
const callsAtom = atom({ plugin: 'context-aug', key: 'calls' } as const, [] as ToolCall[])

// Module variables start over on every hot reload; the next tick rebuilds what they lose.
let isInteractive = false
let isFlushing = false
let startedAt = 0
let isOriginalDue = true
let isSentDue = true
let isMeasureDue = true
let isCallsDue = false
let lastMeasuredAt = -Infinity
let lastStatusAt = -Infinity
let lastStatusText = ''
let lastLine: string | undefined
let reportedId: string | null = null
// The system prompt: Claude Code composes it when a conversation starts, and not
// again while that conversation's recorded prompt stands (after a resume, say).
// So the mod also asks for it, and remembers which composes it has seen.
let isAsking = false
let lastAskAt = -Infinity
let mainOpeners: ReadonlySet<string> = MAIN_OPENERS
let promptNote: string | null = null
let composeSeen: string[] = []
// Whether this mod's prompt.compose hook runs when Claude Code composes a prompt.
// With managed settings, a plugin they don't enable loads in the user tier, and
// cc-plugin-sec-default passes over its prompt hooks (compose, section, context,
// attachment): then the system prompt, CLAUDE.md and skill edits never go out.
let promptHooks: 'unknown' | 'running' | 'skipped' = 'unknown'
let askHookRan = false
// Whether <root>/context-aug/ exists; checked at start and every ACTIVE_MS.
let isActive = false
let lastActiveCheckAt = -Infinity
// sha256 of what each path (or key) last got from this process, so unchanged text isn't rewritten.
const lastSha: Record<string, string> = {}

const USAGE = [
  'Usage:',
  '  /context-aug                 status: edits, bypass, where the files are',
  '  /context-aug bypass on|off   send the engine\'s own context (on) or your edits (off)',
  '  /context-aug reload          re-read context-aug/overrides.json now',
].join('\n')

const NOT_ACTIVE = 'context-aug is off in this project: it has no context-aug/ folder. Start the UI against this project (npm start -- <project path>) to turn it on.'

/** Edits that only prompt hooks can apply: system prompt sections, skills and CLAUDE.md. */
function countPromptEdits(overrides: Overrides): number {
  return Object.keys(overrides.items).filter(id => !id.startsWith('tool:')).length
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

async function dir($: EngineInterface): Promise<string> {
  return `${await $.session.root()}/${DIR}`
}

/** Looks whether the project opted in; on a change, reloads and lets the engine re-ask the cached hooks. */
async function checkActive($: EngineInterface): Promise<boolean> {
  const was = isActive
  isActive = await $.fs.exists(await dir($))
  lastActiveCheckAt = await $.clock.now()
  if (isActive !== was) {
    isOriginalDue = true
    isSentDue = true
    lastStatusText = ''
    lastAskAt = -Infinity
    await loadOverrides($, true)
    const stale: InvalidatableEventName[] = ['tool.describe', 'prompt.attachment', 'prompt.context']
    for (const event of stale) $.ui.invalidate(event)
  }

  return isActive
}

async function isNew(key: string, text: string): Promise<boolean> {
  return lastSha[key] !== (await sha256(text))
}

async function remember(key: string, text: string): Promise<void> {
  lastSha[key] = await sha256(text)
}

/** Writes a file unless this process already wrote the same text there. */
async function writeIfChanged($: EngineInterface, path: string, text: string): Promise<void> {
  if (!(await isNew(path, text))) return
  await $.fs.write(path, text)
  await remember(path, text)
}

/** The overrides that apply to this request: none while bypassed. */
async function liveItems($: EngineInterface): Promise<Overrides['items']> {
  if (!isActive) return {}
  const overrides = await read($, overridesAtom)

  return overrides.bypass ? {} : overrides.items
}

// ── Status line

async function showStatus($: EngineInterface): Promise<void> {
  const overrides = await read($, overridesAtom)
  const error = await read($, loadErrorAtom)
  const edits = countEdits(overrides)
  let text: string | undefined
  const blocked = promptHooks === 'skipped' && countPromptEdits(overrides) > 0 ? ' · prompt edits blocked' : ''
  if (!isActive) text = undefined
  else if (error) text = `context-aug ✗ ${OVERRIDES}: ${error}`
  else if (overrides.bypass) text = `context-aug · bypassed${edits > 0 ? ` (${edits} edit${edits === 1 ? '' : 's'} kept)` : ''}`
  else if (edits > 0) text = `context-aug · ${edits} edit${edits === 1 ? '' : 's'}${blocked}`
  if (text === lastLine) return
  lastLine = text
  $.ui.status(text)
}

// ── overrides.json

/**
 * Reads overrides.json when it changed since the last load (or `force`).
 * A broken file keeps the overrides already loaded and says why.
 */
async function loadOverrides($: EngineInterface, force: boolean): Promise<void> {
  const path = `${await dir($)}/${OVERRIDES}`
  let stamp = ''
  if (isActive && (await $.fs.exists(path))) {
    const info = await $.fs.stat(path)
    stamp = `${info.mtimeMs}:${info.size}`
  }
  if (!force && stamp === (await read($, stampAtom))) return
  await update($, stampAtom, () => stamp)
  let next: Overrides
  try {
    next = stamp === '' ? EMPTY_OVERRIDES : parseOverrides(String(await $.fs.read(path)))
  } catch (err) {
    const reason = errorText(err)
    if ((await read($, loadErrorAtom)) !== reason) $.ui.toast(`context-aug: ignoring ${DIR}/${OVERRIDES}: ${reason}`)
    await update($, loadErrorAtom, () => reason)
    await showStatus($)

    return
  }
  const was = await read($, overridesAtom)
  await update($, overridesAtom, () => next)
  await update($, loadErrorAtom, () => null)
  if (JSON.stringify(was) !== JSON.stringify(next)) {
    // The engine caches these answers; a change makes each one stale.
    const stale: InvalidatableEventName[] = ['tool.describe', 'prompt.attachment', 'prompt.context']
    for (const event of stale) $.ui.invalidate(event)
    isSentDue = true
  }
  await showStatus($)
}

/** Read-modify-write of overrides.json by the slash command (bypass on/off). */
async function setBypass($: EngineInterface, on: boolean): Promise<string> {
  if (!(await checkActive($))) return NOT_ACTIVE
  await loadOverrides($, true)
  const current = await read($, overridesAtom)
  const next: Overrides = { ...current, revision: current.revision + 1, bypass: on }
  await $.fs.write(`${await dir($)}/${OVERRIDES}`, `${JSON.stringify(next, null, 2)}\n`)
  await loadOverrides($, true)

  return on
    ? 'Bypass on: the engine\'s own context goes out from the next request. Your edits are kept.'
    : 'Bypass off: your edits go out from the next request.'
}

// ── Capturing what passes through

async function recordTool($: EngineInterface, name: string, original: ToolText, sent: ToolText): Promise<void> {
  const o = await read($, originalAtom)
  const was = o.tools[name]
  if (was?.description !== original.description || was?.deferred !== original.deferred) {
    await update($, originalAtom, all => ({ ...all, tools: { ...all.tools, [name]: original } }))
    isOriginalDue = true
  }
  const s = await read($, sentAtom)
  const sentWas = s.tools[name]
  if (sentWas?.description !== sent.description || sentWas?.deferred !== sent.deferred) {
    await update($, sentAtom, all => ({ ...all, tools: { ...all.tools, [name]: sent } }))
    isSentDue = true
  }
}

// ── Files the UI reads

/** A context as a document; tools only the engine's list names get their summary. */
async function contextDoc($: EngineInterface, captured: Captured, withList: boolean, earlier: ContextDoc | null = null): Promise<ContextDoc> {
  const carried: NonNullable<ContextDoc['carried']> = []
  const tools: ContextDoc['tools'] = {}
  for (const name of Object.keys(captured.tools).sort()) {
    const tool = captured.tools[name]
    if (tool) tools[name] = { ...tool, ...(name.startsWith('mcp__') ? { mcp: true } : {}) }
  }
  if (withList) {
    for (const tool of await $.tool.list()) {
      if (tools[tool.name]) {
        if (tool.mcp) tools[tool.name] = { ...tools[tool.name]!, mcp: true }
        continue
      }
      // Not described to the model in this session (yet): an earlier session's text, else the list's summary.
      const before = earlier?.tools[tool.name]
      if (before && before.captured !== false) {
        tools[tool.name] = { description: before.description, deferred: before.deferred, ...(tool.mcp ? { mcp: true } : {}) }
        if (!carried.includes('tools')) carried.push('tools')
        continue
      }
      tools[tool.name] = { description: '', deferred: true, captured: false, summary: tool.description, ...(tool.mcp ? { mcp: true } : {}) }
    }
  }

  let prompt = captured.prompt
  if (prompt === null && earlier?.prompt) {
    prompt = earlier.prompt
    carried.push('prompt')
  }
  let skills = captured.skills === null ? null : { listing: captured.skills, entries: parseSkills(captured.skills) }
  if (skills === null && earlier?.skills) {
    skills = earlier.skills
    carried.push('skills')
  }
  let claudeMd = captured.claudeMd
  if (claudeMd === null && typeof earlier?.claudeMd === 'string') {
    claudeMd = earlier.claudeMd
    carried.push('claudeMd')
  }

  return {
    version: 1,
    engineVersion: (await $.session.version()).version,
    sessionId: await $.session.id(),
    at: await $.clock.now(),
    prompt,
    tools,
    skills,
    claudeMd,
    ...(carried.length > 0 ? { carried } : {}),
  }
}

/**
 * `original/context.json` (what the UI reads) and a readable copy of each
 * part beside it. Several sessions share the folder; the last writer wins.
 */
async function writeOriginal($: EngineInterface): Promise<void> {
  const captured = await read($, originalAtom)
  if (!captured.prompt && Object.keys(captured.tools).length === 0 && captured.skills === null && captured.claudeMd === null) return
  const base = `${await dir($)}/${ORIGINAL}`
  // After /clear or a resume, this session may not have seen every part yet:
  // keep what the earlier file holds for those, so the page never loses them.
  let earlier: ContextDoc | null = null
  try {
    if (await $.fs.exists(`${base}/context.json`)) earlier = JSON.parse(String(await $.fs.read(`${base}/context.json`))) as ContextDoc
  } catch {
    earlier = null
  }
  const doc = await contextDoc($, captured, true, earlier)
  const { at: _at, ...stable } = doc
  const key = JSON.stringify(stable)
  if (!(await isNew('original', key))) return
  await $.fs.write(`${base}/context.json`, `${JSON.stringify(doc, null, 2)}\n`)
  await remember('original', key)
  if (doc.prompt) {
    await writeIfChanged($, `${base}/system_prompt.md`, doc.prompt.map(s => s.text).join('\n\n'))
    for (const section of doc.prompt) await writeIfChanged($, `${base}/prompt/${fileName(section.id)}.md`, section.text)
  }
  for (const [name, tool] of Object.entries(captured.tools)) {
    await writeIfChanged($, `${base}/tools/${fileName(name)}.md`, tool.description)
  }
  if (captured.skills !== null) await writeIfChanged($, `${base}/skills.md`, captured.skills)
  if (captured.claudeMd !== null) await writeIfChanged($, `${base}/claude_md.md`, captured.claudeMd)
}

async function measure($: EngineInterface): Promise<void> {
  const usage = await $.session.usage({ breakdown: 'summary' })
  const bd = usage.context.breakdown
  if (!bd) return
  const snapshot: WindowSnapshot = {
    at: await $.clock.now(),
    model: bd.model,
    totalTokens: bd.totalTokens,
    maxTokens: bd.rawMaxTokens,
    percentage: bd.percentage,
    rows: bd.categories.map(row => ({ name: row.name, tokens: row.tokens, kind: row.kind })),
  }
  await update($, windowAtom, () => snapshot)
}

/** `sessions/<id>.json`: this session's state, rewritten on change and as a heartbeat. */
async function writeStatus($: EngineInterface, now: number, ended: boolean): Promise<void> {
  const id = await $.session.id()
  const overrides = await read($, overridesAtom)
  const status = {
    version: 1,
    sessionId: id,
    root: await $.session.root(),
    cwd: await $.session.cwd(),
    engineVersion: (await $.session.version()).version,
    startedAt,
    ended,
    busy: (await read($, busyAtom)) > 0,
    bypass: overrides.bypass,
    appliedRevision: overrides.revision,
    edits: countEdits(overrides),
    loadError: await read($, loadErrorAtom),
    // Why the system prompt is missing, if it is, and the last prompts composed.
    promptNote: (await read($, originalAtom)).prompt === null ? (promptNote ?? 'not composed in this session yet') : null,
    composeSeen,
    // 'skipped': Claude Code passes over this mod's prompt hooks (see the README, "Plugin tier"),
    // so only tool edits go out. 'unknown' until a prompt has been composed.
    promptHooks,
    window: await read($, windowAtom),
    // Which plugin wrote this, so the UI can tell a session still on an older version.
    plugin: { version: VERSION, features: [...FEATURES] },
    toolCalls: (await read($, callsAtom)).filter(one => one.sid === id).length,
  }
  const text = JSON.stringify(status)
  if (!ended && text === lastStatusText && now - lastStatusAt < HEARTBEAT_MS) return
  lastStatusText = text
  lastStatusAt = now
  await $.fs.write(`${await dir($)}/${SESSIONS}/${id}.json`, `${JSON.stringify({ ...status, seenAt: now }, null, 2)}\n`)
}

/**
 * Asks Claude Code to compose this session's system prompt. The answer normally
 * comes through this mod's own prompt.compose hook, which records it. When that
 * hook is passed over (a user-tier plugin under managed settings), the answer is
 * still the engine's own, so it is recorded here: the prompt can be read, though
 * not edited.
 */
async function askPrompt($: EngineInterface): Promise<void> {
  isAsking = true
  askHookRan = false
  try {
    const answer = await $.prompt.compose()
    const sections = [...answer.sections]
    if (!askHookRan) {
      if (promptHooks !== 'skipped') {
        promptHooks = 'skipped'
        await showStatus($)
      }
      composeSeen = [`asked, hook skipped: ${sections.map(section => section.id).join(', ')}`, ...composeSeen].slice(0, 4)
    }
    if (sections.length === 0) {
      promptNote = 'Claude Code composed an empty system prompt'
    } else {
      // This prompt is the main one: remember how it opens, for this release's section ids.
      mainOpeners = new Set([...mainOpeners, sections[0]!.id])
      const recorded = (await read($, originalAtom)).prompt
      if (!askHookRan && JSON.stringify(recorded) !== JSON.stringify(sections)) {
        // Nothing of this mod's touched it: the engine's own text.
        await update($, originalAtom, all => ({ ...all, prompt: sections }))
        isOriginalDue = true
        promptNote = null
      } else if (recorded === null) {
        // The hook ran but didn't record (it can't tell the engine's text from your edits here).
        promptNote = 'the prompt came back with your edits applied, so the original could not be told apart; use /clear'
      } else {
        promptNote = null
      }
    }
  } catch (err) {
    promptNote = `Claude Code would not compose it: ${errorText(err)}`
  } finally {
    isAsking = false
  }
}

/** Adds a tool call to the ledger. Never throws: the ledger must not get in a tool's way. */
async function logCall($: EngineInterface, e: { tool: string; tool_use_id?: string }, status: ToolCall['status']): Promise<string | null> {
  if (!isActive) return null
  try {
    const now = await $.clock.now()
    const id = e.tool_use_id || `${e.tool}:${now}`
    const call: ToolCall = {
      id,
      sid: await $.session.id(),
      at: now,
      ms: status === 'running' ? null : 0,
      tool: e.tool,
      server: mcpServer(e.tool),
      status,
      input: callInput(e as unknown as Record<string, unknown>),
    }
    await update($, callsAtom, list => addCall(list, call))
    isCallsDue = true

    return id
  } catch {
    return null
  }
}

async function endCall($: EngineInterface, id: string | null, status: ToolCall['status']): Promise<void> {
  if (id === null) return
  try {
    const now = await $.clock.now()
    await update($, callsAtom, list => finishCall(list, id, status, now))
    isCallsDue = true
  } catch {
    // Best effort.
  }
}

async function flush($: EngineInterface): Promise<void> {
  if (isFlushing) return
  isFlushing = true
  try {
    const now = await $.clock.now()
    const id = await $.session.id()
    // After /clear the session id changes: mark the one this process reported before as ended.
    if (isActive && reportedId !== null && reportedId !== id) {
      try {
        const path = `${await dir($)}/${SESSIONS}/${reportedId}.json`
        const old = JSON.parse(String(await $.fs.read(path))) as Record<string, unknown>
        await $.fs.write(path, `${JSON.stringify({ ...old, ended: true }, null, 2)}\n`)
      } catch {
        // Best effort.
      }
    }
    if (now - lastActiveCheckAt >= ACTIVE_MS) await checkActive($)
    // Opt-in: no folder, no files.
    if (!isActive) return
    reportedId = id
    const isIdle = (await read($, busyAtom)) === 0
    if (isIdle) await loadOverrides($, false)
    // Ask for the prompt while none is recorded, and once to learn whether the prompt hooks run.
    if (isIdle && ((await read($, originalAtom)).prompt === null || promptHooks === 'unknown') && now - lastAskAt >= ASK_MS) {
      lastAskAt = now
      await askPrompt($)
    }
    if (isOriginalDue) {
      isOriginalDue = false
      await writeOriginal($)
    }
    if (isSentDue) {
      isSentDue = false
      const sent = await read($, sentAtom)
      if (sent.prompt || Object.keys(sent.tools).length > 0) {
        const doc = await contextDoc($, sent, false)
        const { at: _at, ...stable } = doc
        const key = JSON.stringify(stable)
        if (await isNew(`sent:${id}`, key)) {
          await $.fs.write(`${await dir($)}/${SESSIONS}/${id}.sent.json`, `${JSON.stringify(doc, null, 2)}\n`)
          await remember(`sent:${id}`, key)
        }
      }
    }
    if (isCallsDue) {
      isCallsDue = false
      const calls = (await read($, callsAtom)).filter(one => one.sid === id)
      await writeIfChanged($, `${await dir($)}/${SESSIONS}/${id}.calls.json`, `${JSON.stringify({ version: 1, calls }, null, 2)}\n`)
    }
    if (isMeasureDue && now - lastMeasuredAt >= MEASURE_MS) {
      isMeasureDue = false
      lastMeasuredAt = now
      await measure($)
    }
    await writeStatus($, now, false)
  } catch {
    // A tick that fails (the session ending under it) is retried by the next one.
  } finally {
    isFlushing = false
  }
}

async function overview($: EngineInterface): Promise<string> {
  if (!(await checkActive($))) return `${NOT_ACTIVE}\n${USAGE}`
  const overrides = await read($, overridesAtom)
  const error = await read($, loadErrorAtom)
  const original = await read($, originalAtom)
  const id = await $.session.id()
  const calls = (await read($, callsAtom)).filter(one => one.sid === id).length
  const lines = [
    `context-aug ${VERSION} · session ${id}`,
    `Folder: ${await dir($)}`,
    error ? `${OVERRIDES} refused: ${error} (the previous edits stay applied)` : `${OVERRIDES}: revision ${overrides.revision}, ${countEdits(overrides)} edit(s)`,
    overrides.bypass ? 'Bypass is ON: the engine\'s own context is sent.' : 'Bypass is off: your edits are sent.',
    `Captured: ${original.prompt?.length ?? 0} prompt sections, ${Object.keys(original.tools).length} tools, ` +
      `${original.skills ? parseSkills(original.skills).length : 0} skills, CLAUDE.md ${original.claudeMd === null ? 'not yet' : approxTokens(original.claudeMd.length)}`,
    ...(promptHooks === 'skipped'
      ? [
          'Prompt hooks: SKIPPED. Claude Code passes over this plugin\'s prompt hooks (it loaded in the user tier under managed settings),',
          '  so system prompt, CLAUDE.md and skill edits are not sent. Tool edits are. See the README, "Plugin tier".',
        ]
      : [`Prompt hooks: ${promptHooks === 'running' ? 'running' : 'not checked yet'}.`]),
    ...(original.prompt === null ? [`System prompt not recorded: ${promptNote ?? 'not composed in this session yet'}.`] : []),
    ...(composeSeen.length > 0 ? ['Prompts composed (newest first):', ...composeSeen.map(line => `  ${line}`)] : []),
    `Tool calls recorded in this session: ${calls}${calls > 0 ? ` (in ${SESSIONS}/${id}.calls.json)` : ''}.`,
    'Edit with the context-aug UI (see its README), or edit overrides.json by hand.',
    USAGE,
  ]

  return lines.join('\n')
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    isInteractive = e.isInteractive
    startedAt = await $.clock.now()
    await checkActive($)
    await loadOverrides($, false)
    await showStatus($)
    await $.command.register({
      name: 'context-aug',
      description: 'Show or bypass your context edits (made in the context-aug UI)',
      argumentHint: '[bypass on|off|reload]',
    })
    // `claude -p` runs still get the edits; only interactive sessions report to the UI.
    if (e.isInteractive) $.clock.every(TICK_MS, () => flush($))
    else if (isActive && (await read($, originalAtom)).prompt === null) await askPrompt($)

    return started
  })

  // /clear, /resume and /branch reset $.state without a session.start: load again first.
  on('classic.SessionStart', { source: ['clear', 'resume', 'fork'] }, async ($, e, next) => {
    await checkActive($)
    await loadOverrides($, true)
    isOriginalDue = true
    isSentDue = true
    isMeasureDue = true
    lastStatusText = ''
    lastAskAt = -Infinity

    return next(e)
  }).catch(($, e, next) => next(e))

  on('session.end', async ($, e, next) => {
    if (isInteractive && isActive) {
      try {
        await writeStatus($, await $.clock.now(), true)
      } catch {
        // Best effort: the UI marks a silent session as gone on its own.
      }
    }

    return next(e)
  })

  on('command.run', { command: 'context-aug' }, async ($, e) => {
    const words = e.args.trim().toLowerCase().split(/\s+/).filter(word => word !== '')
    if (words.length === 0 || words[0] === 'status') return { text: await overview($) }
    if (words[0] === 'reload') {
      if (!(await checkActive($))) return { text: NOT_ACTIVE }
      await loadOverrides($, true)
      if ((await read($, originalAtom)).prompt === null) await askPrompt($)
      const error = await read($, loadErrorAtom)

      return { text: error ? `Refused ${OVERRIDES}: ${error}` : `Loaded ${OVERRIDES} (${countEdits(await read($, overridesAtom))} edits).` }
    }
    if (words[0] === 'bypass' && (words[1] === 'on' || words[1] === 'off')) {
      try {
        return { text: await setBypass($, words[1] === 'on') }
      } catch (err) {
        return { text: `Could not write ${OVERRIDES}: ${errorText(err)}` }
      }
    }

    return { text: USAGE }
  })

  // ── Each hook asks the engine first and records its answer as the original,
  // so the original can always be restored, whatever is being replaced.

  on('prompt.compose', async ($, e, next) => {
    const result = await next(e)
    if (isAsking) askHookRan = true
    promptHooks = 'running'
    const ids = result.sections.map(section => section.id)
    composeSeen = [`${isAsking ? 'asked' : 'engine'}: ${ids.join(', ')}`, ...composeSeen].slice(0, 4)
    if (!isAsking && !isMainPrompt(result.sections, mainOpeners)) return result
    const sections = [...result.sections]
    if (sections[0]) mainOpeners = new Set([...mainOpeners, sections[0].id])
    if (JSON.stringify((await read($, originalAtom)).prompt) !== JSON.stringify(sections)) {
      await update($, originalAtom, all => ({ ...all, prompt: sections }))
      isOriginalDue = true
    }
    promptNote = null
    const items = await liveItems($)
    const sent = applyPrompt(sections, items)
    // A compose this mod asked for isn't sent to the model.
    if (!isAsking && JSON.stringify((await read($, sentAtom)).prompt) !== JSON.stringify(sent)) {
      await update($, sentAtom, all => ({ ...all, prompt: sent }))
      isSentDue = true
    }

    return { sections: sent }
  })

  on('tool.describe', async ($, e, next) => {
    const result = await next(e)
    const engine: ToolText = { description: result.description, deferred: (result.isDeferred ?? e.isDeferred) === true }
    const sent = applyTool(e.tool, engine, await liveItems($))
    await recordTool($, e.tool, engine, sent)
    if (sent === engine) return result

    return { ...result, description: sent.description, isDeferred: sent.deferred }
  })

  // A disabled tool's calls are denied. Fails open: a broken read must not block every tool.
  // Every call goes in the ledger the UI shows; logCall and endCall never throw.
  on('tool.call', async ($, e, next) => {
    const items = await liveItems($)
    if (items[toolId(e.tool)]?.disabled) {
      await logCall($, e, 'denied')

      return { deny: `${e.tool} is disabled in this session (context-aug). Use another tool.` }
    }
    const callId = await logCall($, e, 'running')
    let result: Awaited<ReturnType<typeof next>>
    try {
      result = await next(e)
    } catch (err) {
      await endCall($, callId, 'error')
      throw err
    }
    await endCall($, callId, result.deny !== undefined ? 'denied' : result.isError ? 'error' : 'ok')

    return result
  }).catch(($, e, next) => next(e))

  on('prompt.context', async ($, e, next) => {
    const result = await next(e)
    const block = result.blocks.find(one => one.name === 'claudeMd')
    const engineText = block?.text ?? null
    if ((await read($, originalAtom)).claudeMd !== engineText) {
      await update($, originalAtom, all => ({ ...all, claudeMd: engineText }))
      isOriginalDue = true
    }
    const replaced = applyClaudeMd(await liveItems($))
    const sentText = replaced === undefined ? engineText : replaced
    if ((await read($, sentAtom)).claudeMd !== sentText) {
      await update($, sentAtom, all => ({ ...all, claudeMd: sentText }))
      isSentDue = true
    }
    if (replaced === undefined) return result
    if (replaced === null) return { blocks: result.blocks.filter(one => one.name !== 'claudeMd') }
    const mine = { name: 'claudeMd', text: replaced }

    return { blocks: block ? result.blocks.map(one => (one.name === 'claudeMd' ? mine : one)) : [mine, ...result.blocks] }
  })

  on('prompt.attachment', { type: ['skill_listing', 'deferred_tools_delta'] }, async ($, e, next) => {
    const result = await next(e)
    if (result.text === null) return result
    const items = await liveItems($)
    if (e.type === 'deferred_tools_delta') {
      const text = stripToolLines(result.text, disabledTools(items))

      return text === result.text ? result : { text }
    }
    const sent = applySkills(result.text, items)
    // The main loop's listing only: a subagent's differs.
    if ((e as { agentId?: string }).agentId === undefined) {
      if ((await read($, originalAtom)).skills !== result.text) {
        await update($, originalAtom, all => ({ ...all, skills: result.text }))
        isOriginalDue = true
      }
      if ((await read($, sentAtom)).skills !== sent) {
        await update($, sentAtom, all => ({ ...all, skills: sent }))
        isSentDue = true
      }
    }

    return sent === result.text ? result : { text: sent }
  })

  // ── Busy and idle: overrides change only between turns.

  on('turn.start', async ($, e, next) => {
    await update($, busyAtom, n => n + 1)

    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    await update($, busyAtom, n => (e.agentId === undefined ? 0 : Math.max(0, n - 1)))
    isMeasureDue = true

    return result
  })

  on('session.measure', async ($, e, next) => {
    const result = await next(e)
    if (e.changed.includes('context')) isMeasureDue = true

    return result
  })
}
