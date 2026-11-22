#!/usr/bin/env node
/**
 * Validate that a profile patch file (optionally with the managed block already
 * merged in) is a well-formed Cordis patch list and that this plugin's row is
 * shaped the way the loader expects.
 *
 * The plugin row is accepted in either of its two installed shapes:
 *
 *   file   — `name` is a `file:` URL (or a relative path) that must resolve.
 *   bundle — `name` is the package name; it must resolve through the profile's
 *            own `node_modules`, which is where the plugin manager puts it.
 *
 * Usage:
 *   node scripts/validate-patch.mjs <patch.yml> [--expect-row]
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const yamlPath = path.resolve(here, '..', 'ref', 'js-yaml', 'dist', 'js-yaml.mjs')
const yaml = await import(new URL(`file:///${yamlPath.replaceAll('\\', '/')}`).href)

const PLUGIN_ID = 'llm-retry-upstream-400'
const PLUGIN_PACKAGE = 'dsh-llm-retry-upstream-400'

const file = process.argv[2]
const expectRow = process.argv.includes('--expect-row')
if (!file) throw new Error('usage: node scripts/validate-patch.mjs <patch.yml> [--expect-row]')

const text = fs.readFileSync(file, 'utf8')
let entries
try {
  entries = yaml.load(text)
} catch (error) {
  console.error(`YAML parse failed: ${error.message}`)
  process.exit(1)
}

const problems = []
if (!Array.isArray(entries)) problems.push('patch must be a top-level YAML array')

const rows = []
for (const [index, entry] of (entries ?? []).entries()) {
  if (entry === null || typeof entry !== 'object') {
    problems.push(`entry ${index} is not a mapping`)
    continue
  }
  const keys = Object.keys(entry)
  if (keys.includes('insert')) {
    if (!Array.isArray(entry.insert)) problems.push(`entry ${index}: "insert" must be a list`)
    else rows.push(...entry.insert)
  } else if (keys.includes('id')) {
    rows.push(entry)
  } else {
    problems.push(`entry ${index}: neither "insert" nor "id": ${keys.join(', ')}`)
  }
}

/** Config keys the plugin accepts at the top level. */
const CONFIG_KEYS = new Set([
  'enabled',
  'prepend',
  'delayMs',
  'maxRetries',
  'statuses',
  'codes',
  'matchPattern',
  'idleTimeout',
  'requestTimeout',
  'serverError',
  'networkProbe',
])

/** Config keys the plugin accepts inside each nested section. */
const NESTED_KEYS = {
  idleTimeout: new Set(['enabled', 'delayMs', 'maxRetries', 'codes', 'matchPattern']),
  requestTimeout: new Set(['enabled', 'delayMs', 'maxRetries', 'codes', 'matchPattern', 'probe']),
  serverError: new Set(['enabled', 'delayMs', 'maxRetries', 'codes', 'minStatus', 'maxStatus']),
  networkProbe: new Set(['method', 'timeoutMs', 'tcpTargets', 'pingTargets', 'dnsHosts']),
}

function checkDelay(value, where) {
  if (value === undefined) return
  if (!Number.isFinite(value) || value < 0) problems.push(`${where} must be a number >= 0`)
}

function checkRetries(value, where) {
  if (value === undefined) return
  if (!Number.isSafeInteger(value) || value < 0) problems.push(`${where} must be a non-negative integer`)
}

function checkConfig(config) {
  for (const key of Object.keys(config)) {
    if (!CONFIG_KEYS.has(key)) problems.push(`unknown plugin config key "${key}"`)
  }
  checkDelay(config.delayMs, 'config.delayMs')
  checkRetries(config.maxRetries, 'config.maxRetries')
  if (config.prepend !== undefined && typeof config.prepend !== 'boolean') problems.push('config.prepend must be a boolean')
  for (const [section, allowed] of Object.entries(NESTED_KEYS)) {
    const value = config[section]
    if (value === undefined) continue
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      problems.push(`config.${section} must be a mapping`)
      continue
    }
    for (const key of Object.keys(value)) {
      if (!allowed.has(key)) problems.push(`unknown plugin config key "${section}.${key}"`)
    }
    checkDelay(value.delayMs, `config.${section}.delayMs`)
    checkRetries(value.maxRetries, `config.${section}.maxRetries`)
  }
}

function checkName(name) {
  if (typeof name !== 'string' || name.length === 0) {
    problems.push('plugin row needs a "name"')
    return
  }
  if (name === PLUGIN_PACKAGE) {
    // Bundle (override) row: the loader resolves the package from the profile.
    const profileDir = path.dirname(path.resolve(file))
    const manifest = path.join(profileDir, 'node_modules', PLUGIN_PACKAGE, 'package.json')
    if (fs.existsSync(manifest)) {
      const installed = JSON.parse(fs.readFileSync(manifest, 'utf8'))
      const patch = installed.dsh?.bundle?.patch
      if (typeof patch !== 'string' && !Array.isArray(patch)) {
        problems.push(`${PLUGIN_PACKAGE} is installed but its package.json declares no dsh.bundle.patch`)
      }
      return
    }
    // The bundle layer's own patch file sits at the package root, so the row
    // names the package it is shipped inside.
    const ownManifest = path.join(profileDir, 'package.json')
    if (fs.existsSync(ownManifest)) {
      const own = JSON.parse(fs.readFileSync(ownManifest, 'utf8'))
      if (own.name === PLUGIN_PACKAGE) return
    }
    problems.push(`bundle row names ${PLUGIN_PACKAGE} but ${manifest} is missing; install the bundle first`)
    return
  }
  if (/^file:\/\//.test(name) || /^[./]/.test(name)) {
    let resolved
    try {
      resolved = fileURLToPath(name)
    } catch {
      problems.push(`plugin row name is not a resolvable file URL: ${name}`)
      return
    }
    if (!fs.existsSync(resolved)) problems.push(`plugin row name does not resolve to a file: ${name}`)
    return
  }
  problems.push(`plugin row name must be a package name (${PLUGIN_PACKAGE}) or a file URL (got ${name})`)
}

const pluginRows = rows.filter((row) => row?.id === PLUGIN_ID)
if (expectRow) {
  if (pluginRows.length !== 1) problems.push(`expected exactly one row with id "${PLUGIN_ID}", found ${pluginRows.length}`)
  const [row] = pluginRows
  if (row) {
    checkName(row.name)
    checkConfig(row.config ?? {})
  }
}

if (problems.length > 0) {
  console.error(`invalid patch (${file}):`)
  for (const problem of problems) console.error(`  - ${problem}`)
  process.exit(1)
}

console.log(`ok: ${file} parses as a patch list with ${entries.length} entries and ${rows.length} rows`)
if (pluginRows.length) console.log(`    plugin row: ${JSON.stringify(pluginRows[0])}`)
