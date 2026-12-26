/**
 * Binary Merkle tree over audit_event.entry_hash leaves (sha256).
 *
 * Tree rule (sha256_binary_merkle_v1):
 *   - Leaves are entry_hash values in seq order (already digests)
 *   - Odd node at a level is promoted (duplicated pair with itself) before hash
 *   - Parent = sha256(left || right)  (64 hex chars concatenated as utf8 hex, then hashed)
 *
 * Inclusion proof: sibling hashes from leaf to root + path directions.
 */

import type { DatabaseSync } from "node:sqlite";
import { newId, sha256 } from "./hash.ts";
import { checkpointFromIncremental } from "./merkle_inc.ts";
import {
  MERKLE_ALG,
  MMR_ALG,
  merkleParent,
  buildMerkleLayers,
  buildMmrPeaks,
  proveInclusion,
  proveMmrInclusionOverLeaves,
  verifyInclusionProof,
  type InclusionProof,
} from "./merkle_core.ts";

export {
  MERKLE_ALG,
  merkleParent,
  buildMerkleLayers,
  proveInclusion,
  verifyInclusionProof,
  type InclusionProof,
};

function loadLeaves(
  db: DatabaseSync,
  fromSeq: number,
  toSeq: number,
): { seq: number; entry_hash: string }[] {
  return db
    .prepare(
      `SELECT seq, entry_hash FROM audit_event
       WHERE seq >= ? AND seq <= ?
       ORDER BY seq ASC`,
    )
    .all(fromSeq, toSeq) as { seq: number; entry_hash: string }[];
}

export interface CheckpointResult {
  id: string;
  fromSeq: number;
  toSeq: number;
  leafCount: number;
  rootHash: string;
  prevCheckpointId: string | null;
  checkpointLink: string;
}

/**
 * Create a Merkle checkpoint over audit_event seq range [fromSeq, toSeq].
 * Defaults: from last checkpoint's to_seq+1 (or 1) through current max seq.
 */
export function createMerkleCheckpoint(
  db: DatabaseSync,
  opts?: { fromSeq?: number; toSeq?: number; note?: string },
): CheckpointResult {
  let ownTx = false;
  try {
    db.exec("BEGIN IMMEDIATE");
    ownTx = true;
  } catch {
    /* already inside a caller transaction */
  }
  try {
    const maxRow = db
      .prepare(`SELECT COALESCE(MAX(seq), 0) AS m FROM audit_event`)
      .get() as { m: number };
    const maxSeq = maxRow.m;
    if (maxSeq < 1) {
      throw new Error("merkle: no audit events to checkpoint");
    }

    const prev = db
      .prepare(
        `SELECT id, to_seq, root_hash FROM merkle_checkpoint ORDER BY to_seq DESC LIMIT 1`,
      )
      .get() as { id: string; to_seq: number; root_hash: string } | undefined;

    const fromSeq = opts?.fromSeq ?? (prev ? prev.to_seq + 1 : 1);
    const toSeq = opts?.toSeq ?? maxSeq;
    if (fromSeq > toSeq) {
      throw new Error(`merkle: empty range from_seq=${fromSeq} to_seq=${toSeq}`);
    }

    const rows = loadLeaves(db, fromSeq, toSeq);
    if (rows.length === 0) {
      throw new Error("merkle: no leaves in range");
    }
    // Ensure contiguous seq coverage with no interior gaps
    const expectedLen = toSeq - fromSeq + 1;
    if (
      rows.length !== expectedLen ||
      rows[0]!.seq !== fromSeq ||
      rows[rows.length - 1]!.seq !== toSeq
    ) {
      throw new Error("merkle: audit seq range is not contiguous or incomplete");
    }

    const leaves = rows.map((r) => r.entry_hash);
    const { root } = buildMerkleLayers(leaves);

    const id = newId("mck");
    const prevId = prev?.id ?? null;
    const checkpointLink = prev
      ? sha256(`${prev.root_hash}\n${root}`)
      : sha256(`GENESIS\n${root}`);

    db.prepare(
      `INSERT INTO merkle_checkpoint (
         id, from_seq, to_seq, leaf_count, root_hash,
         prev_checkpoint_id, checkpoint_link, algorithm, note
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      fromSeq,
      toSeq,
      leaves.length,
      root,
      prevId,
      checkpointLink,
      MERKLE_ALG,
      opts?.note ?? null,
    );

    db.prepare(
      `UPDATE merkle_tip
       SET checkpoint_id = ?, root_hash = ?, to_seq = ?,
           updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
       WHERE id = 1`,
    ).run(id, root, toSeq);

    if (ownTx) db.exec("COMMIT");
    return {
      id,
      fromSeq,
      toSeq,
      leafCount: leaves.length,
      rootHash: root,
      prevCheckpointId: prevId,
      checkpointLink,
    };
  } catch (err) {
    if (ownTx) {
      try {
        db.exec("ROLLBACK");
      } catch {
        /* ignore rollback failure */
      }
    }
    throw err;
  }
}

/**
 * Prove that audit seq is in a given checkpoint (or latest covering it).
 */
export function proveAuditSeq(
  db: DatabaseSync,
  seq: number,
  checkpointId?: string,
): InclusionProof & { checkpointId: string; seq: number } {
  const cp = checkpointId
    ? (db
        .prepare(
          `SELECT id, from_seq, to_seq, root_hash, algorithm FROM merkle_checkpoint WHERE id = ?`,
        )
        .get(checkpointId) as
        | {
            id: string;
            from_seq: number;
            to_seq: number;
            root_hash: string;
            algorithm: string;
          }
        | undefined)
    : (db
        .prepare(
          `SELECT id, from_seq, to_seq, root_hash, algorithm FROM merkle_checkpoint
           WHERE from_seq <= ? AND to_seq >= ?
           ORDER BY to_seq DESC LIMIT 1`,
        )
        .get(seq, seq) as
        | {
            id: string;
            from_seq: number;
            to_seq: number;
            root_hash: string;
            algorithm: string;
          }
        | undefined);

  if (!cp) {
    throw new Error(`merkle: no checkpoint covers seq=${seq}`);
  }
  if (seq < cp.from_seq || seq > cp.to_seq) {
    throw new Error(`merkle: seq=${seq} outside checkpoint range`);
  }

  const rows = loadLeaves(db, cp.from_seq, cp.to_seq);
  const leaves = rows.map((r) => r.entry_hash);
  const leafIndex = rows.findIndex((r) => r.seq === seq);
  if (leafIndex < 0) {
    throw new Error(`merkle: audit seq=${seq} missing from checkpoint leaves`);
  }

  const alg = cp.algorithm ?? MERKLE_ALG;
  let proof: InclusionProof;
  if (alg === MERKLE_ALG) {
    proof = proveInclusion(leaves, leafIndex);
  } else if (alg === MMR_ALG) {
    proof = proveMmrInclusionOverLeaves(leaves, leafIndex);
  } else {
    throw new Error(`merkle: unsupported checkpoint algorithm ${alg}`);
  }
  if (proof.rootHash !== cp.root_hash) {
    throw new Error("merkle: recomputed root diverges from stored checkpoint");
  }
  return { ...proof, checkpointId: cp.id, seq };
}

export interface CheckpointVerifyResult {
  ok: boolean;
  checkpointId: string;
  reason?: string;
  recomputedRoot?: string;
}

/** Recompute root from audit leaves and compare to stored checkpoint. */
export function verifyMerkleCheckpoint(
  db: DatabaseSync,
  checkpointId: string,
): CheckpointVerifyResult {
  const cp = db
    .prepare(
      `SELECT id, from_seq, to_seq, root_hash, leaf_count, algorithm FROM merkle_checkpoint WHERE id = ?`,
    )
    .get(checkpointId) as
    | {
        id: string;
        from_seq: number;
        to_seq: number;
        root_hash: string;
        leaf_count: number;
        algorithm: string;
      }
    | undefined;

  if (!cp) {
    return { ok: false, checkpointId, reason: "checkpoint not found" };
  }

  const rows = loadLeaves(db, cp.from_seq, cp.to_seq);
  if (rows.length !== cp.leaf_count || rows.length === 0) {
    return {
      ok: false,
      checkpointId,
      reason: `leaf_count mismatch stored=${cp.leaf_count} actual=${rows.length}`,
    };
  }
  const leaves = rows.map((r) => r.entry_hash);
  const alg = cp.algorithm ?? MERKLE_ALG;
  let root: string;
  if (alg === MERKLE_ALG) {
    root = buildMerkleLayers(leaves).root;
  } else if (alg === MMR_ALG) {
    root = buildMmrPeaks(leaves).root;
  } else {
    return {
      ok: false,
      checkpointId,
      reason: `unsupported checkpoint algorithm ${alg}`,
    };
  }
  if (root !== cp.root_hash) {
    return {
      ok: false,
      checkpointId,
      reason: "recomputed root does not match stored root_hash",
      recomputedRoot: root,
    };
  }
  return { ok: true, checkpointId, recomputedRoot: root };
}

/** Verify checkpoint link chain (each link binds to previous root). */
export function verifyCheckpointChain(db: DatabaseSync): {
  ok: boolean;
  checked: number;
  reason?: string;
} {
  const rows = db
    .prepare(
      `SELECT id, to_seq, root_hash, prev_checkpoint_id, checkpoint_link
       FROM merkle_checkpoint ORDER BY to_seq ASC, rowid ASC`,
    )
    .all() as {
    id: string;
    to_seq: number;
    root_hash: string;
    prev_checkpoint_id: string | null;
    checkpoint_link: string | null;
  }[];

  let checked = 0;
  const byId = new Map(rows.map((r) => [r.id, r]));
  const seenPrev = new Set<string>();
  let genesisCount = 0;

  for (const r of rows) {
    if (!r.prev_checkpoint_id) {
      genesisCount++;
      if (genesisCount > 1) {
        return {
          ok: false,
          checked,
          reason: `multiple genesis checkpoints (fork at ${r.id})`,
        };
      }
      const expected = sha256(`GENESIS\n${r.root_hash}`);
      if (r.checkpoint_link !== expected) {
        return {
          ok: false,
          checked,
          reason: `genesis link mismatch at ${r.id}`,
        };
      }
    } else {
      if (r.prev_checkpoint_id === r.id) {
        return {
          ok: false,
          checked,
          reason: `self-referential checkpoint cycle at ${r.id}`,
        };
      }
      if (seenPrev.has(r.prev_checkpoint_id)) {
        return {
          ok: false,
          checked,
          reason: `checkpoint chain fork: duplicate parent ${r.prev_checkpoint_id}`,
        };
      }
      seenPrev.add(r.prev_checkpoint_id);
      const prev = byId.get(r.prev_checkpoint_id);
      if (!prev) {
        return {
          ok: false,
          checked,
          reason: `missing prev checkpoint ${r.prev_checkpoint_id}`,
        };
      }
      if (prev.to_seq > r.to_seq) {
        return {
          ok: false,
          checked,
          reason: `non-monotonic checkpoint sequence at ${r.id}`,
        };
      }
      const expected = sha256(`${prev.root_hash}\n${r.root_hash}`);
      if (r.checkpoint_link !== expected) {
        return {
          ok: false,
          checked,
          reason: `checkpoint link mismatch at ${r.id}`,
        };
      }
    }
    checked++;
  }
  if (rows.length > 0) {
    const tip = getMerkleTip(db);
    const latest = rows[rows.length - 1]!;
    if (
      tip.checkpointId !== latest.id ||
      tip.rootHash !== latest.root_hash ||
      tip.toSeq !== latest.to_seq
    ) {
      return {
        ok: false,
        checked,
        reason: "merkle_tip does not match latest checkpoint",
      };
    }
  }
  return { ok: true, checked };
}

/**
 * Auto-checkpoint when new events since last tip exceed N (config).
 * Returns new checkpoint or null if not needed.
 */
export function maybeAutoCheckpoint(db: DatabaseSync): CheckpointResult | null {
  const enabled = db
    .prepare(`SELECT value FROM chamber_config WHERE key = 'merkle.enabled'`)
    .get() as { value: string } | undefined;
  if (enabled && enabled.value !== "on") return null;

  const everyRow = db
    .prepare(
      `SELECT value FROM chamber_config WHERE key = 'merkle.auto_checkpoint_every_n'`,
    )
    .get() as { value: string } | undefined;
  const everyN = parseInt(everyRow?.value ?? "64", 10);

  const tip = db
    .prepare(`SELECT to_seq FROM merkle_tip WHERE id = 1`)
    .get() as { to_seq: number | null };
  const maxRow = db
    .prepare(`SELECT COALESCE(MAX(seq), 0) AS m FROM audit_event`)
    .get() as { m: number };

  const last = tip.to_seq ?? 0;
  if (maxRow.m - last < everyN) return null;
  // Prefer incremental snapshot (live MMR root, no full leaf reload)
  const snap = checkpointFromIncremental(db, "auto-inc");
  if (snap) {
    return {
      id: snap.id,
      fromSeq: snap.fromSeq,
      toSeq: snap.toSeq,
      leafCount: snap.leafCount,
      rootHash: snap.rootHash,
      prevCheckpointId: null,
      checkpointLink: "",
    };
  }
  return createMerkleCheckpoint(db);
}

export function getMerkleTip(db: DatabaseSync): {
  checkpointId: string | null;
  rootHash: string | null;
  toSeq: number | null;
} {
  const tip = db
    .prepare(
      `SELECT checkpoint_id, root_hash, to_seq FROM merkle_tip WHERE id = 1`,
    )
    .get() as {
    checkpoint_id: string | null;
    root_hash: string | null;
    to_seq: number | null;
  };
  return {
    checkpointId: tip.checkpoint_id,
    rootHash: tip.root_hash,
    toSeq: tip.to_seq,
  };
}
