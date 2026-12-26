/**
 * Model adapter — every completion must go through recordSpend.
 *
 * Modes:
 *   CHAMBER_MODEL=stub     (default) deterministic local stub
 *   CHAMBER_MODEL=openai   OpenAI-compatible Chat Completions
 *     CHAMBER_API_KEY, CHAMBER_API_BASE (default https://api.openai.com/v1)
 *     CHAMBER_API_MODEL (default gpt-4o-mini)
 *
 * All three, and the mode itself, may also come from `model.mode`/`base`/`name`
 * in the config file; src/cli.ts seeds them into the environment only where
 * unset, so env still outranks config. CHAMBER_API_KEY is the exception and is
 * read from the environment alone — see src/config.ts.
 *
 * The default is `stub`, and that default is load-bearing in the wrong
 * direction: it answers every question with a fixed string. Anything that
 * reports Chamber's configuration must say which mode is live, or a base and
 * model name will be read as evidence they are being used.
 */

import type { DatabaseSync } from "node:sqlite";
import { isLoopbackBase } from "./config.ts";
import { recordSpend, type SpendChannel } from "./spend.ts";
import { jsonForTerminal } from "./terminal_text.ts";

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface CompleteInput {
  messages: ChatMessage[];
  channel?: SpendChannel;
  turnId?: string;
  sessionId?: string;
  /** Hint for stub behavior */
  userText?: string;
}

export interface CompleteResult {
  text: string;
  model: string;
  modelFamily: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  spendId: string;
  mode: "stub" | "openai";
}

function estimateTokens(s: string): number {
  return Math.max(1, Math.ceil(s.length / 4));
}

function stubComplete(input: CompleteInput): Omit<CompleteResult, "spendId"> {
  const user =
    input.userText ??
    [...input.messages].reverse().find((m) => m.role === "user")?.content ??
    "";
  const lower = user.toLowerCase();
  let text: string;
  if (/\b(remember|prefer)\b/.test(lower)) {
    text =
      "Noted. Preference recorded under approval workflow (routine memory path).";
  } else if (/\b(skill|procedure|workflow)\b/.test(lower)) {
    text =
      "Skill draft queued for human approval — Chamber does not auto-apply skill writes.";
  } else if (/\b(fact|believe|commit)\s*:/.test(lower) || /\bfact:/.test(lower)) {
    text =
      "Claim received on deep path. Unsourced assertions mint citation debt before they are load-bearing.";
  } else if (/\b(what|who|how|why)\b/.test(lower)) {
    text =
      "I can answer from committed observations and retrieved corpus pins only. Ask me to search or state a fact: claim.";
  } else {
    text =
      "Acknowledged. Gates ran; see spend footer and pending queue for side effects.";
  }
  const inputTokens = estimateTokens(
    input.messages.map((m) => m.content).join("\n"),
  );
  const outputTokens = estimateTokens(text);
  return {
    text,
    model: "stub-local",
    modelFamily: "stub",
    inputTokens,
    outputTokens,
    costUsd: (inputTokens * 0.0000001 + outputTokens * 0.0000002) || 0.0001,
    mode: "stub",
  };
}

const DEFAULT_MODEL_TIMEOUT_MS = 180_000;

/**
 * `AbortSignal.timeout` takes a 32-bit signed millisecond count and does not
 * refuse a larger one: it logs TimeoutOverflowWarning and fires after 1 ms.
 * Measured on Node 26.10 — a 2147483648 ms timeout aborted within 300 ms. So the
 * ceiling is enforced here, where the operator can be told, instead of being
 * discovered as a model call that dies at once.
 */
const MAX_MODEL_TIMEOUT_MS = 2_147_483_647;

/**
 * How long one model request may take, from `CHAMBER_MODEL_TIMEOUT_MS`.
 *
 * Unset means the default. Any set value that is not a string of digits naming
 * 1..2147483647 throws and names the variable — including the empty string and
 * `0`. It is never replaced by the default: a typo that silently turned a
 * 20 s budget into 180 s is the same defect as having no budget.
 */
export function modelTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.CHAMBER_MODEL_TIMEOUT_MS;
  if (raw === undefined) return DEFAULT_MODEL_TIMEOUT_MS;
  const ms = /^[0-9]+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(ms) || ms < 1 || ms > MAX_MODEL_TIMEOUT_MS) {
    throw new Error(
      `CHAMBER_MODEL_TIMEOUT_MS must be a whole number of milliseconds from 1 ` +
        `to ${MAX_MODEL_TIMEOUT_MS}, got ${JSON.stringify(raw)}. Unset it to use ` +
        `the ${DEFAULT_MODEL_TIMEOUT_MS} ms default.`,
    );
  }
  return ms;
}

/** `ms` as seconds, to at most one decimal place: 200 -> "0.2", 180000 -> "180". */
function secondsLabel(ms: number): string {
  return String(Math.round(ms / 100) / 10);
}

function isTimeoutError(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { name?: unknown }).name === "TimeoutError"
  );
}

async function openaiComplete(
  input: CompleteInput,
): Promise<Omit<CompleteResult, "spendId">> {
  const base = (process.env.CHAMBER_API_BASE ?? "https://api.openai.com/v1").replace(
    /\/$/,
    "",
  );
  // A key is required for anything off this machine, and optional for a
  // loopback server — llama.cpp, LM Studio and Ollama accept any bearer or
  // none, so demanding one made the documented "works with no CHAMBER_*
  // variables set" impossible and taught operators to export a dummy value.
  // A habit of exporting a fake CHAMBER_API_KEY is worth removing: the same
  // export is live when the base is later pointed at a remote host.
  //
  // The waiver keys off the base actually being used, not off config, so an
  // env-supplied remote base still demands a key even when the file's base was
  // loopback. `isLoopbackBase` is the same predicate that restricts a
  // file-sourced base, so the two cannot drift apart.
  const local = isLoopbackBase(base);
  const key = process.env.CHAMBER_API_KEY;
  if (!local && !/^https:\/\//i.test(base) && process.env.CHAMBER_ALLOW_INSECURE_HTTP !== "1") {
    throw new Error(
      `CHAMBER_MODEL=openai requires https:// for a non-loopback base (${base})`,
    );
  }
  if (!key && !local) {
    throw new Error(
      `CHAMBER_MODEL=openai requires CHAMBER_API_KEY for a non-loopback base (${base})`,
    );
  }
  const model = process.env.CHAMBER_API_MODEL ?? "gpt-4o-mini";
  // Read before the request exists, so a bad value fails the call before any
  // network traffic.
  const timeoutMs = modelTimeoutMs();
  // One signal for the whole exchange: connecting, waiting for headers and
  // reading the body all run on this clock. A server that sends a status line
  // and then stalls is abandoned exactly like one that never answers.
  const signal = AbortSignal.timeout(timeoutMs);
  type CompletionBody = {
    choices?: { message?: { content?: string; reasoning_content?: string } }[];
    usage?: { prompt_tokens?: number; completion_tokens?: number };
    model?: string;
  };
  let data: CompletionBody;
  try {
    // Omitted entirely rather than sent as "Bearer undefined", which some local
    // servers reject outright and others log as a credential.
    const res = await fetch(`${base}/chat/completions`, {
      method: "POST",
      headers: {
        ...(key ? { Authorization: `Bearer ${key}` } : {}),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        messages: input.messages,
        temperature: 0.3,
      }),
      redirect: "error",
      signal,
    });
    if (!res.ok) {
      let body = "";
      try {
        const reader = res.body?.getReader();
        if (reader) {
          const dec = new TextDecoder();
          while (body.length < 1024) {
            const { value, done } = await reader.read();
            if (done) break;
            body += dec.decode(value, { stream: true });
          }
          void reader.cancel().catch(() => {});
        } else {
          body = (await res.text()).slice(0, 1024);
        }
      } catch {
        /* ignore body read error */
      }
      const redacted = key && key.length >= 6 ? body.replaceAll(key, "<key>") : body;
      const clean = jsonForTerminal(redacted.slice(0, 300));
      throw new Error(`openai complete ${res.status}: ${clean}`);
    }
    data = (await res.json()) as CompletionBody;
  } catch (err) {
    if (isTimeoutError(err)) {
      throw new Error(
        `model endpoint ${base} did not answer within ${secondsLabel(timeoutMs)} s ` +
          `(CHAMBER_MODEL_TIMEOUT_MS)`,
        { cause: err },
      );
    }
    throw err;
  }
  // Reasoning models (local and hosted) route their answer to reasoning_content
  // and leave content empty; treat a wholly empty reply as an error, not as "".
  const message = data.choices?.[0]?.message;
  const contentStr = typeof message?.content === "string" ? message.content : "";
  const reasoningStr =
    typeof message?.reasoning_content === "string" ? message.reasoning_content : "";
  const text = contentStr.trim() ? contentStr : reasoningStr;
  if (!text) {
    throw new Error(
      "openai complete returned no content (checked content and reasoning_content)",
    );
  }
  const rawPrompt = data.usage?.prompt_tokens;
  const rawComp = data.usage?.completion_tokens;
  const inputTokens =
    typeof rawPrompt === "number" && Number.isFinite(rawPrompt) && rawPrompt >= 0
      ? Math.floor(rawPrompt)
      : estimateTokens(input.messages.map((m) => m.content).join("\n"));
  const outputTokens =
    typeof rawComp === "number" && Number.isFinite(rawComp) && rawComp >= 0
      ? Math.floor(rawComp)
      : estimateTokens(text);
  // rough default pricing if API omits; override via env micros later
  const costUsd = inputTokens * 0.00000015 + outputTokens * 0.0000006;
  return {
    text,
    model: data.model ?? model,
    modelFamily: "openai-compatible",
    inputTokens,
    outputTokens,
    costUsd,
    mode: "openai",
  };
}

/**
 * Complete + always recordSpend in the same call path.
 */
export async function complete(
  db: DatabaseSync,
  input: CompleteInput,
): Promise<CompleteResult> {
  const mode = (process.env.CHAMBER_MODEL ?? "stub").toLowerCase();
  const raw =
    mode === "openai" ? await openaiComplete(input) : stubComplete(input);

  const spendId = recordSpend(db, {
    channel: input.channel ?? "chat",
    model: raw.model,
    modelFamily: raw.modelFamily,
    inputTokens: raw.inputTokens,
    outputTokens: raw.outputTokens,
    costUsd: raw.costUsd,
    turnId: input.turnId,
    sessionId: input.sessionId,
    detail: { mode: raw.mode },
  });

  return { ...raw, spendId };
}

/** Sync wrapper for CLI paths that are not async-first. */
/**
 * Can the synchronous completion path serve this process at all?
 *
 * Callers that mutate state before completing must ask this first. `completeSync`
 * refuses the openai mode by design, but `chamber turn` consulted it only after
 * committing the observation — so the ledger gained a belief and the operator
 * gained a stack trace. A precondition checked after the write is not a
 * precondition.
 */
export function syncCompletionAvailable(): { ok: boolean; reason?: string } {
  const mode = (process.env.CHAMBER_MODEL ?? "stub").toLowerCase();
  if (mode === "openai") {
    return {
      ok: false,
      reason:
        "`chamber turn` is a heuristic, stub-only surface — it never talks to a " +
        "model server, so a config with model.mode \"openai\" cannot drive it. " +
        "This is not a misconfiguration: use `chamber ask` for a live model " +
        "(it awaits the async path), or CHAMBER_MODEL=stub to see the gates " +
        "run offline.",
    };
  }
  return { ok: true };
}

export function completeSync(
  db: DatabaseSync,
  input: CompleteInput,
): CompleteResult {
  const mode = (process.env.CHAMBER_MODEL ?? "stub").toLowerCase();
  if (mode === "openai") {
    throw new Error("completeSync does not support openai; use await complete()");
  }
  const raw = stubComplete(input);
  const spendId = recordSpend(db, {
    channel: input.channel ?? "chat",
    model: raw.model,
    modelFamily: raw.modelFamily,
    inputTokens: raw.inputTokens,
    outputTokens: raw.outputTokens,
    costUsd: raw.costUsd,
    turnId: input.turnId,
    sessionId: input.sessionId,
    detail: { mode: "stub" },
  });
  return { ...raw, spendId };
}
