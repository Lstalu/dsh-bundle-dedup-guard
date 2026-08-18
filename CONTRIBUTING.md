# Contributing

Thanks for taking the time to contribute!

## Development

```bash
npm test        # node --test, zero third-party dependencies
```

The codebase is plain ESM with no build step:

- `lib/check.mjs` — the check core (pure functions over `node:fs` / `node:path`).
  Keep it dependency-free: the plugin runs inside the Harness process and the CLI must
  work with no installed deps at all.
- `index.mjs` — the Cordis plugin entry (`apply(ctx)` + listeners). The guard must never
  throw during apply: every check path is wrapped so a broken profile cannot take down
  the plugin tree.
- `bin/check.mjs` — the standalone CLI. It must remain pure disk reads so it works even
  when the profile fails to boot.

## Conventions

- Follow the existing code style (4-space indent, JSDoc on exported functions).
- Add fixture-based tests for any change to patch parsing or duplicate detection.
  Fixtures live in `test/fixtures/` as small fake profiles under `node_modules/`.
- Update `CHANGELOG.md` for user-visible changes.
- The README is maintained in English (`README.md`) and Chinese
  (`README.zh-CN.md`) — keep both in sync.

## Reporting issues

Include the `[bundle-dedup-guard]` log lines or a report JSON from
`$DSH_HOME/dsh-bundle-dedup-guard/reports/`, plus the profile's `package.json`
(`dsh.profile.bundles` and `dependencies` sections).
