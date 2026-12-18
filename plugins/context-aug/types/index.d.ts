// The $.state contract. A contract can't import, so the shapes it shares with
// hooks/core.ts are copied here; register.tsx fails tsc when they drift.

export type Scope = 'shared' | 'session'
export type Section = { id: string; text: string; scope: Scope }
export type Placement = 'loaded' | 'deferred'
export type Override = { text?: string; removed?: true; placement?: Placement; disabled?: true; added?: true }
export type Overrides = { version: 3; revision: number; bypass: boolean; items: Record<string, Override> }
export type ToolText = { description: string; deferred: boolean }

/** What passed through the hooks: the engine's answers (`original`) or this mod's (`sent`). */
export type Captured = {
  prompt: Section[] | null
  tools: Record<string, ToolText>
  skills: string | null
  claudeMd: string | null
}

export type WindowRow = { name: string; tokens: number; kind: string }

/** The last measurement of the context window. */
export type WindowSnapshot = {
  at: number
  model: string
  totalTokens: number
  maxTokens: number
  percentage: number
  rows: WindowRow[]
}

/** One tool call in the ledger (`sessions/<id>.calls.json`). */
export type ToolCall = {
  id: string
  sid: string
  at: number
  ms: number | null
  tool: string
  server: string | null
  status: 'running' | 'ok' | 'error' | 'denied'
  input: string
}

declare module 'claude-code' {
  interface PluginState {
    'context-aug': {
      /** overrides.json as last loaded; kept when a later read fails. */
      overrides: Overrides
      /** `<mtime>:<size>` of the overrides.json that was loaded; '' when there was none. */
      stamp: string
      /** Why the last overrides.json read was refused, or null. */
      loadError: string | null
      /** The engine's own text, before any change. */
      original: Captured
      /** What this mod answered. */
      sent: Captured
      /** Turns running; 0 is idle. Overrides are (re)loaded only while idle. */
      busy: number
      window: WindowSnapshot | null
      /** Tool calls of this session, newest first. */
      calls: ToolCall[]
    }
  }
}
