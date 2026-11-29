#!/usr/bin/env node
/**
 * Write (or remove) the managed `llm-retry-upstream-400` row in a DSH profile's
 * `cordis.patch.yml`.
 *
 * Two modes, picked automatically:
 *
 *   bundle — the profile already depends on this repo as a combination bundle
 *            (`dsh plugin --profile <p> add link:<this repo>` or the Plugins page).
 *            The bundle ships its own patch layer (`cordis.patch.yml` +
 *            `package.json` → `dsh.bundle.patch`), so this script only writes an
 *            **override row** (same id, same name, tuned config) on top of it.
 *   file   — nothing is installed in the profile. The row inserts the plugin by
 *            `file:` URL straight from this checkout, so no pnpm and no network.
 *
 * Usage:
 *   node scripts/install.mjs                       # auto mode into $DSH_PROFILE_DIR
 *   node scripts/install.mjs --delay-ms 3000       # upstream-400 rule delay
 *   node scripts/install.mjs --max-retries 6       # upstream-400 / idle-timeout budget
 *   node scripts/install.mjs --concurrency-delay-ms 60000 --concurrency-max-retries 8
 *   node scripts/install.mjs --idle-delay-ms 8000  # pi-ai idle-timeout delay
 *   node scripts/install.mjs --request-delay-ms 45000 --request-max-retries 8
 *   node scripts/install.mjs --server-delay-ms 90000 --server-max-retries 4
 *   node scripts/install.mjs --no-probe            # request timeout retries without probing
 *   node scripts/install.mjs --mode file           # force the file: URL rows
 *   node scripts/install.mjs --mode bundle         # force the override rows
 *   node scripts/install.mjs --uninstall           # remove the managed block
 *   node scripts/install.mjs --profile-dir <dir> --dry-run
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const PLUGIN_ID = 'llm-retry-upstream-400'
const PLUGIN_PACKAGE = 'dsh-llm-retry-upstream-400'
const SENTINEL_START = `# >>> ${PLUGIN_PACKAGE} (managed by scripts/install.mjs)`
const SENTINEL_END = `# <<< ${PLUGIN_PACKAGE}`

const here = path.dirname(fileURLToPath(import.meta.url))
const checkout = path.resolve(here, '..')

/** The plugin's own normalizer: one source of truth for patterns and defaults. */
const { normalizeConfig } = await import(new URL(`file:///${path.join(checkout, 'lib', 'index.js').replaceAll('\\', '/')}`).href)

function parseArgs(argv) {
  const options = {
    profileDir: process.env.DSH_PROFILE_DIR ?? '',
    delayMs: 5000,
    maxRetries: 12,
    concurrencyDelayMs: 60_000,
    concurrencyMaxRetries: 8,
    idleDelayMs: 10_000,
    requestDelayMs: 60_000,
    serverDelayMs: 120_000,
    requestMaxRetries: 10,
    serverMaxRetries: 6,
    probe: true,
    mode: 'auto',
    uninstall: false,
    dryRun: false,
    emit: '',
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--uninstall') options.uninstall = true
    else if (arg === '--dry-run') options.dryRun = true
    else if (arg === '--emit') options.emit = argv[++i]
    else if (arg === '--profile-dir') options.profileDir = argv[++i]
    else if (arg === '--delay-ms') options.delayMs = Number(argv[++i])
    else if (arg === '--max-retries') options.maxRetries = Number(argv[++i])
    else if (arg === '--concurrency-delay-ms') options.concurrencyDelayMs = Number(argv[++i])
    else if (arg === '--concurrency-max-retries') options.concurrencyMaxRetries = Number(argv[++i])
    else if (arg === '--idle-delay-ms') options.idleDelayMs = Number(argv[++i])
    else if (arg === '--request-delay-ms') options.requestDelayMs = Number(argv[++i])
    else if (arg === '--server-delay-ms') options.serverDelayMs = Number(argv[++i])
    else if (arg === '--request-max-retries') options.requestMaxRetries = Number(argv[++i])
    else if (arg === '--server-max-retries') options.serverMaxRetries = Number(argv[++i])
    else if (arg === '--no-probe') options.probe = false
    else if (arg === '--mode') options.mode = String(argv[++i])
    else if (arg === '--help' || arg === '-h') {
      console.log(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('*/')[0])
      process.exit(0)
    } else throw new Error(`unknown argument "${arg}"`)
  }
  if (!options.profileDir && !options.emit) throw new Error('set DSH_PROFILE_DIR or pass --profile-dir <dir>')
  if (!['auto', 'bundle', 'file'].includes(options.mode)) throw new Error('--mode must be auto, bundle, or file')
  for (const [flag, value] of [
    ['--delay-ms', options.delayMs],
    ['--concurrency-delay-ms', options.concurrencyDelayMs],
    ['--idle-delay-ms', options.idleDelayMs],
    ['--request-delay-ms', options.requestDelayMs],
    ['--server-delay-ms', options.serverDelayMs],
  ]) {
    if (!Number.isFinite(value) || value < 0) throw new Error(`${flag} must be >= 0`)
  }
  for (const [flag, value] of [
    ['--max-retries', options.maxRetries],
    ['--concurrency-max-retries', options.concurrencyMaxRetries],
    ['--request-max-retries', options.requestMaxRetries],
    ['--server-max-retries', options.serverMaxRetries],
  ]) {
    if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${flag} must be a non-negative integer`)
  }
  return options
}

/** Read the installed bundle's manifest from a profile, or undefined when it is not a dependency yet. */
function installedBundle(profileDir) {
  const dir = path.join(profileDir, 'node_modules', PLUGIN_PACKAGE)
  const manifestPath = path.join(dir, 'package.json')
  if (!fs.existsSync(manifestPath)) return undefined
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  const bundle = manifest.dsh?.bundle
  if (typeof bundle !== 'object' || bundle === null) return undefined
  const files = typeof bundle.patch === 'string' ? [bundle.patch] : bundle.patch
  const patches = (Array.isArray(files) ? files : []).map((file) => path.join(dir, file))
  if (patches.length === 0 || !patches.every((file) => fs.existsSync(file))) return undefined
  const declaresRow = patches.some((file) => new RegExp(`^\\s*-?\\s*id:\\s*${PLUGIN_ID}\\s*$`, 'm').test(fs.readFileSync(file, 'utf8')))
  if (!declaresRow) throw new Error(`${PLUGIN_PACKAGE} is installed but its bundle patch does not declare the "${PLUGIN_ID}" row`)
  return { dir, manifest, patchDir: patches[0] }
}

function resolveMode(options) {
  if (options.mode !== 'auto') return options.mode
  if (options.emit) return 'file'
  return installedBundle(options.profileDir) === undefined ? 'file' : 'bundle'
}

/** Quote one YAML scalar: single quotes keep backslashes and brackets literal. */
function quote(value) {
  return `'${String(value).replaceAll("'", "''")}'`
}

/** Render the config body of the managed row at one indentation level. */
function renderConfig(indent, options) {
  // Patterns and defaults come from the plugin itself, so a new rule or a
  // retuned default can never leave this writer emitting a stale config.
  const base = normalizeConfig({})
  const at = (depth) => indent + '  '.repeat(depth)
  return [
    `${indent}enabled: true`,
    `${indent}prepend: true`,
    `${indent}# upstream-400: gateway upstream hiccup → 400 Upstream error (request id: ...)`,
    `${indent}delayMs: ${options.delayMs}`,
    `${indent}maxRetries: ${options.maxRetries}`,
    `${indent}statuses: [400]`,
    `${indent}codes: [INVALID_REQUEST]`,
    `${indent}matchPattern: ${quote(base.matchPattern)}`,
    `${indent}# provider concurrency ceiling: wait a minute, then retry`,
    `${indent}concurrencyLimit:`,
    `${at(1)}enabled: true`,
    `${at(1)}delayMs: ${options.concurrencyDelayMs}`,
    `${at(1)}maxRetries: ${options.concurrencyMaxRetries}`,
    `${at(1)}statuses: []`,
    `${at(1)}codes: []`,
    `${at(1)}matchPattern: ${quote(base.concurrencyLimit.pattern.source)}`,
    `${indent}# pi-ai stream idle timeout after ...ms`,
    `${indent}idleTimeout:`,
    `${at(1)}enabled: true`,
    `${at(1)}delayMs: ${options.idleDelayMs}`,
    `${at(1)}maxRetries: ${options.maxRetries}`,
    `${at(1)}codes: [TIMEOUT, TRANSPORT, PI_AI_ERROR]`,
    `${at(1)}matchPattern: ${quote(base.idleTimeout.pattern.source)}`,
    `${indent}# Request timed out: wait, then let the network probe decide`,
    `${indent}requestTimeout:`,
    `${at(1)}enabled: true`,
    `${at(1)}delayMs: ${options.requestDelayMs}`,
    `${at(1)}maxRetries: ${options.requestMaxRetries}`,
    `${at(1)}codes: [TIMEOUT, TRANSPORT, PI_AI_ERROR]`,
    `${at(1)}matchPattern: ${quote(base.requestTimeout.pattern.source)}`,
    `${at(1)}probe: ${options.probe}`,
    `${indent}# provider-side 5xx`,
    `${indent}serverError:`,
    `${at(1)}enabled: true`,
    `${at(1)}delayMs: ${options.serverDelayMs}`,
    `${at(1)}maxRetries: ${options.serverMaxRetries}`,
    `${at(1)}codes: [SERVER]`,
    `${at(1)}minStatus: 500`,
    `${at(1)}maxStatus: 599`,
    `${indent}networkProbe:`,
    `${at(1)}method: auto`,
    `${at(1)}timeoutMs: 3000`,
    `${at(1)}tcpTargets: ['api.deepseek.com:443', '1.1.1.1:443', '223.5.5.5:443']`,
    `${at(1)}pingTargets: ['1.1.1.1', '223.5.5.5', '8.8.8.8']`,
    `${at(1)}dnsHosts: ['www.baidu.com']`,
  ]
}

/** Render the managed block for the given mode and options. */
function renderBlock(options, mode) {
  const entry = path.join(checkout, 'lib', 'index.js')
  if (!fs.existsSync(entry)) throw new Error(`plugin entry not found: ${entry}`)

  if (mode === 'file') {
    const pluginUrl = pathToFileURL(entry).href
    return [
      SENTINEL_START,
      '# file: URL row — no pnpm, no package install; the loader imports this checkout directly.',
      '- insert:',
      `    - id: ${PLUGIN_ID}`,
      `      name: '${pluginUrl}'`,
      '      config:',
      ...renderConfig('        ', options),
      SENTINEL_END,
      '',
    ].join('\n')
  }

  if (mode === 'bundle') {
    return [
      SENTINEL_START,
      `# Override row for the ${PLUGIN_PACKAGE} bundle layer — the bundle already inserts this id,`,
      '# so this row only replaces its config. Inserting the id twice would queue it twice.',
      `- id: ${PLUGIN_ID}`,
      `  name: ${PLUGIN_PACKAGE}`,
      '  config:',
      ...renderConfig('    ', options),
      SENTINEL_END,
      '',
    ].join('\n')
  }

  throw new Error(`unknown mode ${mode}`)
}

/** Remove a previously managed block, leaving the rest of the file intact. */
function stripBlock(text) {
  const start = text.indexOf(SENTINEL_START)
  if (start === -1) return text
  const end = text.indexOf(SENTINEL_END, start)
  const after = end === -1 ? text.length : end + SENTINEL_END.length
  const tail = text.slice(after).replace(/^\r?\n/, '')
  return `${text.slice(0, start)}${tail}`.replace(/\s+$/, '\n')
}

/** True when a hand-written row already owns this plugin id. */
function hasManualEntry(text) {
  return new RegExp(`^\\s*-?\\s*id:\\s*${PLUGIN_ID}\\s*$`, 'm').test(text)
}

/**
 * Turn a patch file into a base this script can append block rows to.
 *
 * A freshly initialized profile ships `cordis.patch.yml` holding a top-level
 * flow sequence (`[]`) plus comments. Appending `- id: …` after that document is
 * invalid YAML ("end of the stream or a document separator is expected"), so an
 * empty document loses its `[]` and keeps only its comments and the managed
 * block. A file with real entries is returned untouched.
 *
 * @param text - the patch file after the managed block was stripped.
 * @returns the base text to append the managed block to.
 */
function prepareBase(text) {
  const lines = text.split(/\r?\n/)
  const content = lines.filter((line) => line.trim() !== '' && !line.trim().startsWith('#'))
  if (content.length === 0) return lines.filter((line) => line.trim().startsWith('#')).join('\n')
  if (content.length === 1 && content[0].trim() === '[]') {
    const kept = lines.filter((line) => line.trim() !== '[]')
    return kept.join('\n').replace(/\s+$/, '')
  }
  return text
}

function main() {
  const options = parseArgs(process.argv.slice(2))
  const mode = resolveMode(options)

  if (options.emit) {
    const target = path.resolve(options.emit)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, renderBlock(options, 'file'), 'utf8')
    console.log(`wrote overlay patch: ${target}`)
    return
  }

  const patchPath = path.join(options.profileDir, 'cordis.patch.yml')
  if (!fs.existsSync(patchPath)) throw new Error(`profile patch not found: ${patchPath}`)

  const original = fs.readFileSync(patchPath, 'utf8')
  let updated = stripBlock(original)

  if (!options.uninstall) {
    if (hasManualEntry(updated)) {
      throw new Error(
        `a row with id "${PLUGIN_ID}" already exists in ${patchPath} outside the managed block; remove it first`,
      )
    }
    const base = prepareBase(updated)
    updated = `${base.replace(/\s+$/, '')}\n\n${renderBlock(options, mode)}`
  }

  if (updated === original) {
    console.log(`nothing to do: ${patchPath} already has the expected ${mode} row`)
    return
  }

  if (options.dryRun) {
    console.log(`--- ${patchPath} (${mode} mode, dry run) ---`)
    console.log(updated)
    return
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const backup = `${patchPath}.bak-${stamp}`
  fs.writeFileSync(backup, original, 'utf8')
  fs.writeFileSync(patchPath, updated, 'utf8')

  console.log(`${options.uninstall ? 'removed' : `installed (${mode} mode)`} ${PLUGIN_ID}`)
  console.log(`  profile patch: ${patchPath}`)
  console.log(`  backup:        ${backup}`)
  if (!options.uninstall) {
    console.log(`  delay:         ${options.delayMs}ms x up to ${options.maxRetries} retries per step`)
    if (mode === 'bundle') {
      console.log(`  bundle:        ${PLUGIN_PACKAGE} in ${options.profileDir}\\node_modules (its own patch layer inserts the row)`)
    }
    console.log('The running profile hot-reloads the patch; restart the app if the plugin does not appear.')
  }
}

try {
  main()
} catch (error) {
  console.error(`install failed: ${error.message}`)
  process.exitCode = 1
}
