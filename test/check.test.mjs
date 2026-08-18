// test/check.test.mjs — zero-dependency unit tests for dsh-bundle-dedup-guard.
// Run with: node --test test/
import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { extractInsertIds, checkProfile } from '../lib/check.mjs'

const fixtures = join(dirname(fileURLToPath(import.meta.url)), 'fixtures')
const profile = (name) => join(fixtures, name)

// ---------------------------------------------------------------------------
// extractInsertIds — patch YAML subset parser
// ---------------------------------------------------------------------------

test('extractInsertIds: collects ids from insert blocks', () => {
  const { ids, parseWarning } = extractInsertIds(`- insert:
    - id: a
      name: some-pkg
    - id: b
      name: some-pkg
`)
  assert.deepEqual(ids, ['a', 'b'])
  assert.equal(parseWarning, null)
})

test('extractInsertIds: ignores top-level row patches (replace/disable are not inserts)', () => {
  const { ids } = extractInsertIds(`- insert:
    - id: a
      name: some-pkg
- id: a
  disabled: true
- id: b
  config:
    key: value
`)
  // The top-level `- id:` rows address existing rows by id — they are NOT
  // inserts, so collecting them would produce false duplicate reports.
  assert.deepEqual(ids, ['a'])
})

test('extractInsertIds: handles quotes, comments, blank lines, multiple blocks', () => {
  const { ids } = extractInsertIds(`# comment line
- insert:
    - id: 'a'
      name: pkg-a

- insert:
    - id: "b"
      name: pkg-b
`)
  assert.deepEqual(ids, ['a', 'b'])
})

test('extractInsertIds: other ops close an insert block', () => {
  const { ids } = extractInsertIds(`- insert:
    - id: a
      name: pkg
- delete:
    - a
- insert:
    - id: b
      name: pkg
`)
  assert.deepEqual(ids, ['a', 'b'])
})

test('extractInsertIds: warns when the file has no list items', () => {
  const { ids, parseWarning } = extractInsertIds('just: some\nmapping: here\n')
  assert.equal(ids.length, 0)
  assert.ok(parseWarning)
})

// ---------------------------------------------------------------------------
// checkProfile — full duplicate detection over fixture profiles
// ---------------------------------------------------------------------------

test('checkProfile: detects a duplicate id inserted by two bundles', async () => {
  const report = await checkProfile({ home: fixtures, profileDir: profile('dup-profile') })
  assert.equal(report.ok, false)
  assert.equal(report.bundles.length, 2)
  assert.equal(report.duplicates.length, 1)
  assert.equal(report.duplicates[0].id, 'shared-entry')
  assert.equal(report.duplicates[0].sources.length, 2)
  assert.deepEqual(report.duplicates[0].sources.map((s) => s.name), ['fixture-agg', 'fixture-sub'])
})

test('checkProfile: clean profile with a user patch layer is healthy', async () => {
  const report = await checkProfile({ home: fixtures, profileDir: profile('clean-profile') })
  assert.equal(report.ok, true)
  assert.equal(report.duplicates.length, 0)
  assert.deepEqual(report.userPatchIds, ['user-entry'])
})

test('checkProfile: top-level row patches are not false duplicates', async () => {
  const report = await checkProfile({ home: fixtures, profileDir: profile('rowpatch-profile') })
  assert.equal(report.ok, true)
  assert.equal(report.duplicates.length, 0)
  assert.deepEqual(report.resolvedBundles[0].insertIds, ['inserted-one'])
})

test('checkProfile: warns about dependency bundles not in bundles (reconcile predictor)', async () => {
  const report = await checkProfile({ home: fixtures, profileDir: profile('pending-profile') })
  assert.equal(report.ok, true)
  assert.equal(report.pendingDependencyBundles.length, 1)
  const pending = report.pendingDependencyBundles[0]
  assert.equal(pending.name, 'fixture-sub')
  assert.deepEqual(pending.coveredIds, ['shared-entry'])
  assert.ok(report.warnings.some((w) => w.includes('fixture-sub')))
})

test('checkProfile: throws for a manifest without dsh.profile.bundles', async () => {
  // point the manifest override at a package.json that lacks dsh.profile
  const noProfile = join(fixtures, 'clean-profile', 'node_modules', 'fixture-agg', 'package.json')
  await assert.rejects(() => checkProfile({ home: fixtures, profileDir: profile('dup-profile'), manifestOverridePath: noProfile }))
})
