import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  computeGame,
  diffAfterRun,
  dayKeyOf,
  parseGameSettings,
  defaultGameSettings,
  MISSION_TEMPLATES,
  selectMissionForDay,
  applyMissionSwap,
  nextReminder,
  type GameRun,
  type CountingRun,
} from "../../src/lib/game/index.ts";

const TZ = "UTC";
let seq = 0;

function at(iso: string): number {
  return Date.parse(iso);
}

function makeRun(overrides: Partial<GameRun> & { endedAt: number }): GameRun {
  seq += 1;
  return {
    runId: `run-${seq}`,
    trainer: "openvaim",
    scenarioKey: "strafe-ad-reversal",
    durationMs: 60_000,
    completed: true,
    mode: "train",
    score: 800,
    metrics: {
      presented: 40,
      cleanHits: 26,
      aimMisses: 8,
      movementMisses: 4,
      timeouts: 2,
      adPresented: 20,
      adCleanHits: 15,
      daPresented: 20,
      daCleanHits: 11,
      medianReversalToShotMs: 92,
      shots: 41,
      hits: 29,
      overlaps: 6,
    },
    ...overrides,
  };
}

function settings(overrides: Record<string, unknown> = {}) {
  return parseGameSettings(overrides);
}

describe("day bucketing", () => {
  it("rolls over at 04:00 (03:59 is yesterday, 04:00 is today)", () => {
    assert.equal(dayKeyOf(at("2026-01-05T03:59:00Z"), TZ), "2026-01-04");
    assert.equal(dayKeyOf(at("2026-01-05T04:00:00Z"), TZ), "2026-01-05");
  });

  it("a 03:59 run counts for yesterday, a 04:00 run for today", () => {
    const now = at("2026-01-05T12:00:00Z");
    const early = computeGame([makeRun({ endedAt: at("2026-01-05T03:59:00Z") })], settings(), now, TZ);
    assert.equal(early.today.trained, false);
    assert.equal(early.trainedInWindow, 1);
    const boundary = computeGame([makeRun({ endedAt: at("2026-01-05T04:00:00Z") })], settings(), now, TZ);
    assert.equal(boundary.today.trained, true);
  });

  it("is correct across DST spring-forward and fall-back", () => {
    const ny = "America/New_York";
    assert.equal(dayKeyOf(at("2026-03-08T07:59:00Z"), ny), "2026-03-07"); // 03:59 EDT
    assert.equal(dayKeyOf(at("2026-03-08T08:00:00Z"), ny), "2026-03-08"); // 04:00 EDT
    assert.equal(dayKeyOf(at("2026-11-01T08:59:00Z"), ny), "2026-10-31"); // 03:59 EST
    assert.equal(dayKeyOf(at("2026-11-01T09:00:00Z"), ny), "2026-11-01"); // 04:00 EST
  });
});

describe("habit: X/7, shield, pause, comeback", () => {
  it("shield covers exactly one miss and recharges after 2 trained days", () => {
    const runs = [
      makeRun({ endedAt: at("2026-01-05T12:00:00Z") }), // Mon
      // Tue missed
      makeRun({ endedAt: at("2026-01-07T12:00:00Z") }), // Wed
      makeRun({ endedAt: at("2026-01-08T12:00:00Z") }), // Thu
    ];
    const s = computeGame(runs, settings(), at("2026-01-09T12:00:00Z"), TZ);
    const tue = s.window.find((w) => w.dayKey === "2026-01-06");
    assert.equal(tue?.trained, false);
    assert.equal(tue?.shieldCovered, true);
    assert.equal(s.xOf7, 4); // 3 trained + 1 shield
    assert.equal(s.shieldAvailable, true); // recharged by Wed+Thu
  });

  it("does not cover a second consecutive miss", () => {
    const runs = [makeRun({ endedAt: at("2026-01-05T12:00:00Z") })];
    const s = computeGame(runs, settings(), at("2026-01-08T12:00:00Z"), TZ); // Thu, today open
    assert.equal(s.shieldAvailable, false);
    assert.equal(s.xOf7, 2); // Mon trained + Tue shield; Wed uncovered
    assert.equal(s.missedStreakBeforeToday, 1);
  });

  it("long absence then return is a comeback", () => {
    const runs = [
      makeRun({ endedAt: at("2026-01-05T12:00:00Z") }),
      makeRun({ endedAt: at("2026-01-12T12:00:00Z") }),
    ];
    const s = computeGame(runs, settings(), at("2026-01-12T13:00:00Z"), TZ);
    assert.equal(s.comebackToday, true);
    assert.ok(s.missedStreakBeforeToday >= 2);
  });

  it("paused days are skipped in the window and never spend the shield", () => {
    const runs = [makeRun({ endedAt: at("2026-01-05T12:00:00Z") })];
    const s = computeGame(runs, settings({ pausedDays: ["2026-01-06"] }), at("2026-01-07T12:00:00Z"), TZ);
    assert.equal(s.window.some((w) => w.dayKey === "2026-01-06"), false);
    assert.equal(s.shieldAvailable, true);
    assert.equal(s.xOf7, 1);
  });

  it("empty history is kind: ember, no shield spend, level 1", () => {
    const s = computeGame([], settings(), at("2026-01-05T12:00:00Z"), TZ);
    assert.equal(s.xOf7, 0);
    assert.equal(s.flameTier, "ember");
    assert.equal(s.today.status, "none");
    assert.equal(s.xp.total, 0);
    assert.equal(s.xp.level, 1);
    assert.equal(s.boss.hpRemaining, 12);
    assert.equal(s.boss.component, "consistency");
    assert.equal(s.coach.cause, "insufficient-data");
    assert.equal(s.insights, null);
  });
});

describe("boss", () => {
  it("locks per Monday week and ignores prior-week runs", () => {
    const runs = [
      makeRun({ endedAt: at("2026-01-04T12:00:00Z") }), // Sunday, previous week
      makeRun({ endedAt: at("2026-01-05T12:00:00Z") }), // Monday
    ];
    const sun = computeGame(runs, settings(), at("2026-01-04T13:00:00Z"), TZ);
    assert.equal(sun.boss.weekKey, "2025-12-29");
    const mon = computeGame(runs, settings(), at("2026-01-05T13:00:00Z"), TZ);
    assert.equal(mon.boss.weekKey, "2026-01-05");
    assert.equal(mon.boss.damageThisWeek, mon.boss.damageToday);
  });

  it("max 3 damage a day (consistency) and beatable in 4 days", () => {
    const runs: GameRun[] = [];
    for (const day of ["2026-01-05", "2026-01-06", "2026-01-07", "2026-01-08"]) {
      for (const h of ["10:00:00", "10:05:00", "10:10:00", "10:15:00", "10:20:00"]) {
        runs.push(makeRun({ endedAt: at(`${day}T${h}Z`) }));
      }
    }
    const mon = computeGame(runs.filter((r) => r.endedAt <= at("2026-01-05T13:00:00Z")), settings(), at("2026-01-05T13:00:00Z"), TZ);
    assert.equal(mon.boss.damageToday, 3);
    const thu = computeGame(runs, settings(), at("2026-01-08T13:00:00Z"), TZ);
    assert.equal(thu.boss.damageThisWeek, 12);
    assert.equal(thu.boss.hpRemaining, 0);
    assert.equal(thu.boss.defeated, true);
  });

  it("targeted boss: lowest component wins, +1 for beating the 7-day median", () => {
    const weak = (iso: string) =>
      makeRun({
        endedAt: at(iso),
        metrics: {
          presented: 40, cleanHits: 20, aimMisses: 10, movementMisses: 6, timeouts: 4,
          adPresented: 20, adCleanHits: 5, daPresented: 20, daCleanHits: 18,
          shots: 40, hits: 25,
        },
      });
    const runs = [
      weak("2025-12-30T12:00:00Z"),
      weak("2026-01-02T12:00:00Z"),
      makeRun({
        endedAt: at("2026-01-05T12:00:00Z"),
        metrics: {
          presented: 40, cleanHits: 30, aimMisses: 5, movementMisses: 3, timeouts: 2,
          adPresented: 20, adCleanHits: 16, daPresented: 20, daCleanHits: 14,
          shots: 40, hits: 33,
        },
      }),
    ];
    const s = computeGame(runs, settings(), at("2026-01-05T13:00:00Z"), TZ);
    assert.equal(s.boss.component, "ad");
    assert.ok(s.boss.targetRate !== null && Math.abs(s.boss.targetRate - 0.25) < 1e-9);
    assert.equal(s.boss.damageToday, 2); // 1 per run + 1 median bonus
    assert.ok(s.boss.lastRunDeltaVsMedian !== null && s.boss.lastRunDeltaVsMedian > 0);
  });

  it("persisted lock for the week wins over derived data", () => {
    const s = computeGame(
      [],
      settings({ bossLock: { weekKey: "2026-01-05", component: "aim", targetRate: 0.5 } }),
      at("2026-01-05T12:00:00Z"),
      TZ,
    );
    assert.equal(s.boss.component, "aim");
    assert.equal(s.boss.isFallback, false);
  });
});

describe("run filtering and settings", () => {
  it("incomplete and too short runs never count, in either mode", () => {
    const runs = (["train", "test"] as const).flatMap((mode) => [
      makeRun({ endedAt: at("2026-01-05T10:00:00Z"), mode, completed: false }),
      makeRun({ endedAt: at("2026-01-05T11:30:00Z"), mode, durationMs: 30_000 }),
    ]);
    const s = computeGame(runs, settings(), at("2026-01-05T12:00:00Z"), TZ);
    assert.equal(s.today.trained, false);
    assert.equal(s.xp.total, 0);
  });

  it("a finished test-mode run counts the day, like a train one", () => {
    const run = makeRun({ endedAt: at("2026-01-05T11:00:00Z"), mode: "test" });
    const s = computeGame([run], settings(), at("2026-01-05T12:00:00Z"), TZ);
    assert.equal(s.today.trained, true);
    assert.equal(s.today.countingRuns, 1);
  });

  it("runs with unknown duration count", () => {
    const s = computeGame(
      [makeRun({ endedAt: at("2026-01-05T10:00:00Z"), durationMs: null })],
      settings(),
      at("2026-01-05T12:00:00Z"),
      TZ,
    );
    assert.equal(s.today.trained, true);
  });

  it("duplicate runIds count once; unsorted input matches sorted", () => {
    const a = makeRun({ endedAt: at("2026-01-05T10:00:00Z"), runId: "dup-1" });
    const b = makeRun({ endedAt: at("2026-01-05T10:05:00Z"), runId: "dup-1" });
    const c = makeRun({ endedAt: at("2026-01-04T10:00:00Z") });
    const now = at("2026-01-05T12:00:00Z");
    const dup = computeGame([a, b, c], settings(), now, TZ);
    assert.equal(dup.today.countingRuns, 1);
    const shuffled = computeGame([a, c], settings(), now, TZ);
    assert.equal(dup.xp.total, shuffled.xp.total);
    assert.equal(dup.xOf7, shuffled.xOf7);
  });

  it("future-dated runs are ignored", () => {
    const s = computeGame(
      [makeRun({ endedAt: at("2026-01-06T12:00:00Z") })],
      settings(),
      at("2026-01-05T12:00:00Z"),
      TZ,
    );
    assert.equal(s.today.trained, false);
    assert.equal(s.xp.total, 0);
  });

  it("corrupt settings fall back per-field without throwing", () => {
    assert.deepEqual(parseGameSettings(null), defaultGameSettings());
    assert.deepEqual(parseGameSettings("nope"), defaultGameSettings());
    const s = parseGameSettings({
      weeklyGoal: 99,
      pausedDays: [42, "2026-13-40", "2026-01-06", "2026-01-05", "2026-01-06"],
      reminderTimeLocal: "25:99",
      remindersEnabled: "yes",
      bossLock: { weekKey: "bad", component: "nope" },
      startedAtMs: -5,
    });
    assert.equal(s.weeklyGoal, 6);
    assert.deepEqual(s.pausedDays, ["2026-01-05", "2026-01-06"]);
    assert.equal(s.reminderTimeLocal, null);
    assert.equal(s.remindersEnabled, false);
    assert.equal(s.bossLock, null);
    assert.equal(s.startedAtMs, null);
    assert.equal(parseGameSettings({ weeklyGoal: "four" }).weeklyGoal, 4);
  });

  it("partial or zero metrics never produce NaN", () => {
    const runs = [
      makeRun({ endedAt: at("2026-01-05T10:00:00Z"), metrics: null }),
      makeRun({ endedAt: at("2026-01-05T10:05:00Z"), metrics: {} }),
      makeRun({
        endedAt: at("2026-01-05T10:10:00Z"),
        metrics: { presented: 0, cleanHits: 0, aimMisses: 0, adPresented: 0, daPresented: 0, shots: 0, hits: 0 },
      }),
    ];
    const s = computeGame(runs, settings(), at("2026-01-05T12:00:00Z"), TZ);
    const check = (v: unknown): void => {
      if (typeof v === "number") assert.ok(Number.isFinite(v), "finite");
      else if (Array.isArray(v)) v.forEach(check);
      else if (v && typeof v === "object") Object.values(v).forEach(check);
    };
    check(s);
    assert.equal(s.boss.component, "consistency");
    assert.equal(s.coach.cause, "insufficient-data");
  });
});

describe("xp and sessions", () => {
  it("XP is capped after 3 runs in a day", () => {
    const mk = (n: number) =>
      Array.from({ length: n }, (_, i) =>
        makeRun({ endedAt: at(`2026-01-05T10:${String(i * 5).padStart(2, "0")}:00Z`) }),
      );
    const now = at("2026-01-05T12:00:00Z");
    assert.equal(computeGame(mk(5), settings(), now, TZ).xp.total, computeGame(mk(3), settings(), now, TZ).xp.total);
  });

  it("today's status goes none -> floor -> standard, with a stop suggestion at 45 min", () => {
    const now = at("2026-01-05T12:00:00Z");
    const one = computeGame([makeRun({ endedAt: at("2026-01-05T10:00:00Z") })], settings(), now, TZ);
    assert.equal(one.today.status, "floor");
    const threeLong = computeGame(
      ["10:00:00", "10:20:00", "10:40:00"].map((t) =>
        makeRun({ endedAt: at(`2026-01-05T${t}Z`), durationMs: 20 * 60_000 }),
      ),
      settings(),
      now,
      TZ,
    );
    assert.equal(threeLong.today.status, "standard");
    assert.equal(threeLong.today.ready, true);
    assert.equal(threeLong.today.suggestStop, true);
  });

  it("diffAfterRun reports the day completion and boss damage", () => {
    const now = at("2026-01-05T12:00:00Z");
    const before = computeGame([], settings(), now, TZ);
    const after = computeGame([makeRun({ endedAt: at("2026-01-05T10:00:00Z") })], settings(), now, TZ);
    const diff = diffAfterRun(before, after);
    assert.equal(diff.dayDoneNow, true);
    assert.equal(diff.bossDamageDealt, 2); // consistency: run + first-run bonus
    assert.ok(diff.xpGained >= 50);
    assert.equal(diff.levelUp, false);
  });
});

describe("missions", () => {
  it("has at least 8 templates, each with key, params and progress", () => {
    assert.ok(MISSION_TEMPLATES.length >= 8);
    for (const t of MISSION_TEMPLATES) {
      assert.ok(t.i18nKey.startsWith("game.mission."));
      assert.equal(typeof t.params, "object");
      const p = t.progress([]);
      assert.ok(Number.isFinite(p.ratio) && p.ratio >= 0 && p.ratio <= 1);
    }
  });

  it("is deterministic per date and varies across dates", () => {
    const prior: CountingRun[] = [
      {
        run: makeRun({ endedAt: at("2025-12-20T12:00:00Z") }),
        dayKey: "2025-12-20",
      },
    ];
    const a = selectMissionForDay({ dayKey: "2026-01-05", runsUpToDay: prior });
    const b = selectMissionForDay({ dayKey: "2026-01-05", runsUpToDay: prior });
    assert.equal(a.template.id, b.template.id);
    const ids = new Set<string>();
    for (let d = 1; d <= 14; d++) {
      ids.add(selectMissionForDay({ dayKey: `2026-01-${String(d).padStart(2, "0")}`, runsUpToDay: prior }).template.id);
    }
    assert.ok(ids.size > 1, "seed varies by date");
  });

  it("one free swap a day, then no more until tomorrow", () => {
    const base = settings();
    const swapped = applyMissionSwap(base, "2026-01-05", "complete-one", []);
    assert.ok(swapped);
    assert.equal(swapped?.missionSwapTemplateId, "complete-one");
    assert.equal(applyMissionSwap(swapped!, "2026-01-05", "complete-two", []), null);
    assert.ok(applyMissionSwap(swapped!, "2026-01-06", "complete-two", []));
    assert.equal(applyMissionSwap(base, "2026-01-05", "ad-rate", []), null); // infeasible without history
  });
});

describe("coach", () => {
  it("names the biggest lost-target cause and suggests a known scenario", () => {
    const movement = computeGame(
      [
        makeRun({
          endedAt: at("2026-01-05T10:00:00Z"),
          metrics: { presented: 40, cleanHits: 10, aimMisses: 2, movementMisses: 25, timeouts: 3 },
        }),
      ],
      settings(),
      at("2026-01-05T12:00:00Z"),
      TZ,
    );
    assert.equal(movement.coach.cause, "movement");
    assert.equal(movement.coach.suggestedScenarioKey, "strafe-ad-reversal");

    const aim = computeGame(
      [
        makeRun({
          endedAt: at("2026-01-05T10:00:00Z"),
          metrics: { presented: 33, cleanHits: 10, aimMisses: 20, movementMisses: 2, timeouts: 1 },
        }),
      ],
      settings(),
      at("2026-01-05T12:00:00Z"),
      TZ,
    );
    assert.equal(aim.coach.cause, "aim");
  });
});

describe("reminders", () => {
  const plan = (over: Record<string, unknown> = {}) =>
    settings({ remindersEnabled: true, reminderTimeLocal: "19:00", ...over });

  it("primary at the chosen time, rescue 3 h later, then tomorrow", () => {
    const today = { dayKey: "2026-01-05", trainedToday: false };
    const noon = nextReminder(plan(), at("2026-01-05T12:00:00Z"), today, TZ);
    assert.equal(noon?.kind, "primary");
    assert.equal(noon?.atMs, at("2026-01-05T19:00:00Z"));
    const evening = nextReminder(plan(), at("2026-01-05T20:00:00Z"), today, TZ);
    assert.equal(evening?.kind, "rescue");
    assert.equal(evening?.atMs, at("2026-01-05T22:00:00Z"));
    const late = nextReminder(plan(), at("2026-01-05T23:00:00Z"), today, TZ);
    assert.equal(late?.kind, "primary");
    assert.equal(late?.atMs, at("2026-01-06T19:00:00Z"));
  });

  it("trained today stays silent; disabled or plan-less is null", () => {
    const r = nextReminder(plan(), at("2026-01-05T12:00:00Z"), { dayKey: "2026-01-05", trainedToday: true }, TZ);
    assert.equal(r?.atMs, at("2026-01-06T19:00:00Z"));
    assert.equal(nextReminder(settings(), at("2026-01-05T12:00:00Z"), { dayKey: "2026-01-05", trainedToday: false }, TZ), null);
  });

  it("week 3 taper drops the rescue; pauses suppress candidates", () => {
    const taper = plan({ startedAtMs: at("2025-12-22T12:00:00Z") });
    const r = nextReminder(taper, at("2026-01-05T20:00:00Z"), { dayKey: "2026-01-05", trainedToday: false }, TZ);
    assert.equal(r?.kind, "primary");
    assert.equal(r?.atMs, at("2026-01-06T19:00:00Z"));

    const paused = plan({ pausedDays: ["2026-01-05"] });
    const rp = nextReminder(paused, at("2026-01-05T12:00:00Z"), { dayKey: "2026-01-05", trainedToday: false }, TZ);
    assert.equal(rp?.atMs, at("2026-01-06T19:00:00Z"));

    const pauseUntil = plan({ reminderPauseUntilMs: at("2026-01-06T10:00:00Z") });
    const ru = nextReminder(pauseUntil, at("2026-01-05T12:00:00Z"), { dayKey: "2026-01-05", trainedToday: false }, TZ);
    assert.equal(ru?.atMs, at("2026-01-06T19:00:00Z"));
  });
});

describe("insights", () => {
  it("is null with too little data, present after 4 weeks", () => {
    const now = at("2026-01-05T12:00:00Z");
    const early = computeGame([makeRun({ endedAt: at("2026-01-04T12:00:00Z") })], settings(), now, TZ);
    assert.equal(early.insights, null);

    const runs = [
      makeRun({ endedAt: at("2025-12-08T12:00:00Z") }),
      makeRun({ endedAt: at("2025-12-11T12:00:00Z") }),
    ];
    const s = computeGame(runs, settings(), now, TZ);
    assert.ok(s.insights);
    assert.equal(s.insights!.weeks.length, 4);
    assert.ok(s.insights!.eligibleMisses > 0);
    assert.ok((s.insights!.returnAfterMissRate ?? -1) >= 0 && (s.insights!.returnAfterMissRate ?? 2) <= 1);
  });
});

describe("property: seeded random histories", () => {
  function mulberry32(seed: number) {
    return () => {
      seed |= 0;
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  it("never NaN, HP in 0..12, X in 0..7, XP monotone when a run is appended", () => {
    const rand = mulberry32(20260105);
    const now = at("2026-02-14T12:00:00Z");
    const base = at("2026-01-01T12:00:00Z");
    const span = at("2026-02-14T12:00:00Z") - base;

    for (let trial = 0; trial < 200; trial++) {
      const n = Math.floor(rand() * 60);
      const runs: GameRun[] = [];
      for (let i = 0; i < n; i++) {
        const endedAt = base + Math.floor(rand() * span);
        const partial = rand() < 0.2;
        runs.push(
          makeRun({
            endedAt,
            durationMs: rand() < 0.25 ? null : 30_000 + Math.floor(rand() * 270_000),
            completed: rand() < 0.9,
            mode: rand() < 0.9 ? "train" : "test",
            score: Math.floor(rand() * 1200),
            metrics: partial
              ? null
              : {
                  presented: Math.floor(rand() * 50),
                  cleanHits: Math.floor(rand() * 40),
                  aimMisses: Math.floor(rand() * 20),
                  movementMisses: Math.floor(rand() * 15),
                  timeouts: Math.floor(rand() * 8),
                  adPresented: Math.floor(rand() * 25),
                  adCleanHits: Math.floor(rand() * 25),
                  daPresented: Math.floor(rand() * 25),
                  daCleanHits: Math.floor(rand() * 25),
                  shots: Math.floor(rand() * 60),
                  hits: Math.floor(rand() * 55),
                },
          }),
        );
      }
      const st = settings({ weeklyGoal: 2 + Math.floor(rand() * 5) });
      const before = computeGame(runs, st, now, TZ);

      const assertFinite = (v: unknown): void => {
        if (typeof v === "number") assert.ok(Number.isFinite(v), `finite (trial ${trial})`);
        else if (Array.isArray(v)) v.forEach(assertFinite);
        else if (v && typeof v === "object") Object.values(v).forEach(assertFinite);
      };
      assertFinite(before);
      assert.ok(before.boss.hpRemaining >= 0 && before.boss.hpRemaining <= 12, `HP (trial ${trial})`);
      assert.ok(before.xOf7 >= 0 && before.xOf7 <= 7, `X/7 (trial ${trial})`);

      const appended = makeRun({ endedAt: now, durationMs: 60_000, score: Math.floor(rand() * 1200) });
      const after = computeGame([...runs, appended], st, now, TZ);
      assert.ok(after.xp.total >= before.xp.total, `XP monotone (trial ${trial})`);
    }
  });
});
