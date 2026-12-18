# Files and edit operations

Everything lives in `<project>/context-aug/`. The plugin is off in a project until this folder exists: it writes nothing there and changes nothing Claude Code sends. Starting the UI against a project creates it; deleting it turns the plugin off again (it looks every 2 seconds). The mod writes `original/` and `sessions/`; the UI (or you) writes `overrides.json`. Both write through a temporary file and a rename.

## overrides.json

```json
{
  "version": 3,
  "revision": 7,
  "bypass": false,
  "items": {
    "prompt:intro":           { "text": "You are Claude Code…" },
    "prompt:env":             { "removed": true },
    "prompt:custom_house_rules": { "added": true, "text": "Always run the tests." },
    "tool:Bash":              { "text": "Runs a shell command…", "placement": "deferred" },
    "tool:WebFetch":          { "disabled": true },
    "skill:pdf":              { "text": "Work with PDF files." },
    "skill:xlsx":             { "removed": true },
    "claude_md":              { "text": "" }
  }
}
```

- Item ids: `prompt:<section id>`, `tool:<tool name>`, `skill:<skill name>`, `claude_md`. An item with no entry is sent as Claude Code wrote it.
- `text` replaces the item's text. A tool with blank text keeps its own description.
- `removed` leaves a prompt section, skill or the CLAUDE.md block out. Tools can't be removed; `disabled` replaces the description with a short notice, defers the tool and denies its calls.
- `placement`: `loaded` (schema in the window) or `deferred` (behind ToolSearch).
- `added` marks a prompt section of your own; it's sent after Claude Code's sections, in session scope.
- `bypass: true` sends Claude Code's original context and keeps the items for later.
- `revision` goes up by one on every UI write. The UI refuses to write over a revision it hasn't seen.
- The mod checks the file every half second and loads it only between turns. A file it can't parse is refused, and the previous edits stay applied.

## original/ (written by the mod, never edited)

- `context.json`: `{ version: 1, engineVersion, sessionId, at, prompt: [{id, text, scope}], tools: {name: {description, deferred, mcp?, captured?, summary?}}, skills: {listing, entries: [{name, description}]} | null, claudeMd, carried? }`. `carried` lists the parts (`prompt`, `skills`, `claudeMd`, `tools`) this session hasn't seen yet and that were kept from the file an earlier session wrote. A tool with `captured: false` is known from the tool list but hasn't been described to the model yet.
- Readable copies: `system_prompt.md`, `prompt/<id>.md`, `tools/<name>.md`, `skills.md`, `claude_md.md`.

## sessions/

- `<id>.json`: `{ sessionId, root, cwd, engineVersion, startedAt, ended, busy, bypass, appliedRevision, edits, loadError, promptNote, composeSeen, promptHooks, window, plugin, toolCalls, seenAt }`. `plugin` is `{ version, features }` (`features` lists `tool-calls` when the plugin records tool calls; an older plugin writes no `plugin`); `toolCalls` counts the calls in `<id>.calls.json`. `promptHooks` is `running`, `skipped` or `unknown`: `skipped` means Claude Code passes over the plugin's prompt hooks (a user-tier plugin under managed settings), so only tool edits are sent; the UI then blocks saving the other kinds. `promptNote` says why the system prompt isn't recorded yet, or is null. `composeSeen` lists the section ids of the last few prompts composed, newest first. `window` is `{ model, totalTokens, maxTokens, percentage, rows: [{name, tokens, kind}] }`. A session that hasn't written for 15 seconds is shown as gone.
- `<id>.sent.json`: the same shape as `context.json`, holding what that session last sent with edits applied.
- `<id>.calls.json`: `{ version: 1, calls: [{ id, sid, at, ms, tool, server, status, input }] }`, the session's last 200 tool calls, newest first. `server` is the MCP server for `mcp__<server>__<tool>`, else null; `status` is `running`, `ok`, `error` or `denied`; `ms` is null while running; `input` is a one-line summary of the input (at most 200 characters).

## Edit operations

`POST /api/edit` with header `x-context-aug: 1` and a JSON body `{ op, ..., baseRevision? }`. The same operations (`applyEdit` in `ui/lib/store.js`) are the seam for letting Claude edit its own context later: a mod command or tool can produce these objects and apply them the same way.

| op | fields | effect |
| --- | --- | --- |
| `set` | `id`, `text` | Replace an item's text. Saving the original text back removes the edit. |
| `reset` | `id` | Drop every edit to the item. |
| `remove` | `id` | Leave out a section, skill or CLAUDE.md; deletes a section you added. |
| `restore` | `id` | Undo `remove`. |
| `placement` | `id`, `value` | Tools: `default`, `loaded`, `deferred` or `disabled`. |
| `add` | `name`, `text?` | New prompt section `prompt:custom_<name>`. |
| `bypass` | `value` | Turn bypass on or off. |
| `resetAll` | | Drop every edit (bypass stays as it is). |
| `batch` | `ops` | Apply several `set` or `placement` operations as one revision (the System prompt document and the MCP server switches use it). Anything else is refused. |
