// Context Aug UI. Vanilla JS, no build step.
// The server serves state from <project>/context-aug/; edits go to POST /api/edit.

const $ = sel => document.querySelector(sel)
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
const tok = chars => {
  const t = Math.round((chars ?? 0) / 4)

  return t < 1000 ? `${t}` : `${(t / 1000).toFixed(1)}k`
}
const num = n => (n ?? 0).toLocaleString('en-US')
const kTok = n => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : `${n}`)

const ui = {
  data: null,
  // The newest live session, unless a session was picked on this page.
  sessionId: null,
  selected: location.hash.slice(1) ? decodeURIComponent(location.hash.slice(1)) : 'overview',
  view: 'edit',
  draft: null, // { id, text }
  filter: '',
  editedOnly: false,
  closed: new Set(JSON.parse(localStorage.getItem('ca.closed') || '[]')),
}

/** The System prompt as one editable document: a pseudo item next to the sections. */
const DOC_ID = 'prompt-doc'

// ── Server

async function load() {
  const q = ui.sessionId ? `?session=${encodeURIComponent(ui.sessionId)}` : ''
  const res = await fetch(`/api/state${q}`)
  ui.data = await res.json()
  render()
}

async function editOp(op) {
  const res = await fetch('/api/edit', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-context-aug': '1' },
    body: JSON.stringify({ ...op, baseRevision: ui.data?.overrides?.revision ?? null }),
  })
  const body = await res.json().catch(() => ({}))
  if (!res.ok) {
    toast(body.error || `Failed (${res.status})`, true)
    if (res.status === 409) await load()

    return null
  }
  ui.data.overrides = body.overrides
  await load()

  return body
}

let toastTimer
function toast(text, isError = false) {
  const el = $('#toast')
  el.textContent = text
  el.className = `toast show${isError ? ' err' : ''}`
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => (el.className = 'toast'), isError ? 5000 : 2200)
}

// ── Model: every editable item, with its original, saved edit and sent text

function expected(item, items, bypass) {
  if (bypass) return item.original
  const o = items[item.id]
  if (!o) return item.original
  if (item.kind === 'tool') {
    if (o.disabled) return ui.data.disabledText
    return o.text && o.text.trim() ? o.text : item.original
  }
  if (o.removed) return null

  return o.text ?? item.original
}

function buildItems() {
  const d = ui.data
  const o = d.original
  const items = d.overrides?.items ?? {}
  const sent = d.session?.isLive ? d.sent : null
  const list = []
  const push = item => {
    item.override = items[item.id] ?? null
    item.effective = expected(item, items, false)
    if (sent && item.sent !== undefined) {
      const want = expected(item, items, d.overrides?.bypass)
      item.pending = want !== item.sent && !(want === null && item.sent === undefined)
    }
    list.push(item)
  }

  for (const s of o?.prompt ?? []) {
    const sentSec = sent?.prompt ? sent.prompt.find(x => x.id === s.id) : undefined
    push({ id: `prompt:${s.id}`, kind: 'prompt', group: 'prompt', label: s.id, scope: s.scope, original: s.text, sent: sent?.prompt ? (sentSec ? sentSec.text : null) : undefined })
  }
  for (const [id, v] of Object.entries(items)) {
    if (!id.startsWith('prompt:') || !v.added) continue
    const name = id.slice(7)
    const sentSec = sent?.prompt?.find(x => x.id === name)
    push({ id, kind: 'prompt', group: 'prompt', label: name, scope: 'session', original: undefined, added: true, sent: sent?.prompt ? (sentSec ? sentSec.text : null) : undefined })
  }
  for (const [name, t] of Object.entries(o?.tools ?? {})) {
    const isMcp = t.mcp || name.startsWith('mcp__')
    const parts = name.split('__')
    push({
      id: `tool:${name}`,
      kind: 'tool',
      group: isMcp ? 'mcp' : 'tool',
      sub: isMcp ? parts[1] : null,
      label: isMcp && parts.length >= 3 ? parts.slice(2).join('__') : name,
      name,
      original: t.captured === false ? undefined : t.description,
      summary: t.summary,
      deferred: t.deferred,
      sent: sent?.tools?.[name]?.description,
      sentDeferred: sent?.tools?.[name]?.deferred,
    })
  }
  for (const e of o?.skills?.entries ?? []) {
    const sentEntry = sent?.skills ? sent.skills.entries.find(x => x.name === e.name) : undefined
    push({ id: `skill:${e.name}`, kind: 'skill', group: 'skill', label: e.name, original: e.description, sent: sent?.skills ? (sentEntry ? sentEntry.description : null) : undefined })
  }
  if (o && (o.claudeMd !== null || items.claude_md)) {
    push({ id: 'claude_md', kind: 'claude_md', group: 'memory', label: 'CLAUDE.md', original: o.claudeMd ?? undefined, sent: sent ? sent.claudeMd : undefined })
  }
  for (const item of list) item.marks = marks(item)

  return list
}

function marks(item) {
  const o = item.override
  if (!o) return []
  const m = []
  if (o.added) m.push(['added', 'added'])
  if (o.removed) m.push(['removed', 'removed'])
  if (o.disabled) m.push(['disabled', 'disabled'])
  if (o.placement) m.push(['placed', o.placement])
  if (o.text !== undefined && !o.added && !o.removed && !o.disabled) m.push(['edited', 'edited'])

  return m
}

const GROUPS = [
  ['prompt', 'System prompt'],
  ['tool', 'Tools'],
  ['mcp', 'MCP tools'],
  ['skill', 'Skills'],
  ['memory', 'Memory'],
]
const SHORT_KIND = { prompt: 'section', tool: 'tool', mcp: 'mcp', skill: 'skill', memory: 'memory' }
const KIND_LABEL = { prompt: 'System prompt section', tool: 'Tool description', skill: 'Skill', claude_md: 'CLAUDE.md block' }

// ── Render

function render() {
  if (!ui.data) return
  ui.items = buildItems()
  ui.byId = new Map(ui.items.map(item => [item.id, item]))
  if (ui.items.some(item => item.kind === 'prompt')) ui.byId.set(DOC_ID, docItem())
  if (ui.selected !== 'overview' && !ui.byId.has(ui.selected)) ui.selected = 'overview'
  renderTop()
  renderNav()
  renderMain()
}

function renderTop() {
  const d = ui.data
  const s = d.session
  const w = s?.window
  const options = d.sessions.map(x => `<option value="${esc(x.sessionId)}" ${x.sessionId === s?.sessionId ? 'selected' : ''}>${x.isLive ? '● ' : '○ '}${esc(x.sessionId.slice(0, 8))} · ${esc(x.cwd || '')} · ${x.plugin?.version ? `v${esc(x.plugin.version)}` : 'older plugin'}${x.isLive ? '' : ' (ended)'}</option>`).join('')
  const bypass = d.overrides?.bypass
  $('#top').innerHTML = `
    <div class="brand"><i></i>CONTEXT AUG</div>
    <div class="path" title="${esc(d.root)}">${esc(d.root)}</div>
    ${w ? `<div class="meter" title="${esc(w.model)}">${kTok(w.totalTokens)} / ${kTok(w.maxTokens)} · ${w.percentage}%<div class="bar"><span class="fill" data-w="${w.percentage}" data-c="var(--blue)"></span></div></div>` : ''}
    <span class="dot ${s?.isLive ? 'live' : ''}" title="${s?.isLive ? 'Session live' : 'No live session'}"></span>
    <select class="input" data-act="session" title="Claude Code session">${options || '<option>No sessions yet</option>'}</select>
    <label class="switch ${bypass ? 'on' : ''}" data-act="bypass" title="Send Claude Code's original context, keeping your edits for later"><b></b>Bypass</label>`
  paint($('#top'))
}

function navRow(item) {
  const sel = ui.selected === item.id ? ' sel' : ''
  const removed = item.override?.removed || item.override?.disabled ? ' removed' : ''
  const m = item.marks.map(([cls]) => `<span class="mark ${cls}"></span>`).join('')
  const pend = item.pending ? '<span class="chip pending">pending</span>' : ''
  const size = item.effective ?? item.original ?? ''

  return `<div class="row${sel}${removed}" data-sel="${esc(item.id)}" title="${esc(item.id)}">${m}<span class="name">${esc(item.label)}</span>${pend}<span class="tok">${item.original === undefined && !item.override?.text ? '–' : tok(size.length)}</span></div>`
}

/** An MCP server's heading, with a small switch that takes all its tools out of the window or puts them back. */
function serverHead(sub) {
  const tools = ui.items.filter(item => item.group === 'mcp' && item.sub === sub)
  const off = tools.filter(item => item.override?.disabled).length
  const state = off === 0 ? 'on' : off === tools.length ? 'off' : 'part'
  const title = state === 'on'
    ? `In the context window. Click to disable all ${tools.length} ${sub} tools.`
    : state === 'off'
      ? `Disabled: ${sub}'s tools are out of the context window and their calls are denied. Click to put them back.`
      : `${off} of ${tools.length} disabled. Click to disable all of them.`

  return `<div class="sub-head${state === 'off' ? ' off' : ''}"><span class="sub-name">${esc(sub)}</span><button class="mini-switch ${state}" data-act="mcp-server" data-server="${esc(sub)}" title="${esc(title)}" aria-label="${esc(title)}"></button></div>`
}

function renderNav() {
  const f = ui.filter.toLowerCase()
  const visible = ui.items.filter(item => (!f || item.id.toLowerCase().includes(f)) && (!ui.editedOnly || item.override))
  let html = `<div class="row top-row${ui.selected === 'overview' ? ' sel' : ''}" data-sel="overview"><span class="name">Overview</span></div>`
  for (const [key, label] of GROUPS) {
    const items = visible.filter(item => item.group === key)
    const all = ui.items.filter(item => item.group === key)
    if (all.length === 0 && key !== 'prompt') continue
    const total = items.reduce((n, item) => n + (item.effective ?? '').length, 0)
    const closed = ui.closed.has(key) && !f
    html += `<div class="group-head${closed ? ' closed' : ''}" data-group="${key}"><span class="caret">▾</span>${label}${key === 'prompt' && ui.data.original ? ' <button class="btn ghost small" data-act="add" title="Add a section of your own">+ add</button>' : ''}<span class="count">${items.length} · ${tok(total)}</span></div>`
    if (closed) continue
    if (key === 'prompt' && ui.byId.has(DOC_ID) && !f && !ui.editedOnly) {
      html += `<div class="row doc-row${ui.selected === DOC_ID ? ' sel' : ''}" data-sel="${DOC_ID}" title="Every section as one document"><span class="name">All sections</span><span class="tok">doc</span></div>`
    }
    if (key === 'mcp') {
      const subs = [...new Set(items.map(item => item.sub))]
      for (const sub of subs) {
        html += serverHead(sub)
        html += items.filter(item => item.sub === sub).map(navRow).join('')
      }
    } else {
      html += items.map(navRow).join('')
    }
  }
  const tree = $('#nav .tree')
  const scroll = tree?.scrollTop ?? 0
  if (!tree) {
    $('#nav').innerHTML = `<div class="nav-tools"><input class="input" id="filter" placeholder="Filter  ( / )" value="${esc(ui.filter)}"><button class="btn ${ui.editedOnly ? 'primary' : ''}" data-act="edited" title="Show edited items only">Edited</button></div><div class="tree"></div>`
  }
  $('#nav [data-act="edited"]').className = `btn ${ui.editedOnly ? 'primary' : ''}`
  $('#nav .tree').innerHTML = html
  $('#nav .tree').scrollTop = scroll
}

function banners() {
  const d = ui.data
  let html = ''
  if (d.overridesError) html += `<div class="banner err">overrides.json can't be read: ${esc(d.overridesError)}. Edits are off until it's fixed or deleted; Claude keeps the last edits it loaded.</div>`
  if (d.overrides?.bypass) html += '<div class="banner warn">Bypass is on: Claude receives its original context. Your edits are kept and come back when you turn bypass off.</div>'
  if (d.session?.promptHooks === 'skipped') html += '<div class="banner err">Prompt edits blocked: Claude Code is skipping this plugin\'s prompt hooks, so system prompt, skill and CLAUDE.md edits aren\'t sent. Tool edits are. The plugin has to be enabled by your managed settings (see the README, "Plugin tier").</div>'
  if (d.session && !d.session.isLive && d.sessions.some(x => x.isLive)) html += '<div class="banner warn">This session has ended. <button class="btn small" data-act="live-session">Show the live session</button></div>'
  if (d.session?.loadError) html += `<div class="banner err">The session refused overrides.json: ${esc(d.session.loadError)}</div>`

  return html
}

function renderMain() {
  const main = $('#main')
  if (ui.selected === 'overview') {
    ui.draft = null
    main.innerHTML = banners() + overviewHtml()
    paint(main)

    return
  }
  const item = ui.byId.get(ui.selected)
  // Keep what's being typed: rebuild the body only when there's nothing unsaved.
  const isDirty = draftDirty(item)
  if (!isDirty) ui.draft = { id: item.id, text: baseText(item), base: baseText(item) }
  const textarea = main.querySelector('textarea.editor')
  const keep = isDirty && ui.view === 'edit' && textarea
  if (keep) {
    const selStart = textarea.selectionStart
    const selEnd = textarea.selectionEnd
    const scroll = textarea.scrollTop
    main.querySelector('.chrome').innerHTML = banners() + itemHead(item) + itemToolbar(item)
    textarea.selectionStart = selStart
    textarea.selectionEnd = selEnd
    textarea.scrollTop = scroll
    syncHl(textarea)

    return
  }
  main.innerHTML = `<div class="chrome">${banners()}${itemHead(item)}${itemToolbar(item)}</div><div class="body">${itemBody(item)}</div>${itemNote(item)}`
}

function draftText(item) {
  return ui.draft?.id === item.id ? ui.draft.text : baseText(item)
}

/** What the editor starts from: your saved text, else the engine's. */
function baseText(item) {
  if (item.kind === 'doc') return docText('edit')

  return item.override?.text ?? item.original ?? ''
}

/** Unsaved typing. The document compares with the text it opened with, since its header numbers move. */
function draftDirty(item) {
  if (!item || ui.draft?.id !== item.id) return false

  return ui.draft.text !== (item.kind === 'doc' ? ui.draft.base : baseText(item))
}

function itemHead(item) {
  if (item.kind === 'doc') {
    const prompts = ui.items.filter(i => i.kind === 'prompt')
    const orig = prompts.reduce((n, i) => n + (i.original ?? '').length, 0)
    const now = prompts.reduce((n, i) => n + (i.effective ?? '').length, 0)
    const pend = prompts.some(i => i.pending) ? '<span class="chip pending" title="What this session last sent differs from your saved edits">applies after /clear</span>' : ''
    const edited = prompts.filter(i => i.override).length

    return `<div class="head"><div class="kicker">System prompt · all sections as one document</div>
    <div class="title"><h1>System prompt</h1>${edited ? `<span class="chip edited">${edited} edited</span>` : ''}${pend}<span class="stats">~${tok(orig)} → ~${tok(now)} tok</span></div></div>`
  }
  const chips = item.marks.map(([cls, label]) => `<span class="chip ${cls}">${esc(label)}</span>`).join(' ')
  const pend = item.pending ? `<span class="chip pending" title="What this session last sent differs from your saved edits">${item.kind === 'prompt' ? 'applies after /clear' : 'pending'}</span>` : ''
  const orig = item.original === undefined ? '–' : tok(item.original.length)
  const now = item.effective === null ? '0' : tok((item.effective ?? '').length)
  const where = item.kind === 'tool' ? ` · ${item.deferred ? 'deferred' : 'loaded'} by default` : item.scope ? ` · ${item.scope} scope` : ''

  return `<div class="head"><div class="kicker">${KIND_LABEL[item.kind]}${where}</div>
    <div class="title"><h1 title="${esc(item.id)}">${esc(item.kind === 'tool' ? item.name : item.label)}</h1>${chips}${pend}<span class="stats">~${orig} → ~${now} tok</span></div></div>`
}

function itemToolbar(item) {
  const dirty = draftDirty(item)
  const views = [['edit', 'Edit'], ['original', 'Original'], ['sent', 'Sent'], ['diff', 'Diff']]
  const seg = `<div class="seg">${views.map(([v, l]) => `<button data-view="${v}" class="${ui.view === v ? 'on' : ''}">${l}</button>`).join('')}</div>`
  if (item.kind === 'doc') {
    const blocked = ui.data.session?.promptHooks === 'skipped'

    return `<div class="toolbar">${seg}<span class="spacer"></span>
    <button class="btn ghost" data-act="discard" ${dirty ? '' : 'disabled'}>Discard</button>
    <button class="btn primary" data-act="save" ${dirty && !ui.data.overridesError && !blocked ? '' : 'disabled'} title="${blocked ? 'Blocked: this session skips the plugin\'s prompt hooks, so these edits would not be sent' : 'Ctrl+S'}">Save</button></div>`
  }
  let place = ''
  if (item.kind === 'tool') {
    const o = item.override
    const cur = o?.disabled ? 'disabled' : o?.placement ?? 'default'
    place = `<div class="seg" title="Where the tool's schema sits: in the window, behind ToolSearch, or nowhere">${['default', 'loaded', 'deferred', 'disabled'].map(v => `<button data-place="${v}" class="${cur === v ? 'on' : ''}">${v[0].toUpperCase() + v.slice(1)}</button>`).join('')}</div>`
  }
  const o = item.override
  // Only tool edits go out while the session skips the prompt hooks.
  const blocked = item.kind !== 'tool' && ui.data.session?.promptHooks === 'skipped'
  const canRemove = item.kind !== 'tool' && !blocked
  const removeBtn = !canRemove ? '' : o?.removed
    ? '<button class="btn" data-act="restore">Restore</button>'
    : `<button class="btn danger" data-act="remove">${item.added ? 'Delete section' : 'Remove'}</button>`
  const reset = o && !item.added ? '<button class="btn" data-act="reset" title="Drop every edit to this item">Reset to original</button>' : ''

  return `<div class="toolbar">${seg}${place}<span class="spacer"></span>${removeBtn}${reset}
    <button class="btn ghost" data-act="discard" ${dirty ? '' : 'disabled'}>Discard</button>
    <button class="btn primary" data-act="save" ${dirty && !o?.removed && !ui.data.overridesError && !blocked ? '' : 'disabled'} title="${blocked ? 'Blocked: this session skips the plugin\'s prompt hooks, so this edit would not be sent' : 'Ctrl+S'}">Save</button></div>`
}

function itemBody(item) {
  if (item.kind === 'doc') return docBody(item)
  if (ui.view === 'original') {
    return item.original === undefined
      ? `<div class="empty">${item.added ? 'A section of your own: Claude Code has no original for it.' : 'Not captured yet: this tool hasn\'t been described to the model in a session.'}${item.summary ? `<br><br>Summary from the tool list:<br>${esc(item.summary)}` : ''}</div>`
      : `<pre class="text">${esc(item.original)}</pre>`
  }
  if (ui.view === 'sent') {
    if (!ui.data.session?.isLive) return '<div class="empty">No live session: start Claude Code in this project to see what it sends.</div>'
    if (item.sent === undefined) return '<div class="empty">This session hasn\'t sent this item yet.</div>'
    if (item.sent === null) return '<div class="empty">Left out: this session doesn\'t send this item.</div>'

    return `<pre class="text">${esc(item.sent)}</pre>`
  }
  if (ui.view === 'diff') {
    if (item.original === undefined) return '<div class="empty">Nothing to compare against.</div>'

    return `<div class="diff">${diffHtml(item.original, draftText(item))}</div>`
  }
  if (item.override?.removed) return '<div class="empty">Removed: Claude doesn\'t receive this item. Restore it to edit.</div>'
  if (item.override?.disabled) {
    return `<div class="empty">Disabled: Claude reads "${esc(ui.data.disabledText)}" and every call is denied. Choose another placement to edit its description.</div>`
  }
  const placeholder = item.original === undefined && item.summary ? `Not captured yet. Summary: ${item.summary}` : ''

  return `<textarea class="editor" spellcheck="false" placeholder="${esc(placeholder)}">${esc(draftText(item))}</textarea>`
}

function itemNote(item) {
  if (item.kind === 'doc') return '<div class="note">Edit the text between the markers and leave each marker line as it is; the header isn\'t saved. Add, remove or restore a section from the list. Changes apply from the next /clear or new session.</div>'
  if (item.kind === 'prompt') return '<div class="note">Claude Code keeps a conversation\'s system prompt, so section changes reliably apply from the next /clear or new session.</div>'
  if (item.kind === 'skill') return '<div class="note">Removing a skill hides it from the listing; Claude can still load it if asked by name.</div>'

  return '<div class="note">Saved edits apply from Claude\'s next request once it is idle.</div>'
}

// ── System prompt document

function docItem() {
  return { id: DOC_ID, kind: 'doc', group: 'prompt', label: 'All sections', marks: [], override: null }
}

const MARK = /^<!-- section ([A-Za-z0-9_.-]+)(?: · .*)? -->[ \t]*$/
const SEP = '\n\n---\n\n'

/** Sections for one view: { name, scope, text, added }. Null when there's nothing to show. */
function docSections(which) {
  const d = ui.data
  if (which === 'sent') return d.session?.isLive && d.sent?.prompt ? d.sent.prompt.map(s => ({ name: s.id, scope: s.scope, text: s.text })) : null
  const prompts = ui.items.filter(i => i.kind === 'prompt')
  if (which === 'original') return prompts.filter(i => i.original !== undefined).map(i => ({ name: i.label, scope: i.scope, text: i.original }))

  return prompts.filter(i => !i.override?.removed).map(i => ({ name: i.label, scope: i.scope, text: baseText(i), added: i.added }))
}

function docText(which) {
  const secs = docSections(which)
  if (!secs) return null
  const w = ui.data.session?.window
  const head = ['# System prompt', '']
  if (w) {
    head.push(`- model: ${w.model}`, `- window: ${w.totalTokens} / ${w.maxTokens} tokens (${w.percentage}%)`)
    const row = w.rows?.find(r => /system prompt/i.test(r.name))
    if (row) head.push(`- System prompt: ${row.tokens} tokens (${row.kind})`)
  }
  head.push(`- ${secs.length} sections, ~${tok(secs.reduce((n, s) => n + s.text.length, 0))} tokens`)
  if (which === 'edit') {
    const removed = ui.items.filter(i => i.kind === 'prompt' && i.override?.removed).map(i => i.label)
    if (removed.length) head.push(`- removed: ${removed.join(', ')}`)
  }
  const body = secs.map(s => `<!-- section ${s.name} · scope ${s.scope ?? 'session'} · ${s.text.length} chars${s.added ? ' · added' : ''} -->\n\n${s.text}`)

  return `${head.join('\n')}\n\n${body.join(SEP)}\n`.replace(/\r\n?/g, '\n')
}

/**
 * Splits a document back into [{ name, text }] in order. The header and the
 * counts in each marker are ignored. With `names`, refuses a document whose
 * markers were broken, removed, added or moved.
 */
function parseDoc(text, names) {
  const lines = text.split('\n')
  const marks = []
  lines.forEach((line, i) => {
    const m = MARK.exec(line)
    if (m) marks.push({ name: m[1], at: i })
    else if (line.includes('<!-- section')) throw new Error(`Line ${i + 1} has a broken section marker. Put it back as it was, or Discard.`)
  })
  if (marks.length === 0) throw new Error('No section markers left. Discard to start over.')
  const out = marks.map((m, k) => {
    const last = k === marks.length - 1
    let body = lines.slice(m.at + 1, last ? undefined : marks[k + 1].at).join('\n')
    if (body.startsWith('\n')) body = body.slice(1)
    if (!last && body.endsWith('\n\n---\n')) body = body.slice(0, -6)
    else if (/\n?\n-{3,}[ \t]*\n?$/.test(body)) body = body.replace(/\n?\n-{3,}[ \t]*\n?$/, '')
    else if (body.endsWith('\n')) body = body.slice(0, -1)

    return { name: m.name, text: body }
  })
  if (names) {
    const got = out.map(s => s.name)
    const dup = got.find((n, i) => got.indexOf(n) !== i)
    if (dup) throw new Error(`The marker for "${dup}" appears twice. Each section keeps one marker.`)
    const unknown = got.find(n => !names.includes(n))
    if (unknown) throw new Error(`"${unknown}" isn't one of the sections: a marker was changed. Put it back as it was; new sections are added with + add in the list.`)
    const missing = names.filter(n => !got.includes(n))
    if (missing.length) throw new Error(`Section marker missing for ${missing.join(', ')}. Put it back, or Discard to start over.`)
    if (got.join('\n') !== names.join('\n')) throw new Error('The sections are out of order. Their order can\'t be changed here.')
  }

  return out
}

/** The document with its markers, separators and header picked out (the editor draws its text over this). */
function docHl(text) {
  let head = true

  return text.split('\n').map(line => {
    if (MARK.test(line)) {
      head = false

      return `<span class="m">${esc(line)}</span>`
    }
    if (line.includes('<!-- section')) return `<span class="bad">${esc(line)}</span>`
    if (head) return `<span class="h">${esc(line)}</span>`
    if (/^-{3,}[ \t]*$/.test(line)) return `<span class="sep">${esc(line)}</span>`

    return esc(line)
  }).join('\n')
}

function docBody(item) {
  if (ui.view === 'original') return `<pre class="text doc-ro">${docHl(docText('original'))}</pre>`
  if (ui.view === 'sent') {
    const text = docText('sent')

    return text === null ? '<div class="empty">No live session: start Claude Code in this project to see what it sends.</div>' : `<pre class="text doc-ro">${docHl(text)}</pre>`
  }
  if (ui.view === 'diff') return `<div class="diff">${diffHtml(docText('original'), draftText(item))}</div>`
  const text = draftText(item)

  return `<div class="doc"><pre class="doc-hl" aria-hidden="true">${docHl(text)}\n </pre><textarea class="editor doc-ta" spellcheck="false">${esc(text)}</textarea></div>`
}

function syncHl(textarea) {
  const hl = textarea?.parentElement?.querySelector('.doc-hl')
  if (hl) hl.scrollTop = textarea.scrollTop
}

async function saveDoc() {
  let before
  let after
  try {
    before = parseDoc(ui.draft.base)
    after = parseDoc(ui.draft.text, before.map(s => s.name))
  } catch (err) {
    return toast(err.message, true)
  }
  const ops = after.filter((s, i) => s.text !== before[i].text).map(s => ({ op: 'set', id: `prompt:${s.name}`, text: s.text }))
  if (ops.length === 0) {
    ui.draft = null
    renderMain()

    return toast('No section changed.')
  }
  if (await editOp({ op: 'batch', ops })) {
    ui.draft = null
    renderMain()
    toast(`Saved ${ops.length} section${ops.length === 1 ? '' : 's'}. Applies from the next /clear or new session.`)
  }
}

// ── Overview

const COLORS = ['#4c90f0', '#32a467', '#ec9a3c', '#9d3f9d', '#e76a6e', '#00a396', '#d1980b', '#7961db', '#c87619']

function overviewHtml() {
  const d = ui.data
  if (!d.original) {
    return `<div class="scroll"><div class="card wide"><div class="card-head">Getting started</div><div class="card-body">
      Nothing captured yet in <code>${esc(d.root)}/context-aug/</code>.<br><br>
      Install the mod in this project (see the README), start <code>claude</code> here and send one prompt. Its system prompt, tools, skills and CLAUDE.md block appear here within a second.</div></div></div>`
  }
  const w = d.session?.window
  let windowCard = '<div class="card a-win"><div class="card-head">Context window</div><div class="card-body empty">No measurement from a live session yet.</div></div>'
  if (w) {
    const rows = w.rows.filter(r => r.tokens > 0)
    const used = rows.filter(r => r.kind === 'used' || r.kind === 'buffer')
    const bar = used.map((r, i) => `<span data-w="${(100 * r.tokens) / w.maxTokens}" data-c="${r.kind === 'buffer' ? '#383e47' : COLORS[i % COLORS.length]}"></span>`).join('')
    const table = rows.map((r, i) => {
      const color = r.kind === 'used' ? COLORS[used.indexOf(r) % COLORS.length] : r.kind === 'buffer' ? '#383e47' : 'transparent'

      return `<tr><td><span class="swatch" data-c="${color}"></span>${esc(r.name)}</td><td class="num">${num(r.tokens)}</td><td class="num">${((100 * r.tokens) / w.maxTokens).toFixed(1)}%</td></tr>`
    }).join('')
    windowCard = `<div class="card a-win"><div class="card-head">Context window<span class="spacer"></span>${esc(w.model)}</div><div class="card-body">
      <div class="big">${num(w.totalTokens)} <small>/ ${num(w.maxTokens)} tokens · ${w.percentage}%</small></div>
      <div class="bar">${bar}</div><table class="grid">${table}</table></div></div>`
  }

  const edited = ui.items.filter(item => item.override)
  const edits = edited.length === 0
    ? '<div class="edits-empty">No edits: Claude receives Claude Code\'s original context.</div>'
    : edited.map(item => `<div class="edit-row click" data-sel="${esc(item.id)}" title="${esc(KIND_LABEL[item.kind])}: ${esc(item.kind === 'tool' ? item.name : item.label)}"><span class="ek">${SHORT_KIND[item.group]}</span><code>${esc(item.label)}</code><span class="ec">${item.marks.map(([c, l]) => `<span class="chip ${c}">${l}</span>`).join('')}${item.pending ? '<span class="chip pending">pending</span>' : ''}</span></div>`).join('')

  const o = d.original
  const count = g => ui.items.filter(item => item.group === g).length
  const sum = (g, f) => ui.items.filter(item => item.group === g).reduce((n, item) => n + ((f(item) ?? '').length), 0)
  const capturedRows = [['prompt', 'System prompt'], ['tool', 'Tools'], ['mcp', 'MCP tools'], ['skill', 'Skills'], ['memory', 'CLAUDE.md']]
    .filter(([g]) => count(g) > 0)
    .map(([g, l]) => `<tr><td>${l}</td><td class="num">${count(g)}</td><td class="num">~${tok(sum(g, i => i.original))}</td><td class="num">~${tok(sum(g, i => i.effective))}</td></tr>`).join('')

  const calls = Array.isArray(d.calls) ? d.calls : []

  return `<div class="scroll overview">
    ${windowCard}
    <div class="card a-cap"><div class="card-head" title="Last captured ${esc(new Date(o.at).toLocaleString())}. Tool schemas, MCP instructions and messages aren't visible to a mod.">Captured context<span class="spacer"></span>Claude Code ${esc(o.engineVersion)}<button class="btn small" data-act="download" title="Claude Code's original context as one Markdown file">Download original</button></div><div class="card-body">
      <table class="grid"><tr><td></td><td class="num">items</td><td class="num">original tok</td><td class="num">with edits</td></tr>${capturedRows}</table></div></div>
    <div class="card a-edits edits-pane"><div class="edits-inner"><div class="card-head">Your edits · ${edited.length}<span class="spacer"></span>
      <button class="btn small danger" data-act="reset-all" ${edited.length ? '' : 'disabled'}>Reset all to original</button></div><div class="edits-list">${edits}</div></div></div>
    ${ledgerCard('Tool calls', calls.filter(c => !c.server), false, 'a-tools')}
    ${ledgerCard('MCP tool calls', calls.filter(c => c.server), true, 'a-mcp')}
  </div>`
}

// ── Tool call ledgers

const clock = at => new Date(at).toLocaleTimeString([], { hour12: false })
const duration = ms => (ms === null || ms === undefined ? '…' : ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`)
const STATUS = { running: ['pending', 'running'], error: ['removed', 'error'], denied: ['disabled', 'denied'] }

/** One ledger: the session's calls, newest first, in a scrolling table. */
function ledgerCard(title, calls, isMcp, area) {
  const head = `<div class="card-head">${title} · ${calls.length}<span class="spacer"></span>newest first</div>`
  if (calls.length === 0) {
    const s = ui.data.session
    const why = !s
      ? 'No session yet.'
      : !s.plugin?.features?.includes('tool-calls')
        ? 'This session runs an older context-aug that doesn\'t record tool calls. Update it where Claude Code runs: <code>claude plugin marketplace update context-aug</code>, then <code>claude plugin update context-aug@context-aug</code>, then restart Claude Code.'
        : s.isLive ? 'No calls recorded in this session yet.' : 'No calls were recorded in this session.'

    return `<div class="card ledger ${area}">${head}<div class="card-body empty">${why}</div></div>`
  }
  const rows = calls.map(c => {
    const name = isMcp ? c.tool.split('__').slice(2).join('__') || c.tool : c.tool
    const st = STATUS[c.status]
    const status = st ? `<span class="chip ${st[0]}">${st[1]}</span>` : '<span class="ok">ok</span>'

    return `<tr title="${esc(c.tool)}: ${esc(c.input)}"><td class="num">${esc(clock(c.at))}</td>${isMcp ? `<td class="srv">${esc(c.server)}</td>` : ''}<td><code>${esc(name)}</code></td><td class="input">${esc(c.input)}</td><td>${status}</td><td class="num">${duration(c.ms)}</td></tr>`
  }).join('')
  const cols = `<tr><th class="c-time">time</th>${isMcp ? '<th class="c-srv">server</th>' : ''}<th class="c-tool">tool</th><th>input</th><th class="c-st">status</th><th class="num">took</th></tr>`

  return `<div class="card ledger ${area}">${head}<div class="ledger-scroll"><table class="grid ledger-table${isMcp ? ' mcp' : ''}"><thead>${cols}</thead><tbody>${rows}</tbody></table></div></div>`
}

/** The whole context as one Markdown document. */
function fullText(which) {
  const d = ui.data
  const doc = which === 'sent' ? (d.session?.isLive ? d.sent : null) : d.original
  if (!doc) return 'No live session: nothing sent to show.'
  const out = []
  const pick = item => (which === 'effective' ? item.effective : which === 'sent' ? item.sent : item.original)
  out.push('# System prompt')
  if (which === 'sent') {
    for (const s of doc.prompt ?? []) out.push(`\n## ${s.id} (${s.scope})\n\n${s.text}`)
  } else {
    for (const item of ui.items.filter(i => i.group === 'prompt')) {
      const text = pick(item)
      if (text !== null && text !== undefined) out.push(`\n## ${item.label} (${item.scope})\n\n${text}`)
    }
  }
  out.push('\n# Tools')
  const tools = which === 'sent' ? Object.entries(doc.tools ?? {}).map(([name, t]) => ({ name, text: t.description, deferred: t.deferred }))
    : ui.items.filter(i => i.kind === 'tool').map(i => ({ name: i.name, text: pick(i), deferred: which === 'effective' ? effDeferred(i) : i.deferred }))
  for (const t of tools) if (t.text !== undefined) out.push(`\n## ${t.name}${t.deferred ? ' (deferred)' : ''}\n\n${t.text}`)
  out.push('\n# Skills\n')
  if (which === 'original') out.push(doc.skills?.listing ?? '(none)')
  else if (which === 'sent') out.push(doc.skills?.listing ?? '(none)')
  else out.push(ui.items.filter(i => i.kind === 'skill' && i.effective !== null).map(i => `- ${i.label}: ${i.effective}`).join('\n'))
  out.push('\n# CLAUDE.md\n')
  const md = ui.byId.get('claude_md')
  out.push((md ? pick(md) : null) ?? '(none)')

  return out.join('\n')
}

function effDeferred(item) {
  const o = item.override
  if (o?.disabled) return true

  return o?.placement ? o.placement === 'deferred' : item.deferred
}

// ── Diff (line LCS)

function diffHtml(a, b) {
  const x = a.split('\n')
  const y = b.split('\n')
  if (x.length * y.length > 4_000_000) return '<div class="same">Too large to diff here.</div>'
  const n = x.length
  const m = y.length
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1))
  for (let i = n - 1; i >= 0; i -= 1) for (let j = m - 1; j >= 0; j -= 1) dp[i][j] = x[i] === y[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
  const out = []
  let i = 0
  let j = 0
  while (i < n || j < m) {
    if (i < n && j < m && x[i] === y[j]) out.push(`<div class="same"> ${esc(x[i++])}</div>`), j++
    else if (j < m && (i >= n || dp[i][j + 1] >= dp[i + 1][j])) out.push(`<div class="add">+${esc(y[j++])}</div>`)
    else out.push(`<div class="del">-${esc(x[i++])}</div>`)
  }

  return a === b ? '<div class="same">No changes from the original.</div>' + out.join('') : out.join('')
}

/** Applies widths and colours: the page's CSP allows no inline style attributes. */
function paint(root) {
  for (const el of root.querySelectorAll('[data-w]')) el.style.width = `${Math.max(0, Math.min(100, Number(el.dataset.w)))}%`
  for (const el of root.querySelectorAll('[data-c]')) el.style.background = el.dataset.c
}

// ── Actions

/** A confirmation drawn in the page (a browser can silence confirm()). Resolves true only on the confirm button. */
function confirmBox(title, text, okLabel) {
  return new Promise(resolve => {
    const box = document.createElement('div')
    box.className = 'modal'
    box.innerHTML = `<div class="dialog" role="alertdialog" aria-modal="true" aria-labelledby="dlg-title" aria-describedby="dlg-text">
      <div class="dialog-head" id="dlg-title">${esc(title)}</div><div class="dialog-body" id="dlg-text">${esc(text)}</div>
      <div class="dialog-foot"><button class="btn" data-dlg="cancel">Cancel</button><button class="btn danger-solid" data-dlg="ok">${esc(okLabel)}</button></div></div>`
    const onKey = ev => {
      if (ev.key === 'Escape') {
        ev.preventDefault()
        ev.stopPropagation()
        done(false)
      }
    }
    const done = ok => {
      document.removeEventListener('keydown', onKey, true)
      box.remove()
      resolve(ok)
    }
    box.addEventListener('click', ev => {
      ev.stopPropagation()
      const b = ev.target.closest('[data-dlg]')
      if (b) done(b.dataset.dlg === 'ok')
      else if (ev.target === box) done(false)
    })
    document.addEventListener('keydown', onKey, true)
    document.body.appendChild(box)
    box.querySelector('[data-dlg="cancel"]').focus()
  })
}

function isDirty() {
  return draftDirty(ui.byId?.get(ui.draft?.id))
}

function select(id) {
  if (id === ui.selected) return
  if (isDirty() && !confirm('Discard unsaved changes?')) return
  ui.selected = id
  ui.draft = null
  ui.view = 'edit'
  history.replaceState(null, '', id === 'overview' ? location.pathname : `#${encodeURIComponent(id)}`)
  renderNav()
  renderMain()
}

async function toggleServer(sub) {
  const tools = ui.items.filter(item => item.group === 'mcp' && item.sub === sub)
  const allOff = tools.length > 0 && tools.every(item => item.override?.disabled)
  const ops = allOff
    ? tools.map(item => ({ op: 'placement', id: item.id, value: 'default' }))
    : tools.filter(item => !item.override?.disabled).map(item => ({ op: 'placement', id: item.id, value: 'disabled' }))
  if (ops.length === 0) return
  if (await editOp({ op: 'batch', ops })) {
    toast(`${allOff ? 'Put back' : 'Disabled'} ${sub}'s ${tools.length} tool${tools.length === 1 ? '' : 's'}. Applies from Claude's next request.`)
  }
}

async function save() {
  const item = ui.byId.get(ui.selected)
  if (!item || !isDirty()) return
  if (item.kind === 'doc') return saveDoc()
  const text = ui.draft.text
  if (await editOp({ op: 'set', id: item.id, text })) {
    toast(item.kind === 'prompt' ? 'Saved. Applies from the next /clear or new session.' : 'Saved. Applies from Claude\'s next request.')
  }
}

document.addEventListener('click', async e => {
  const t = e.target.closest('[data-sel],[data-act],[data-view],[data-place],[data-group]')
  if (!t) return
  if (t.dataset.act === 'add') {
    e.stopPropagation()
    const name = prompt('Name for the new section (letters, digits, _):')
    if (!name) return
    const res = await editOp({ op: 'add', name, text: '' })
    if (res?.added) select(res.added)

    return
  }
  if (t.dataset.sel) return select(t.dataset.sel)
  if (t.dataset.group) {
    const g = t.dataset.group
    ui.closed.has(g) ? ui.closed.delete(g) : ui.closed.add(g)
    localStorage.setItem('ca.closed', JSON.stringify([...ui.closed]))

    return renderNav()
  }
  if (t.dataset.view) {
    ui.view = t.dataset.view
    const main = $('#main')
    main.querySelector('.toolbar').outerHTML = itemToolbar(ui.byId.get(ui.selected))
    main.querySelector('.body').innerHTML = itemBody(ui.byId.get(ui.selected))

    return
  }
  const item = ui.byId?.get(ui.selected)
  if (t.dataset.place) return editOp({ op: 'placement', id: item.id, value: t.dataset.place })
  switch (t.dataset.act) {
    case 'save':
      return save()
    case 'discard':
      ui.draft = null

      return renderMain()
    case 'reset':
      if (!confirm(`Reset ${item.label} to Claude Code's original?`)) return
      ui.draft = null

      return editOp({ op: 'reset', id: item.id })
    case 'remove':
      if (item.added && !confirm(`Delete the section ${item.label}?`)) return
      ui.draft = null

      return editOp({ op: 'remove', id: item.id })
    case 'restore':
      return editOp({ op: 'restore', id: item.id })
    case 'reset-all': {
      const n = ui.items.filter(one => one.override).length
      const ok = await confirmBox(
        `Reset all ${n} edit${n === 1 ? '' : 's'} to the original?`,
        'This deletes every edit in overrides.json: rewritten text, removed sections and skills, sections you added, and tool placements. Claude then receives Claude Code\'s original context. It can\'t be undone from here.',
        'Reset all',
      )
      if (!ok) return

      return editOp({ op: 'resetAll' })
    }
    case 'bypass':
      e.preventDefault()

      return editOp({ op: 'bypass', value: !ui.data.overrides?.bypass })
    case 'edited':
      ui.editedOnly = !ui.editedOnly

      return renderNav()
    case 'live-session':
      ui.sessionId = ui.data.sessions.find(x => x.isLive)?.sessionId ?? null

      return load()
    case 'mcp-server':
      e.stopPropagation()

      return toggleServer(t.dataset.server)
    case 'download': {
      const blob = new Blob([fullText('original')], { type: 'text/markdown' })
      const a = document.createElement('a')
      a.href = URL.createObjectURL(blob)
      a.download = `context-original-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '')}.md`
      a.click()
      URL.revokeObjectURL(a.href)

      return
    }
  }
})

document.addEventListener('input', e => {
  if (e.target.matches('textarea.editor')) {
    const wasDirty = isDirty()
    ui.draft = { ...ui.draft, id: ui.selected, text: e.target.value }
    const hl = e.target.parentElement.querySelector('.doc-hl')
    if (hl) {
      hl.innerHTML = `${docHl(e.target.value)}\n `
      syncHl(e.target)
    }
    if (wasDirty !== isDirty()) {
      const main = $('#main')
      main.querySelector('.toolbar').outerHTML = itemToolbar(ui.byId.get(ui.selected))
    }
  }
  if (e.target.id === 'filter') {
    ui.filter = e.target.value
    renderNav()
  }
})

document.addEventListener('scroll', e => {
  if (e.target.matches?.('.doc-ta')) syncHl(e.target)
}, true)

document.addEventListener('change', e => {
  if (e.target.matches('[data-act="session"]')) {
    ui.sessionId = e.target.value
    load()
  }
})

document.addEventListener('keydown', e => {
  if ((e.ctrlKey || e.metaKey) && e.key === 's') {
    e.preventDefault()
    save()
  } else if (e.key === '/' && !e.target.matches('input, textarea')) {
    e.preventDefault()
    $('#filter')?.focus()
  } else if (e.key === 'Escape' && e.target.id === 'filter') {
    e.target.value = ''
    ui.filter = ''
    renderNav()
  }
})

window.addEventListener('beforeunload', e => {
  if (isDirty()) e.preventDefault()
})

let pending
const events = new EventSource('/api/events')
events.addEventListener('change', () => {
  clearTimeout(pending)
  pending = setTimeout(load, 150)
})
// Sessions go stale without any file changing.
setInterval(load, 10_000)
load()
