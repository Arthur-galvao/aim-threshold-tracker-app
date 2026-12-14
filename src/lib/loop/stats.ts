// Deterministic first-shot statistics: cluster bootstrap over rounds and
// Wilson intervals. Only the "Known" counts feed hitRate / steadyShare /
// movementCeiling. No I/O, no clock, no ambient randomness.
import type { Estimate, LoopRound, ScenarioStat, ShotVerdict } from "./types.ts";

export const BOOTSTRAP_RESAMPLES = 400;
export const VERDICT_MIN_FIRST_SHOTS = 200;
export const SCENARIO_MIN_FIRST_SHOTS = 30;
export const TREND_MIN_FIRST_SHOTS_PER_HALF = 100;
export const MOVEMENT_THRESHOLD = 0.03;
/** Fixed bootstrap seed: every call is reproducible. */
export const BOOTSTRAP_SEED = 0x2545f491;

/** mulberry32 PRNG. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return function next(): number {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hashString(value: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

export function nonNegFinite(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function percentile(sorted: number[], p: number): number {
  const m = sorted.length;
  if (m === 0) return 0;
  if (p <= 0) return sorted[0]!;
  if (p >= 1) return sorted[m - 1]!;
  const idx = Math.min(m - 1, Math.max(0, Math.ceil(p * m) - 1));
  return sorted[idx]!;
}

function ciFromSamples(samples: number[], value: number, clamp: boolean): Estimate {
  if (samples.length === 0) {
    const v = clamp ? clamp01(value) : value;
    return { value: v, low: v, high: v };
  }
  samples.sort((a, b) => a - b);
  let low = percentile(samples, 0.025);
  let high = percentile(samples, 0.975);
  let v = value;
  if (clamp) {
    v = clamp01(v);
    low = clamp01(low);
    high = clamp01(high);
  }
  if (low > high) {
    const t = low;
    low = high;
    high = t;
  }
  return { value: v, low, high };
}

/** Wilson 95% interval; null when there are no shots. */
export function wilsonEstimate(hits: number, shots: number): Estimate | null {
  if (!Number.isFinite(hits) || !Number.isFinite(shots) || shots <= 0) return null;
  const n = shots;
  const x = Math.max(0, Math.min(n, hits));
  const p = x / n;
  const z = 1.959963984540054;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const centre = (p + z2 / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom;
  return {
    value: p,
    low: clamp01(centre - half),
    high: clamp01(centre + half),
  };
}
export const wilsonInterval = wilsonEstimate;

interface KnownTuple {
  known: number;
  hitsKnown: number;
  steady: number;
  steadyHits: number;
}

function knownTuples(rounds: readonly LoopRound[]): KnownTuple[] {
  const out: KnownTuple[] = new Array(rounds.length);
  for (let i = 0; i < rounds.length; i++) {
    const r = rounds[i]!;
    out[i] = {
      known: nonNegFinite(r.firstShotsKnown) ?? 0,
      hitsKnown: nonNegFinite(r.firstShotHitsKnown) ?? 0,
      steady: nonNegFinite(r.steadyFirstShots) ?? 0,
      steadyHits: nonNegFinite(r.steadyFirstShotHits) ?? 0,
    };
  }
  return out;
}

function sumsOf(tuples: readonly KnownTuple[]): KnownTuple {
  let known = 0;
  let hitsKnown = 0;
  let steady = 0;
  let steadyHits = 0;
  for (const t of tuples) {
    known += t.known;
    hitsKnown += t.hitsKnown;
    steady += t.steady;
    steadyHits += t.steadyHits;
  }
  return { known, hitsKnown, steady, steadyHits };
}

function rates(s: KnownTuple): { hit: number; share: number; ceiling: number } {
  const hit = s.known > 0 ? s.hitsKnown / s.known : 0;
  const share = s.known > 0 ? s.steady / s.known : 0;
  const ceiling = s.steady > 0 ? s.steadyHits / s.steady - hit : 0;
  return { hit, share, ceiling };
}

/**
 * One cluster-bootstrap pass over rounds producing all three estimates with a
 * shared resampling sequence. `seed` defaults to the fixed module seed.
 */
export function bootstrapShotEstimates(
  rounds: readonly LoopRound[],
  seed: number = BOOTSTRAP_SEED,
): { hitRate: Estimate; steadyShare: Estimate; movementCeiling: Estimate } {
  const tuples = knownTuples(rounds);
  const point = rates(sumsOf(tuples));
  const n = tuples.length;
  const hitSamples: number[] = [];
  const shareSamples: number[] = [];
  const ceilingSamples: number[] = [];
  if (n > 0) {
    const knownArr = new Float64Array(n);
    const hitsArr = new Float64Array(n);
    const steadyArr = new Float64Array(n);
    const steadyHitsArr = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      knownArr[i] = tuples[i]!.known;
      hitsArr[i] = tuples[i]!.hitsKnown;
      steadyArr[i] = tuples[i]!.steady;
      steadyHitsArr[i] = tuples[i]!.steadyHits;
    }
    // Inlined mulberry32 (same sequence as mulberry32(seed)) for speed.
    let state = seed >>> 0;
    for (let b = 0; b < BOOTSTRAP_RESAMPLES; b++) {
      let known = 0;
      let hits = 0;
      let steady = 0;
      let steadyHits = 0;
      for (let i = 0; i < n; i++) {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        const idx = ((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n) | 0;
        known += knownArr[idx]!;
        hits += hitsArr[idx]!;
        steady += steadyArr[idx]!;
        steadyHits += steadyHitsArr[idx]!;
      }
      if (known > 0) {
        const hit = hits / known;
        hitSamples.push(hit);
        shareSamples.push(steady / known);
        if (steady > 0) ceilingSamples.push(steadyHits / steady - hit);
      }
    }
  }
  return {
    hitRate: ciFromSamples(hitSamples, point.hit, true),
    steadyShare: ciFromSamples(shareSamples, point.share, true),
    movementCeiling: ciFromSamples(ceilingSamples, point.ceiling, false),
  };
}

/** Point + bootstrap-CI hit rate over the Known counts. */
export function hitRate(rounds: readonly LoopRound[]): Estimate {
  return bootstrapShotEstimates(rounds).hitRate;
}

/** Point + bootstrap-CI share of known first shots that were steady. */
export function steadyShare(rounds: readonly LoopRound[]): Estimate {
  return bootstrapShotEstimates(rounds).steadyShare;
}

/** steadyHits/steady - hitsKnown/known, with a round-bootstrap CI. */
export function movementCeiling(rounds: readonly LoopRound[]): Estimate {
  return bootstrapShotEstimates(rounds).movementCeiling;
}

/**
 * Verdict: insufficient below 200 known first shots; otherwise "movement"
 * when the ceiling CI sits entirely above 3 points, "aim" when entirely
 * below it, else "unclear".
 */
export function computeShotVerdict(rounds: readonly LoopRound[]): ShotVerdict {
  let totalKnown = 0;
  for (const r of rounds) totalKnown += nonNegFinite(r.firstShotsKnown) ?? 0;
  if (totalKnown < VERDICT_MIN_FIRST_SHOTS) {
    return {
      kind: "insufficient",
      firstShots: totalKnown,
      needed: VERDICT_MIN_FIRST_SHOTS - totalKnown,
    };
  }
  const est = bootstrapShotEstimates(rounds);
  const c = est.movementCeiling;
  const kind = c.low > MOVEMENT_THRESHOLD ? "movement" : c.high < MOVEMENT_THRESHOLD ? "aim" : "unclear";
  return {
    kind,
    firstShots: totalKnown,
    hitRate: est.hitRate,
    steadyShare: est.steadyShare,
    movementCeiling: c,
  };
}
export const shotVerdict = computeShotVerdict;
export const verdictForRounds = computeShotVerdict;

/**
 * Paired (shots, hits) for scenario aggregates: the plain first-shot pair
 * when present, otherwise the Known pair.
 */
export function pairedFirstShots(r: LoopRound): { shots: number; hits: number } | null {
  const shots = nonNegFinite(r.firstShots);
  const hits = nonNegFinite(r.firstShotHits);
  if (shots !== null && hits !== null) return { shots, hits };
  const known = nonNegFinite(r.firstShotsKnown);
  const knownHits = nonNegFinite(r.firstShotHitsKnown);
  if (known !== null && knownHits !== null) return { shots: known, hits: knownHits };
  return null;
}

/** Scenario first-shot hit rate (Wilson); null below 30 first shots. */
export function scenarioFirstShotHitRate(rounds: readonly LoopRound[]): Estimate | null {
  let shots = 0;
  let hits = 0;
  for (const r of rounds) {
    const p = pairedFirstShots(r);
    if (p) {
      shots += p.shots;
      hits += p.hits;
    }
  }
  if (shots < SCENARIO_MIN_FIRST_SHOTS) return null;
  return wilsonEstimate(hits, shots);
}
export const firstShotHitRateEstimate = scenarioFirstShotHitRate;

function compareRoundsTime(a: LoopRound, b: LoopRound): number {
  if (a.endedAt !== b.endedAt) return a.endedAt - b.endedAt;
  if (a.startedAt !== b.startedAt) return a.startedAt - b.startedAt;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Trend of first-shot hits for one scenario: rounds in time order split into
 * two halves by first-shot count (the crossing round closes the older half).
 * Null unless each half holds at least 100 first shots. The delta CI comes
 * from an independent round bootstrap inside each half (400 resamples).
 */
export function scenarioTrend(rounds: readonly LoopRound[]): ScenarioStat["trend"] {
  const paired: { shots: number; hits: number }[] = [];
  const sorted = [...rounds].sort(compareRoundsTime);
  for (const r of sorted) {
    const p = pairedFirstShots(r);
    if (p && p.shots > 0) paired.push(p);
  }
  const n = paired.length;
  if (n < 2) return null;
  let totalShots = 0;
  for (const p of paired) totalShots += p.shots;
  if (totalShots < 2 * TREND_MIN_FIRST_SHOTS_PER_HALF) return null;

  const half = totalShots / 2;
  let split = 0;
  let cum = 0;
  while (split < n && cum < half) {
    cum += paired[split]!.shots;
    split += 1;
  }
  if (split <= 0 || split >= n) return null;

  let oldShots = 0;
  let oldHits = 0;
  for (let i = 0; i < split; i++) {
    oldShots += paired[i]!.shots;
    oldHits += paired[i]!.hits;
  }
  const newShots = totalShots - oldShots;
  const newHits = paired.reduce((acc, p, i) => (i >= split ? acc + p.hits : acc), 0);
  if (oldShots < TREND_MIN_FIRST_SHOTS_PER_HALF || newShots < TREND_MIN_FIRST_SHOTS_PER_HALF) return null;

  const oldRate = oldHits / oldShots;
  const newRate = newHits / newShots;
  const delta = newRate - oldRate;

  const oldShotsArr = new Float64Array(split);
  const oldHitsArr = new Float64Array(split);
  const newCount = n - split;
  const newShotsArr = new Float64Array(newCount);
  const newHitsArr = new Float64Array(newCount);
  for (let i = 0; i < split; i++) {
    oldShotsArr[i] = paired[i]!.shots;
    oldHitsArr[i] = paired[i]!.hits;
  }
  for (let i = 0; i < newCount; i++) {
    newShotsArr[i] = paired[split + i]!.shots;
    newHitsArr[i] = paired[split + i]!.hits;
  }

  const first = rounds[0];
  const seed =
    first && first.trainer && first.scenarioKey
      ? (BOOTSTRAP_SEED ^ hashString(`${first.trainer}\u0000${first.scenarioKey}`)) >>> 0
      : BOOTSTRAP_SEED;
  const samples: number[] = [];
  // Inlined mulberry32 (same sequence as mulberry32(seed)) for speed.
  let state = seed >>> 0;
  for (let b = 0; b < BOOTSTRAP_RESAMPLES; b++) {
    let os = 0;
    let oh = 0;
    for (let i = 0; i < split; i++) {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      const idx = ((((t ^ (t >>> 14)) >>> 0) / 4294967296) * split) | 0;
      os += oldShotsArr[idx]!;
      oh += oldHitsArr[idx]!;
    }
    let ns = 0;
    let nh = 0;
    for (let i = 0; i < newCount; i++) {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      const idx = ((((t ^ (t >>> 14)) >>> 0) / 4294967296) * newCount) | 0;
      ns += newShotsArr[idx]!;
      nh += newHitsArr[idx]!;
    }
    if (os > 0 && ns > 0) samples.push(nh / ns - oh / os);
  }
  const est = ciFromSamples(samples, delta, false);
  const kind = est.low > 0 ? "up" : est.high < 0 ? "down" : "flat";
  return { kind, delta: est };
}
export const computeScenarioTrend = scenarioTrend;
