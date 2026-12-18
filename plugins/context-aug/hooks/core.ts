// Pure helpers for the context-aug mod. No imports, no `$`: the hooks
// module calls these, and the package's node tests import this file directly.

/** This plugin's version; scripts/release.mjs keeps it equal to plugin.json's. */
export const VERSION = '2.1.0'
/** What this version does that older ones didn't, so the UI can tell a stale plugin. */
export const FEATURES = ['tool-calls'] as const

// ── Shapes

export type Scope = 'shared' | 'session'

/** One system prompt section, as `prompt.compose` answers it. */
export type Section = { id: string; text: string; scope: Scope }

export type Placement = 'loaded' | 'deferred'

/** What `overrides.json` says about one item. Absent fields keep the engine's. */
export type Override = {
  /** Replacement text: a section's text, a tool's or skill's description, the CLAUDE.md block. */
  text?: string
  /** Leave the item out (prompt sections, skills, the CLAUDE.md block). */
  removed?: true
  /** Tools: keep the schema in the window, or move it behind ToolSearch. */
  placement?: Placement
  /** Tools: deferred, left out of the deferred listing, described as disabled, every call denied. */
  disabled?: true
  /** Prompt only: a section the engine doesn't send, appended at the end. */
  added?: true
}

/** `context-aug/overrides.json`: the one file you (or the UI) edit. */
export type Overrides = {
  version: 3
  /** +1 on every write by the UI; the mod reports which one it has applied. */
  revision: number
  /** True: every hook passes the engine's text through (originals are still captured). */
  bypass: boolean
  /** By item id: `prompt:<section>`, `tool:<Name>`, `skill:<name>`, `claude_md`. */
  items: Record<string, Override>
}

export type ToolText = { description: string; deferred: boolean }

export type SkillEntry = { name: string; description: string }

/**
 * A whole context as the model reads it, minus messages and tool schemas.
 * `original/context.json` holds the engine's; `sessions/<id>.sent.json` what
 * this mod actually sent.
 */
export type ContextDoc = {
  version: 1
  engineVersion: string
  sessionId: string
  at: number
  prompt: Section[] | null
  tools: Record<string, ToolText & { mcp?: boolean; captured?: false; summary?: string }>
  skills: { listing: string; entries: SkillEntry[] } | null
  claudeMd: string | null
  /** Parts this session hasn't seen yet, kept from the file an earlier session wrote. */
  carried?: Array<'prompt' | 'skills' | 'claudeMd' | 'tools'>
}

export const EMPTY_OVERRIDES: Overrides = { version: 3, revision: 0, bypass: false, items: {} }

/** What a disabled tool's description says, should the model ever load it. */
export const DISABLED_TEXT = 'Disabled in this session. Do not call this tool.'

// ── Item ids

const ID = /^(?:prompt:[A-Za-z0-9_.-]+|tool:[A-Za-z0-9_.:-]+|skill:[^\s]+|claude_md)$/

export function isItemId(id: string): boolean {
  return ID.test(id)
}

export const promptId = (section: string) => `prompt:${section}`
export const toolId = (name: string) => `tool:${name}`
export const skillId = (name: string) => `skill:${name}`
export const CLAUDE_MD = 'claude_md'

// ── overrides.json

/** The file's text as overrides, or throws why it can't be used. Unknown fields are dropped. */
export function parseOverrides(text: string): Overrides {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch (err) {
    throw new Error(`invalid JSON: ${err instanceof Error ? err.message : String(err)}`)
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('expected an object')
  const obj = raw as { revision?: unknown; bypass?: unknown; items?: unknown }
  const items: Record<string, Override> = {}
  const rawItems = obj.items ?? {}
  if (rawItems === null || typeof rawItems !== 'object' || Array.isArray(rawItems)) throw new Error('"items" must be an object')
  for (const [id, value] of Object.entries(rawItems as Record<string, unknown>)) {
    if (!isItemId(id)) throw new Error(`unknown item id "${id}"`)
    if (value === null || typeof value !== 'object') throw new Error(`"${id}" must be an object`)
    const v = value as Record<string, unknown>
    const one: Override = {}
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
  const revision = typeof obj.revision === 'number' && Number.isFinite(obj.revision) ? obj.revision : 0

  return { version: 3, revision, bypass: obj.bypass === true, items }
}

/** How many items the overrides change (for the status line). */
export function countEdits(overrides: Overrides): number {
  return Object.keys(overrides.items).length
}

// ── System prompt

// The sections that open Claude Code's main prompt (full, then short body).
export const MAIN_OPENERS: ReadonlySet<string> = new Set(['intro', 'lean_body'])

/**
 * Whether a composed list is Claude Code's main prompt (not `--bare`, not a
 * subagent's). Section ids change between releases, so the caller can add the
 * first id of a prompt it knows is the main one.
 */
export function isMainPrompt(sections: readonly Section[], openers: ReadonlySet<string> = MAIN_OPENERS): boolean {
  return sections.some(section => openers.has(section.id))
}

/** Every `shared` section ahead of every `session` one, or the engine skips the answer. */
export function orderScopes(sections: Section[]): Section[] {
  let isSession = false

  return sections.map(section => {
    if (section.scope === 'session') isSession = true

    return isSession && section.scope === 'shared' ? { ...section, scope: 'session' as const } : section
  })
}

/** The sections to send: each edited, removed or kept, then added sections at the end. */
export function applyPrompt(composed: readonly Section[], items: Record<string, Override>): Section[] {
  const out: Section[] = []
  const seen = new Set<string>()
  for (const section of composed) {
    seen.add(section.id)
    const o = items[promptId(section.id)]
    if (o?.removed) continue
    out.push(o?.text !== undefined ? { ...section, text: o.text } : section)
  }
  for (const [id, o] of Object.entries(items)) {
    if (!id.startsWith('prompt:') || !o.added || o.removed) continue
    const name = id.slice('prompt:'.length)
    if (seen.has(name) || !o.text?.trim()) continue
    out.push({ id: name, text: o.text, scope: 'session' })
  }

  return orderScopes(out)
}

// ── Tools

/** The description and placement to send for one tool, from the engine's answer. */
export function applyTool(name: string, engine: ToolText, items: Record<string, Override>): ToolText {
  const o = items[toolId(name)]
  if (!o) return engine
  if (o.disabled) return { description: DISABLED_TEXT, deferred: true }

  return {
    description: o.text !== undefined && o.text.trim() !== '' ? o.text : engine.description,
    deferred: o.placement ? o.placement === 'deferred' : engine.deferred,
  }
}

export function disabledTools(items: Record<string, Override>): Set<string> {
  const names = new Set<string>()
  for (const [id, o] of Object.entries(items)) if (id.startsWith('tool:') && o.disabled) names.add(id.slice('tool:'.length))

  return names
}

/** The deferred-tools reminder without the lines that name a disabled tool. */
export function stripToolLines(text: string, names: ReadonlySet<string>): string {
  if (names.size === 0) return text

  return text
    .split('\n')
    .filter(line => !names.has((line.split(':')[0] ?? '').trim()))
    .join('\n')
}

// ── Skills listing

type Span = SkillEntry & { start: number; end: number }

const ENTRY = /^- (.+?)(?:: (.*))?$/

/**
 * The listing's entries (`- <name>: <description>` lines, continuation lines
 * included) with their character spans. Text before the first entry and after
 * a blank line that follows the last one is kept as it is.
 */
function skillSpans(listing: string): Span[] {
  const spans: Span[] = []
  let offset = 0
  let current: Span | null = null
  let blank = false
  for (const line of listing.split('\n')) {
    const start = offset
    offset += line.length + 1
    const match = ENTRY.exec(line)
    if (match) {
      if (current) spans.push(current)
      current = { name: (match[1] ?? '').trim(), description: match[2] ?? '', start, end: start + line.length }
      blank = false
      continue
    }
    if (line.trim() === '') {
      blank = true
      continue
    }
    if (current && !blank) {
      current.description += `\n${line}`
      current.end = start + line.length
      continue
    }
    if (current) {
      spans.push(current)
      current = null
    }
  }
  if (current) spans.push(current)

  return spans
}

export function parseSkills(listing: string): SkillEntry[] {
  return skillSpans(listing).map(({ name, description }) => ({ name, description }))
}

/** The listing with each skill's description replaced or its entry removed; the same text when nothing applies. */
export function applySkills(listing: string, items: Record<string, Override>): string {
  const spans = skillSpans(listing)
  let out = ''
  let at = 0
  let changed = false
  for (const span of spans) {
    const o = items[skillId(span.name)]
    if (!o || (!o.removed && o.text === undefined)) continue
    changed = true
    out += listing.slice(at, span.start)
    if (o.removed) {
      // The entry and the line break after it.
      at = listing[span.end] === '\n' ? span.end + 1 : span.end
      continue
    }
    out += `- ${span.name}: ${(o.text ?? '').trim()}`
    at = span.end
  }

  return changed ? out + listing.slice(at) : listing
}

// ── CLAUDE.md block

/** The block to send: `undefined` keeps the engine's, `null` drops it. */
export function applyClaudeMd(items: Record<string, Override>): string | null | undefined {
  const o = items[CLAUDE_MD]
  if (!o) return undefined
  if (o.removed) return null

  return o.text
}

// ── Misc

export async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))

  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('')
}

/** A safe file name for an id or tool name. */
export function fileName(name: string): string {
  return name.replace(/[^A-Za-z0-9_.-]/g, '_')
}

/** `~620 tok`, `~2.4k tok`: four characters a token. */
export function approxTokens(chars: number): string {
  const tokens = Math.round(chars / 4)

  return tokens < 1000 ? `~${tokens} tok` : `~${(tokens / 1000).toFixed(1)}k tok`
}

// ── Tool call ledger

/** One tool call, as `sessions/<id>.calls.json` lists it. `ms` is null while it runs. */
export type ToolCall = {
  /** The tool_use id. */
  id: string
  /** The session it ran in. */
  sid: string
  at: number
  ms: number | null
  tool: string
  /** The MCP server for `mcp__<server>__<tool>`, else null. */
  server: string | null
  status: 'running' | 'ok' | 'error' | 'denied'
  /** A one-line summary of the input. */
  input: string
}

/** Calls kept per session, newest first. */
export const MAX_CALLS = 200
const INPUT_CHARS = 200
const SUMMARY_KEYS = ['command', 'file_path', 'path', 'pattern', 'url', 'query', 'description', 'prompt', 'skill', 'subject']
const META_KEYS = new Set(['tool', 'tool_use_id', 'requestMeta'])

export function mcpServer(name: string): string | null {
  const parts = name.split('__')

  return parts[0] === 'mcp' && parts.length >= 3 ? parts[1]! : null
}

/** The input in one line: the field that says most for common tools, else the fields as JSON. */
export function callInput(e: Record<string, unknown>): string {
  const key = SUMMARY_KEYS.find(k => typeof e[k] === 'string' && e[k] !== '')
  let text: string
  if (key) {
    text = String(e[key])
  } else {
    const rest: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(e)) if (!META_KEYS.has(k)) rest[k] = v
    try {
      text = Object.keys(rest).length === 0 ? '' : JSON.stringify(rest)
    } catch {
      text = ''
    }
  }
  text = text.replace(/\s+/g, ' ').trim()

  return text.length > INPUT_CHARS ? `${text.slice(0, INPUT_CHARS - 1)}…` : text
}

/** Adds a call at the front, keeping at most MAX_CALLS for its session and none from other sessions. */
export function addCall(list: readonly ToolCall[], call: ToolCall): ToolCall[] {
  return [call, ...list.filter(one => one.sid === call.sid && one.id !== call.id)].slice(0, MAX_CALLS)
}

/** Marks a running call finished. */
export function finishCall(list: readonly ToolCall[], id: string, status: ToolCall['status'], end: number): ToolCall[] {
  return list.map(one => (one.id === id && one.status === 'running' ? { ...one, status, ms: Math.max(0, end - one.at) } : one))
}
