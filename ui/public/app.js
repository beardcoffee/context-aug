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
  sessionId: localStorage.getItem('ca.session') || null,
  selected: location.hash.slice(1) ? decodeURIComponent(location.hash.slice(1)) : 'overview',
  view: 'edit',
  draft: null, // { id, text }
  filter: '',
  editedOnly: false,
  closed: new Set(JSON.parse(localStorage.getItem('ca.closed') || '[]')),
  full: 'original',
}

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
const KIND_LABEL = { prompt: 'System prompt section', tool: 'Tool description', skill: 'Skill', claude_md: 'CLAUDE.md block' }

// ── Render

function render() {
  if (!ui.data) return
  ui.items = buildItems()
  ui.byId = new Map(ui.items.map(item => [item.id, item]))
  if (ui.selected !== 'overview' && !ui.byId.has(ui.selected)) ui.selected = 'overview'
  renderTop()
  renderNav()
  renderMain()
}

function renderTop() {
  const d = ui.data
  const s = d.session
  const w = s?.window
  const options = d.sessions.map(x => `<option value="${esc(x.sessionId)}" ${x.sessionId === s?.sessionId ? 'selected' : ''}>${x.isLive ? '● ' : '○ '}${esc(x.sessionId.slice(0, 8))} · ${esc(x.cwd || '')}${x.isLive ? '' : ' (ended)'}</option>`).join('')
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
    if (key === 'mcp') {
      const subs = [...new Set(items.map(item => item.sub))]
      for (const sub of subs) {
        html += `<div class="sub-head">${esc(sub)}</div>`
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
  const isDirty = ui.draft?.id === item.id && ui.draft.text !== baseText(item)
  if (!isDirty || ui.draft?.id !== item.id) ui.draft = { id: item.id, text: baseText(item) }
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

    return
  }
  main.innerHTML = `<div class="chrome">${banners()}${itemHead(item)}${itemToolbar(item)}</div><div class="body">${itemBody(item)}</div>${itemNote(item)}`
}

function draftText(item) {
  return ui.draft?.id === item.id ? ui.draft.text : baseText(item)
}

/** What the editor starts from: your saved text, else the engine's. */
function baseText(item) {
  return item.override?.text ?? item.original ?? ''
}

function itemHead(item) {
  const chips = item.marks.map(([cls, label]) => `<span class="chip ${cls}">${esc(label)}</span>`).join(' ')
  const pend = item.pending ? `<span class="chip pending" title="What this session last sent differs from your saved edits">${item.kind === 'prompt' ? 'applies after /clear' : 'pending'}</span>` : ''
  const orig = item.original === undefined ? '–' : tok(item.original.length)
  const now = item.effective === null ? '0' : tok((item.effective ?? '').length)
  const where = item.kind === 'tool' ? ` · ${item.deferred ? 'deferred' : 'loaded'} by default` : item.scope ? ` · ${item.scope} scope` : ''

  return `<div class="head"><div class="kicker">${KIND_LABEL[item.kind]}${where}</div>
    <div class="title"><h1 title="${esc(item.id)}">${esc(item.kind === 'tool' ? item.name : item.label)}</h1>${chips}${pend}<span class="stats">~${orig} → ~${now} tok</span></div></div>`
}

function itemToolbar(item) {
  const dirty = ui.draft?.id === item.id && ui.draft.text !== baseText(item)
  const views = [['edit', 'Edit'], ['original', 'Original'], ['sent', 'Sent'], ['diff', 'Diff']]
  const seg = `<div class="seg">${views.map(([v, l]) => `<button data-view="${v}" class="${ui.view === v ? 'on' : ''}">${l}</button>`).join('')}</div>`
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
  if (item.kind === 'prompt') return '<div class="note">Claude Code keeps a conversation\'s system prompt, so section changes reliably apply from the next /clear or new session.</div>'
  if (item.kind === 'skill') return '<div class="note">Removing a skill hides it from the listing; Claude can still load it if asked by name.</div>'

  return '<div class="note">Saved edits apply from Claude\'s next request once it is idle.</div>'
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
  let windowCard = '<div class="card"><div class="card-head">Context window</div><div class="card-body empty">No measurement from a live session yet.</div></div>'
  if (w) {
    const rows = w.rows.filter(r => r.tokens > 0)
    const used = rows.filter(r => r.kind === 'used' || r.kind === 'buffer')
    const bar = used.map((r, i) => `<span data-w="${(100 * r.tokens) / w.maxTokens}" data-c="${r.kind === 'buffer' ? '#383e47' : COLORS[i % COLORS.length]}"></span>`).join('')
    const table = rows.map((r, i) => {
      const color = r.kind === 'used' ? COLORS[used.indexOf(r) % COLORS.length] : r.kind === 'buffer' ? '#383e47' : 'transparent'

      return `<tr><td><span class="swatch" data-c="${color}"></span>${esc(r.name)}</td><td class="num">${num(r.tokens)}</td><td class="num">${((100 * r.tokens) / w.maxTokens).toFixed(1)}%</td></tr>`
    }).join('')
    windowCard = `<div class="card"><div class="card-head">Context window<span class="spacer"></span>${esc(w.model)}</div><div class="card-body">
      <div class="big">${num(w.totalTokens)} <small>/ ${num(w.maxTokens)} tokens · ${w.percentage}%</small></div>
      <div class="bar">${bar}</div><table class="grid">${table}</table></div></div>`
  }

  const edited = ui.items.filter(item => item.override)
  const edits = edited.length === 0
    ? '<div class="card-body empty">No edits: Claude receives Claude Code\'s original context.</div>'
    : `<table class="grid">${edited.map(item => `<tr class="click" data-sel="${esc(item.id)}"><td>${esc(KIND_LABEL[item.kind])}</td><td><code>${esc(item.kind === 'tool' ? item.name : item.label)}</code></td><td>${item.marks.map(([c, l]) => `<span class="chip ${c}">${l}</span>`).join(' ')}${item.pending ? ' <span class="chip pending">pending</span>' : ''}</td></tr>`).join('')}</table>`

  const o = d.original
  const count = g => ui.items.filter(item => item.group === g).length
  const sum = (g, f) => ui.items.filter(item => item.group === g).reduce((n, item) => n + ((f(item) ?? '').length), 0)
  const capturedRows = [['prompt', 'System prompt'], ['tool', 'Tools'], ['mcp', 'MCP tools'], ['skill', 'Skills'], ['memory', 'CLAUDE.md']]
    .filter(([g]) => count(g) > 0)
    .map(([g, l]) => `<tr><td>${l}</td><td class="num">${count(g)}</td><td class="num">~${tok(sum(g, i => i.original))}</td><td class="num">~${tok(sum(g, i => i.effective))}</td></tr>`).join('')

  const fulls = [['original', 'Original'], ['effective', 'With edits'], ['sent', 'Sent']]

  return `<div class="scroll">
    ${windowCard}
    <div class="card"><div class="card-head">Captured context<span class="spacer"></span>Claude Code ${esc(o.engineVersion)}</div><div class="card-body">
      <table class="grid"><tr><td></td><td class="num">items</td><td class="num">original tok</td><td class="num">with edits</td></tr>${capturedRows}</table>
      <p class="kicker gap">Last captured ${esc(new Date(o.at).toLocaleString())}. Tool schemas, MCP instructions and messages aren't visible to a mod.</p></div></div>
    <div class="card wide"><div class="card-head">Your edits · ${edited.length}<span class="spacer"></span>
      <button class="btn small danger" data-act="reset-all" ${edited.length ? '' : 'disabled'}>Reset all to original</button></div>${edits}</div>
    <div class="card wide"><div class="card-head">Full context<span class="spacer"></span>
      <div class="seg">${fulls.map(([v, l]) => `<button data-full="${v}" class="${ui.full === v ? 'on' : ''}">${l}</button>`).join('')}</div>
      <button class="btn small" data-act="copy">Copy</button><button class="btn small" data-act="download">Download</button></div>
      <pre class="text full">${esc(fullText(ui.full))}</pre></div>
  </div>`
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

function isDirty() {
  const item = ui.byId?.get(ui.draft?.id)

  return Boolean(item && ui.draft.text !== baseText(item))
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

async function save() {
  const item = ui.byId.get(ui.selected)
  if (!item || !isDirty()) return
  const text = ui.draft.text
  if (await editOp({ op: 'set', id: item.id, text })) {
    toast(item.kind === 'prompt' ? 'Saved. Applies from the next /clear or new session.' : 'Saved. Applies from Claude\'s next request.')
  }
}

document.addEventListener('click', async e => {
  const t = e.target.closest('[data-sel],[data-act],[data-view],[data-place],[data-group],[data-full]')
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
  if (t.dataset.full) {
    ui.full = t.dataset.full

    return renderMain()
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
    case 'reset-all':
      if (!confirm('Reset every item to Claude Code\'s original context? This deletes all your edits.')) return

      return editOp({ op: 'resetAll' })
    case 'bypass':
      e.preventDefault()

      return editOp({ op: 'bypass', value: !ui.data.overrides?.bypass })
    case 'edited':
      ui.editedOnly = !ui.editedOnly

      return renderNav()
    case 'copy':
      await navigator.clipboard.writeText(fullText(ui.full))

      return toast('Copied')
    case 'download': {
      const blob = new Blob([fullText(ui.full)], { type: 'text/markdown' })
      const a = document.createElement('a')
      a.href = URL.createObjectURL(blob)
      a.download = `context-${ui.full}-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '')}.md`
      a.click()
      URL.revokeObjectURL(a.href)

      return
    }
  }
})

document.addEventListener('input', e => {
  if (e.target.matches('textarea.editor')) {
    const wasDirty = isDirty()
    ui.draft = { id: ui.selected, text: e.target.value }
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

document.addEventListener('change', e => {
  if (e.target.matches('[data-act="session"]')) {
    ui.sessionId = e.target.value
    localStorage.setItem('ca.session', ui.sessionId)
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
