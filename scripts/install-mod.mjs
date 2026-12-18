#!/usr/bin/env node
// Copies the context-aug plugin into a project's .claude/skills/, for trying a change
// before releasing it. This copy loads in the user tier: under managed settings
// only its tool edits apply.
// Usage: npm run install-mod [-- <project>]   (default: the folder npm was run in)
//        node scripts/install-mod.mjs [<project>]
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const NAME = 'context-aug'
const here = dirname(dirname(fileURLToPath(import.meta.url)))
const source = join(here, 'plugins', NAME)
const project = resolve(process.argv[2] ?? process.env.INIT_CWD ?? process.cwd())

if (!existsSync(project) || !statSync(project).isDirectory()) {
  console.error(`No such folder: ${project}`)
  process.exit(1)
}
if (resolve(project) === resolve(here)) {
  console.error(`That's this package's own folder. Name the project: npm run install-mod -- <project>`)
  process.exit(1)
}

const skills = join(project, '.claude', 'skills')
const target = join(skills, NAME)
if (existsSync(target)) {
  const backups = join(project, '.context-aug-backups')
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)
  let backup = join(backups, `${NAME}.${stamp}`)
  for (let n = 2; existsSync(backup); n += 1) backup = join(backups, `${NAME}.${stamp}-${n}`)
  mkdirSync(backups, { recursive: true })
  renameSync(target, backup)
  console.log(`Moved the existing copy to ${backup}`)
}
mkdirSync(skills, { recursive: true })
cpSync(source, target, { recursive: true })
console.log(`Installed ${NAME} to ${target}`)

// Two mods with the same name can't both load: warn about any other one.
const nameOf = folder => {
  try {
    return JSON.parse(readFileSync(join(folder, '.claude-plugin', 'plugin.json'), 'utf8')).name
  } catch {
    return null
  }
}
for (const root of [skills, join(homedir(), '.claude', 'skills')]) {
  let names = []
  try {
    names = readdirSync(root)
  } catch {
    continue
  }
  for (const name of names) {
    const folder = join(root, name)
    if (folder !== target && nameOf(folder) === NAME) console.warn(`Warning: ${folder} is also named ${NAME}; only one of them will load. Move it out of ${root}.`)
  }
}

console.log(`
Next:
  1. Trust the project folder itself in Claude Code (trust given to a parent folder doesn't load project mods).
  2. Start claude in ${project}; \`claude plugin list\` should show ${NAME}@skills-dir as loaded.
  3. Send one prompt, then run /context-aug.
  4. Start the UI: npm start -- "${project}"   (or: node "${join(here, 'ui', 'server.js')}" "${project}")
This copy is user tier: under managed settings only tool edits apply.
Two plugins named ${NAME} can't both load: disable the marketplace copy while you try this, and remove this copy afterwards.`)
