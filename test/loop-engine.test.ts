import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  computeLoop,
  dayDamage,
  defaultLoopSettings,
  parseLoopSettings,
  toLoopRounds,
  DAY_COUNTS_MS,
  BOSS_HP,
  type LoopRound,
} from "../src/lib/loop/index.ts";
import type { Task } from "../src/lib/types.ts";

const TZ = "America/Sao_Paulo";
let seq = 0;

/** Wall-clock time in America/Sao_Paulo (UTC-3, no DST) -> epoch ms. */
function spMs(wall: string): number {
  return Date.parse(`${wall}-03:00`);
}

function makeRound(overrides: Partial<LoopRound> & { endedAt: number }): LoopRound {
  seq += 1;
  const endedAt = overrides.endedAt;
  const durationMs = overrides.durationMs ?? 60_000;
  return {
    id: `r-${seq}`,
    trainer: "aimpro",
    scenarioKey: "scene-1",
    scenarioName: "Scene 1",
    startedAt: endedAt - durationMs,
    endedAt,
    durationMs,
    score: 100,
    kills: null,
    firstShots: null,
    firstShotHits: null,
    firstShotsKnown: null,
    firstShotHitsKnown: null,
    steadyFirstShots: null,
    steadyFirstShotHits: null,
    ...overrides,
  };
}

const settings = defaultLoopSettings();

describe("fixture day totals (loop-days.json)", () => {
  it("matches expectedActiveMs and expectedCounted", () => {
    const fixture = JSON.parse(
      readFileSync(new URL("./fixtures/loop-days.json", import.meta.url), "utf8"),
    ) as {
      utcOffsetMinutes: number;
      rounds: { start: string; durationMs: number | null; completed: boolean }[];
      expectedActiveMs: Record<string, number>;
      expectedCounted: string[];
    };
    assert.equal(fixture.utcOffsetMinutes, -180);
    const offset = `${fixture.utcOffsetMinutes / 60 < 0 ? "-" : "+"}${String(Math.abs(fixture.utcOffsetMinutes / 60)).padStart(2, "0")}:00`;
    const rounds: LoopRound[] = [];
    for (const fr of fixture.rounds) {
      if (!fr.completed) continue;
      const startedAt = Date.parse(`${fr.start}${offset}`);
      const durationMs = fr.durationMs ?? 60_000;
      seq += 1;
      rounds.push({
        id: `fixture-${seq}`,
        trainer: "kovaaks",
        scenarioKey: "fixture",
        scenarioName: "Fixture",
        startedAt,
        endedAt: startedAt + durationMs,
        durationMs,
        score: 0,
        kills: null,
        firstShots: null,
        firstShotHits: null,
        firstShotsKnown: null,
        firstShotHitsKnown: null,
        steadyFirstShots: null,
        steadyFirstShotHits: null,
      });
    }
    const nowMs = spMs("2026-12-13T18:00:00");
    const state = computeLoop(rounds, settings, nowMs, TZ);
    const activeByDay: Record<string, number> = {};
    for (const d of state.history) activeByDay[d.dayKey] = d.activeMs;
    assert.deepEqual(activeByDay, fixture.expectedActiveMs);
    assert.deepEqual(
      state.history.filter((d) => d.counted).map((d) => d.dayKey),
      fixture.expectedCounted,
    );
  });
});

describe("dayDamage curve", () => {
  it("hits the piecewise points at the default settings", () => {
    const points: Array<[number, number]> = [
      [0, 0],
      [30_000, 5],
      [60_000, 10],
      [120_000, 17.5],
      [180_000, 25],
      [1_200_000, 25],
    ];
    for (const [ms, expected] of points) assert.equal(dayDamage(ms, settings), expected, `${ms}ms`);
    assert.equal(DAY_COUNTS_MS, 60_000);
    assert.equal(BOSS_HP, 100);
  });

  it("for every setting: the weekly goal in target days beats the boss, and more play never hurts", () => {
    for (let targetMinutes = 1; targetMinutes <= 15; targetMinutes++) {
      for (let weeklyGoal = 2; weeklyGoal <= 6; weeklyGoal++) {
        const s = { targetMinutes, weeklyGoal };
        assert.ok(weeklyGoal * dayDamage(targetMinutes * 60_000, s) >= BOSS_HP);
        assert.ok((weeklyGoal - 1) * dayDamage(targetMinutes * 60_000, s) < BOSS_HP);
        let last = -1;
        for (let ms = 0; ms <= 960_000; ms += 5_000) {
          const d = dayDamage(ms, s);
          assert.ok(d >= last, `${JSON.stringify(s)} at ${ms}`);
          last = d;
        }
      }
    }
  });
});

describe("boss week boundaries (Monday 04:00)", () => {
  it("a round ending Monday 03:59 belongs to the previous boss week; 04:00 opens the new one", () => {
    // 2026-12-14 is a Monday. Use UTC for a crisp boundary.
    const before = makeRound({
      endedAt: Date.parse("2026-12-14T03:59:00Z"),
      durationMs: 60_000,
      scenarioKey: "a",
    });
    const atBoundary = makeRound({
      endedAt: Date.parse("2026-12-14T04:00:00Z"),
      durationMs: 60_000,
      scenarioKey: "b",
    });
    const nowMs = Date.parse("2026-12-14T05:00:00Z");
    const state = computeLoop([before, atBoundary], settings, nowMs, "UTC");
    assert.equal(state.boss.weekKey, "2026-12-14");
    assert.equal(state.boss.days.length, 7);
    assert.equal(state.boss.days[0]?.dayKey, "2026-12-14");
    // Only the 04:00 round lands in the new week (Monday game day).
    assert.equal(state.boss.days[0]?.activeMs, 60_000);
    // The 03:59 round is Sunday of the previous week.
    const prevSunday = state.history.find((d) => d.dayKey === "2026-12-13");
    assert.equal(prevSunday?.activeMs, 60_000);
    assert.equal(state.today.dayKey, "2026-12-14");
    assert.equal(state.today.activeMs, 60_000);
  });
});

describe("trophies", () => {
  it("awards a past week with >= 100 damage and matches the boss variant", () => {
    // Week of Mon 2026-12-07: Mon-Thu, 6 min each => 25*4 = 100.
    const rounds: LoopRound[] = [];
    for (const day of ["2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10"]) {
      rounds.push(
        makeRound({
          endedAt: Date.parse(`${day}T12:00:00Z`),
          durationMs: 360_000,
          scenarioKey: `s-${day}`,
        }),
      );
    }
    // Now is the following Wednesday (2026-12-16): past-week trophy.
    const nowMs = Date.parse("2026-12-16T12:00:00Z");
    const state = computeLoop(rounds, settings, nowMs, "UTC");
    assert.equal(state.trophies.length, 1);
    assert.equal(state.trophies[0]?.weekKey, "2026-12-07");
    assert.ok((state.trophies[0]?.variant ?? -1) >= 0 && (state.trophies[0]?.variant ?? 6) < 6);
    assert.equal(state.boss.defeated, false);
  });

  it("current defeated week is a trophy and boss.hp reaches 0", () => {
    const rounds: LoopRound[] = [];
    for (const day of ["2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10"]) {
      rounds.push(
        makeRound({
          endedAt: Date.parse(`${day}T12:00:00Z`),
          durationMs: 360_000,
          scenarioKey: `s-${day}`,
        }),
      );
    }
    const nowMs = Date.parse("2026-12-10T13:00:00Z");
    const state = computeLoop(rounds, settings, nowMs, "UTC");
    assert.equal(state.boss.weekKey, "2026-12-07");
    assert.equal(state.boss.defeated, true);
    assert.equal(state.boss.hp, 0);
    assert.deepEqual(
      state.trophies.map((t) => t.weekKey),
      ["2026-12-07"],
    );
    assert.equal(state.trophies[0]?.variant, state.boss.variant);
  });
});

describe("trophies and settings", () => {
  it("raising the goal or target later does not take a past trophy away", () => {
    const rounds = ["2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10"].map((day) =>
      makeRound({ endedAt: Date.parse(`${day}T12:00:00Z`), durationMs: 180_000, scenarioKey: day }),
    );
    const later = computeLoop(rounds, { targetMinutes: 10, weeklyGoal: 6 }, Date.parse("2026-12-16T12:00:00Z"), "UTC");
    assert.deepEqual(later.trophies.map((t) => t.weekKey), ["2026-12-07"]);
  });
});

describe("records", () => {
  it("requires > every earlier score and at least 3 earlier rounds; records add no damage", () => {
    const base = Date.parse("2026-12-10T10:00:00Z");
    const scores = [10, 20, 15, 25, 24, 30];
    const rounds = scores.map((score, i) =>
      makeRound({
        endedAt: base + i * 3_600_000,
        durationMs: 60_000,
        score,
        scenarioKey: "rec-scene",
      }),
    );
    const nowMs = base + 6 * 3_600_000;
    const state = computeLoop(rounds, settings, nowMs, "UTC");
    assert.equal(state.today.records.length, 2);
    assert.equal(state.today.records[0]?.score, 25);
    assert.equal(state.today.records[0]?.previousBest, 20);
    assert.equal(state.today.records[0]?.attempt, 4);
    assert.equal(state.today.records[1]?.score, 30);
    assert.equal(state.today.records[1]?.previousBest, 25);
    assert.equal(state.today.records[1]?.attempt, 6);
    assert.equal(state.today.activeMs, 360_000);
    assert.equal(state.today.damage, 25);
    assert.equal(state.today.damageMaxed, true);
  });

  it("no record before 3 earlier rounds even with a huge first score", () => {
    const base = Date.parse("2026-12-10T10:00:00Z");
    const rounds = [999, 1, 2].map((score, i) =>
      makeRound({ endedAt: base + i * 3_600_000, score, scenarioKey: "early" }),
    );
    const state = computeLoop(rounds, settings, base + 4 * 3_600_000, "UTC");
    assert.equal(state.today.records.length, 0);
  });
});

describe("toLoopRounds", () => {
  it("shows a 60 s round the moment it ends: the stored time is the round end", () => {
    const endedLocal = "2026-12-13T20:00:00";
    const now = new Date(2026, 11, 13, 20, 0, 1).getTime();
    const task = {
      id: "t", name: "Scene", category: "", subcategory: "",
      sessions: [{ id: "s", date: "2026-12-13", datetime: endedLocal, fightTime: 60, sens: 0, pb: 1, threshold: 0, game: "aimpro", sourceFile: "AimPro_x" }],
    } as unknown as Task;
    const state = computeLoop(toLoopRounds([task]), settings, now, Intl.DateTimeFormat().resolvedOptions().timeZone);
    assert.equal(state.today.rounds.length, 1);
    assert.equal(state.today.counted, true);
  });

  it("skips demo-fingerprint sessions but keeps a real session in the same task", () => {
    const tasks: Task[] = [
      {
        id: "task_1",
        name: "1w2ts Pasu Perfected",
        category: "kovaak",
        subcategory: "",
        sessions: [
          { id: "demo-1", date: "2026-12-09", sens: 1, pb: 500, threshold: 0 },
          {
            id: "real-1",
            date: "2026-12-10",
            sens: 1,
            pb: 700,
            threshold: 0,
            sourceFile: "AimPro_123.replay.json",
            datetime: "2026-12-10T20:00:00",
            fightTime: 45,
            kills: 12,
            // extra v2 fields beyond the Session type
            ...( { firstShots: 20, firstShotHits: 8, firstShotsKnown: 18, firstShotHitsKnown: 7, steadyFirstShots: 16, steadyFirstShotHits: 7 } as object ),
          },
          {
            id: "unfinished",
            date: "2026-12-10",
            sens: 1,
            pb: 900,
            threshold: 0,
            sourceFile: "AimPro_124.replay.json",
            datetime: "2026-12-10T21:00:00",
            fightTime: 60,
            runCompleted: false,
          },
        ],
      },
      {
        id: "task_2",
        name: "WALLHACK - VBRClick Easy",
        category: "kovaak",
        subcategory: "",
        sessions: [{ id: "demo-2", date: "2026-12-09", sens: 1, pb: 300, threshold: 0 }],
      },
    ];
    const rounds = toLoopRounds(tasks);
    assert.equal(rounds.length, 1);
    assert.equal(rounds[0]?.trainer, "kovaaks");
    assert.equal(rounds[0]?.scenarioKey, "1w2ts Pasu Perfected");
    assert.equal(rounds[0]?.durationMs, 45_000);
    assert.equal(rounds[0]?.endedAt, (rounds[0]?.startedAt ?? 0) + 45_000);
    assert.equal(rounds[0]?.kills, 12);
    assert.equal(rounds[0]?.firstShots, 20);
    assert.equal(rounds[0]?.firstShotHitsKnown, 7);
    assert.equal(rounds[0]?.steadyFirstShotHits, 7);
  });

  it("uses session.game / scenarioKey fallbacks and 60 s for unknown duration", () => {
    const tasks: Task[] = [
      {
        id: "t-x",
        name: "Task X",
        category: "c",
        subcategory: "",
        scenarioKey: "task-scene",
        sessions: [
          {
            id: "s1",
            date: "2026-12-10",
            sens: 1,
            pb: 10,
            threshold: 0,
            game: "aimpro",
            scenarioKey: "scene-id-9",
            datetime: "2026-12-10T08:00:00",
          },
          {
            id: "s2",
            date: "2026-12-10",
            sens: 1,
            pb: 20,
            threshold: 0,
            datetime: "2026-12-10T09:00:00",
            fightTime: 30,
          },
        ],
      },
    ];
    const rounds = toLoopRounds(tasks);
    assert.equal(rounds.length, 2);
    assert.equal(rounds[0]?.trainer, "aimpro");
    assert.equal(rounds[0]?.scenarioKey, "scene-id-9");
    assert.equal(rounds[0]?.durationMs, 60_000);
    assert.equal(rounds[1]?.trainer, "kovaaks");
    assert.equal(rounds[1]?.scenarioKey, "task-scene");
    assert.equal(rounds[1]?.durationMs, 30_000);
  });
});

describe("settings", () => {
  it("defaults and clamps tolerantly", () => {
    assert.deepEqual(defaultLoopSettings(), { targetMinutes: 3, weeklyGoal: 4 });
    assert.deepEqual(parseLoopSettings(null), { targetMinutes: 3, weeklyGoal: 4 });
    assert.deepEqual(parseLoopSettings(undefined), { targetMinutes: 3, weeklyGoal: 4 });
    assert.deepEqual(parseLoopSettings({ targetMinutes: 99, weeklyGoal: 0 }), {
      targetMinutes: 15,
      weeklyGoal: 2,
    });
    assert.deepEqual(parseLoopSettings({ targetMinutes: "x", weeklyGoal: Number.NaN }), {
      targetMinutes: 3,
      weeklyGoal: 4,
    });
    assert.deepEqual(parseLoopSettings({ targetMinutes: 0, weeklyGoal: 99 }), {
      targetMinutes: 1,
      weeklyGoal: 6,
    });
  });
});

describe("today / last7 shape", () => {
  it("progress, counted, trainedIn7 and weekly goal", () => {
    const rounds = [
      makeRound({ endedAt: Date.parse("2026-12-10T12:00:00Z"), durationMs: 90_000 }),
      makeRound({ endedAt: Date.parse("2026-12-09T12:00:00Z"), durationMs: 30_000 }),
    ];
    const state = computeLoop(rounds, settings, Date.parse("2026-12-10T18:00:00Z"), "UTC");
    assert.equal(state.today.activeMs, 90_000);
    assert.equal(state.today.targetMs, 180_000);
    assert.equal(state.today.progress, 0.5);
    assert.equal(state.today.counted, true);
    assert.equal(state.today.targetReached, false);
    assert.equal(state.last7.length, 7);
    assert.equal(state.last7[6]?.dayKey, "2026-12-10");
    assert.equal(state.last7[5]?.dayKey, "2026-12-09");
    assert.equal(state.trainedIn7, 1);
    assert.equal(state.weeklyGoal, 4);
  });
});
