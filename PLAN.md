# Chamber plan (execution)

**What this file is.** The current execution state, kept short enough to stay
true. `docs/NEXT_LEVEL_PLAN.md` is the historical design document behind it —
dated 2026-08-02, predating most of what is listed here, and kept as a record
of intent rather than of state. Where the two disagree, this file is the one
checked against the code.

Updated 2026-12-26. A plan that lists finished work as pending is worse than no
plan, in a repository whose product detects exactly that.

## Where it stands

`@bu7umaid/chamber` on npm, the MCP Registry, GitHub Marketplace, Claude Code
plugin (`plugin/`), and Glama, alongside the published Obsidian companion
plugin (`chamber-obsidian`). Ten CI jobs run on pushes and pull requests:
`typecheck`, `lint`, `test`, `probes` (with Linux `bwrap` isolation and demos),
`plugin-windows`, `audit`, `secrets`, `image (stdio)`, `image (deploy)`, and
`action-selftest`.

Shipped and load-bearing:

- **The citation gate and `chamber_check`.** Beliefs commit with pinned
  sources; `chamber verify` re-derives whether each pin still says what it said
  (including relocation detection via `pinned_ref`/`pinned_root` and `chamber
  prune` for deleted files), and exits non-zero when support is lost.
  `chamber_check` checks an agent's claims directly against declared notes.
- **Retrieval.** Passage chunking, hybrid lexical + vector, persistent MiniLM
  ONNX session (`scripts/embed_minilm.py --serve`) with hash-pinned Python
  dependencies, SHA-256 weight/tokenizer verification, unchanged-passage reuse,
  and a hash-vector fallback on the singular path.
- **The drift gate as a product surface.** `chamber verify --json`, the
  composite GitHub Action, `docs/CI_DRIFT_GATE.md`, and the Obsidian companion
  plugin (`docs/OBSIDIAN.md`).
- **Code awareness.** `chamber index-code`, Merkle + incremental MMR
  checkpoints with Ed25519 signing and append-only anchor logs, plus an
  optional SCIP consumer.
- **Debt.** Citation debt with a search-driven payment proposal
  (`pending → proposed_paid → paid`), operator waivers, and a paraphrase leg
  with asymmetry guards.
- **Isolation and MCP trust.** `bwrap`-backed sandbox proven confining in CI
  (`npm run probes:isolation`), plus per-tool MCP rug-pull pinning and OAuth
  PKCE flows.
- **Surfaces.** CLI, MCP server (stdio) + Claude Code plugin launcher, HTTP
  server with token auth and CORS allowlist, Slack/Discord/Telegram gateways.

## Open

`docs/KNOWN_LIMITATIONS.md` carries the standing limitations with what each
costs and what would fix it. What follows is only the subset that remains open:

**Needs a decision, not work**

- **The paraphrase threshold has no good value** (KL 17). 25 labelled pairs
  (`npm run calibrate:paraphrase`) show no FP-free cutoff exists between 0.50
  and 0.99. Real entailment checking needs NLI, not a better constant — that is
  a scope call.
- **Unfixable base-image CVEs** (KL 20). CI's `image` jobs build both
  Dockerfiles and fail on any HIGH/CRITICAL *with a fix available* (`0` today),
  while printing the unfixable Debian slim remainder. Moving to musl/Alpine or
  distroless would require proving the optional Python embedder path there.
- **CJK lexical retrieval** (KL 11). Measured at 7.5% recall under SQLite's
  `unicode61` tokenizer (English 95%, Arabic 100%); swapping tokenizers rebuilds
  every index for a small fraction of typical corpora.

**Needs measurement before it can be designed**

- **Retrieval quality has no corpus-level regression guard** (KL 12). There is
  a seeded golden set and a report-only runner (`npm run eval:retrieval`); it
  does not gate until it has enough signal to be fair.
- **Proper-noun conflict in the paraphrase leg.** Paraphrases legitimately drop
  names, so any proper-noun guard needs its own labelled set first.

**Work, when it is wanted**

- **Off-box checkpoint anchoring** (KL 3). Checkpoints are signed and logged
  locally; genuine externality requires an off-box anchor store.
- **Rename tracking** (KL 5/6). Document identity is `(root, relative path)`,
  so renaming a note duplicates rows rather than carrying pins across the new
  filename.
- **256-token embedder ceiling** (KL 15). Chunking keeps almost all passages
  under the MiniLM window, and truncation is now reported, but single
  unsplittable long runs still truncate at 256 tokens.

## Non-goals (unchanged)

No in-house compiler, no swarm theater, no "local = cloud quality" claims.

## Keeping this file honest

`npm run probes` is the gate; `npm test` is necessary and never sufficient.
When an item here ships, delete it from this file in the same commit.
