#!/usr/bin/env node
// Releases a new version of the context-aug plugin: tests, raises the version,
// commits everything, tags and pushes. Claude Code then sees the new version
// when the marketplace is updated (see the README, "Ship a change").
//
// Usage: npm run release [-- patch|minor|major|<x.y.z>] [--message "what changed"] [--dry-run] [--skip-tests]
// The tests need Node 22.18 or newer (one is TypeScript); --skip-tests releases without them.
// Needs git with push access to this repository's remote (origin).
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const PLUGIN_JSON = join(ROOT, 'plugins', 'context-aug', '.claude-plugin', 'plugin.json')
const PACKAGE_JSON = join(ROOT, 'package.json')
const CORE_TS = join(ROOT, 'plugins', 'context-aug', 'hooks', 'core.ts')

const args = process.argv.slice(2)
const isDry = args.includes('--dry-run')
const isSkippingTests = args.includes('--skip-tests')
const messageAt = args.indexOf('--message')
const message = messageAt >= 0 ? args[messageAt + 1] : ''
const level = args.find((arg, i) => !arg.startsWith('--') && (messageAt < 0 || i !== messageAt + 1)) ?? 'patch'

const run = (cmd, cmdArgs, opts = {}) => execFileSync(cmd, cmdArgs, { cwd: ROOT, encoding: 'utf8', stdio: opts.quiet ? 'pipe' : 'inherit', shell: process.platform === 'win32' && cmd === 'npm' })
const git = (...gitArgs) => execFileSync('git', gitArgs, { cwd: ROOT, encoding: 'utf8' }).trim()
const fail = text => {
  console.error(`release: ${text}`)
  process.exit(1)
}

function next(version, how) {
  if (/^\d+\.\d+\.\d+$/.test(how)) return how
  const [major, minor, patch] = version.split('.').map(Number)
  if (how === 'major') return `${major + 1}.0.0`
  if (how === 'minor') return `${major}.${minor + 1}.0`
  if (how === 'patch') return `${major}.${minor}.${patch + 1}`
  fail(`"${how}" isn't patch, minor, major or a version like 2.3.0`)
}

try {
  git('rev-parse', '--is-inside-work-tree')
} catch {
  fail('this folder is not a git repository. Clone the repository first (see the README).')
}
const branch = git('rev-parse', '--abbrev-ref', 'HEAD')
const remote = git('remote')
if (!remote.split('\n').includes('origin')) fail('there is no "origin" remote to push to.')

const plugin = JSON.parse(readFileSync(PLUGIN_JSON, 'utf8'))
const version = next(plugin.version, level)
const tag = `context-aug--v${version}`
if (git('tag', '--list', tag)) fail(`tag ${tag} already exists.`)

console.log(`context-aug ${plugin.version} -> ${version} on ${branch}${isDry ? ' (dry run: nothing is written)' : ''}`)
const changed = git('status', '--porcelain')
console.log(changed ? `Files to commit:\n${changed}` : 'No other changed files.')

if (isSkippingTests) console.log('\nSkipping the tests (--skip-tests).')
else {
  console.log('\nRunning the tests...')
  try {
    run('npm', ['test', '--silent'])
  } catch {
    fail('the tests failed, so nothing was released. (Node older than 22.18 can\'t run the TypeScript test: update Node, or add --skip-tests.)')
  }
}
try {
  run('claude', ['plugin', 'validate', '.'], { quiet: true })
  console.log('claude plugin validate: passed')
} catch (err) {
  if (err.code === 'ENOENT') console.log('claude is not installed here: skipped "claude plugin validate".')
  else fail(`claude plugin validate failed:\n${err.stdout ?? ''}${err.stderr ?? ''}`)
}

if (isDry) {
  console.log(`\nWould set version ${version}, commit, tag ${tag} and push ${branch} and the tag to origin.`)
  process.exit(0)
}

for (const path of [PLUGIN_JSON, PACKAGE_JSON]) {
  const json = JSON.parse(readFileSync(path, 'utf8'))
  json.version = version
  writeFileSync(path, `${JSON.stringify(json, null, 2)}\n`)
}
// The plugin reports this to the UI, so a session on an older version can be told apart.
const core = readFileSync(CORE_TS, 'utf8')
if (!/export const VERSION = '[^']*'/.test(core)) fail(`no VERSION in ${CORE_TS}`)
writeFileSync(CORE_TS, core.replace(/export const VERSION = '[^']*'/, `export const VERSION = '${version}'`))
git('add', '-A')
execFileSync('git', ['commit', '-m', `context-aug ${version}${message ? `: ${message}` : ''}`], { cwd: ROOT, stdio: 'inherit' })
git('tag', '-a', tag, '-m', `context-aug ${version}`)
execFileSync('git', ['push', 'origin', branch], { cwd: ROOT, stdio: 'inherit' })
execFileSync('git', ['push', 'origin', tag], { cwd: ROOT, stdio: 'inherit' })

console.log(`\nReleased context-aug ${version}. Then run:`)
console.log('  claude plugin marketplace update context-aug')
console.log('  claude plugin update context-aug@context-aug')
console.log('then restart Claude Code.')
