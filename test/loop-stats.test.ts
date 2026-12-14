import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  computeLoop,
  computeShotVerdict,
  defaultLoopSettings,
  mulberry32,
  scenarioTrend,
  type LoopRound,
} from "../src/lib/loop/index.ts";

const TZ = "UTC";
let seq = 0;

/** Round with Known counts; hits broken into steady/non-steady deterministically. */
function shotRound(opts: {
  endedAt: number;
  known: number;
  hitsKnown: number;
  steady: number;
  steadyHits: number;
  scenarioKey?: string;
  trainer?: string;
}): LoopRound {
  seq += 1;
  return {
    id: `shot-${seq}`,
    trainer: opts.trainer ?? "aimpro",
    scenarioKey: opts.scenarioKey ?? "scene-stats",
    scenarioName: "Stats Scene",
    startedAt: opts.endedAt - 60_000,
    endedAt: opts.endedAt,
    durationMs: 60_000,
    score: 0,
    kills: null,
    firstShots: opts.known,
    firstShotHits: opts.hitsKnown,
    firstShotsKnown: opts.known,
    firstShotHitsKnown: opts.hitsKnown,
    steadyFirstShots: opts.steady,
    steadyFirstShotHits: opts.steadyHits,
  };
}

function plainRound(endedAt: number, shots: number, hits: number, scenarioKey = "trend-scene"): LoopRound {
  seq += 1;
  return {
    id: `trend-${seq}`,
    trainer: "aimpro",
    scenarioKey,
    scenarioName: "Trend Scene",
    startedAt: endedAt - 60_000,
    endedAt,
    durationMs: 60_000,
    score: 0,
    kills: null,
    firstShots: shots,
    firstShotHits: hits,
    firstShotsKnown: shots,
    firstShotHitsKnown: hits,
    steadyFirstShots: null,
    steadyFirstShotHits: null,
  };
}

const BASE = Date.parse("2026-11-01T12:00:00Z");

describe("shot verdict", () => {
  it("insufficient below 200 known first shots, with needed count", () => {
    const rounds: LoopRound[] = [];
    for (let i = 0; i < 19; i++) {
      rounds.push(shotRound({ endedAt: BASE + i * 60_000, known: 10, hitsKnown: 4, steady: 9, steadyHits: 4 }));
    }
    rounds.push(shotRound({ endedAt: BASE + 19 * 60_000, known: 9, hitsKnown: 3, steady: 8, steadyHits: 3 }));
    const v = computeShotVerdict(rounds);
    assert.equal(v.kind, "insufficient");
    if (v.kind === "insufficient") {
      assert.equal(v.firstShots, 199);
      assert.equal(v.needed, 1);
    }
  });

  it("movement when the ceiling CI sits entirely above 0.03", () => {
    // steady 80% hit, non-steady 20% hit -> ceiling 0.30.
    const rounds: LoopRound[] = [];
    for (let i = 0; i < 40; i++) {
      rounds.push(shotRound({ endedAt: BASE + i * 60_000, known: 50, hitsKnown: 25, steady: 25, steadyHits: 20 }));
    }
    const v = computeShotVerdict(rounds);
    assert.equal(v.kind, "movement");
    if (v.kind !== "insufficient") {
      assert.ok(v.movementCeiling.low > 0.03, `low=${v.movementCeiling.low}`);
      assert.ok(Math.abs(v.hitRate.value - 0.5) < 1e-9);
      assert.ok(Math.abs(v.steadyShare.value - 0.5) < 1e-9);
      assert.ok(Math.abs(v.movementCeiling.value - 0.3) < 1e-9);
    }
  });

  it("aim when the ceiling CI sits entirely below 0.03", () => {
    // steady rate == overall rate (40%) -> ceiling 0, tight CI with 10k shots.
    const rounds: LoopRound[] = [];
    for (let i = 0; i < 200; i++) {
      rounds.push(shotRound({ endedAt: BASE + i * 60_000, known: 50, hitsKnown: 20, steady: 45, steadyHits: 18 }));
    }
    const v = computeShotVerdict(rounds);
    assert.equal(v.kind, "aim");
    if (v.kind !== "insufficient") {
      assert.ok(v.movementCeiling.high < 0.03, `high=${v.movementCeiling.high}`);
    }
  });

  it("unclear when the ceiling CI straddles 0.03", () => {
    // Heterogeneous rounds: steady rate averages 40%, non-steady 36%, overall
    // 38% -> ceiling ~0.02, with a CI wide enough to straddle 0.03 (2000 shots
    // in 40 rounds). Identical rounds would make the bootstrap degenerate.
    const rounds: LoopRound[] = [];
    for (let i = 0; i < 40; i++) {
      const steadyHits = 6 + (i % 5) * 2;
      const nonSteadyHits = 5 + (i % 3) * 4;
      rounds.push(
        shotRound({
          endedAt: BASE + i * 60_000,
          known: 50,
          hitsKnown: steadyHits + nonSteadyHits,
          steady: 25,
          steadyHits,
        }),
      );
    }
    const v = computeShotVerdict(rounds);
    assert.equal(v.kind, "unclear");
    if (v.kind !== "insufficient") {
      assert.ok(v.movementCeiling.low <= 0.03 && v.movementCeiling.high >= 0.03,
        `low=${v.movementCeiling.low} high=${v.movementCeiling.high}`);
    }
  });

  it("is deterministic across calls (fixed seed)", () => {
    const rounds: LoopRound[] = [];
    for (let i = 0; i < 40; i++) {
      rounds.push(shotRound({ endedAt: BASE + i * 60_000, known: 50, hitsKnown: 25, steady: 25, steadyHits: 20 }));
    }
    assert.deepEqual(computeShotVerdict(rounds), computeShotVerdict(rounds));
  });
});

describe("scenario trend", () => {
  it("null without 100 first shots in each half", () => {
    const rounds: LoopRound[] = [];
    for (let i = 0; i < 10; i++) rounds.push(plainRound(BASE + i * 60_000, 10, 4));
    assert.equal(scenarioTrend(rounds), null);
  });

  it("up when the newer half clearly improves", () => {
    const rounds: LoopRound[] = [];
    for (let i = 0; i < 20; i++) rounds.push(plainRound(BASE + i * 60_000, 25, 5));
    for (let i = 20; i < 40; i++) rounds.push(plainRound(BASE + i * 60_000, 25, 15));
    const t = scenarioTrend(rounds);
    assert.ok(t);
    assert.equal(t?.kind, "up");
    assert.ok((t?.delta.low ?? -1) > 0);
    assert.ok(Math.abs((t?.delta.value ?? 0) - 0.4) < 1e-9);
  });

  it("flat when both halves hit at the same rate", () => {
    const rounds: LoopRound[] = [];
    for (let i = 0; i < 40; i++) rounds.push(plainRound(BASE + i * 60_000, 25, 10));
    const t = scenarioTrend(rounds);
    assert.ok(t);
    assert.equal(t?.kind, "flat");
    assert.equal(t?.delta.value, 0);
  });

  it("scenario firstShotHitRate is null below 30 shots and Wilson otherwise", () => {
    const few = computeLoop(
      [plainRound(BASE, 29, 15)],
      defaultLoopSettings(),
      BASE + 3_600_000,
      TZ,
    );
    assert.equal(few.scenarios[0]?.firstShotHitRate, null);
    const many = computeLoop(
      [plainRound(BASE, 100, 40)],
      defaultLoopSettings(),
      BASE + 3_600_000,
      TZ,
    );
    const rate = many.scenarios[0]?.firstShotHitRate;
    assert.ok(rate);
    assert.equal(rate?.value, 0.4);
    assert.ok(rate !== null && rate.low > 0.3 && rate.low < 0.4 && rate.high > 0.4 && rate.high < 0.51);
  });
});

describe("trend false-positive rate (no real change)", () => {
  it("calls up/down in at most 8% of 300 simulated scenarios", () => {
    const rng = mulberry32(0xc0ffee);
    const ROUNDS = 80;
    const SHOTS = 12;
    const P = 0.4;
    let decisive = 0;
    let up = 0;
    let down = 0;
    for (let s = 0; s < 300; s++) {
      const rounds: LoopRound[] = [];
      for (let i = 0; i < ROUNDS; i++) {
        let hits = 0;
        for (let j = 0; j < SHOTS; j++) if (rng() < P) hits += 1;
        rounds.push(plainRound(BASE + i * 60_000, SHOTS, hits));
      }
      const t = scenarioTrend(rounds);
      if (t && t.kind !== "flat") {
        decisive += 1;
        if (t.kind === "up") up += 1;
        else down += 1;
      }
    }
    const rate = decisive / 300;
    console.log(`false-positive check: up=${up} down=${down} decisive=${decisive}/300 rate=${rate.toFixed(4)}`);
    assert.ok(rate <= 0.08, `false-positive rate ${rate} > 0.08 (up=${up} down=${down})`);
  });
});

describe("performance", () => {
  it("computeLoop on 5000 rounds finishes well under the bound", () => {
    const rng = mulberry32(1234567);
    const rounds: LoopRound[] = [];
    const start = Date.parse("2026-01-01T12:00:00Z");
    for (let i = 0; i < 5000; i++) {
      const scenario = Math.floor(rng() * 5);
      const dayOffset = Math.floor(rng() * 250) * 86_400_000;
      const durationMs = 8_000 + Math.floor(rng() * 52_000);
      const endedAt = start + dayOffset + Math.floor(rng() * 43_200_000);
      const known = 10;
      let hits = 0;
      for (let j = 0; j < known; j++) if (rng() < 0.4) hits += 1;
      let steadyHits = 0;
      for (let j = 0; j < 9; j++) if (rng() < 0.42) steadyHits += 1;
      seq += 1;
      rounds.push({
        id: `perf-${seq}`,
        trainer: "aimpro",
        scenarioKey: `perf-scene-${scenario}`,
        scenarioName: `Perf ${scenario}`,
        startedAt: endedAt - durationMs,
        endedAt,
        durationMs,
        score: Math.floor(rng() * 1000),
        kills: Math.floor(rng() * 20),
        firstShots: known,
        firstShotHits: hits,
        firstShotsKnown: known,
        firstShotHitsKnown: hits,
        steadyFirstShots: 9,
        steadyFirstShotHits: steadyHits,
      });
    }
    const nowMs = start + 251 * 86_400_000;
    // Warm-up (formatter caches) with a tiny call, then measure.
    computeLoop(rounds.slice(0, 10), defaultLoopSettings(), nowMs, TZ);
    const t0 = performance.now();
    const state = computeLoop(rounds, defaultLoopSettings(), nowMs, TZ);
    const elapsed = performance.now() - t0;
    console.log(`computeLoop 5000 rounds: ${elapsed.toFixed(1)} ms`);
    assert.ok(state.history.length > 100);
    assert.equal(state.scenarios.length, 5);
    assert.ok(elapsed < 250, `5000 rounds took ${elapsed.toFixed(1)} ms (>= 250 ms)`);
  });
});
