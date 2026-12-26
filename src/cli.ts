#!/usr/bin/env node
/**
 * Chamber minimal CLI — vertical slice
 *
 *   node --experimental-strip-types src/cli.ts turn "remember I prefer short answers"
 *   node --experimental-strip-types src/cli.ts status
 *   node --experimental-strip-types src/cli.ts queue
 *   node --experimental-strip-types src/cli.ts approve <writeId>
 *   node --experimental-strip-types src/cli.ts reject  <writeId> [note]
 *   node --experimental-strip-types src/cli.ts believe <type> <text>
 *
 * Demonstrates: spend meter, belief commit gates, skill/memory propose → workflow → queue.
 * No live LLM — turn uses deterministic heuristics so gates are the product.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import { openChamberDb } from "./db.ts";
import { corpusStats } from "./corpus.ts";
import {
  loadConfig,
  applyModelEnv,
  explainConfig,
  configPath,
  type ChamberConfig,
  type ResolvedSetting,
} from "./config.ts";
import { sha256, newId } from "./hash.ts";
import { commitBelief } from "./commit_belief.ts";
import { recordSpend, spendLastHours, formatSpendFooter } from "./spend.ts";
import {
  proposeWrite,
  decideWrite,
  listPendingQueue,
  markApplied,
  expireStalePending,
} from "./approvals.ts";
import { evaluateWorkflows } from "./approval_workflows.ts";
import { appendAudit } from "./audit.ts";
import {
  upsertDocument,
  searchVector,
  countDocuments,
  parseSearchArgs,
  lexicalQueryNotices,
  type VectorSourceKind,
  type ParsedSearchArgs,
  type LexicalSearchError,
} from "./vector.ts";
import {
  formatIngestLine,
  ingestDirectory,
  parseIngestArgs,
  type IngestSkipKind,
} from "./ingest.ts";
import { completeSync, syncCompletionAvailable } from "./model.ts";
import { enforceReplyContract } from "./contract.ts";
import { runAsk, stubDisclosure } from "./ask.ts";
import { JOB_LABEL, RELEASE_SUBDIR, SNAPSHOT_JOB_LABEL, pinRelease, systemLaunchctl } from "./release_pin.ts";
import {
  buildVerifyReport,
  findExcludedDocuments,
  findGoneDocuments,
  ingestRootStatus,
  countPinned,
  documentIdsOfFiles,
  forgetExcludedPinPaths,
  pruneDocuments,
} from "./pins.ts";
import { runExpiryJob } from "./expiry.ts";
import { indexCodeTree, searchCode } from "./code_index.ts";
import {
  listOpenDebts,
  proposeDebtPayment,
  proposeAllDebtPayments,
  confirmDebtPaid,
  waiveDebt,
} from "./debt.ts";
import { listTools, runTool, synthesizeTool, toolExecutionStatus } from "./tools.ts";
import { sandboxSelfTest, detectSandboxBackend } from "./sandbox.ts";
import {
  remember,
  listMemory,
  runMemoryDecay,
  runDreamCycle,
  listMemoryProposals,
  resolveMemoryProposal,
  type MemoryLayer,
} from "./memory.ts";
import {
  openDeliberation,
  getDeliberation,
  FACULTY_LABEL,
  workspaceGet,
  workspacePut,
  workspaceLock,
  workspaceUnlock,
} from "./faculty.ts";
import {
  ensureDefaultProfiles,
  listProfiles,
  getProfile,
  updateProfile,
} from "./profiles.ts";
import {
  startSession,
  appendMessage,
  searchSessions,
  listSessions,
} from "./sessions.ts";
import { addCronJob, listCronJobs, runDueCronJobs } from "./cron.ts";
import {
  registerSkill,
  listSkills,
  proposeLearnedSkill,
  listLearningProposals,
} from "./skills_registry.ts";
import { importSkillFile, importSkillDirectory } from "./skill_import.ts";
import { loadAndRegisterMcpFile } from "./mcp_bridge.ts";
import { ensureDefaultScope, createScope, listScopes, globalPosture, effectivePolicy } from "./scope.ts";
import { enqueueJob, processJobQueue, listJobs } from "./job_queue.ts";
import { getHarness, listHarnesses } from "./harness_adapter.ts";
import { pilotSummary } from "./pilot.ts";
import { runTry } from "./try_demo.ts";
import {
  mcpDiscover,
  mcpToolsList,
  mcpImportRemoteTools,
  mcpGatedCall,
  MCP_PROTOCOL_VERSION,
} from "./mcp_client.ts";
import {
  discoverMcpOAuth,
  loginInteractive,
  getStoredToken,
  deleteStoredToken,
} from "./mcp_oauth.ts";
import { statSync } from "node:fs";
import {
  ingestScipFile,
  findSymbol,
  queryCallers,
  queryCallees,
} from "./scip.ts";
import {
  buildCheckpointReceipt,
  compareCheckpoints,
  verifyCheckpointSignature,
  defaultCheckpointPath,
  verifyCheckpointPrefix,
  type SignedCheckpointReceipt,
} from "./checkpoint_export.ts";
import {
  exportCheckpointGuarded,
  verifyAgainstAnchors,
  defaultAnchorPath,
} from "./anchor.ts";
import { formatErrorChain } from "./error_chain.ts";
import type { DatabaseSync } from "node:sqlite";
import type { EpistemicType, CommittedPath } from "./types.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
let resolvedDbPath: string | null = null;
let loadedConfig: ChamberConfig | null = null;

const INGEST_USAGE =
  "usage: chamber ingest <path> [--exclude <name-or-path>]… " +
  "[--include-dotted] [--allow-unmatched-exclude]";

/**
 * Cap on individually-listed skips. The full list is always in the report;
 * a vault with thousands of attachments would otherwise bury the privacy
 * relevant lines (excluded, dotted, symlink-escaped) under image filenames.
 * The total count is printed unconditionally, so nothing goes unmentioned.
 */
const INGEST_SKIP_PRINT_LIMIT = 20;

/** Skip kinds that say something about the privacy boundary, printed first. */
const NOTABLE_SKIP_KINDS: ReadonlySet<IngestSkipKind> = new Set<IngestSkipKind>([
  "excluded",
  "dotted",
  "symlink_escape",
  "unreadable",
  "cycle",
]);

/**
 * Config-resolved path. Precedence: CHAMBER_DB > config file > default.
 *
 * By the time this runs, `main()` has already resolved `loadedConfig` (see
 * there for why that happens before `open()` rather than here) — so the
 * `loadConfig()` below normally just reuses that cached result, and this
 * function itself throwing is not the path a malformed config surfaces on.
 * An empty or whitespace-only CHAMBER_DB is treated as unset by config.ts's
 * envSetting(), so it falls through to the config file rather than
 * resolving to an empty path — an empty path is not a no-op, it is a
 * request node:sqlite honors as a private temp database that vanishes
 * silently when the process exits.
 */
function dbPath(): string {
  if (resolvedDbPath) return resolvedDbPath;
  loadedConfig ??= loadConfig();
  resolvedDbPath = loadedConfig.database;
  return resolvedDbPath;
}

/**
 * Open the resolved database.
 *
 * `openChamberDb` creates the parent directory, and on a location it cannot
 * use falls back to `/tmp/chamber.sqlite` then `:memory:` — announcing every
 * such redirect on stderr, naming both paths. This catch is the last one:
 * anything that reaches it (a corrupt database, a broken `sql/*.sql`) is a
 * failure `openChamberDb` deliberately refuses to relocate. Dropping into
 * `:memory:` here keeps a command from dying outright, but it must not do so
 * quietly — every write this run makes is discarded at exit, and `banner()`
 * would otherwise still print the durable path it never opened.
 *
 * `openChamberDb`'s own fallbacks needed the same treatment and were not
 * getting it. The `:memory:` leg below repoints `resolvedDbPath`, so `banner()`
 * follows the data; the `/tmp` leg inside `openChamberDb` updated nothing, so
 * stdout kept announcing the durable path while rows landed in
 * `/tmp/chamber.sqlite` and only stderr disagreed — which made
 * `chamber status 2>/dev/null` a confident lie. The `onRedirect` callback
 * closes that: wherever the data actually goes, that is what gets printed.
 */
function open(): DatabaseSync {
  const requested = dbPath();
  try {
    return openChamberDb(requested, (actual) => {
      resolvedDbPath = actual;
    });
  } catch (err) {
    process.stderr.write(
      `chamber: ERROR — could not open the database at ${requested}: ` +
        `${formatErrorChain(err).join("; ")}\n` +
        `chamber: refusing to fall back to :memory: (would mask corruption or drift).\n`,
    );
    process.exit(1);
  }
}

function banner(): void {
  console.log("Chamber · governable cognition kernel");
  console.log(`db: ${dbPath()}\n`);
}

function printSpend(db: DatabaseSync): void {
  const report = spendLastHours(db, 24);
  console.log(`💸 ${formatSpendFooter(report)}`);
  if (report.alert) {
    console.log(`⚠️  ${report.alert.message}`);
  }
}

function printQueue(db: DatabaseSync): void {
  expireStalePending(db);
  const q = listPendingQueue(db, 20);
  if (q.length === 0) {
    console.log("📋 pending queue: (empty)");
    return;
  }
  console.log(`📋 pending queue (${q.length}):`);
  for (const item of q) {
    console.log(
      `  · ${item.id}  ${item.target}/${item.action}  [${item.origin}]  ${item.subject}`,
    );
    if (item.reason) console.log(`      reason: ${item.reason}`);
  }
}

/** Heuristic turn — no LLM. Detects memory vs skill intent for gate demo. */
function runTurn(db: DatabaseSync, message: string): void {
  // Asked before anything is written. This routine commits an observation, opens
  // a session and queues writes long before it reaches `completeSync`, which
  // refuses the openai mode by design — so an openai-configured install used to
  // gain a belief row and then a stack trace, in that order. A precondition
  // checked after the write is not a precondition.
  const model = syncCompletionAvailable();
  if (!model.ok) {
    console.error(`chamber turn: ${model.reason}`);
    process.exitCode = 1;
    return;
  }

  const turnId = newId("trn");
  const sessionId =
    process.env.CHAMBER_SESSION ??
    startSession(db, { channel: "cli", title: message.slice(0, 48) });
  appendMessage(db, sessionId, "user", message, turnId);

  appendAudit(db, {
    category: "session",
    action: "turn_start",
    actor: "human",
    turnId,
    sessionId,
    detail: { message: message.slice(0, 200) },
  });

  // Expiry pass before the turn (cheap)
  const exp = runExpiryJob(db);
  if (exp.expired > 0) {
    console.log(`  ⏳ expiry job: ${exp.expired} belief(s) expired, ${exp.tickets} ticket(s)`);
  }

  console.log(`\n▶ turn ${turnId.slice(0, 12)}…`);
  console.log(`  user: ${message}`);

  const wantsMemory =
    /\b(remember|prefer|i am|i'm|my name|always|never)\b/i.test(message);
  const wantsSkill =
    /\b(skill|procedure|how to|workflow|when i ask)\b/i.test(message);
  const wantsBelief =
    /\b(believe|note that)\b/i.test(message) ||
    /\b(fact|commit)\s*:/i.test(message);

  // 1) Observation of the utterance (fast path — transcript-sourced)
  const obs = commitBelief(db, {
    type: "observation",
    text: `user said: ${message.slice(0, 240)}`,
    sources: [
      {
        kind: "transcript",
        refId: turnId,
        snapshotHash: sha256(message),
        provenance: "transcript",
      },
    ],
    authorFamily: "stub",
    sessionId,
    path: "fast",
    turnId,
  });
  if (obs.ok) {
    console.log(`  ✓ observation committed (${obs.beliefId?.slice(0, 12)}…)`);
  } else {
    console.log(`  ✗ observation: ${obs.status} — ${obs.reason}`);
  }

  // 2) Optional belief-typed commit (deep path) when user marks a fact
  if (wantsBelief) {
    const claim = message.replace(/^.*\b(believe|fact:|commit:)\s*/i, "").trim() || message;
    const bel = commitBelief(db, {
      type: "belief",
      text: claim,
      sources: [], // unsourced → mints citation debt (demo)
      authorFamily: "stub",
      sessionId,
      path: "deep",
      turnId,
    });
    if (bel.ok) {
      console.log(`  ✓ belief committed (${bel.beliefId?.slice(0, 12)}…) — check debts if unsourced`);
    } else {
      console.log(`  ✗ belief: ${bel.status} — ${bel.reason}`);
    }
  }

  // 3) Memory preference → proposeWrite (approvals default ON + workflow)
  if (wantsMemory) {
    const q = proposeWrite(db, {
      target: "memory",
      action: "add",
      subject: "user_preference",
      payload: {
        stakes: "routine",
        text: message.slice(0, 300),
      },
      origin: "foreground",
      authorFamily: "stub",
      reason: "user stated preference in turn",
    });
    if (q.status === "queued") {
      const wf = evaluateWorkflows(db, q.writeId);
      console.log(
        `  → memory write queued ${q.writeId.slice(0, 14)}…  workflow=${wf.applied}`,
      );
      if (wf.applied === "auto_approve") {
        markApplied(db, q.writeId);
        console.log(`  ✓ auto-approved & marked applied`);
      }
    } else if (q.status === "applied_immediate") {
      console.log(`  → memory write applied immediately (${q.writeId.slice(0, 14)}…)`);
    } else {
      console.log(`  ✗ memory write: ${q.status} ${"reason" in q ? q.reason : ""}`);
    }

    recordSpend(db, {
      channel: "memory_fork",
      model: "stub-local",
      inputTokens: 40,
      outputTokens: 10,
      costUsd: 0.0001,
      turnId,
      sessionId,
    });
  }

  // 4) Skill intent → proposeWrite (background-style create stays human)
  if (wantsSkill) {
    const q = proposeWrite(db, {
      target: "skill",
      action: "create",
      subject: `skill_from_turn_${turnId.slice(0, 8)}`,
      payload: {
        body: `# Skill draft\n\nDerived from: ${message.slice(0, 200)}\n`,
        stakes: "routine",
      },
      origin: "foreground",
      authorFamily: "stub",
      reason: "user asked for a reusable procedure",
    });
    if (q.status === "queued") {
      const wf = evaluateWorkflows(db, q.writeId);
      console.log(
        `  → skill create queued ${q.writeId.slice(0, 14)}…  workflow=${wf.applied}`,
      );
    } else {
      console.log(`  ✗ skill write: ${JSON.stringify(q)}`);
    }
  }

  // Model completion — always meters spend inside completeSync
  const completion = completeSync(db, {
    messages: [
      {
        role: "system",
        content:
          "You are Chamber. Prefer observations over assertions. Mark uncertainty explicitly.",
      },
      { role: "user", content: message },
    ],
    channel: "chat",
    turnId,
    sessionId,
    userText: message,
  });

  console.log(`\n  assistant (${completion.model}): ${completion.text}\n`);

  // Evidence completion contract on the reply
  const contract = enforceReplyContract(db, completion.text, {
    sessionId,
    turnId,
    strict: process.env.CHAMBER_STRICT_CONTRACT === "1",
  });
  for (let i = 0; i < contract.results.length; i++) {
    const r = contract.results[i]!;
    const c = contract.claims[i]!;
    if (c.kind === "chatter") continue;
    // UNSUPPORTED is neither a pass nor a refusal: the claim is recorded and
    // nothing holds it up. It must not borrow ✓, which reads as endorsement.
    const mark =
      r.status === "ALLOWED"
        ? "✓"
        : r.status === "DEBT"
          ? "◇"
          : r.status === "APORIA"
            ? "○"
            : r.status === "UNSUPPORTED"
              ? "⚠"
              : r.status === "HEADING"
                ? "·"
                : "✗";
    console.log(
      `  ${mark} contract ${c.kind}/${r.status}${r.reason ? ` — ${r.reason}` : ""}`,
    );
  }

  appendMessage(db, sessionId, "assistant", completion.text, turnId);
  appendAudit(db, {
    category: "session",
    action: "turn_end",
    actor: "system",
    turnId,
    sessionId,
    detail: {
      model: completion.model,
      spendId: completion.spendId,
      contract: contract.results.map((r) => r.status),
    },
  });

  printSpend(db);
  console.log();
  printQueue(db);
}

function cmdBelieve(db: DatabaseSync, type: string, text: string): void {
  const allowed: EpistemicType[] = [
    "observation",
    "inference",
    "belief",
    "commitment",
    "unknown",
    "defeater",
  ];
  if (!allowed.includes(type as EpistemicType)) {
    console.error(`type must be one of: ${allowed.join(", ")}`);
    process.exitCode = 1;
    return;
  }
  const path: CommittedPath =
    type === "observation" || type === "inference" ? "fast" : "deep";
  const sources =
    type === "observation" || type === "inference"
      ? [
          {
            kind: "transcript" as const,
            refId: "cli",
            snapshotHash: sha256(text),
          },
        ]
      : [];

  const r = commitBelief(db, {
    type: type as EpistemicType,
    text,
    sources,
    authorFamily: "cli",
    path,
  });
  if (r.ok) {
    console.log(`committed ${type} ${r.beliefId}`);
  } else {
    console.log(`${r.status}: ${r.reason}`);
    process.exitCode = 1;
  }
  printSpend(db);
}

/** Resolve full pending_write id from exact or unique prefix. */
function resolveWriteId(db: DatabaseSync, prefix: string): string | null {
  const exact = db
    .prepare(`SELECT id FROM pending_write WHERE id = ?`)
    .get(prefix) as { id: string } | undefined;
  if (exact) return exact.id;
  const rows = db
    .prepare(`SELECT id FROM pending_write WHERE id LIKE ?`)
    .all(`${prefix}%`) as { id: string }[];
  if (rows.length === 1) return rows[0]!.id;
  return null;
}

function cmdApprove(db: DatabaseSync, writeId: string): void {
  const id = resolveWriteId(db, writeId);
  if (!id) {
    console.error(`write not found (or prefix ambiguous): ${writeId}`);
    process.exitCode = 1;
    return;
  }
  const d = decideWrite(db, id, "approved", "human", "cli approve");
  if (!d.ok) {
    console.error(d.reason);
    process.exitCode = 1;
    return;
  }
  const applied = markApplied(db, id);
  if (!applied.ok) {
    console.error(applied.reason);
    process.exitCode = 1;
    return;
  }
  console.log(`approved + applied ${id}`);
  printQueue(db);
}

function cmdReject(db: DatabaseSync, writeId: string, note?: string): void {
  const id = resolveWriteId(db, writeId);
  if (!id) {
    console.error(`write not found (or prefix ambiguous): ${writeId}`);
    process.exitCode = 1;
    return;
  }
  const d = decideWrite(db, id, "rejected", "human", note ?? "cli reject");
  if (!d.ok) {
    console.error(d.reason);
    process.exitCode = 1;
    return;
  }
  console.log(`rejected ${id}`);
  printQueue(db);
}

function cmdStatus(db: DatabaseSync): void {
  banner();
  const beliefs = db.prepare(`SELECT COUNT(*) AS c FROM belief`).get() as { c: number };
  const debts = db
    .prepare(
      `SELECT COUNT(*) AS c FROM citation_debt WHERE status IN ('pending','proposed_paid')`,
    )
    .get() as { c: number };
  const holds = db
    .prepare(`SELECT COUNT(*) AS c FROM skill_holds WHERE released_at IS NULL`)
    .get() as { c: number };
  const audits = db.prepare(`SELECT COUNT(*) AS c FROM audit_event`).get() as {
    c: number;
  };
  const docs = countDocuments(db);
  console.log(`beliefs: ${beliefs.c}`);
  console.log(`open citation debts: ${debts.c}`);
  console.log(`open skill holds: ${holds.c}`);
  console.log(`audit events: ${audits.c}`);
  console.log(`vector documents: ${docs}`);
  console.log();
  printSpend(db);
  console.log();
  printQueue(db);
}

function cmdIndex(
  db: DatabaseSync,
  kind: string,
  title: string,
  body: string,
  ref?: string,
): void {
  const kinds: VectorSourceKind[] = [
    "vault_page",
    "x_tweet",
    "transcript",
    "note",
    "skill",
    "other",
  ];
  if (!kinds.includes(kind as VectorSourceKind)) {
    console.error(`kind must be one of: ${kinds.join(", ")}`);
    process.exitCode = 1;
    return;
  }
  const r = upsertDocument(db, {
    sourceKind: kind as VectorSourceKind,
    sourceRef: ref,
    title: title || undefined,
    body,
  });
  console.log(
    `${r.replaced ? "REPLACED" : "indexed"} ${r.id}  model=${r.model} dims=${r.dims}`,
  );
  if (r.replaced) {
    console.log(
      "  ↳ this ref already held a passage; its previous text is gone." +
        " Any belief pinned to it will now report drift.",
    );
  }
  console.log(`corpus size: ${countDocuments(db)}`);
}

/**
 * `chamber corpus` — what is actually in the index.
 *
 * This exists because there was no way to find out. A first real ingest of a
 * personal vault produced a corpus that was **98.6% exported chat transcripts**
 * — 28,010 of 28,414 passages — and a later one was 9.5% a vendored third-party
 * source tree. Neither was a crash. Retrieval worked, pins verified, and every
 * answer was drawn from the wrong material. Both were found only by running
 * count queries by hand.
 *
 * A citation gate cannot catch this. The transcripts genuinely say what a
 * citation claims they say, so the gate correctly passes them; the defect is
 * upstream, in what was indexed at all. So the corpus needs to be *legible*,
 * and the top contributors are what make an accident like that obvious in one
 * line rather than after an afternoon of SQL.
 *
 * Grouped by the first path segment of `source_ref`, which is root-relative —
 * that is the granularity an `--exclude` operates on, so the output reads as a
 * list of things you could act on.
 */
function cmdCorpus(db: DatabaseSync): void {
  const s = corpusStats(db);

  if (s.passages === 0) {
    console.log("corpus is empty — run `chamber ingest`");
    return;
  }

  const kb = (n: number): string => `${Math.round(n / 1024).toLocaleString()} KB`;

  console.log(
    `${s.passages.toLocaleString()} passages · ${s.files.toLocaleString()} files · ` +
      `${kb(s.bytes)} · ${(s.passages / s.files).toFixed(1)} passages/file`,
  );

  // Citability is not cosmetic: only kinds with a registered pin formula can be
  // retrieved by `ask` at all, so a corpus full of an uncitable kind is a
  // corpus that answers nothing.
  console.log(
    `\nby kind: ${s.byKind.map((k) => `${k.kind} ${k.passages.toLocaleString()}`).join(" · ")}` +
      (s.byKind.some((k) => k.kind !== "vault_page")
        ? "\n  only vault_page is citable — other kinds are searchable but `ask` will not retrieve them"
        : ""),
  );

  console.log(`\ntop contributors (first path segment, what --exclude matches):`);
  for (const g of s.groups.slice(0, 12)) {
    const share = ((g.passages / s.passages) * 100).toFixed(1);
    const bar = "█".repeat(
      Math.max(1, Math.round((g.passages / s.groups[0]!.passages) * 22)),
    );
    console.log(
      `  ${String(share).padStart(5)}%  ${bar.padEnd(22)}  ` +
        `${g.passages.toLocaleString().padStart(7)} passages  ` +
        `${String(g.files).padStart(5)} files  ${g.name}`,
    );
  }
  if (s.groups.length > 12) {
    const rest = s.groups.slice(12).reduce((a, g) => a + g.passages, 0);
    console.log(
      `         …and ${s.groups.length - 12} more, ${rest.toLocaleString()} passages`,
    );
  }

  // A single file contributing hundreds of passages is the signature of the
  // failure above: a 1.5 MB chat export chunks into ~600 passages where an
  // ordinary note produces ~25.
  if (s.fattest.length > 0) {
    console.log(
      `\nunusually large files (median is ${s.medianPassagesPerFile} passages):`,
    );
    for (const f of s.fattest) {
      console.log(`  ${String(f.passages).padStart(6)} passages  ${f.file}`);
    }
    console.log("  a file far above the median is usually an export, not a note");
  }
}

function cmdSearch(db: DatabaseSync, args: ParsedSearchArgs): void {
  const { query, hybrid, exact } = args;
  if (hybrid) {
    for (const n of lexicalQueryNotices(query)) {
      console.error(`warning: ${n.message}`);
    }
  }
  let degraded: LexicalSearchError | undefined;
  const hits = searchVector(db, query, {
    k: 5,
    minScore: 0.01,
    lexical: hybrid
      ? {
          query,
          mode: exact ? "phrase" : "terms",
          require: exact,
        }
      : undefined,
    // A search that quietly stopped being hybrid is a search whose result the
    // operator would misread as "the corpus does not contain it".
    onLexicalError: (e) => {
      degraded = e;
    },
  });
  if (degraded) {
    console.error(
      `warning: keyword leg unavailable, ranking on vectors alone — ${degraded.message}`,
    );
  }
  if (hits.length === 0) {
    console.log("no hits");
    return;
  }
  const mode = exact ? "exact" : hybrid ? "hybrid" : "semantic";
  console.log(`search[${mode}]: "${query}" (${hits.length} hits)`);
  for (const h of hits) {
    const preview = h.body.slice(0, 100).replace(/\n/g, " ");
    const detail =
      h.fusedScore === undefined
        ? ""
        : `  (cos=${h.score.toFixed(3)} lex=${(h.lexicalScore ?? 0).toFixed(3)} via=${h.retrievedBy})`;
    console.log(
      `  ${(h.fusedScore ?? h.score).toFixed(4)}  [${h.sourceKind}]  ${h.title ?? h.documentId}${detail}`,
    );
    console.log(`           ${preview}${h.body.length > 100 ? "…" : ""}`);
    console.log(`           snap=${h.snapshotHash.slice(0, 12)}…`);
  }
}

/**
 * `chamber init` — write a starter config file.
 *
 * Deliberately does not depend on `loadConfig()`/`explainConfig()` succeeding
 * first, and never opens the database: `init` exists to create or repair the
 * file those two read, so a broken (or absent) config must never stand in
 * its own way, and a command whose only job is writing one JSON file has no
 * business creating `~/.local/share/chamber/chamber.sqlite` as a side effect
 * of being asked to write a config. (See the dispatch in `main()`, which
 * routes this — and `cmdConfig` — around the loadConfig()/open() prelude for
 * exactly that reason.)
 *
 * No field here can hold an API key: CHAMBER_API_KEY is env-only, read by
 * src/model.ts and nowhere else, and the starter only ever sets
 * `model.base` — which is the one field that could *send* that key
 * somewhere, and is therefore restricted to this machine when it comes from
 * a file (see `assertFileBaseIsLocal` in src/config.ts). The loopback
 * starter below is written for that reason as much as for local-first
 * defaults. `model.name` is left unset rather than `""` — config.ts
 * rejects a *present but blank* string the same way it rejects a blank
 * `database` (see parseModel/parseDatabase in src/config.ts), so writing
 * `name: ""` here would hand the user a config that fails validation the
 * moment anything else — including this file's own `config show` — reads it.
 */
function cmdInit(rest: string[]): void {
  const target = configPath();
  const force = rest.includes("--force");
  if (existsSync(target) && !force) {
    console.error(`config already exists: ${target}`);
    console.error("  pass --force to overwrite it");
    process.exitCode = 1;
    return;
  }
  mkdirSync(dirname(target), { recursive: true });
  // `mode` is written as `openai` because the starter also writes a base. The
  // alternative — omitting it and inheriting the `stub` default — is what made
  // a fully configured Chamber answer from canned strings while reporting a
  // live base and model name. A starter that names a server nobody is running
  // yet fails with a connection error on the first `ask`, which is loud,
  // specific and fixable; silent stub answers are none of those.
  const starter: ChamberConfig = {
    database: join(homedir(), ".local", "share", "chamber", "chamber.sqlite"),
    model: { base: "http://127.0.0.1:8087/v1", mode: "openai" },
    ingest: [],
  };
  writeFileSync(target, `${JSON.stringify(starter, null, 2)}\n`);
  console.log(`wrote ${target}`);
  console.log("  set model.name, then add ingest roots with their excludes");
  console.log("  API keys are read from CHAMBER_API_KEY, never from this file");
  console.log("  a loopback model.base needs no key; a remote one requires it");
  console.log(
    "  model.base here must stay on this machine; for a remote one, " +
      "export CHAMBER_API_BASE",
  );
  console.log(
    '  model.mode is "openai" (talks to model.base) or "stub" (canned replies)',
  );
  console.log("  run `chamber config show` to see what is in effect");
}

/**
 * `chamber config show` — print every resolved setting and where it came
 * from.
 *
 * `explainConfig()` now validates exactly as strictly as `loadConfig()` (see
 * `parseFile` in src/config.ts) and throws on a malformed file instead of
 * reporting a config as healthy that Chamber could not actually load. A
 * broken config is exactly the situation someone runs `config show` to
 * diagnose, so that throw is caught here and turned into a message naming
 * the file and the problem — never a bare stack trace escaping to the
 * terminal. `formatErrorChain` renders `name: message`, never `.stack`, so
 * this cannot leak one either. Like `cmdInit`, this never opens the database.
 */
function cmdConfig(rest: string[]): void {
  if (rest[0] !== "show") {
    console.error("usage: chamber config show");
    process.exitCode = 1;
    return;
  }
  let rows: ResolvedSetting[];
  try {
    rows = explainConfig();
  } catch (err) {
    console.error(
      `chamber: cannot show config — ${formatErrorChain(err).join("; ")}`,
    );
    console.error("  fix the file, or run `chamber init --force` to replace it");
    process.exitCode = 1;
    return;
  }
  for (const row of rows) {
    const conflict = row.conflict ? `  (config says ${row.conflict})` : "";
    console.log(`  ${row.key} = ${row.value}   [from ${row.source}]${conflict}`);
  }
}

/**
 * `chamber pin <tag>`: keep ~/.local/share/chamber-release detached at a
 * release tag and point the 08:30 job at it. See src/release_pin.ts. Like
 * `init` and `config show`, this runs before config load and never opens the
 * database. It touches neither, and it must work when either is broken.
 */
function cmdPin(rest: string[]): number {
  const tag = rest[0];
  if (rest.length !== 1 || tag === undefined) {
    console.error("usage: chamber pin <tag>");
    return 1;
  }
  const r = pinRelease({
    tag,
    sourceRoot: join(dirname(fileURLToPath(import.meta.url)), ".."),
    releaseDir: join(homedir(), RELEASE_SUBDIR),
    plistPath: join(homedir(), "Library", "LaunchAgents", `${JOB_LABEL}.plist`),
    snapshotPlistPath: join(homedir(), "Library", "LaunchAgents", `${SNAPSHOT_JOB_LABEL}.plist`),
    launchctl: systemLaunchctl,
  });
  for (const line of r.out) console.log(line);
  for (const line of r.err) console.error(line);
  return r.code;
}

function help(): void {
  console.log(`Chamber CLI — minimal vertical slice

Usage:
  init [--force]                     write a starter config file
  config show                        print every setting and where it came from
  pin <tag>                          run the 08:30 job from a release checkout at that tag
  --version                          print the version (works with a broken config)
  chamber turn "<message>"     Run one gated turn (stub model)
  chamber status               Spend + queue + counts
  chamber queue                List pending writes
  chamber mcp                  Serve chamber_ask/verify/corpus over stdio (MCP)
  chamber approve <writeId>    Human-approve + apply
  chamber reject  <writeId>    Human-reject
  chamber believe <type> <text>
      types: observation|inference|belief|commitment|unknown|defeater
  chamber index <kind> <title> <body> [ref]
      kinds: vault_page|x_tweet|transcript|note|skill|other
      Only vault_page is citable: every other kind is searchable but has no
      registered pin formula, so 'chamber ask' will not retrieve it and a
      claim can never be supported by it.
  chamber ingest <path> [--exclude <name-or-path>]… [--include-dotted]
                        [--allow-unmatched-exclude]
      Load a directory of .md/.markdown/.mdx files into the corpus (vault_page).
      --exclude prunes any path segment (or root-relative path) matching the
      pattern, case-insensitively, at any depth. A pattern that matches
      nothing aborts the run — quote multi-word names. Dotted entries
      (.trash, .obsidian) and symlinks leaving the root are skipped.
  chamber ingest                     (no path) ingest every root listed in the
                        config file's ingest array, honoring each root's own
                        exclude list. This is the form the scheduled job runs.
                        Run 'chamber config show' to see the configured roots.
  chamber corpus                     what is in the index, and what dominates it
      Grouped by first path segment -- the granularity --exclude matches -- so an
      accidentally ingested export folder is one line rather than an afternoon
      of SQL. Flags files far above the median passage count, which is what an
      exported chat log looks like next to an ordinary note.
  chamber search [--exact|--semantic] <query>   Hybrid (vector + FTS5) search
      Hybrid is the default: results are the union of the two legs, ranked by
      0.7*cosine + 0.3*(share of the query's idf mass this passage contains).
      A passage found by both legs generally outranks one found by either.
      --exact  narrows to passages containing the query as a literal phrase.
      --semantic  turns the keyword leg off (vector similarity only).
  chamber ask "<question>" [--strict] [--exact|--semantic]
                                             answer from the corpus with verified pins
      The model is shown passages numbered [1]..[k] and cites those numbers;
      index→document and document→hash mapping happen locally, so it can
      neither invent a document id nor supply a snapshot hash. Each claim is
      gated on its own citations. --strict refuses an unsourced assertion
      instead of committing it with citation debt. Retrieval is hybrid by
      default; --exact / --semantic mean what they mean for 'search'.
  chamber verify [--since <ISO date>] [--json]   re-check stored pins against the corpus
      A pin is written when a belief commits; the corpus can move after that
      (an edited, re-ingested note). verify re-derives every stored pin from
      the corpus as it is now and reports what no longer matches — it never
      mutates a belief or the corpus. Exits non-zero exactly when a belief
      has no verified support left, so it is safe to run as a scheduled
      health check. --since limits the scan to beliefs committed on or after
      that date.
  chamber expiry                   Run belief expiry job

Env (each overrides the matching config file setting):
  CHAMBER_MODEL=stub|openai        default stub -- stub answers from canned
      strings and never contacts a server, so set model.mode in the config
      (or this) before trusting an answer. chamber config show prints which
      mode is live.
  CHAMBER_API_BASE / CHAMBER_API_MODEL    config: model.base / model.name
  CHAMBER_API_KEY                  required only for a non-loopback base;
      read from the environment alone, never from the config file
  CHAMBER_STRICT_CONTRACT=1        refuse unsourced assertions
  CHAMBER_DB                       sqlite path -- config: database
  CHAMBER_CONFIG                   config file path
  CHAMBER_SESSION                  session id (default: cli)

Examples:
  chamber turn "remember I prefer short answers"
  chamber index note "AED" "User base currency is AED (UAE dirham)."
  chamber search "currency UAE"
  chamber search --exact "revealed preference"
`);
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === "help" || cmd === "-h" || cmd === "--help") {
    help();
    return;
  }

  // Before any config load: "what version is this" gets asked most when
  // something is broken, and a broken config must not stop the answer.
  // `../package.json` resolves from src/ in a clone and from dist/ in the
  // published tarball alike.
  if (cmd === "--version" || cmd === "-v" || cmd === "version") {
    const pkg = JSON.parse(
      readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../package.json"), "utf8"),
    ) as { version: string };
    console.log(pkg.version);
    return;
  }

  // `init` and `config show` exist to create or diagnose the file the block
  // below loads, so neither may depend on that load succeeding first:
  // routed through it, a broken config would block `init --force` from ever
  // reaching the fix, and `config show`'s own legible, file-naming error
  // (see cmdConfig) would never fire — the generic top-level handler at the
  // bottom of this file would print instead. Both return here, and neither
  // opens the database (see cmdInit's and cmdConfig's doc comments).
  if (cmd === "try") {
    // Before loadConfig()/open(), exactly like `init` and `config`: the whole
    // point is that it runs on a machine with no config and no database.
    process.exitCode = runTry({ keep: rest.includes("--keep") });
    return;
  }

  if (cmd === "mcp") {
    // Also before loadConfig()/open(): the MCP server resolves config itself
    // on its first tool call, and directory checkers introspect it on
    // machines with no config or database at all. Anything printed to stdout
    // here would corrupt the JSON-RPC stream, which is why this hands over
    // stdio bare. The import attaches the server's stdin listeners, and they
    // keep the process alive after main() returns.
    await import("./mcp_server.ts");
    return;
  }

  if (cmd === "init") {
    cmdInit(rest);
    return;
  }
  if (cmd === "config") {
    cmdConfig(rest);
    return;
  }
  if (cmd === "pin") {
    process.exitCode = cmdPin(rest);
    return;
  }

  // Resolved here, before open() — deliberately, not just "somewhere before
  // the switch". open() wraps its database open in a try/catch that falls
  // back to an in-memory database on any failure. Placed after open()
  // instead, a malformed config would still exit non-zero, but only by
  // accident: dbPath()'s loadConfig() call (made from inside open()'s try)
  // would throw first and be swallowed by that catch-all, silently opening
  // a throwaway :memory: db with a full schema applied and nothing that
  // will ever use it — then this same loadConfig() call would run again
  // (loadedConfig is still null; the failed assignment never completed) and
  // throw a second time, this time unguarded, which is what would actually
  // reach `main().catch` below. That "works" but only because open()'s catch
  // happens to be a blind catch-all and loadedConfig happens to stay unset
  // after a failed load — verified by moving this block after open() and
  // confirming the malformed-config test still passed, for exactly that
  // reason. Loading config here removes the dependency on that coincidence:
  // dbPath() then always finds loadedConfig already resolved, a bad config
  // throws exactly once, and open()'s catch is left doing only what it says
  // — falling back on a genuine disk I/O error opening the resolved path,
  // not laundering an unrelated config error into a silent :memory:.
  //
  // The model layer reads its base, name and mode from the environment
  // directly; applyModelEnv is what puts config there. See its doc comment —
  // an entrypoint that skips it answers from the stub without saying so.
  loadedConfig ??= loadConfig();
  applyModelEnv(loadedConfig);

  const db = open();

  switch (cmd) {
    case "turn": {
      const msg = rest.join(" ").trim();
      if (!msg) {
        console.error("usage: chamber turn \"<message>\"");
        process.exitCode = 1;
        return;
      }
      banner();
      runTurn(db, msg);
      break;
    }
    case "status":
      cmdStatus(db);
      break;
    case "queue":
      banner();
      printQueue(db);
      break;
    case "approve": {
      if (!rest[0]) {
        console.error("usage: chamber approve <writeId>");
        process.exitCode = 1;
        return;
      }
      cmdApprove(db, rest[0]);
      break;
    }
    case "reject": {
      if (!rest[0]) {
        console.error("usage: chamber reject <writeId> [note]");
        process.exitCode = 1;
        return;
      }
      cmdReject(db, rest[0], rest.slice(1).join(" ") || undefined);
      break;
    }
    case "believe": {
      const type = rest[0];
      const text = rest.slice(1).join(" ").trim();
      if (!type || !text) {
        console.error("usage: chamber believe <type> <text>");
        process.exitCode = 1;
        return;
      }
      cmdBelieve(db, type, text);
      break;
    }
    case "index": {
      const kind = rest[0];
      const title = rest[1];
      const body = rest[2];
      const ref = rest[3];
      if (!kind || !body) {
        console.error("usage: chamber index <kind> <title> <body> [ref]");
        process.exitCode = 1;
        return;
      }
      cmdIndex(db, kind, title ?? "", body, ref);
      break;
    }
    case "ingest": {
      // Shared by both the configured-roots loop and the explicit-path call
      // below, so a configured root is reported — skips included — exactly
      // as an explicit path would be. That parity matters beyond cosmetics:
      // Task 6 runs this unattended from launchd, and a scheduled log an
      // operator only skims after the fact must read the same as a manual
      // run they watched live.
      const runOne = (
        path: string,
        opts: { exclude: string[]; includeDotted: boolean; requireExcludeMatch: boolean },
      ): boolean => {
        const r = ingestDirectory(db, path, opts);
        // An exclude that matched nothing aborts the run before anything is
        // stored: on a privacy control a no-op pattern is a typo far more
        // often than an intent, and a warning buried in output is not a
        // control.
        if (r.aborted) {
          console.error(`ingest refused: ${r.abortReason}`);
          console.error(
            r.abortKind === "unmatched_exclude"
              ? "  nothing was ingested. Fix the pattern, or pass --allow-unmatched-exclude to proceed anyway."
              : "  nothing was ingested. Fix the pattern.",
          );
          return false;
        }
        console.log(formatIngestLine(r, path));
        // stderr, not stdout: a scheduled run greps its log for surprises, and
        // "the fast path silently became the slow path" is one. Kept passages
        // stay on their existing vector; passages the fallback wrote may be
        // hash vectors until the next run. The per-passage path degrades
        // instead of throwing — so this is a warning, not a failure.
        if (r.embedFallback) {
          console.error(
            `  [embed_fallback] batch embedder failed; fell back to per-passage embedding: ${r.embedFallback}`,
          );
        }
        // stderr for the same reason as embed_fallback: it is a surprise worth
        // grepping for. Truncation at the model's trained length is correct,
        // so this is not a failure — but a passage that lost its second half
        // is indexed as something the note does not say, and nothing else in
        // the run reports it. KNOWN_LIMITATIONS 15.
        if (r.truncated) {
          const t = r.truncated;
          console.error(
            `  [truncated] ${t.passages} passage(s) embedded this run exceeded ` +
              `the embedder's ${t.limit}-token limit; ${t.tokensDropped} token(s) ` +
              `dropped, longest input ${t.longest} tokens. They were indexed ` +
              `from their first ${t.limit} tokens only — split the notes if ` +
              `their tails need to be findable.`,
          );
        }
        // A shrunken note's stale passages are deleted rather than left to keep
        // answering from content the note no longer holds. That is a corpus
        // deletion, so it is reported rather than done quietly.
        if (r.removed > 0) {
          console.log(
            `  removed ${r.removed} stale passage(s) from notes that shrank`,
          );
        }
        for (const e of r.excludes) {
          console.log(
            `  exclude ${e.raw} → pruned ${e.matched} entr${e.matched === 1 ? "y" : "ies"}`,
          );
        }
        if (r.unmatchedExcludes.length > 0) {
          console.error(
            `  ⚠ --exclude matched nothing: ${r.unmatchedExcludes.join(", ")} (allowed via --allow-unmatched-exclude)`,
          );
        }
        if (r.skipped.length > 0) {
          // Privacy-relevant skips first, then the rest, so a vault full of
          // attachments cannot push an escaping symlink off the bottom.
          const ranked = [
            ...r.skipped.filter((s) => NOTABLE_SKIP_KINDS.has(s.kind)),
            ...r.skipped.filter((s) => !NOTABLE_SKIP_KINDS.has(s.kind)),
          ];
          console.log(`  skipped ${ranked.length} entr${ranked.length === 1 ? "y" : "ies"}:`);
          for (const s of ranked.slice(0, INGEST_SKIP_PRINT_LIMIT)) {
            console.log(`    [${s.kind}] ${s.path}: ${s.reason}`);
          }
          const hidden = ranked.length - INGEST_SKIP_PRINT_LIMIT;
          if (hidden > 0) console.log(`    … and ${hidden} more`);
        }
        for (const c of r.collisions) {
          console.error(
            `  ⚠ cross-root collision on ${c.sourceRef}: already ingested from ${c.existingRoots.join(", ")} — stored as a separate document, not overwritten`,
          );
        }
        return true;
      };

      // Bare `chamber ingest` — and only bare — takes the configured roots.
      //
      // This used to ask "is any argument not `--`-prefixed?", which answered
      // no for `chamber ingest --exclude=public`: the configured-roots branch
      // ran, the exclude was dropped without a word, `public/` was ingested,
      // and the output read like a clean success at exit 0.
      // `--include-dotted`, `--allow-unmatched-exclude` and `--totally-bogus`
      // were all swallowed the same way — the last command path that did not
      // reject unknown flags, and the privacy-relevant one, repeating the
      // shape of the historical bug `parseIngestArgs` documents.
      //
      // Refusing rather than applying them, because there is no honest way to
      // apply them: excludes are per-root in the config file, and a single
      // CLI `--exclude` spread across N roots has no defined meaning —
      // `--allow-unmatched-exclude` would have to guess between "unmatched
      // against every root" and "against any", and both guesses silently
      // weaken a privacy control. Any argument at all therefore selects the
      // explicit-path form, whose parser already rejects an unknown flag and
      // a missing path out loud.
      if (rest.length === 0) {
        // Reuse the config `main()` already resolved rather than parsing the
        // file a second time: this used to call loadConfig() directly, which
        // re-ran the JSON parse plus a realpath/stat pass over every
        // configured root — paid twice on every scheduled run for no reason,
        // since loadedConfig is already the answer. The non-null assertion
        // is sound because every path into this case runs after `main()`'s
        // unconditional `loadedConfig ??= loadConfig()`; "init" and "config"
        // are the only commands that skip that prelude, and neither reaches
        // this switch at all — both return before it.
        const cfg = loadedConfig!;
        if (cfg.ingest.length === 0) {
          console.error("ingest: no path given and no roots configured");
          console.error("  add roots to the config file, or pass a path");
          console.error("  run `chamber config show` to find the config file");
          process.exitCode = 1;
          break;
        }
        let allOk = true;
        for (const entry of cfg.ingest) {
          if (!existsSync(entry.root)) {
            console.error(`  skipped ${entry.root}: does not exist`);
            allOk = false;
            continue;
          }
          if (
            !runOne(entry.root, {
              exclude: entry.exclude,
              includeDotted: false,
              requireExcludeMatch: true,
            })
          ) {
            allOk = false;
          }
        }
        if (!allOk) process.exitCode = 1;
        break;
      }

      const parsed = parseIngestArgs(rest);
      if (!parsed.ok) {
        console.error(`ingest: ${parsed.error}`);
        console.error(INGEST_USAGE);
        process.exitCode = 1;
        break;
      }
      if (
        !runOne(parsed.path, {
          exclude: parsed.exclude,
          includeDotted: parsed.includeDotted,
          requireExcludeMatch: !parsed.allowUnmatchedExclude,
        })
      ) {
        process.exitCode = 1;
      }
      break;
    }
    case "corpus": {
      cmdCorpus(db);
      break;
    }
    case "search": {
      const parsed = parseSearchArgs(rest);
      if (!parsed.ok) {
        console.error(`search: ${parsed.error}`);
        console.error("usage: chamber search [--exact|--semantic] <query>");
        process.exitCode = 1;
        return;
      }
      cmdSearch(db, parsed);
      break;
    }
    case "ask": {
      const strict = rest.includes("--strict");
      // A mistyped `--stict` must not silently answer in lax mode: --strict is
      // the control that turns an unsourced assertion from minted debt into a
      // refusal, so swallowing an unrecognised flag disables a gate quietly.
      // Same rule `ingest` already applies to its own flags.
      const exact = rest.includes("--exact");
      const semantic = rest.includes("--semantic");
      const known = ["--strict", "--exact", "--semantic"];
      const unknown = rest.filter(
        (a) => a.startsWith("--") && !known.includes(a),
      );
      if (unknown.length > 0) {
        console.error(`ask: unknown flag(s): ${unknown.join(", ")}`);
        console.error(
          'usage: chamber ask "<question>" [--strict] [--exact|--semantic]',
        );
        process.exitCode = 1;
        break;
      }
      if (exact && semantic) {
        console.error(
          "ask: --semantic and --exact contradict: --exact is a lexical filter",
        );
        process.exitCode = 1;
        break;
      }
      const q = rest
        .filter((a) => !a.startsWith("--"))
        .join(" ")
        .trim();
      if (!q) {
        console.error(
          'usage: chamber ask "<question>" [--strict] [--exact|--semantic]',
        );
        process.exitCode = 1;
        break;
      }
      const r = await runAsk(db, q, { strict, exact, hybrid: !semantic });
      if (!r.modelCalled) {
        console.log(r.note ?? "no passages retrieved");
        break;
      }
      // Above the answer, not below it: a reader who stops at the first
      // paragraph must have already been told nothing produced it.
      //
      // stdout, not stderr, and that is the whole point of the fix. The defect
      // this closes was a disclosure sitting on a channel the reader of the
      // answer does not read; `chamber ask "..." > out.txt` on stderr would
      // reproduce it exactly, one redirect later.
      const disclosure = stubDisclosure(r.modelMode);
      if (disclosure) console.log(`\n${disclosure}`);
      console.log(`\n${r.answer}\n`);
      // An answer can be produced over a filtered view of the corpus. Printing
      // the note only on the no-answer path above is what made that silent.
      if (r.note) console.log(`  note: ${r.note}\n`);
      // Not `sourceRef` alone: a note is stored as many passage rows, so that
      // renders as `manual.md#p7` — a real location, but not a legible one.
      // The label adds the heading breadcrumb, so a cited claim names the file
      // *and* the section it came from and the operator can go check it.
      const refToPath = new Map(r.passages.map((p) => [p.documentId, p.label]));
      for (const c of r.claims) {
        if (c.kind === "chatter") continue;
        const cites = c.citedRefs.map((id) => refToPath.get(id) ?? id).join(", ");
        console.log(`  [${c.status}] ${c.text.slice(0, 70)}`);
        if (cites) console.log(`     sources: ${cites}`);
        for (const rj of c.rejected) {
          console.log(`     rejected ${rj.refId}: ${rj.reason}`);
        }
        if (c.debtIds.length) {
          console.log(`     debt: ${c.debtIds.join(", ")}`);
        }
      }
      console.log(`\n${formatSpendFooter(spendLastHours(db, 24))}`);
      break;
    }
    case "verify": {
      // A typo'd flag must not be silently treated as "no filter": the same
      // rule `ingest` and `ask` already apply to their own flags. `--since`'s
      // value is a date and is never itself `--`-prefixed (guarded below), so
      // it is unambiguous to exclude only the literal `--since` token here —
      // anything else starting with `--` (e.g. a mistyped `--sinse`) is an
      // unrecognized flag and must be refused before it ever reaches
      // verifyBeliefSources, which cannot tell "no --since given" from "you
      // meant --since but misspelled it" — both look like an absent filter.
      const unknown = rest.filter(
        (a) => a.startsWith("--") && a !== "--since" && a !== "--json",
      );
      if (unknown.length > 0) {
        console.error(`verify: unknown flag(s): ${unknown.join(", ")}`);
        console.error("usage: chamber verify [--since <date>] [--json]");
        process.exitCode = 1;
        break;
      }
      const jsonMode = rest.includes("--json");
      const i = rest.indexOf("--since");
      let since: string | undefined;
      if (i >= 0) {
        const raw = rest[i + 1];
        // Same guard `ingest --exclude` applies: a missing or flag-shaped
        // value is a usage error, not silent "no filter".
        if (raw === undefined || raw.startsWith("-")) {
          console.error("usage: chamber verify [--since <date>] [--json]");
          console.error("  --since requires a date value");
          process.exitCode = 1;
          break;
        }
        // The query below is a raw TEXT compare against belief.created_at's
        // ISO-8601 form; SQLite never parses or validates a TEXT value, so an
        // unparseable --since does not throw there — it silently compares as
        // ordinary bytes. Depending on the first differing byte that can
        // silently exclude every belief (any value that sorts after "2026-…",
        // which is most non-numeric text) and print a false "0 with no
        // verified support left", or silently include everything. Both look
        // exactly like a correct, clean report on stdout — the one failure
        // mode a scheduled health check cannot absorb. Confirmed empirically
        // (task-7-report.md §"--since"): `--since not-a-real-date` reports a
        // clean "0 belief(s) checked" instead of the drift that is actually
        // there. Validate and normalize here so a malformed --since is a
        // loud, exit-1 usage error instead of a quiet false negative.
        const parsed = new Date(raw);
        if (Number.isNaN(parsed.getTime())) {
          console.error(`verify: --since is not a valid date: ${JSON.stringify(raw)}`);
          process.exitCode = 1;
          break;
        }
        since = parsed.toISOString();
      }
      const vr = buildVerifyReport(db, { since });

      // The JSON branch prints the report struct and nothing else: a CI step
      // parses stdout, and one stray prose line breaks the parse. It closes
      // the remaining half of KNOWN_LIMITATIONS entry 13 — the run names its
      // own database — and it is the same struct the prose below renders, so
      // the two consumers cannot be told different stories.
      if (jsonMode) {
        console.log(
          JSON.stringify({ database: resolvedDbPath, ...vr }, null, 2),
        );
        if (vr.broken + vr.degraded > 0) process.exitCode = 1;
        break;
      }

      // Two counters, because "lost everything" and "lost something" are
      // different findings and only one of them used to be reportable.
      //
      // The exit status was `broken > 0`, where `broken` counted only beliefs
      // with `verified === 0`. A belief that lost two of its three pins printed
      // two hash_mismatch lines and still exited 0. That is a hole in the one
      // machine-readable signal this command produces: the scheduled launchd
      // job raises its notification solely on a non-zero exit, so partial
      // evidence loss was silent to the only consumer that exists.
      //
      // Found by an external review on 2026-08-05 and reproduced by
      // probes/verify_partial_drift.ts before this change: a belief committed
      // against three real passages, two edited underneath it, verified 1/3,
      // exit 0.
      //
      // Any pin that no longer verifies now fails the run. "Some of the
      // evidence survived" is not a passing state for a check whose entire job
      // is to notice that evidence moved. Counting lives in buildVerifyReport
      // so the --json branch above and this prose describe one computation.
      for (const b of vr.beliefs) {
        if (b.failures.length === 0) continue;
        console.log(`${b.beliefId}  ${b.verified}/${b.total} pins verified`);
        console.log(`  "${b.content.slice(0, 70)}"`);
        // What this message has to convey is whether the operator's evidence
        // *moved* or *vanished*, and the old one conveyed neither. It printed
        // only the position (`policy.md#p1`) and then prescribed `chamber
        // ingest` — but re-ingesting is what produced this state, so running it
        // again changes nothing, and the position is exactly the thing an edit
        // above the passage silently reassigns. Inserting a section at the top
        // of a note left the message naming `#p1` while the section actually
        // cited had shifted intact to `#p2`, so it pointed at content the
        // belief never cited and prescribed a no-op to fix it.
        for (const f of b.failures) {
          if (f.reason === "hash_mismatch") {
            // The ref is what the pin was committed against; the title is what
            // holds that position now. Printing both is what lets an operator
            // tell "my section was edited" from "my section moved and something
            // else took its slot" without opening the database.
            console.log(
              `  hash_mismatch: ${f.refId} — committed against ${f.sourceRef ?? "(no source ref)"}, which now holds: ${f.title ?? "(untitled)"}`,
            );
            console.log(
              "    the cited passage is not what is stored there any more — it may have been" +
                " edited, or shifted to another passage of the same note. Open the note and re-check;" +
                " re-ingesting will not restore the pin.",
            );
          } else if (f.reason === "not_found") {
            // The position is printed when the pin recorded one, and marked as
            // historical. `sourceRef` on a not_found is where the pin was
            // MINTED, not somewhere that resolves now — an unqualified
            // `not_found: note.md#p4` reads exactly like a live location, and
            // the operator's next move would be to open a passage that is not
            // there. Pins written before belief_source.pinned_ref existed have
            // no position and fall back to the id, which is all they ever had.
            const minted = f.sourceRef ? ` — minted against ${f.sourceRef}` : "";
            console.log(`  not_found: ${f.refId}${minted}`);
            console.log(
              "    nothing is stored under this id — the cited passage left the corpus" +
                " (the note shrank past this position, its rows were replaced, or prune" +
                " removed it — an excluded file's cited passage is logged as evidence_pruned)." +
                // Only what is actually known. An earlier version said "that
                // position no longer resolves", which is a claim about the
                // corpus NOW and was demonstrably false: `chamber index` can
                // write a new row at the abandoned ref, and verify then told
                // the operator a position resolves nowhere while it resolved
                // fine. It also said the text "was not found elsewhere in that
                // file", which is only true when a search actually ran — it
                // needs a recorded root, and pins predating that column have
                // none. What IS known is narrower and still useful: reaching
                // not_found here means no row anywhere carries the pinned
                // content under its hash, so whatever sits at that position
                // today is not what was cited.
                (f.sourceRef
                  ? " Whatever occupies that position now is not what this belief cited."
                  : " The text may still be in the note at a different passage; the citation can no longer reach it."),
            );
          } else {
            // `belief_not_found` and `kind_unregistered`: no corpus row was
            // matched, so there is nothing truthful to add beyond the reason.
            const where = f.sourceRef ? ` (${f.sourceRef})` : "";
            console.log(`  ${f.reason}: ${f.refId}${where}`);
          }
        }
      }
      console.log(
        `\n${vr.checked} belief(s) checked, ${vr.broken} with no verified support left` +
          `, ${vr.degraded} with some support lost`,
      );
      // "N checked" against a larger belief table reads as a silent skip
      // until the complement is named — an operator reverse-engineered the
      // gap with SQL before this line existed. Zero stays silent: on a fully
      // sourced database there is no gap to explain. The excluded rows are
      // retraction types and debt-carrying assertions — nothing pinned, so
      // nothing that can drift.
      if (vr.unsourcedBeliefs > 0) {
        console.log(
          `${vr.unsourcedBeliefs} belief(s) without sources — outside verify's scope ` +
            `(retraction types and unsourced assertions have no pins to check)`,
        );
      }
      // Report-only, and deliberately outside the exit code: these pins DO
      // verify — against stored content their file no longer backs. See
      // findGonePinnedFiles for why saying it is the honest minimum and why
      // exiting on it waits for tombstones.
      if (vr.goneFiles.length > 0) {
        const total = vr.goneFiles.reduce((n, g) => n + g.passages, 0);
        console.log(
          `${total} pinned passage(s) in ${vr.goneFiles.length} file(s) no longer on disk — ` +
            `their pins verify against stored content only:`,
        );
        for (const g of vr.goneFiles.slice(0, 3)) {
          console.log(`  gone: ${g.file}  (${g.passages} passage(s))`);
        }
        if (vr.goneFiles.length > 3) {
          console.log(`  … and ${vr.goneFiles.length - 3} more file(s)`);
        }
      }
      // The unpinned remainder: rows that keep answering retrieval with no
      // belief attached. Printed only when it exceeds what goneFiles already
      // said, so the two lines never restate each other.
      if (vr.staleDocuments.length > vr.goneFiles.length) {
        const total = vr.staleDocuments.reduce((n, g) => n + g.passages, 0);
        console.log(
          `${total} passage(s) in ${vr.staleDocuments.length} file(s) no longer on disk are still ` +
            `in the corpus and still answer retrieval — \`chamber prune\` removes them`,
        );
      }
      // Moved, not broken: the passage's title and body are byte-identical at
      // a different position in the same file (see findMovedWithinFile). The
      // 2026-08-18 vault backtest measured the alternative — one insertion at
      // the top of a note fired all nine pins below it — and a drift report
      // that cries wolf on every top-of-note edit is one the operator learns
      // to skip. Info, not failure, and outside the exit code like goneFiles.
      if (vr.relocatedPins > 0) {
        console.log(
          `${vr.relocatedPins} pinned passage(s) found at a new position in the same file:`,
        );
        const moves = vr.beliefs.flatMap((b) => b.relocations);
        for (const m of moves.slice(0, 3)) {
          const toPos = m.to ? `#${m.to.split("#").pop()}` : "(position unknown)";
          console.log(`  moved: ${m.from} → ${toPos}`);
        }
        if (moves.length > 3) {
          console.log(`  … and ${moves.length - 3} more (all in --json)`);
        }
        // Stated, not implied. The pinned text was found intact at a new
        // position — that is not the same as proving the citation still holds,
        // because a byte-identical duplicate elsewhere in the file is
        // indistinguishable from the passage having moved. Saying "support
        // intact" here overclaimed exactly that difference.
        console.log(
          `  (the pinned text was found intact at these positions; a duplicate` +
            ` passage in the same file is indistinguishable from a move)`,
        );
      }
      if (vr.broken + vr.degraded > 0) process.exitCode = 1;
      break;
    }
    case "expiry": {
      const report = runExpiryJob(db);
      console.log(
        `expiry: scanned=${report.scanned} expired=${report.expired} tickets=${report.tickets}`,
      );
      break;
    }
    case "prune": {
      // Dry run is the default, and the flag is `--confirm` rather than
      // `--dry-run`, so the destructive reading is the one you have to ask
      // for. Deleting corpus is not recoverable by re-ingesting: the files
      // are gone, which is the whole premise of the command.
      const unknown = rest.filter((a) => a.startsWith("--") && a !== "--confirm");
      if (unknown.length > 0) {
        console.error(
          `unrecognized flag(s) for prune: ${unknown.join(", ")} — only --confirm is accepted`,
        );
        process.exitCode = 1;
        break;
      }
      const confirm = rest.includes("--confirm");
      const stale = findGoneDocuments(db);
      // Still on disk, but a configured root's exclude list now covers it.
      // Without this an exclude added after ingest steered only future walks,
      // and the passages already written kept answering retrieval.
      const goneFiles = new Set(stale.map((g) => g.file));
      // Every excluded row, gone or not: a file excluded and then deleted —
      // the natural privacy sequence — was filtered out here as merely gone,
      // so its cited passage was kept and stayed searchable (round-5 review).
      const allExcluded = findExcludedDocuments(db, loadedConfig!.ingest);
      const excludedAllIds = new Set(allExcluded.flatMap((g) => g.ids));
      const excluded = allExcluded.filter((g) => !goneFiles.has(g.file));
      if (stale.length === 0 && excluded.length === 0) {
        // "Nothing to prune" is the same sentence whether every file is
        // present or no root could be read, and those are opposite states.
        // findGoneDocuments skips unreachable roots on purpose, so the
        // unreachable ones are named here rather than silently counted as
        // clean — an empty result that reads as reassurance is the exact
        // failure this codebase keeps finding in its own gates.
        const roots = ingestRootStatus(db);
        const unreachable = roots.filter((r) => !r.reachable);
        const checked = roots
          .filter((r) => r.reachable)
          .reduce((n, r) => n + r.documents, 0);
        if (unreachable.length > 0) {
          const stranded = unreachable.reduce((n, r) => n + r.documents, 0);
          console.log(
            `nothing pruned, and ${unreachable.length} ingest root(s) could not be read — ` +
              `${stranded} document(s) were NOT checked:`,
          );
          for (const r of unreachable.slice(0, 5)) {
            console.log(`  unreachable: ${r.root}  (${r.documents} document(s))`);
          }
          console.log(
            `An unreadable root makes every file under it look deleted, so those ` +
              `documents are left alone. Mount or restore the root, then re-run.`,
          );
          if (checked > 0) {
            console.log(`${checked} document(s) in reachable roots all still have their files.`);
          }
          break;
        }
        console.log(
          `nothing to prune — all ${checked} document(s) across ${roots.length} reachable root(s) still have their files`,
        );
        break;
      }
      const listFiles = (files: { file: string; passages: number }[]): void => {
        for (const g of files.slice(0, 10)) {
          console.log(`  ${g.file}  (${g.passages} passage(s))`);
        }
        if (files.length > 10) console.log(`  … and ${files.length - 10} more file(s)`);
      };
      // Row ids, fixed here, are what --confirm deletes: counting by file and
      // deleting by path let the dry run say 1 and --confirm delete 2, because
      // a path also names rows another root wrote (review, 2026-09-26).
      const goneIds = documentIdsOfFiles(db, new Set(stale.map((g) => g.file)));
      const excludedIds = new Set(
        excluded.flatMap((g) => g.ids).filter((id) => !goneIds.has(id)),
      );
      const gonePinned = countPinned(db, [...goneIds].filter((id) => !excludedAllIds.has(id)));
      const excludedPinned = countPinned(db, excludedAllIds);
      if (stale.length > 0) {
        console.log(`${goneIds.size} passage(s) in ${stale.length} file(s) no longer on disk:`);
        listFiles(stale);
      }
      if (excluded.length > 0) {
        console.log(
          `${excludedIds.size} passage(s) in ${excluded.length} file(s) now covered by an ingest root's exclude list:`,
        );
        listFiles(excluded);
      }
      // Said before anything is deleted, so the count the operator confirms
      // is the count that goes. A cited passage is kept whatever the reason
      // it was listed — but "kept" means different things for the two.
      if (gonePinned > 0) {
        console.log(
          `  ${gonePinned} of the gone passage(s) are cited by a belief and will be kept — ` +
            `verify reports them as gone rather than losing the evidence`,
        );
      }
      if (excludedPinned > 0) {
        // Deleted anyway: an exclude asks for the passage to go, and a kept
        // cited one went on answering retrieval (owner decision, 2026-09-26).
        // Named here, before anything is deleted, so the loss is chosen.
        // Batched: one IN (...) over every id hit SQLite's variable limit
        // past ~250k excluded rows (round-5 review).
        const citingSet = new Set<string>();
        const ids = [...excludedAllIds];
        for (let i = 0; i < ids.length; i += 500) {
          const batch = ids.slice(i, i + 500);
          const rows = db
            .prepare(
              `SELECT DISTINCT belief_id AS b FROM belief_source WHERE ref_id IN (${batch.map(() => "?").join(",")})`,
            )
            .all(...batch) as { b: string }[];
          for (const r of rows) citingSet.add(r.b);
        }
        const citing = [...citingSet].map((b) => ({ b }));
        // "excluded" here includes files that are also gone — listed above
        // under "no longer on disk" but removed as excluded (round-6 review:
        // the two sections did not add up without saying so).
        console.log(
          `  ${excludedPinned} excluded passage(s) — counting any whose file is also gone — are cited by ` +
            `${citing.length} belief(s) and will be deleted too; the audit log records each, and verify ` +
            `will report those citations not_found:`,
        );
        for (const c of citing.slice(0, 10)) console.log(`    ${c.b}`);
        if (citing.length > 10) console.log(`    … and ${citing.length - 10} more`);
      }
      const removable = goneIds.size + excludedIds.size - gonePinned;

      if (!confirm) {
        console.log(
          removable > 0
            ? `dry run — nothing deleted. Re-run with --confirm to remove these ${removable} passage(s).`
            : `dry run — nothing deleted, and nothing listed is removable.`,
        );
        break;
      }
      const removed = pruneDocuments(db, new Set([...goneIds, ...excludedIds]), {
        deletePinned: excludedAllIds,
      });
      // Pins whose rows were swept by an earlier re-ingest still name their
      // file; an exclude means the name goes too (VIGIL EGRESS-002).
      const forgotten = forgetExcludedPinPaths(db, loadedConfig!.ingest);
      console.log(`pruned ${removed.passages} passage(s) from ${removed.files} file(s)`);
      if (forgotten > 0) {
        console.log(`  cleared the excluded file name from ${forgotten} citation(s)`);
      }
      if (removed.pinnedDeleted > 0) {
        console.log(
          `  ${removed.pinnedDeleted} of them were cited — recorded as evidence_pruned in the audit log`,
        );
      }
      if (removed.pinnedSkipped > 0) {
        console.log(`kept ${removed.pinnedSkipped} passage(s) of gone files that a belief still cites`);
      }
      break;
    }
    case "index-code": {
      const dir = rest[0] ?? join(dirname(fileURLToPath(import.meta.url)), "..");
      console.log(`indexing code under ${dir}`);
      const r = indexCodeTree(db, dir);
      console.log(
        `files=${r.files} chunks=${r.chunks} merkle_roots=${r.roots.length}`,
      );
      for (const root of r.roots.slice(0, 5)) {
        console.log(`  ${root.path}  root=${root.rootHash.slice(0, 12)}…  n=${root.chunkCount}`);
      }
      break;
    }
    case "search-code": {
      const q = rest.join(" ").trim();
      if (!q) {
        console.error("usage: chamber search-code <query>");
        process.exitCode = 1;
        break;
      }
      for (const n of lexicalQueryNotices(q)) {
        console.error(`warning: ${n.message}`);
      }
      // Degrade-and-warn, like `search` and `ask`. A missing FTS index used to
      // abort this command with exit 1 while its two siblings answered on
      // vectors alone, so the same corpus was searchable by one command and
      // broken by another.
      let degraded: LexicalSearchError | undefined;
      const hits = searchCode(db, q, {
        k: 5,
        hybrid: true,
        onLexicalError: (e) => {
          degraded = e;
        },
      });
      if (degraded) {
        console.error(
          `warning: keyword leg unavailable, ranking on vectors alone — ${degraded.message}`,
        );
      }
      if (!hits.length) console.log("no hits");
      for (const h of hits) {
        // The fused score, because that is what the rows are ordered by.
        // Printing the raw cosine next to a fused ordering made the column
        // read out of order and looked like a sorting bug.
        const detail =
          h.fusedScore === undefined
            ? ""
            : `  (cos=${h.score.toFixed(3)} lex=${(h.lexicalScore ?? 0).toFixed(3)} via=${h.retrievedBy})`;
        console.log(
          `  ${(h.fusedScore ?? h.score).toFixed(3)}  ${h.title}  ${h.sourceRef ?? ""}${detail}`,
        );
      }
      break;
    }
    case "debts": {
      const debts = listOpenDebts(db);
      if (!debts.length) console.log("no open blocking debts");
      for (const d of debts) {
        console.log(
          `  ${d.id}  [${d.status}]  ${d.claimText.slice(0, 80)}`,
        );
      }
      break;
    }
    case "waive-debt": {
      const id = rest[0];
      const reason = rest.slice(1).join(" ").trim();
      if (!id || !reason) {
        console.error(
          "usage: chamber waive-debt <debt-id> <reason>\n" +
            "  A waive is an admission, not a payment: it records that you chose\n" +
            "  to proceed without evidence. The reason is mandatory and is written\n" +
            "  to the hash-chained audit log.",
        );
        process.exitCode = 1;
        break;
      }
      if (waiveDebt(db, id, reason)) {
        console.log(`waived ${id} — recorded as an admission, not a payment`);
        console.log(
          "  note: the claim itself is still unsourced, so committing it again " +
            "mints a fresh debt. A waive clears one decision, not the sentence.",
        );
      } else {
        console.error(`no open debt with id ${id}`);
        process.exitCode = 1;
      }
      break;
    }
    case "pay-debt": {
      const id = rest[0];
      if (!id) {
        const props = proposeAllDebtPayments(db);
        for (const p of props) {
          console.log(`  ${p.debtId} → ${p.status}: ${p.reason}`);
        }
        if (!props.length) console.log("no pending debts");
        break;
      }
      if (rest[1] === "confirm") {
        const ok = confirmDebtPaid(db, id, "human");
        console.log(ok ? `paid ${id}` : `could not pay ${id}`);
        break;
      }
      const p = proposeDebtPayment(db, id);
      console.log(`${p.status}: ${p.reason}`);
      for (const h of p.hits.slice(0, 3)) {
        console.log(`  hit ${h.score.toFixed(3)}  [${h.sourceKind}]  ${h.title}`);
      }
      for (const rj of p.rejected) {
        console.log(`  not pinned ${rj.refId}: ${rj.reason}`);
      }
      break;
    }
    case "tools": {
      {
        const exec = toolExecutionStatus();
        if (!exec.enabled) console.log(`⚠ ${exec.reason}\n`);
      }
      console.log(`sandbox backend: ${detectSandboxBackend()}`);
      for (const t of listTools(db)) {
        const flags = [
          t.allowlisted ? "allow" : "deny",
          t.quarantined ? "quarantine" : "live",
          t.risk.join("+"),
        ].join(",");
        console.log(`  ${t.name.padEnd(16)} ${flags}  ${t.description}`);
      }
      break;
    }
    case "tool-run": {
      const name = rest[0];
      if (!name) {
        console.error("usage: chamber tool-run <name> [args...]");
        process.exitCode = 1;
        break;
      }
      const r = runTool(db, name, rest.slice(1));
      if (!r.allowed) {
        console.log(`blocked: ${r.reason}`);
        process.exitCode = 1;
        break;
      }
      console.log(
        `ok=${r.sandbox?.ok} backend=${r.sandbox?.backend} exit=${r.sandbox?.exitCode}`,
      );
      if (r.sandbox?.stdout) console.log(r.sandbox.stdout.trimEnd());
      if (r.sandbox?.stderr) console.error(r.sandbox.stderr.trimEnd());
      // A refusal has no stdout or stderr; its reason, and the way out, is here.
      if (r.sandbox?.error) console.error(r.sandbox.error);
      if (!r.sandbox?.ok) process.exitCode = 1;
      break;
    }
    case "tool-synth": {
      // chamber tool-synth <name> -- <source...>
      const name = rest[0];
      const sep = rest.indexOf("--");
      if (!name || sep < 0) {
        console.error(
          'usage: chamber tool-synth <name> -- <js source one-liner or file path>',
        );
        process.exitCode = 1;
        break;
      }
      const srcParts = rest.slice(sep + 1);
      let source = srcParts.join(" ");
      if (
        source.endsWith(".mjs") ||
        source.endsWith(".js") ||
        source.endsWith(".ts")
      ) {
        try {
          source = readFileSync(source, "utf8");
        } catch {
          /* treat as source text */
        }
      }
      const result = synthesizeTool(db, {
        name,
        description: `synthesized tool ${name}`,
        source,
        risk: ["compute"],
      });
      console.log(`${result.status}: ${result.reason}`);
      if (result.writeId) console.log(`writeId: ${result.writeId}`);
      console.log(
        `sandbox ok=${result.sandbox.ok} backend=${result.sandbox.backend} hash=${result.sandbox.sourceHash.slice(0, 12)}…`,
      );
      if (result.status === "rejected") process.exitCode = 1;
      break;
    }
    case "sandbox-test": {
      const r = sandboxSelfTest();
      console.log(
        JSON.stringify(
          {
            ok: r.ok,
            backend: r.backend,
            exitCode: r.exitCode,
            stdout: r.stdout.trim(),
            ...(r.error ? { error: r.error } : {}),
            ms: r.durationMs,
          },
          null,
          2,
        ),
      );
      if (!r.ok) process.exitCode = 1;
      break;
    }
    case "remember": {
      // chamber remember <layer> <text...>
      const layer = rest[0] as MemoryLayer;
      const body = rest.slice(1).join(" ").trim();
      const layers = ["working", "episodic", "semantic", "skill_note"];
      if (!layers.includes(layer) || !body) {
        console.error(
          "usage: chamber remember <working|episodic|semantic|skill_note> <text>",
        );
        process.exitCode = 1;
        break;
      }
      const r = remember(db, {
        layer,
        body,
        sourceKind: "human",
        requireApproval: layer === "semantic" || layer === "skill_note",
      });
      console.log(`${r.status}${r.id ? ` id=${r.id}` : ""}${r.writeId ? ` writeId=${r.writeId}` : ""}`);
      break;
    }
    case "memory": {
      const layer = rest[0] as MemoryLayer | undefined;
      const items = listMemory(db, {
        layer: layer && ["working", "episodic", "semantic", "skill_note"].includes(layer)
          ? layer
          : undefined,
        limit: 30,
      });
      if (!items.length) console.log("(empty)");
      for (const m of items) {
        console.log(
          `  [${m.layer}] ${m.id.slice(0, 14)}…  sal=${m.salience.toFixed(2)}  ${(m.title ?? m.body).slice(0, 60)}`,
        );
      }
      break;
    }
    case "memory-decay": {
      const r = runMemoryDecay(db);
      console.log(
        `decay: scanned=${r.scanned} decayed=${r.decayed} forgotten=${r.forgotten}`,
      );
      break;
    }
    case "dream": {
      const r = runDreamCycle(db);
      console.log(`dream proposals: ${r.proposals.length} (none auto-applied)`);
      for (const p of r.proposals) {
        console.log(`  ${p.id.slice(0, 12)}…  ${p.kind}  ${p.rationale.slice(0, 70)}`);
      }
      break;
    }
    case "harvest": {
      if (rest[0] === "accept" || rest[0] === "reject") {
        const id = rest[1];
        if (!id) {
          console.error("usage: chamber harvest accept|reject <proposalId>");
          process.exitCode = 1;
          break;
        }
        const ok = resolveMemoryProposal(
          db,
          id,
          rest[0] === "accept" ? "accepted" : "rejected",
        );
        console.log(ok ? `${rest[0]} ${id}` : `failed ${id}`);
        break;
      }
      const props = listMemoryProposals(db);
      if (!props.length) console.log("no pending memory proposals");
      for (const p of props) {
        console.log(
          `  ${p.id}  ${p.kind}  mem=${p.memoryId?.slice(0, 12) ?? "—"}  ${p.rationale.slice(0, 60)}`,
        );
      }
      break;
    }
    case "deliberate": {
      // chamber deliberate <kind> <id> <question...>
      // optional: --stakes=consequential --debts=1 --nosources
      const kind = rest[0] as "skill" | "belief" | "memory" | "tool" | "other";
      const subjectId = rest[1];
      let parts = rest.slice(2);
      let stakes: "routine" | "elevated" | "consequential" = "routine";
      let openDebts = 0;
      let hasSources: boolean | undefined;
      const riskTags: string[] = [];
      parts = parts.filter((p) => {
        if (p.startsWith("--stakes=")) {
          stakes = p.slice(9) as typeof stakes;
          return false;
        }
        if (p.startsWith("--debts=")) {
          openDebts = Number(p.slice(8)) || 0;
          return false;
        }
        if (p === "--nosources") {
          hasSources = false;
          return false;
        }
        if (p.startsWith("--risk=")) {
          riskTags.push(p.slice(7));
          return false;
        }
        return true;
      });
      const question = parts.join(" ").trim();
      if (!kind || !subjectId || !question) {
        console.error(
          "usage: chamber deliberate <skill|belief|memory|tool|other> <id> [--stakes=] [--debts=N] [--nosources] [--risk=tag] <question>",
        );
        process.exitCode = 1;
        break;
      }
      const r = openDeliberation(db, {
        subjectKind: kind,
        subjectId,
        question,
        stakes,
        context: {
          openDebts,
          hasSources,
          riskTags,
          isSkillMutation: kind === "skill",
        },
      });
      console.log(`${r.status}: ${r.outcome}`);
      console.log(`deliberation: ${r.id}`);
      for (const v of r.votes) {
        console.log(
          `  ${FACULTY_LABEL[v.faculty].padEnd(28)} ${v.vote.padEnd(8)} ${v.rationale}`,
        );
      }
      if (r.status === "rejected" || r.status === "parked") process.exitCode = 1;
      break;
    }
    case "delib": {
      const id = rest[0];
      if (!id) {
        console.error("usage: chamber delib <deliberationId>");
        process.exitCode = 1;
        break;
      }
      const r = getDeliberation(db, id);
      if (!r) {
        console.log("not found");
        process.exitCode = 1;
        break;
      }
      console.log(`${r.status}: ${r.outcome}`);
      for (const v of r.votes) {
        console.log(`  ${v.faculty} ${v.vote} — ${v.rationale}`);
      }
      break;
    }
    case "workspace": {
      const op = rest[0];
      const key = rest[1];
      if (!op || !key) {
        console.error("usage: chamber workspace get|put|lock|unlock <key> [json|by]");
        process.exitCode = 1;
        break;
      }
      if (op === "get") {
        const v = workspaceGet(db, key);
        console.log(v ? JSON.stringify(v, null, 2) : "null");
      } else if (op === "put") {
        const by = process.env.CHAMBER_ACTOR ?? "human";
        let value: unknown = rest.slice(2).join(" ") || "{}";
        try {
          value = JSON.parse(String(value));
        } catch {
          value = { text: value };
        }
        const r = workspacePut(db, key, value, by);
        console.log(r.ok ? `ok v${r.version}` : `fail: ${r.reason}`);
        if (!r.ok) process.exitCode = 1;
      } else if (op === "lock") {
        const by = rest[2] ?? process.env.CHAMBER_ACTOR ?? "human";
        console.log(workspaceLock(db, key, by) ? `locked by ${by}` : "lock failed");
      } else if (op === "unlock") {
        const by = rest[2] ?? process.env.CHAMBER_ACTOR ?? "human";
        console.log(workspaceUnlock(db, key, by) ? "unlocked" : "unlock failed");
      } else {
        console.error("unknown op");
        process.exitCode = 1;
      }
      break;
    }
    case "scip-ingest": {
      const path = rest[0];
      if (!path) {
        console.error("usage: chamber scip-ingest <graph.json>");
        process.exitCode = 1;
        break;
      }
      try {
        const r = ingestScipFile(db, path);
        console.log(
          `scip: docs=${r.documents} symbols=${r.symbols} occ=${r.occurrences} rels=${r.relationships}`,
        );
      } catch (e) {
        console.error(String(e));
        process.exitCode = 1;
      }
      break;
    }
    case "scip-find": {
      const q = rest.join(" ").trim();
      if (!q) {
        console.error("usage: chamber scip-find <query>");
        process.exitCode = 1;
        break;
      }
      const hits = findSymbol(db, q);
      if (!hits.length) console.log("no symbols");
      for (const h of hits) {
        console.log(`  ${h.displayName ?? h.symbol}  (${h.kind ?? "?"})`);
        console.log(`    ${h.symbol}`);
      }
      break;
    }
    case "scip-calls": {
      const sym = rest.join(" ").trim();
      if (!sym) {
        console.error("usage: chamber scip-calls <symbol>");
        process.exitCode = 1;
        break;
      }
      console.log("callees:");
      for (const e of queryCallees(db, sym)) {
        console.log(`  → [${e.kind}] ${e.to}`);
      }
      console.log("callers:");
      for (const e of queryCallers(db, sym)) {
        console.log(`  ← [${e.kind}] ${e.from}`);
      }
      break;
    }
    case "checkpoint": {
      // `checkpoint verify <receipt>` holds an older receipt against the chain
      // as it stands. That comparison is the only thing here that detects a
      // rollback which took its own witnesses with it — a signature cannot,
      // because whoever rolled the chain back holds the key that signs the
      // replacement.
      if (rest[0] === "verify") {
        const inPath = rest[1] ?? defaultCheckpointPath();
        if (!existsSync(inPath)) {
          console.error(`no checkpoint at ${inPath}`);
          process.exitCode = 1;
          break;
        }
        const prev = JSON.parse(
          readFileSync(inPath, "utf8"),
        ) as SignedCheckpointReceipt;
        // A trusted key from outside the document is what makes this an
        // identity check. Without one it only proves the receipt is internally
        // consistent — anyone can sign anything with a key they just made and
        // embed it — so say that rather than implying authorship.
        const trustedKey = rest[2] ?? process.env.CHAMBER_CHECKPOINT_PUBKEY;
        const sig = verifyCheckpointSignature(prev, trustedKey);
        console.log(
          `signature: ${sig.ok ? "ok" : `FAILED — ${sig.reason}`}` +
            (sig.ok
              ? trustedKey
                ? " (matches the key you supplied)"
                : " — self-signed: proves the receipt is intact, NOT who wrote it." +
                  " Pass a trusted public key to check authorship."
              : ""),
        );
        const current = buildCheckpointReceipt(db);
        const cmp = compareCheckpoints(prev, current);
        console.log(cmp.ok ? "chain: consistent with this receipt" : `chain: ${cmp.reason}`);

        // The anchor log carries every checkpoint, not just the one receipt
        // handed in, so it catches a rollback to a point *after* that receipt
        // was taken. Its own chain is checked first: a log that has been edited
        // cannot be used to judge anything.
        const anchorPath = defaultAnchorPath();
        const against = verifyAgainstAnchors(anchorPath, current, db);
        if (against.anchors === 0) {
          console.log("anchors: none recorded");
        } else {
          console.log(
            against.ok
              ? `anchors: consistent with all ${against.anchors} anchor(s)`
              : `anchors: ${against.reason}`,
          );
        }

        // The check the receipt comparison structurally cannot make: re-derive
        // the attested root from the tree's own leaves. Catches a truncation
        // that was followed by fresh writes, which looks like growth to every
        // length-based test.
        const prefix = verifyCheckpointPrefix(db, prev);
        console.log(
          prefix.ok
            ? "history: the chain still contains what this receipt attested"
            : `history: ${prefix.reason}`,
        );

        if (!cmp.ok || !sig.ok || !against.ok || !prefix.ok) process.exitCode = 1;
        break;
      }
      const out = rest[0] ?? defaultCheckpointPath();
      // Guarded: a damaged anchor log stops this before the receipt is written,
      // so the two halves of the record never drift apart.
      const { receipt: r, anchor } = exportCheckpointGuarded(db, out);
      console.log(`wrote ${out}`);
      console.log(
        `mmrRoot=${r.mmrRoot?.slice(0, 16) ?? "null"}… leaves=${r.leafCount} audit.ok=${r.audit.ok}` +
          ` signed=${!!r.signature}`,
      );
      console.log(`anchored seq ${anchor.seq} → ${defaultAnchorPath()}`);
      console.log(
        "copy the anchor log somewhere this machine cannot rewrite —" +
          " it is what makes a rollback detectable: chamber checkpoint verify",
      );
      break;
    }

    case "pilot": {
      console.log(pilotSummary(db));
      break;
    }
    case "scopes": {
      ensureDefaultScope(db);
      console.log(`posture: ${globalPosture()}`);
      for (const s of listScopes(db)) {
        console.log(`  ${s.id.padEnd(16)} ${s.kind.padEnd(6)} policy=${s.policy}  ${s.title ?? ""}`);
      }
      break;
    }
    case "scope-add": {
      const kind = (rest[0] ?? "user") as "user" | "room" | "org";
      const title = rest.slice(1).join(" ") || kind;
      const id = createScope(db, { kind, title });
      console.log(`created ${id} policy=${effectivePolicy(db, id)}`);
      break;
    }
    case "jobs": {
      if (rest[0] === "enqueue") {
        const kind = (rest[1] ?? "expiry") as "expiry" | "cron" | "dream";
        const id = enqueueJob(db, kind);
        console.log(`enqueued ${id} kind=${kind}`);
      } else if (rest[0] === "run") {
        const r = processJobQueue(db, { limit: Number(rest[1] ?? 10) });
        console.log(`processed=${r.processed} done=${r.done} failed=${r.failed}`);
      } else {
        for (const j of listJobs(db)) {
          console.log(`  ${j.id.slice(0, 12)}…  ${j.kind.padEnd(12)} ${j.status.padEnd(8)} attempts=${j.attempts}`);
        }
      }
      break;
    }
    case "harness": {
      console.log(`active: ${getHarness().id}`);
      console.log(`available: ${listHarnesses().join(", ")}`);
      break;
    }
    case "profiles": {
      ensureDefaultProfiles(db);
      for (const pr of listProfiles(db)) {
        console.log(`  ${pr.id.padEnd(8)} v${pr.version}  ${pr.chars}/${pr.maxChars ?? "∞"} chars`);
      }
      break;
    }
    case "profile": {
      const id = rest[0];
      if (!id) {
        console.error("usage: chamber profile <soul|user|memory> [set <text>]");
        process.exitCode = 1;
        break;
      }
      if (rest[1] === "set") {
        const body = rest.slice(2).join(" ");
        const r = updateProfile(db, id, body);
        console.log(r.status, r.writeId ?? "");
      } else {
        const pr = getProfile(db, id);
        console.log(pr ? pr.body : "missing");
      }
      break;
    }
    case "sessions": {
      for (const s of listSessions(db)) {
        console.log(`  ${s.id.slice(0, 12)}…  ${s.channel}  ${s.title ?? ""}  ${s.startedAt}`);
      }
      break;
    }
    case "session-search": {
      const q = rest.join(" ").trim();
      if (!q) {
        console.error("usage: chamber session-search <query>");
        process.exitCode = 1;
        break;
      }
      for (const h of searchSessions(db, q)) {
        console.log(`  ${h.role}  ${h.snippet}`);
      }
      break;
    }
    case "cron": {
      if (rest[0] === "add") {
        // chamber cron add name schedule prompt...
        const name = rest[1];
        const schedule = rest[2];
        const prompt = rest.slice(3).join(" ");
        if (!name || !schedule || !prompt) {
          console.error("usage: chamber cron add <name> <interval:1h> <prompt>");
          process.exitCode = 1;
          break;
        }
        const id = addCronJob(db, { name, schedule, prompt });
        console.log(`added ${id}`);
      } else if (rest[0] === "run") {
        const r = runDueCronJobs(db, (p) => `cron-handled: ${p.slice(0, 80)}`);
        console.log(`ran ${r.ran}`);
        for (const x of r.results) console.log(`  ${x.id} ${x.status}`);
      } else {
        for (const j of listCronJobs(db)) {
          console.log(`  ${j.name}  ${j.schedule}  enabled=${j.enabled}  next=${j.nextRunAt ?? "—"}`);
        }
      }
      break;
    }
    case "skill-import": {
      const path = rest[0];
      if (!path) {
        console.error("usage: chamber skill-import <file-or-dir>");
        process.exitCode = 1;
        break;
      }
      if (statSync(path).isDirectory()) {
        const r = importSkillDirectory(db, path);
        console.log(`imported ${r.imported}`);
        for (const x of r.results) console.log(`  ${x.name} ${x.status}`);
      } else {
        const r = importSkillFile(db, path);
        console.log(`${r.name} ${r.status} ${r.id ?? ""}`);
      }
      break;
    }
    case "mcp-auth": {
      const sub = rest[0];
      const url = rest[1];
      if (sub === "discover") {
        if (!url) {
          console.error("usage: chamber mcp-auth discover <resource-url>");
          process.exitCode = 1;
          break;
        }
        try {
          const { prm, as } = discoverMcpOAuth(db, url);
          console.log(`resource: ${prm.resource}`);
          console.log(`AS:       ${as.issuer}`);
          console.log(`authorize ${as.authorization_endpoint}`);
          console.log(`token     ${as.token_endpoint}`);
          console.log(`scopes    ${(prm.scopes_supported ?? []).join(" ") || "(none listed)"}`);
        } catch (e) {
          console.error(String(e));
          process.exitCode = 1;
        }
      } else if (sub === "login") {
        if (!url) {
          console.error("usage: chamber mcp-auth login <resource-url>");
          process.exitCode = 1;
          break;
        }
        loginInteractive(db, url)
          .then((tok) => {
            console.log(`ok resource=${tok.resourceUrl} expires=${tok.expiresAt ?? "—"}`);
          })
          .catch((e) => {
            console.error(String(e));
            process.exitCode = 1;
          });
        return;
      } else if (sub === "status") {
        if (!url) {
          console.error("usage: chamber mcp-auth status <resource-url>");
          process.exitCode = 1;
          break;
        }
        const t = getStoredToken(db, url);
        if (!t) console.log("no token");
        else console.log(`token present expires=${t.expiresAt ?? "—"} issuer=${t.issuer}`);
      } else if (sub === "logout") {
        if (!url) {
          console.error("usage: chamber mcp-auth logout <resource-url>");
          process.exitCode = 1;
          break;
        }
        console.log(deleteStoredToken(db, url) ? "logged out" : "no token");
      } else {
        console.error("usage: chamber mcp-auth discover|login|status|logout <resource-url>");
        process.exitCode = 1;
      }
      break;
    }
    case "mcp-discover": {
      const url = rest[0];
      if (!url) {
        console.error("usage: chamber mcp-discover <endpoint-url>");
        process.exitCode = 1;
        break;
      }
      try {
        const d = mcpDiscover(url);
        console.log(`protocol=${MCP_PROTOCOL_VERSION} remote=${d.protocolVersions.join(",")}`);
        console.log(JSON.stringify(d.serverInfo ?? {}, null, 2));
      } catch (e) {
        console.error(String(e));
        process.exitCode = 1;
      }
      break;
    }
    case "mcp-list": {
      const url = rest[0];
      if (!url) {
        console.error("usage: chamber mcp-list <endpoint-url>");
        process.exitCode = 1;
        break;
      }
      try {
        for (const tool of mcpToolsList(url)) {
          console.log(`  ${tool.name}  ${tool.description ?? ""}`.slice(0, 100));
        }
      } catch (e) {
        console.error(String(e));
        process.exitCode = 1;
      }
      break;
    }
    case "mcp-import-remote": {
      const url = rest[0];
      if (!url) {
        console.error("usage: chamber mcp-import-remote <endpoint-url>");
        process.exitCode = 1;
        break;
      }
      try {
        const r = mcpImportRemoteTools(db, url);
        console.log(`server=${r.server} registered=${r.registered} (all pending)`);
        for (const n of r.tools) console.log(`  ${n}`);
      } catch (e) {
        console.error(String(e));
        process.exitCode = 1;
      }
      break;
    }
    case "mcp-call": {
      // chamber mcp-call <endpoint> <tool> [json-args]
      const url = rest[0];
      const tool = rest[1];
      if (!url || !tool) {
        console.error("usage: chamber mcp-call <endpoint> <tool> [json-args]");
        process.exitCode = 1;
        break;
      }
      let args: Record<string, unknown> = {};
      if (rest[2] !== undefined) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(rest.slice(2).join(" "));
        } catch (err) {
          console.error(
            `invalid JSON arguments for mcp-call: ${err instanceof Error ? err.message : String(err)}`,
          );
          process.exitCode = 1;
          break;
        }
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
          console.error("mcp-call arguments must be a JSON object");
          process.exitCode = 1;
          break;
        }
        args = parsed as Record<string, unknown>;
      }
      const r = mcpGatedCall(db, url, tool, args);
      if (!r.ok) {
        console.error(r.reason);
        process.exitCode = 1;
      } else {
        console.log(JSON.stringify(r.result, null, 2));
      }
      break;
    }
    case "mcp-import": {
      const path = rest[0];
      if (!path) {
        console.error("usage: chamber mcp-import <manifest.json>");
        process.exitCode = 1;
        break;
      }
      const r = loadAndRegisterMcpFile(db, path);
      console.log(`server=${r.server} registered=${r.registered} blocked=${r.blocked}`);
      break;
    }
    case "skills": {
      if (rest[0] === "add") {
        // `chamber skills add` with no name registered a skill literally named
        // `undefined`, with a body of "# undefined". Nothing rejected it.
        const name = rest[1];
        if (!name) {
          console.error("usage: chamber skills add <name> [body…]");
          process.exitCode = 1;
          break;
        }
        const body = rest.slice(2).join(" ") || `# ${name}\n`;
        const r = registerSkill(db, { name, body, source: "human", activate: true });
        console.log(r.status, r.id, r.writeId ?? "");
      } else if (rest[0] === "learn") {
        const name = rest[1];
        if (!name) {
          console.error("usage: chamber skills learn <name> [body…]");
          process.exitCode = 1;
          break;
        }
        const body = rest.slice(2).join(" ") || `# ${name}\n`;
        const r = proposeLearnedSkill(db, { name, body, evidence: "cli learn" });
        console.log("proposal", r.proposalId, r.writeId ?? "");
      } else {
        for (const s of listSkills(db)) {
          console.log(`  ${s.name.padEnd(16)} ${s.status.padEnd(10)} ${s.source}`);
        }
        const props = listLearningProposals(db);
        if (props.length) {
          console.log("learning proposals:");
          for (const p of props) console.log(`  ${p.id}  ${p.title}`);
        }
      }
      break;
    }
    default:

      console.error(`unknown command: ${cmd}`);
      help();
      process.exitCode = 1;
  }
}

main().catch((err: unknown) => {
  console.error(formatErrorChain(err).join("\n"));
  // exitCode (not exit()) so buffered stdout still flushes.
  process.exitCode = 1;
});
