/**
 * Core binary Merkle & MMR hashing primitives (leaf module with no DB imports).
 *
 * Extracted so `merkle.ts` and `merkle_inc.ts` share `merkleParent`,
 * `buildMerkleLayers`, `proveInclusion`, `verifyInclusionProof`, and `bagPeaks`
 * without a circular runtime ES module import.
 */

import { sha256 } from "./hash.ts";

export const MERKLE_ALG = "sha256_binary_merkle_v1";
export const MMR_ALG = "sha256_mmr_peaks_v1";

const HEX64 = /^[0-9a-f]{64}$/;

/** Parent hash of two child hex digests. */
export function merkleParent(leftHex: string, rightHex: string): string {
  return sha256(leftHex + rightHex);
}

/** Left-to-right fold over MMR peak hashes. */
export function bagPeaks(peakHashes: string[]): string {
  if (peakHashes.length === 0) throw new Error("mmr: empty peaks");
  let acc = peakHashes[0]!;
  for (let i = 1; i < peakHashes.length; i++) {
    acc = merkleParent(acc, peakHashes[i]!);
  }
  return acc;
}

/** Compute the MMR peaks (sorted ascending by height) and bagged root over leaves. */
export function buildMmrPeaks(leaves: string[]): {
  root: string;
  peaks: { height: number; hash: string; startIdx: number; endIdx: number }[];
} {
  if (leaves.length === 0) {
    throw new Error("mmr: cannot build tree from zero leaves");
  }
  const byHeight = new Map<
    number,
    { height: number; hash: string; startIdx: number; endIdx: number }
  >();
  for (let idx = 0; idx < leaves.length; idx++) {
    let cur = { height: 0, hash: leaves[idx]!, startIdx: idx, endIdx: idx };
    while (byHeight.has(cur.height)) {
      const left = byHeight.get(cur.height)!;
      byHeight.delete(cur.height);
      cur = {
        height: cur.height + 1,
        hash: merkleParent(left.hash, cur.hash),
        startIdx: left.startIdx,
        endIdx: cur.endIdx,
      };
    }
    byHeight.set(cur.height, cur);
  }
  const peaks = [...byHeight.values()].sort((a, b) => a.height - b.height);
  return { root: bagPeaks(peaks.map((p) => p.hash)), peaks };
}

/**
 * Build layers bottom-up. Returns { root, layers } where layers[0] is leaves.
 * Empty input throws.
 */
export function buildMerkleLayers(leaves: string[]): {
  root: string;
  layers: string[][];
} {
  if (leaves.length === 0) {
    throw new Error("merkle: cannot build tree from zero leaves");
  }
  const layers: string[][] = [leaves.slice()];
  let level = leaves.slice();
  while (level.length > 1) {
    const next: string[] = [];
    for (let i = 0; i < level.length; i += 2) {
      if (i + 1 < level.length) {
        next.push(merkleParent(level[i]!, level[i + 1]!));
      } else {
        // Promote odd leaf by hashing with itself
        next.push(merkleParent(level[i]!, level[i]!));
      }
    }
    layers.push(next);
    level = next;
  }
  return { root: level[0]!, layers };
}

export interface InclusionProof {
  leafHash: string;
  leafIndex: number;
  leafCount: number;
  /** Sibling hash at each level from leaf toward root */
  siblings: string[];
  /** true = current node was right child (sibling is left) */
  wasRight: boolean[];
  rootHash: string;
  algorithm: string;
}

export function proveInclusion(
  leaves: string[],
  leafIndex: number,
): InclusionProof {
  if (leafIndex < 0 || leafIndex >= leaves.length) {
    throw new Error("merkle: leafIndex out of range");
  }
  const { root, layers } = buildMerkleLayers(leaves);
  const siblings: string[] = [];
  const wasRight: boolean[] = [];
  let idx = leafIndex;
  for (let L = 0; L < layers.length - 1; L++) {
    const level = layers[L]!;
    const isRight = idx % 2 === 1;
    wasRight.push(isRight);
    if (isRight) {
      siblings.push(level[idx - 1]!);
    } else if (idx + 1 < level.length) {
      siblings.push(level[idx + 1]!);
    } else {
      // Odd last node — sibling is self
      siblings.push(level[idx]!);
    }
    idx = Math.floor(idx / 2);
  }
  return {
    leafHash: leaves[leafIndex]!,
    leafIndex,
    leafCount: leaves.length,
    siblings,
    wasRight,
    rootHash: root,
    algorithm: MERKLE_ALG,
  };
}

/** Prove inclusion of `leafIndex` under the bagged MMR root (`sha256_mmr_peaks_v1`). */
export function proveMmrInclusionOverLeaves(
  leaves: string[],
  leafIndex: number,
): InclusionProof {
  if (leafIndex < 0 || leafIndex >= leaves.length) {
    throw new Error("mmr: leafIndex out of range");
  }
  const { root, peaks } = buildMmrPeaks(leaves);
  const peakPos = peaks.findIndex(
    (p) => p.startIdx <= leafIndex && leafIndex <= p.endIdx,
  );
  if (peakPos < 0) {
    throw new Error(`mmr: no peak covers leafIndex=${leafIndex}`);
  }
  const peak = peaks[peakPos]!;
  const peakLeaves = leaves.slice(peak.startIdx, peak.endIdx + 1);
  const inside = proveInclusion(peakLeaves, leafIndex - peak.startIdx);
  const siblings = [...inside.siblings];
  const wasRight = [...inside.wasRight];

  // Bagging folds left-to-right: (...((p0 || p1) || p2) ... || pk-1).
  if (peakPos > 0) {
    const leftBag = bagPeaks(peaks.slice(0, peakPos).map((p) => p.hash));
    siblings.push(leftBag);
    wasRight.push(true);
  }
  for (let j = peakPos + 1; j < peaks.length; j++) {
    siblings.push(peaks[j]!.hash);
    wasRight.push(false);
  }

  return {
    leafHash: leaves[leafIndex]!,
    leafIndex,
    leafCount: leaves.length,
    siblings,
    wasRight,
    rootHash: root,
    algorithm: MMR_ALG,
  };
}

function expectedMmrProofDepth(leafIndex: number, leafCount: number): number {
  const peaks: { height: number; startIdx: number; endIdx: number }[] = [];
  let offset = 0;
  let rem = leafCount;
  while (rem > 0) {
    let height = Math.floor(Math.log2(rem));
    // Guard against IEEE-754 Math.log2 rounding up at 2^k - 1 for k >= 49.
    while (height > 0 && 2 ** height > rem) height--;
    const size = 2 ** height;
    peaks.push({ height, startIdx: offset, endIdx: offset + size - 1 });
    offset += size;
    rem -= size;
  }
  peaks.sort((a, b) => a.height - b.height);
  const peakPos = peaks.findIndex(
    (p) => p.startIdx <= leafIndex && leafIndex <= p.endIdx,
  );
  if (peakPos < 0) return -1;
  const peak = peaks[peakPos]!;
  const bagSiblings = (peakPos > 0 ? 1 : 0) + (peaks.length - 1 - peakPos);
  return peak.height + bagSiblings;
}

/** Verify an inclusion proof against an expected root. */
export function verifyInclusionProof(
  proof: InclusionProof,
  expectedRoot?: string,
): { ok: boolean; computedRoot: string; reason?: string } {
  if (proof.algorithm !== MERKLE_ALG && proof.algorithm !== MMR_ALG) {
    return {
      ok: false,
      computedRoot: "",
      reason: `unsupported algorithm ${proof.algorithm}`,
    };
  }
  if (
    !Number.isInteger(proof.leafCount) ||
    proof.leafCount < 1 ||
    !Number.isInteger(proof.leafIndex) ||
    proof.leafIndex < 0 ||
    proof.leafIndex >= proof.leafCount
  ) {
    return {
      ok: false,
      computedRoot: "",
      reason: "invalid leafIndex or leafCount",
    };
  }
  if (proof.siblings.length !== proof.wasRight.length) {
    return {
      ok: false,
      computedRoot: "",
      reason: "siblings and wasRight length mismatch",
    };
  }
  const expectedDepth =
    proof.algorithm === MERKLE_ALG
      ? proof.leafCount === 1
        ? 0
        : Math.ceil(Math.log2(proof.leafCount))
      : expectedMmrProofDepth(proof.leafIndex, proof.leafCount);
  if (proof.siblings.length !== expectedDepth) {
    return {
      ok: false,
      computedRoot: "",
      reason: `proof depth ${proof.siblings.length} does not match expected ${expectedDepth}`,
    };
  }
  if (!HEX64.test(proof.leafHash)) {
    return {
      ok: false,
      computedRoot: "",
      reason: "invalid leafHash format",
    };
  }
  let hash = proof.leafHash;
  for (let i = 0; i < proof.siblings.length; i++) {
    const sib = proof.siblings[i]!;
    if (!HEX64.test(sib)) {
      return {
        ok: false,
        computedRoot: "",
        reason: `invalid sibling hash at level ${i}`,
      };
    }
    if (proof.wasRight[i]) {
      hash = merkleParent(sib, hash);
    } else {
      hash = merkleParent(hash, sib);
    }
  }
  const expected = expectedRoot ?? proof.rootHash;
  if (hash !== expected) {
    return {
      ok: false,
      computedRoot: hash,
      reason: "computed root does not match expected",
    };
  }
  return { ok: true, computedRoot: hash };
}
