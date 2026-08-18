# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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
