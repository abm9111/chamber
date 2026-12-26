/**
 * Real local embeddings for Chamber.
 *
 * Primary: MiniLM-L6-v2 quantized ONNX via Python onnxruntime
 *   scripts/embed_minilm.py + models/minilm/
 * Fallback: localHashEmbed (vector.ts) when model/python unavailable.
 *
 * Model id: minilm-l6-v2-q  (384-d)
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { jsonForTerminal } from "./terminal_text.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..");
const SCRIPT = join(ROOT, "scripts/embed_minilm.py");

function minilmModelPath(): string {
  const dir = process.env.CHAMBER_MINILM_DIR || join(ROOT, "models/minilm");
  return join(dir, "model_quantized.onnx");
}

export const MINILM_MODEL = "minilm-l6-v2-q";
export const MINILM_DIMS = 384;
export const HASH_MODEL = "local-hash-v1";
export const HASH_DIMS = 256;
export const OLLAMA_MODEL_DEFAULT = "nomic-embed-text";

/**
 * The exit code `scripts/embed_minilm.py` uses when it refuses the model files:
 * a hash that is not the one VERSION records, or a file it cannot read or that
 * is not a regular file.
 */
export const MINILM_WEIGHTS_REFUSED_EXIT = 3;

/**
 * The MiniLM model files are on disk, or may be, and were refused
 * (`scripts/embed_minilm.py` exit 3): they fail their hash check, or the script
 * could not read them, or one is not a regular file. That is not a machine
 * without an embedder, which is entitled to hash vectors and a warning: it is
 * files that changed or went unreadable, and writing `local-hash-v1` vectors in
 * their place is the silent downgrade this module exists to prevent. So this
 * error is never turned into a fallback, in `auto` mode or any other. It is
 * keyed on the exit code alone; the detail is the script's own line, which says
 * which of these it was.
 */
export class MinilmIntegrityError extends Error {
  /**
   * `remembered`: the availability probe holds this error and asks the script
   * again when the weights, the tokenizer or VERSION change. Only the holder can
   * say so; an embed that throws it has nothing cached and says nothing of the kind.
   */
  constructor(detail: string, remembered: boolean = false) {
    super(
      `embed_minilm failed (${MINILM_WEIGHTS_REFUSED_EXIT}): ${detail}. The MiniLM model files were refused or ` +
        `could not be read, and Chamber will not write hash vectors in their place. The detail before this says ` +
        `which. If a hash differs from what models/minilm/VERSION records, put back the model_quantized.onnx ` +
        `and tokenizer.json that it records. If a file could not be read or is not a regular file, fix its ` +
        `permissions or what it is. ` +
        `To embed with something else on purpose, set CHAMBER_EMBEDDER=hash or ollama.` +
        (remembered
          ? ` A running process remembers this refusal only until the weights, the tokenizer or VERSION change, and then asks again.`
          : ``),
    );
    this.name = "MinilmIntegrityError";
  }
}

/**
 * The refusal is one stderr line with two absolute paths in it, and the part
 * that matters most, the hash VERSION records, is last. Cutting it at 300 or
 * 400 characters removed that hash for the path the 08:30 job uses. The cap
 * only bounds a runaway stderr.
 *
 * It is the child's stderr and goes into an Error message that ends on a
 * terminal, so it is returned as a JSON string (see jsonForTerminal): quoted,
 * with every control character written as an escape.
 */
const REFUSAL_DETAIL_MAX = 2000;

export function refusalDetail(stderr: string | null | undefined): string {
  return jsonForTerminal((stderr ?? "").trim().slice(0, REFUSAL_DETAIL_MAX));
}

/** Fallback hash embedder (no Python). Kept here to avoid cycle with vector.ts */
function hashEmbed(text: string, dims = HASH_DIMS): Float32Array {
  const v = new Float32Array(dims);
  const norm = text.toLowerCase().normalize("NFKC");
  const padded = `  ${norm}  `;
  for (let n = 3; n <= 5; n++) {
    for (let i = 0; i + n <= padded.length; i++) {
      const gram = padded.slice(i, i + n);
      const h = createHash("sha256").update(gram).digest();
      const idx = h.readUInt32BE(0) % dims;
      v[idx]! += h[4]! & 1 ? 1 : -1;
    }
  }
  for (const tok of norm.split(/\W+/).filter(Boolean)) {
    const h = createHash("sha256").update(`T:${tok}`).digest();
    v[h.readUInt32BE(0) % dims]! += 2;
  }
  let nrm = 0;
  for (let i = 0; i < dims; i++) nrm += v[i]! * v[i]!;
  nrm = Math.sqrt(nrm) || 1;
  for (let i = 0; i < dims; i++) v[i]! /= nrm;
  return v;
}

export type EmbedderKind = "minilm" | "hash" | "ollama";

let resolvedKind: EmbedderKind | null = null;

/**
 * Cached per interpreter path, not per process. A single boolean would make the
 * first caller's `CHAMBER_PYTHON` the permanent answer for the life of the
 * process — so a server that re-reads config, or anything that sets the var
 * later, would be told about an interpreter it is no longer using.
 */
const minilmProbe = new Map<string, { ok: boolean; err?: unknown; sig?: string }>();

function fileSignature(path: string): string {
  try {
    const s = statSync(path, { bigint: true });
    return `${s.size}:${s.mtimeNs}:${s.ctimeNs}:${s.ino}`;
  } catch (e) {
    return `absent:${(e as NodeJS.ErrnoException).code ?? "?"}`;
  }
}

/**
 * What a remembered weights refusal was about: the directory the weights and
 * tokenizer come from (CHAMBER_MINILM_DIR, as scripts/embed_minilm.py reads it)
 * and the size, mtime, ctime and inode of the weights, the tokenizer and the
 * package's VERSION, or why one of them cannot be looked at.
 *
 * A stat, not a re-hash. Three stats cost about 6 microseconds, measured over
 * 20,000 calls on a warm cache; reading and hashing the 23 MB weights costs
 * about 12 milliseconds, and this is read on every call while a refusal is
 * cached. It is also the safer of the two: it decides only whether to ask the
 * script again, and the script hashes on every start. A change it fails to notice
 * keeps a refusal too long; it can never let a bad file through.
 */
export function weightsSignature(
  modelDir: string = process.env.CHAMBER_MINILM_DIR || join(ROOT, "models/minilm"),
  versionPath: string = join(ROOT, "models/minilm/VERSION"),
): string {
  return [
    modelDir,
    fileSignature(join(modelDir, "model_quantized.onnx")),
    fileSignature(join(modelDir, "tokenizer.json")),
    fileSignature(versionPath),
  ].join("|");
}

/**
 * Whether MiniLM can actually produce a vector here.
 *
 * This used to be `existsSync(SCRIPT) && existsSync(MODEL)` — a question about
 * files, asked in place of a question about execution. Both files are in the
 * repo, so on any checkout it answered `true` unconditionally, including on
 * the machine where the resolved `python3` had neither numpy nor onnxruntime.
 * `embedMinilm` then threw, `embedLocal` caught and wrote a 256-dim hash
 * vector, and nothing downstream could tell: a hash vector is a valid vector.
 * The 08:30 job re-embedded 28,508 passages that way every morning and exited
 * 0. KNOWN_LIMITATIONS 15.
 *
 * So the check runs the thing. The files still have to exist — that check is
 * cheap and its failure is unambiguous — and then the interpreter has to
 * return a vector of the right width for a fixed input. A probe that only
 * asked "did it exit 0" would pass on an interpreter that printed nothing,
 * and one that ignored the width would pass on a script returning hash
 * vectors, which is the exact substitution being guarded against.
 *
 * Costs one subprocess (~158 ms) per interpreter per process, paid only when
 * something asks whether minilm is available.
 */
/**
 * Whether the model and script are on disk at all — the question the old
 * `minilmAvailable` was really answering.
 *
 * Kept as its own function because two different callers need two different
 * questions, and collapsing them is what broke the contract below. An
 * explicit `prefer: "minilm"` on an install with no model files should quietly
 * use hash vectors: nothing is wrong, this build simply has no embedder. An
 * explicit `prefer: "minilm"` on an install where the files ARE present and
 * the interpreter cannot run them must throw, because that is a broken
 * machine masquerading as a working one.
 */
function pathPresentOrUnreadable(p: string): boolean {
  try {
    statSync(p);
    return true;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    // Only ENOENT/ENOTDIR means "no model installed". EACCES, ELOOP, etc. must
    // still invoke embed_minilm.py so it exits 3 and raises MinilmIntegrityError.
    return code !== "ENOENT" && code !== "ENOTDIR";
  }
}

export function minilmInstalled(): boolean {
  return pathPresentOrUnreadable(SCRIPT) && pathPresentOrUnreadable(minilmModelPath());
}

export function minilmAvailable(): boolean {
  if (!minilmInstalled()) return false;
  const bin = pythonBin();
  const cached = minilmProbe.get(bin);
  if (cached !== undefined) {
    if (!(cached.err instanceof MinilmIntegrityError)) return cached.ok;
    // A refusal is remembered only while the files it was about are the ones on
    // disk. Weights put back, a tokenizer replaced or a VERSION updated under a
    // running process is a new question, and answering it with the old refusal
    // would keep a repaired install out of service until a restart.
    if (cached.sig === weightsSignature()) throw cached.err;
    minilmProbe.delete(bin);
  }

  // Taken before the probe runs: a file that changes while it runs is then seen
  // as changed the next time, and not remembered as the one that was probed.
  const sig = weightsSignature();
  let ok = false;
  let err: unknown;
  try {
    const r = spawnSync(bin, [SCRIPT, "chamber embedder probe"], {
      encoding: "utf-8",
      maxBuffer: 4 * 1024 * 1024,
      // Generous: a cold ONNX load on a loaded machine is slow, and a probe
      // that times out early would report "unavailable" for a working
      // embedder — the false negative costs a hash-vector corpus too.
      timeout: 120_000,
    });
    if (r.error) err = r.error;
    else if (r.status === MINILM_WEIGHTS_REFUSED_EXIT)
      err = new MinilmIntegrityError(refusalDetail(r.stderr), true);
    else if (r.status !== 0)
      err = new Error(
        `probe exited ${r.status}: ${jsonForTerminal((r.stderr || "").trim().slice(0, 300))}`,
      );
    else {
      const line = (r.stdout || "").trim().split("\n").filter(Boolean).pop();
      if (!line) err = new Error("probe produced no vector on stdout");
      else {
        const dims = parseVector(line).length;
        ok = dims === MINILM_DIMS;
        if (!ok) err = new Error(`probe returned ${dims} dims, expected ${MINILM_DIMS}`);
      }
    }
  } catch (e) {
    // A spawn that cannot even be attempted is an unavailable embedder, not a
    // crash: callers degrade or throw on their own terms below.
    err = e;
  }
  minilmProbe.set(bin, { ok, err, sig });
  // The model is installed and will not run. Before this probe existed that
  // situation announced itself by accident: availability said yes, the embed
  // threw, and the catch in `embedLocal` warned. Answering honestly up front
  // removed that accident, so the warning has to be raised deliberately here
  // or the downgrade goes back to being silent — the whole defect.
  // Refused weights are an answer, not an absence. Every caller that asks
  // whether MiniLM is available, `defaultEmbedderKind` included, gets the
  // refusal instead of a `false` that sends it on to hash vectors.
  if (err instanceof MinilmIntegrityError) throw err;
  if (!ok) warnMinilmFallback(err);
  return ok;
}

export function ollamaAvailable(): boolean {
  if (process.env.CHAMBER_EMBEDDER === "hash") return false;
  if (process.env.CHAMBER_EMBEDDER === "ollama") return true;
  try {
    const r = spawnSync(
      "curl",
      ["-s", "-m", "1", "http://127.0.0.1:11434/api/tags"],
      { encoding: "utf-8" },
    );
    return r.status === 0 && (r.stdout || "").includes("models");
  } catch {
    return false;
  }
}

export function defaultEmbedderKind(): EmbedderKind {
  if (resolvedKind) return resolvedKind;
  if (process.env.CHAMBER_EMBEDDER === "ollama") {
    resolvedKind = "ollama";
  } else if (process.env.CHAMBER_EMBEDDER === "hash") {
    resolvedKind = "hash";
  } else if (process.env.CHAMBER_EMBEDDER === "minilm") {
    resolvedKind = minilmAvailable() ? "minilm" : "hash";
  } else if (minilmAvailable()) {
    resolvedKind = "minilm";
  } else if (ollamaAvailable()) {
    resolvedKind = "ollama";
  } else {
    resolvedKind = "hash";
  }
  return resolvedKind;
}

/** Local Ollama embeddings — zero cloud exfil when Ollama is local-only. */
export function embedOllama(
  text: string,
  model = process.env.CHAMBER_OLLAMA_EMBED_MODEL ?? OLLAMA_MODEL_DEFAULT,
): Float32Array {
  const base = (
    process.env.CHAMBER_OLLAMA_URL ?? "http://127.0.0.1:11434"
  ).replace(/\/$/, "");
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(`${base}/api/embeddings`);
  } catch {
    throw new Error(`ollama embed: invalid CHAMBER_OLLAMA_URL (${jsonForTerminal(base)})`);
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new Error(`ollama embed: unsupported scheme ${parsedUrl.protocol}`);
  }
  const r = spawnSync(
    "curl",
    [
      "-q",
      "-s",
      "-m",
      "30",
      "-X",
      "POST",
      parsedUrl.toString(),
      "-H",
      "Content-Type: application/json",
      "--data-binary",
      "@-",
    ],
    {
      encoding: "utf-8",
      input: JSON.stringify({ model, prompt: text }),
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  if (r.error || r.status !== 0) {
    throw new Error(
      `ollama embed failed: ${jsonForTerminal((r.error?.message || r.stderr || r.stdout || "").slice(0, 300))}`,
    );
  }
  const data = JSON.parse(r.stdout || "{}") as { embedding?: unknown };
  if (!Array.isArray(data.embedding) || data.embedding.length === 0) {
    throw new Error("ollama embed: empty embedding");
  }
  const vec = new Float32Array(data.embedding.length);
  for (let i = 0; i < data.embedding.length; i++) {
    const v = data.embedding[i];
    if (typeof v !== "number" || !Number.isFinite(v)) {
      throw new Error(`ollama embed: non-finite element at index ${i}`);
    }
    vec[i] = v;
  }
  return vec;
}

function parseVector(jsonText: string): Float32Array {
  const arr = JSON.parse(jsonText) as unknown;
  if (!Array.isArray(arr) || arr.length === 0) {
    throw new Error("embedder: empty vector");
  }
  const out = new Float32Array(arr.length);
  for (let i = 0; i < arr.length; i++) {
    const v = arr[i];
    if (typeof v !== "number" || !Number.isFinite(v)) {
      throw new Error(`embedder: non-finite vector element at index ${i}`);
    }
    out[i] = v;
  }
  return out;
}

/**
 * The interpreter that runs `scripts/embed_minilm.py`.
 *
 * Overridable because "python3" resolves differently depending on who is
 * asking, and the difference is not cosmetic. On this machine an interactive
 * shell finds an interpreter with numpy and onnxruntime installed, while a
 * *login* shell — which is what `launchd` and `systemd` units run — finds
 * `/usr/bin/python3`, which has neither. The scheduled ingest therefore
 * embedded the whole corpus with hash vectors every morning and exited 0.
 *
 * Naming the interpreter is the only reliable fix: PATH is the thing that
 * differs, so a setting that depends on PATH cannot resolve it.
 */
function pythonBin(): string {
  const raw = process.env.CHAMBER_PYTHON;
  return raw && raw.trim() !== "" ? raw.trim() : "python3";
}

export function minilmServeCommand(): string[] {
  return [pythonBin(), SCRIPT, "--serve"];
}

/** UTF-8 bytes of JSON on one stdin write. Under the pipe buffer spawnSync fills in one write. */
export const STDIN_CAP_BYTES = 12_288;

/** Runs one stdin payload and returns one vector per text in that payload. */
export type MinilmSpawn = (payload: string) => number[][];

function stdinCapError(bytes: number, capBytes: number): Error {
  return new Error(`stdin cap exceeded (${bytes} > ${capBytes} bytes)`);
}

function payloadBytes(texts: readonly string[]): number {
  return Buffer.byteLength(JSON.stringify(texts), "utf8");
}

/**
 * Groups whose JSON fits in `capBytes`, in input order.
 * A text that does not fit alone throws before any group is returned.
 */
export function chunkJsonStdin(texts: readonly string[], capBytes: number): string[][] {
  const groups: string[][] = [];
  let current: string[] = [];
  for (const text of texts) {
    const alone = payloadBytes([text]);
    if (alone > capBytes) throw stdinCapError(alone, capBytes);
    if (current.length === 0) {
      current = [text];
      continue;
    }
    const next = [...current, text];
    if (payloadBytes(next) <= capBytes) {
      current = next;
      continue;
    }
    groups.push(current);
    current = [text];
  }
  if (current.length > 0) groups.push(current);
  return groups;
}

function readVectors(stdout: string): number[][] {
  const line = stdout.trim().split("\n").filter(Boolean).pop();
  if (!line) throw new Error("embed_minilm: no stdout");
  const arr = JSON.parse(line) as number[][];
  if (!Array.isArray(arr)) throw new Error("embed_minilm: expected a JSON array of vectors");
  return arr;
}

function spawnMinilmStdin(payload: string): number[][] {
  const r = spawnSync(pythonBin(), [SCRIPT, "--json", "-"], {
    input: payload,
    encoding: "utf-8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: 180_000,
  });
  if (r.error) throw r.error;
  if (r.status === MINILM_WEIGHTS_REFUSED_EXIT) throw new MinilmIntegrityError(refusalDetail(r.stderr));
  if (r.status !== 0) {
    throw new Error(
      `embed_minilm failed (${r.status}): ${jsonForTerminal((r.stderr || "").trim().slice(0, 400))}`,
    );
  }
  noteTruncation(r.stderr || "");
  return readVectors(r.stdout || "");
}

/** Embed one string with MiniLM. The text goes on stdin, not argv. */
export function embedMinilm(text: string): Float32Array {
  const groups = chunkJsonStdin([text], STDIN_CAP_BYTES);
  const vecs = spawnMinilmStdin(JSON.stringify(groups[0]));
  if (vecs.length !== 1 || !vecs[0]) throw new Error("embed_minilm: expected one vector");
  return Float32Array.from(vecs[0]);
}

/**
 * Batch embed. One spawn per group that fits on stdin. A later failure
 * discards vectors already produced in this call.
 */
export function embedMinilmBatch(texts: string[], spawn: MinilmSpawn = spawnMinilmStdin): Float32Array[] {
  if (texts.length === 0) return [];
  const groups = chunkJsonStdin(texts, STDIN_CAP_BYTES);
  const out: Float32Array[] = [];
  for (const group of groups) {
    const vecs = spawn(JSON.stringify(group));
    if (vecs.length !== group.length) {
      throw new Error(`embed_minilm batch returned ${vecs.length} vectors for ${group.length} texts`);
    }
    for (const v of vecs) out.push(Float32Array.from(v));
  }
  return out;
}

export interface EmbedResult {
  vector: Float32Array;
  model: string;
  dims: number;
  kind: EmbedderKind;
}

/**
 * Embed text with the best available local model.
 * Prefer MiniLM; fall back to hash embedder.
 */
/**
 * Announce a silent downgrade once per process.
 *
 * Once, because embedding runs per passage: a per-call warning on a 28,508
 * passage ingest is 28,508 lines, which is its own way of saying nothing.
 */
/** Same once-per-process discipline, for a named embedder other than MiniLM. */
const fallbackWarned = new Set<string>();
function warnEmbedderFallback(kind: string, err: unknown): void {
  if (fallbackWarned.has(kind)) return;
  fallbackWarned.add(kind);
  console.warn(
    `chamber: WARNING — the ${kind} embedder is configured but could not run, ` +
      `so this run is writing non-semantic hash vectors. Cause: ` +
      `${err instanceof Error ? err.message : String(err)}`,
  );
}

let minilmFallbackWarned = false;

/**
 * Truncation totals accumulated across this process's embed calls.
 *
 * The python side reports overflow on stderr, which the TS side reads only on
 * failure — so on a successful run the count was written and then dropped on
 * the floor. Accumulated rather than last-write-wins: an ingest embeds in
 * batches, and the operator's question is how much of the corpus lost its
 * tail, not how much the final batch did.
 */
let truncationTotals: MinilmTruncation | null = null;

export interface MinilmTruncation {
  /** The model's trained sequence length; inputs past it lose their tail. */
  limit: number;
  /** How many inputs were truncated. */
  passages: number;
  /** Total tokens dropped across them. */
  tokensDropped: number;
  /** True length of the longest input seen, in tokens. */
  longest: number;
}

/**
 * Parse the python side's one-line truncation summary out of stderr and fold
 * it into this process's totals. Anything unparseable is ignored: a corrupt
 * diagnostic must never fail an embed that otherwise succeeded.
 */
function noteTruncation(stderr: string): void {
  if (!stderr.includes("chamber_truncation")) return;
  for (const line of stderr.split("\n")) {
    const at = line.indexOf('{"chamber_truncation"');
    if (at < 0) continue;
    try {
      const parsed = JSON.parse(line.slice(at)) as {
        chamber_truncation?: {
          limit?: number;
          passages?: number;
          tokens_dropped?: number;
          longest?: number;
        };
      };
      const t = parsed.chamber_truncation;
      if (!t || typeof t.passages !== "number") continue;
      truncationTotals = {
        limit: t.limit ?? 256,
        passages: (truncationTotals?.passages ?? 0) + t.passages,
        tokensDropped:
          (truncationTotals?.tokensDropped ?? 0) + (t.tokens_dropped ?? 0),
        longest: Math.max(truncationTotals?.longest ?? 0, t.longest ?? 0),
      };
    } catch {
      // Not our line, or malformed. Diagnostics do not get to break embedding.
    }
  }
}

export function noteMinilmStderr(stderr: string): void {
  noteTruncation(stderr);
}

/** Truncation seen in this process, or null if nothing was truncated. */
export function minilmTruncationSeen(): MinilmTruncation | null {
  return truncationTotals;
}

/** Clear accumulated truncation counters between independent runs. */
export function resetMinilmTruncation(): void {
  truncationTotals = null;
}
function warnMinilmFallback(err: unknown): void {
  if (minilmFallbackWarned) return;
  minilmFallbackWarned = true;
  const why = err instanceof Error ? err.message : String(err);
  console.warn(
    `chamber: WARNING — the MiniLM model files are present but the embedder ` +
      `could not run, so this run is writing non-semantic hash vectors ` +
      `(${HASH_MODEL}, ${HASH_DIMS}d) instead of ${MINILM_MODEL}. Retrieval ` +
      `will not find things by meaning. Cause: ${why}. ` +
      `embedMinilm shells out to python3 — check that the python3 on PATH has ` +
      `its dependencies, which a scheduled job often does not. ` +
      `Re-ingest once fixed; existing rows keep the vectors they were written with.`,
  );
}

/**
 * Clear the per-interpreter probe cache and the warn-once latch.
 *
 * Exists for the same reason `resetIsolationProbe` does: both caches make the
 * first answer the process's permanent answer, which is right in production
 * and makes a test suite order-dependent. Without this, a test asserting the
 * downgrade is announced passes or fails on whether some earlier test already
 * spent the one warning.
 */
export function resetMinilmProbe(): void {
  minilmProbe.clear();
  minilmFallbackWarned = false;
  truncationTotals = null;
  resolvedKind = null;
}

/** True when a silent MiniLM downgrade happened in this process. */
export function minilmFallbackOccurred(): boolean {
  return minilmFallbackWarned;
}

export function embedLocal(
  text: string,
  prefer: EmbedderKind | "auto" = "auto",
): EmbedResult {
  const kind =
    prefer === "auto"
      ? defaultEmbedderKind()
      : // Deliberately `minilmInstalled`, not `minilmAvailable`: an install
        // with no model files has no minilm to prefer, but one whose
        // interpreter is broken must reach the attempt below and throw.
        // Using availability here silently handed hash vectors to callers
        // that asked for minilm precisely because they must not degrade.
        prefer === "minilm" && !minilmInstalled()
        ? "hash"
        : prefer;

  if (kind === "ollama") {
    try {
      const vector = embedOllama(text);
      return {
        vector,
        model: process.env.CHAMBER_OLLAMA_EMBED_MODEL ?? OLLAMA_MODEL_DEFAULT,
        dims: vector.length,
        kind: "ollama",
      };
    } catch {
      if (prefer === "ollama") throw new Error("ollama embed failed");
    }
  }
  if (kind === "minilm") {
    try {
      const vector = embedMinilm(text);
      return {
        vector,
        model: MINILM_MODEL,
        dims: vector.length,
        kind: "minilm",
      };
    } catch (err) {
      // Weights that were refused are never a reason to write hash vectors, in
      // auto mode least of all: the probe can pass and a later spawn still be
      // refused if the file changes in between.
      if (err instanceof MinilmIntegrityError) throw err;
      if (prefer === "minilm") {
        throw new Error(
          `minilm embed failed: ${err instanceof Error ? err.message : String(err)}`,
          { cause: err },
        );
      }
      // A silent fall-through here destroyed a 28,508-passage corpus.
      //
      // `minilmAvailable()` tests that two *files* exist; it does not test that
      // the embedder runs. embedMinilm shells out to python3, so an
      // interpreter without onnxruntime on PATH — which is exactly what a
      // launchd or systemd job gets — makes availability report true and
      // execution throw. This catch then wrote a 256-dim hash vector in place
      // of a 384-dim semantic one and said nothing.
      //
      // Measured on this machine: the scheduled 08:30 ingest re-embedded every
      // passage with local-hash-v1 and exited 0, and `chamber ask` answered
      // "nothing in the corpus matches this question" for material that was
      // sitting in the index. A hash vector is a valid vector, so nothing
      // downstream could tell.
      //
      // The fallback is kept — a machine with no python is entitled to a
      // degraded index — but it is now audible exactly once per process, on
      // stderr, naming the cause. Callers that must not degrade pass
      // `prefer: "minilm"` and get the throw above.
      warnMinilmFallback(err);
    }
  }
  const vector = hashEmbed(text);
  return {
    vector,
    model: HASH_MODEL,
    dims: HASH_DIMS,
    kind: "hash",
  };
}

export function embedLocalBatch(
  texts: string[],
  prefer: EmbedderKind | "auto" = "auto",
  spawn?: MinilmSpawn,
): EmbedResult[] {
  const kind =
    prefer === "auto"
      ? defaultEmbedderKind()
      : // Deliberately `minilmInstalled`, not `minilmAvailable`: an install
        // with no model files has no minilm to prefer, but one whose
        // interpreter is broken must reach the attempt below and throw.
        // Using availability here silently handed hash vectors to callers
        // that asked for minilm precisely because they must not degrade.
        prefer === "minilm" && !minilmInstalled()
        ? "hash"
        : prefer;

  // Ollama has no batch endpoint here, so it embeds per text — but it must be
  // *attempted*. Without this branch an ollama-configured install fell straight
  // through to hash vectors, and every caller that treats `kind: "hash"` as
  // "semantic comparison is impossible" was permanently degraded: the paraphrase
  // debt gate never ran a single time on those machines, and each commit wrote a
  // degradation record nobody had a reason to investigate, because nothing was
  // broken — the branch simply did not exist.
  if (kind === "ollama") {
    try {
      return texts.map((t) => {
        const vector = embedOllama(t);
        return {
          vector,
          model: process.env.CHAMBER_OLLAMA_EMBED_MODEL ?? OLLAMA_MODEL_DEFAULT,
          dims: vector.length,
          kind: "ollama" as const,
        };
      });
    } catch (err) {
      if (prefer === "ollama")
        throw new Error("ollama batch embed failed", { cause: err });
      // Not warnMinilmFallback: that names MiniLM model files, which are
      // irrelevant when the configured embedder is ollama, and sends the
      // operator to check an install that is not the one that failed.
      warnEmbedderFallback("ollama", err);
    }
  }

  if (kind === "minilm") {
    const vecs = embedMinilmBatch(texts, spawn);
    return vecs.map((vector) => ({
      vector,
      model: MINILM_MODEL,
      dims: vector.length,
      kind: "minilm" as const,
    }));
  }
  return texts.map((t) => {
    const vector = hashEmbed(t);
    return {
      vector,
      model: HASH_MODEL,
      dims: HASH_DIMS,
      kind: "hash" as const,
    };
  });
}
