# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.2.0] — 2026-08-21

### Added

- **Site-level health checks** (`lib/site-health.mjs`) — a zero-dependency, read-only audit
  run alongside every profile check, built from the 2026-08-21 incident's red lines:
  - **Known conflict pairs** — flags `bundles` listing both `@linxin666/dsh-web-ui-all` and
    `dsh-better-sidebar` (two entries execute the same `lib/index.js` and register the same
    `/sidebar/api` route → `duplicate prefix route` boot crash).
  - **Vendor tree integrity** — verifies every `@deepseek-ai/*` package under
    `resources/vendor/dsh/node_modules` against `.package-lock.json` (missing / empty dir /
    `package.json` `name` mismatch / version mismatch), plus `.name-*` temp-dir leftovers as
    informational notes.
  - **Plugin junction integrity** — source-scans plugin runtime code for `@deepseek-ai/*`
    imports, then checks the `package/node_modules/@deepseek-ai` junction exists, targets the
    vendor scope, and is not dangling; only audits plugins actually listed in a profile's
    `bundles` (dormant plugin dirs are skipped). Real-dir copies and `.npmbak` leftovers are
    informational.
  - **Incident manual pointer** — surfaces the latest `$DSH_HOME/incidents/<date>/README.md`.
- **`--no-site` CLI flag** (`bin/check.mjs`) to skip the site-level audit.
- **Site-health test suite** — `test/site-health.test.mjs` (node --test, tmpdir fixtures,
  junction-aware).

### Notes

- Never run `npm install` inside a plugin directory that contains an `@deepseek-ai` junction:
  npm follows the junction and corrupts the vendor tree (the 2026-08-21 root cause). The site
  audit detects the damage and prints exact repair steps.
- Do not re-add `dsh-better-sidebar` to `bundles` while `@linxin666/dsh-web-ui-all` is
  present — the known-conflict check flags it.

## [0.1.0] — 2026-08-18

### Added

- **Duplicate loader entry check** — re-implements the loader's "flatten + dedup by id"
  semantics (`cordis-plugin-include` `applyEntryPatches` + `cordis-plugin-loader`
  `EntryGroup.update`) against every profile's `dsh.profile.bundles`, reporting duplicate
  ids with their full source chain.
- **Three automatic check triggers** — plugin apply (every boot), `loader/entry-init` /
  `loader/partial-dispose` events (runtime hot loads, debounced), and `fs.watch` on the
  profile directory (instant warning the moment `package.json` or `cordis.patch.yml` changes).
- **Predictive reconcile warning** — flags `dependencies` entries that declare `dsh.bundle`
  but are not in `bundles`; `dsh plugin`'s `reconcilePlugins` would append them on the next
  install/update, re-creating duplicates for aggregate-covered sub-plugins.
- **Standalone CLI** (`bin/check.mjs`) — pure disk reads, works even when boot already
  crashed on `duplicate loader entry id`; exit code 0/1 suitable for CI gates; `--json`,
  `--profile`, `--manifest`, `--no-write` options.
- **Persisted reports** — per-check snapshot and `latest.json` under
  `$DSH_HOME/dsh-bundle-dedup-guard/reports/`.
- **Incident record** — `docs/KNOWN-ISSUE-bundle-duplicate.md` documents the 2026-08-18
  crash and its same-day recurrence via `dsh plugin` reconcile.
- **Test suite** — zero-dependency `node --test` unit tests with fixture profiles.
