/**
 * Packaging invariants for a DSH bundle.
 *
 * A bundle is installed by pnpm as a packed dependency, so everything the
 * loader needs at runtime must survive `files` filtering, and nothing may run
 * as an npm lifecycle script at install time: pnpm packs a git dependency from
 * the repository (honouring `files`), which is exactly how this package used to
 * break (`Cannot find module .../scripts/install.mjs`).
 *
 * These tests fail on the packaging mistakes that a normal unit test cannot see.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))

/** Script names npm/pnpm execute implicitly around install, publish, or test. */
const LIFECYCLE_SCRIPTS = [
  'preinstall',
  'install',
  'postinstall',
  'preuninstall',
  'uninstall',
  'postuninstall',
  'prepare',
  'prepublish',
  'prepublishOnly',
]

/** Repo-relative file and directory names that `files` lets into the package. */
function packedEntries() {
  // package.json is always packed, whatever `files` says.
  return ['package.json', ...manifest.files].map((entry) => entry.replace(/^\.\//, '').replace(/\/$/, ''))
}

/** True when a repo-relative path survives `files` filtering. */
function isPacked(relativePath) {
  const target = relativePath.replace(/^\.\//, '')
  return packedEntries().some((entry) => target === entry || target.startsWith(`${entry}/`))
}

const PATCH_PATH = manifest.dsh?.bundle?.patch

test('declares a DSH bundle patch and a resolvable entry', () => {
  assert.equal(typeof PATCH_PATH, 'string', 'package.json must declare dsh.bundle.patch')
  assert.ok(fs.existsSync(path.join(root, PATCH_PATH)), `${PATCH_PATH} must exist`)
  assert.equal(typeof manifest.main, 'string', 'package.json must declare main')
  assert.ok(fs.existsSync(path.join(root, manifest.main)), `${manifest.main} must exist`)
})

test('runs no lifecycle script at install time', () => {
  for (const script of LIFECYCLE_SCRIPTS) {
    assert.equal(
      manifest.scripts?.[script],
      undefined,
      `"scripts.${script}" runs during install; a bundle must not need an install script (use a normal npm script such as "patch")`,
    )
  }
})

test('packs every runtime file the manifest and the patch refer to', () => {
  const required = [manifest.main, PATCH_PATH, 'README.md']
  for (const target of Object.values(manifest.exports ?? {})) {
    if (typeof target === 'string') required.push(target)
    if (typeof target === 'object') required.push(...Object.values(target).filter((value) => typeof value === 'string'))
  }
  for (const file of required) {
    assert.ok(fs.existsSync(path.join(root, file)), `${file} must exist`)
    assert.ok(isPacked(file), `${file} must be listed in package.json "files" or a packed directory`)
  }
})

test('every packed entry exists in the checkout', () => {
  for (const entry of packedEntries()) {
    assert.ok(fs.existsSync(path.join(root, entry)), `"files" entry "${entry}" does not exist`)
  }
})

test('declares no runtime dependency the profile would have to resolve', () => {
  assert.deepEqual(manifest.dependencies ?? {}, {}, 'the plugin is zero-dependency; imports are node: builtins only')
  assert.deepEqual(manifest.peerDependencies ?? {}, {}, 'a peer dependency on cordis is never imported and only produces pnpm peer warnings')
})

test('lib/index.js imports only node: builtins and package-local files', () => {
  const source = fs.readFileSync(path.join(root, manifest.main), 'utf8')
  const specifiers = [...source.matchAll(/(?:^|\n)\s*import\s+(?:[^'"]*?\sfrom\s+)?['"]([^'"]+)['"]/g)].map((match) => match[1])
  assert.ok(specifiers.length > 0, 'expected the module to import something')
  for (const specifier of specifiers) {
    assert.ok(
      specifier.startsWith('node:') || specifier.startsWith('./') || specifier.startsWith('../'),
      `unexpected runtime import "${specifier}": the plugin must stay dependency-free`,
    )
  }
  assert.equal(/\brequire\s*\(/.test(source), false, 'the package is ESM; it must not call require()')
})

test('the bundle patch declares exactly the row that package.json names', () => {
  const patch = fs.readFileSync(path.join(root, PATCH_PATH), 'utf8')
  const rows = [...patch.matchAll(/^\s*-\s*id:\s*(\S+)\s*$/gm)].map((match) => match[1])
  assert.equal(rows.length, 1, 'the bundle patch must insert exactly one row')
  assert.equal(rows[0], 'llm-retry-upstream-400')
  assert.match(patch, new RegExp(`name:\\s*${manifest.name}\\s*$`, 'm'), 'the row must resolve this package by name')
})