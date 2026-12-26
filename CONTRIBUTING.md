# Contributing to Chamber

Chamber keeps zero runtime dependencies and verifies its claims with executable
probes rather than prose. Before opening a pull request, run the full local
gate:

```bash
npm run typecheck
npm run lint
npm run probes
npm test
npm run demos
```

## Rules of the tree

- **Zero runtime dependencies.** Core paths under `src/` use Node built-ins
  (`node:sqlite`, `node:crypto`, `node:fs`, `node:http`, `node:child_process`)
  only. Optional gateways (`@slack/bolt`, `discord.js`) stay in
  `devDependencies` and are imported dynamically.
- **Probes must be able to fail.** If you fix a gate bypass or add a new check,
  add or update an adversarial test or probe under `probes/` and confirm it
  fails against the unfixed code.
- **No silent fallbacks on integrity paths.** Check preconditions before
  mutating state, fail closed on malformed inputs or corrupt databases, and
  preserve explicit exit codes.
- **Python embedder checks.** Changes under `scripts/` should pass `ruff` and
  `mypy` against the embedder environment pinned in
  `scripts/requirements-embed.txt`.
- **Linux isolation verification.** Bubblewrap isolation cannot be tested on
  macOS; changes to `src/sandbox.ts` must be verified on Linux with
  `npm run probes:isolation` (also enforced in CI).

## Reporting security issues

Please report security issues privately through GitHub Security Advisories on
this repository rather than opening a public issue.
