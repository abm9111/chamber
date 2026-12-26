/**
 * PROBE: flagship gates are absent from the hash-chained audit trail.
 *
 * commit_belief and try_activate_skill write only to the unchained `gate_event`
 * table. Sixteen other modules call appendAudit; these two — the ones the
 * README's invariant is about — do not.
 *
 * Expected to FAIL (audit_event > 0) once Phase 1.2 lands.
 *
 *   node --experimental-strip-types probes/gate_audit.ts
 */

import { openChamberDb } from "../src/db.ts";
import { commitBelief } from "../src/commit_belief.ts";
import { tryActivateSkill } from "../src/try_activate_skill.ts";
import { registerSkill } from "../src/skills_registry.ts";
import { verifyAuditChain } from "../src/audit.ts";
import { sha256 } from "../src/hash.ts";

const db = openChamberDb();

commitBelief(db, {
  type: "belief",
  text: "A claim that should be audited.",
  sources: [],
  authorFamily: "probe",
  path: "deep",
});
commitBelief(db, {
  type: "observation",
  text: "An observation that should be audited.",
  sources: [{ kind: "transcript", refId: "probe", snapshotHash: "deadbeef" }],
  authorFamily: "probe",
  path: "fast",
});

const skillBody = "# probe-skill\n";
const reg = registerSkill(db, {
  name: "probe-audit-skill",
  body: skillBody,
  source: "human",
});
if (!reg.id) {
  console.error("control failed: registerSkill returned no skill id");
  process.exit(1);
}
tryActivateSkill(db, {
  skillId: reg.id,
  currentContentHash: sha256(skillBody),
  requestedCapabilities: [],
  turnId: "probe-turn",
});

const gate = db.prepare("SELECT count(*) n FROM gate_event").get() as { n: number };
const audit = db
  .prepare("SELECT count(*) n FROM audit_event WHERE category = 'gate'")
  .get() as { n: number };
const actions = (
  db
    .prepare("SELECT DISTINCT action FROM audit_event WHERE category = 'gate'")
    .all() as { action: string }[]
).map((r) => r.action);
const chain = verifyAuditChain(db);

console.log("gate_event rows       :", gate.n, "(unchained, plain table)");
console.log("audit_event gate rows :", audit.n, "(hash-chained)");
console.log("audit gate actions    :", actions.join(", "));
console.log("audit chain verified  :", JSON.stringify(chain));

const failures: string[] = [];
if (gate.n < 3) {
  failures.push(`control failed: expected >= 3 gate_event rows, got ${gate.n}`);
}
if (audit.n < gate.n) {
  failures.push(`unchained gate decisions: ${gate.n} gate_event rows vs ${audit.n} chained audit_event gate rows`);
}
if (!actions.some((a) => a.startsWith("commit:"))) {
  failures.push("commit_belief gate decisions are absent from audit_event");
}
if (!actions.some((a) => a.startsWith("activate:"))) {
  failures.push("try_activate_skill gate decisions are absent from audit_event");
}
if (!chain.ok) {
  failures.push(`audit chain verification failed: ${chain.reason ?? "unknown"}`);
}

console.log(
  failures.length > 0
    ? `\n>>> CONFIRMED — gate audit invariant broken:\n${failures.map((f) => `    - ${f}`).join("\n")}`
    : "\n>>> gates are chained (commit_belief + try_activate_skill verified in audit_event)",
);
process.exit(failures.length > 0 ? 1 : 0);
