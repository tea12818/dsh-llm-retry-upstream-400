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
// The plugin's own config normalizer is the single source of truth for accepted
// keys and value domains; importing it keeps this validator from drifting.
const pluginModule = await import(new URL(`file:///${path.resolve(here, '..', 'lib', 'index.js').replaceAll('\\', '/')}`).href)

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

/**
 * Check one row's config by running the plugin's own normalizer.
 *
 * Duplicating the schema here let the validator drift behind the plugin (it
 * rejected a brand-new rule), so the real normalizer now decides: it reports
 * unknown keys with their full path and every out-of-domain value.
 * @param config - the row's `config` mapping.
 */
function checkConfig(config) {
  try {
    pluginModule.normalizeConfig(config)
  } catch (error) {
    problems.push(error.message)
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
