/**
 * Hermes-style scheduled jobs — runs prompts through Chamber turn path.
 * Execution is local; delivery channel recorded for spend/audit.
 */

import type { DatabaseSync } from "node:sqlite";
import { newId } from "./hash.ts";
import { appendAudit } from "./audit.ts";
import { recordSpend } from "./spend.ts";

export interface CronJob {
  id: string;
  name: string;
  schedule: string;
  prompt: string;
  enabled: number;
  lastRunAt: string | null;
  nextRunAt: string | null;
  lastStatus: string | null;
}

/** Parse supported schedules: interval:Nm | interval:Nh | interval:Nd (N >= 1), hourly, daily. */
export function computeNextRun(schedule: string, from = new Date()): Date {
  const trimmed = schedule.trim();
  const m = trimmed.match(/^interval:(\d+)([mhd])$/i);
  if (m) {
    const n = Number(m[1]);
    if (!Number.isInteger(n) || n <= 0) {
      throw new Error(`cron: invalid interval "${schedule}" — multiplier must be a positive integer`);
    }
    const unit = m[2]!.toLowerCase();
    const ms =
      unit === "m" ? n * 60_000 : unit === "h" ? n * 3_600_000 : n * 86_400_000;
    return new Date(from.getTime() + ms);
  }
  if (trimmed === "hourly" || trimmed === "0 * * * *") {
    return new Date(from.getTime() + 3_600_000);
  }
  if (trimmed === "daily" || trimmed === "0 0 * * *") {
    return new Date(from.getTime() + 86_400_000);
  }
  throw new Error(
    `cron: unsupported schedule "${schedule}" — use interval:<N><m|h|d> (N >= 1), hourly, or daily`,
  );
}

export function addCronJob(
  db: DatabaseSync,
  input: { name: string; schedule: string; prompt: string },
): string {
  const id = newId("cron");
  const next = computeNextRun(input.schedule).toISOString();
  db.prepare(
    `INSERT INTO cron_job (id, name, schedule, prompt, next_run_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(id, input.name, input.schedule, input.prompt, next);
  appendAudit(db, {
    category: "system",
    action: "cron_add",
    actor: "human",
    subjectId: id,
    detail: { name: input.name, schedule: input.schedule },
  });
  return id;
}

export function listCronJobs(db: DatabaseSync): CronJob[] {
  return db
    .prepare(
      `SELECT id, name, schedule, prompt, enabled,
              last_run_at AS lastRunAt, next_run_at AS nextRunAt, last_status AS lastStatus
       FROM cron_job ORDER BY name`,
    )
    .all() as unknown as CronJob[];
}

export function setCronEnabled(db: DatabaseSync, id: string, enabled: boolean): void {
  db.prepare(`UPDATE cron_job SET enabled = ? WHERE id = ?`).run(enabled ? 1 : 0, id);
}

/**
 * Run due jobs. handler receives prompt; returns status string.
 * Spend recorded on channel cron.
 */
export function runDueCronJobs(
  db: DatabaseSync,
  handler: (prompt: string, job: CronJob) => string,
  now = new Date(),
): { ran: number; results: { id: string; status: string }[] } {
  const iso = now.toISOString();
  const due = db
    .prepare(
      `SELECT id, name, schedule, prompt, enabled,
              last_run_at AS lastRunAt, next_run_at AS nextRunAt, last_status AS lastStatus
       FROM cron_job
       WHERE enabled = 1 AND (next_run_at IS NULL OR next_run_at <= ?)`,
    )
    .all(iso) as unknown as CronJob[];

  const results: { id: string; status: string }[] = [];
  for (const job of due) {
    // Atomically advance next_run_at before invoking handler so concurrent
    // cron runners cannot execute the same due job twice. A bad legacy schedule
    // fails only that job instead of starving subsequent due jobs.
    let next: string;
    try {
      next = computeNextRun(job.schedule, now).toISOString();
    } catch (e) {
      const errStatus = `error: ${String(e).slice(0, 120)}`;
      db.prepare(
        `UPDATE cron_job SET enabled = 0, last_status = ? WHERE id = ?`,
      ).run(errStatus.slice(0, 200), job.id);
      results.push({ id: job.id, status: errStatus });
      continue;
    }
    const claim = db
      .prepare(
        `UPDATE cron_job
         SET next_run_at = ?
         WHERE id = ? AND enabled = 1 AND (next_run_at IS NULL OR next_run_at <= ?)`,
      )
      .run(next, job.id, iso);
    if (Number(claim.changes ?? 0) === 0) continue;

    let status: string;
    try {
      status = handler(job.prompt, job);
    } catch (e) {
      status = `error: ${String(e).slice(0, 120)}`;
    }
    db.prepare(
      `UPDATE cron_job
       SET last_run_at = ?, last_status = ?
       WHERE id = ?`,
    ).run(iso, status.slice(0, 200), job.id);
    recordSpend(db, {
      channel: "cron",
      model: "cron-runner",
      modelFamily: "local",
      inputTokens: Math.ceil(job.prompt.length / 4),
      outputTokens: Math.ceil(status.length / 4),
      costUsd: 0,
      detail: { jobId: job.id, name: job.name },
    });
    appendAudit(db, {
      category: "system",
      action: "cron_run",
      actor: "system",
      subjectId: job.id,
      detail: { status: status.slice(0, 100) },
    });
    results.push({ id: job.id, status });
  }
  return { ran: results.length, results };
}
