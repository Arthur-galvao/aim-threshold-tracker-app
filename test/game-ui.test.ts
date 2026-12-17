import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  applyPauseDays,
  bossLocksEqual,
  buildCelebration,
  buildPersistedGamePayload,
  clearActivePause,
  getActivePauseUntilDayKey,
  mapTasksToGameRuns,
  msUntilNextRollover,
  parseGameUiPrefs,
  parseSessionEndedAt,
  pickNextMissionSwapTemplate,
  resolveNextScenarioKey,
} from "../src/hooks/gameHelpers.ts";
import {
  computeGame,
  defaultGameSettings,
  parseGameSettings,
  type GameRun,
} from "../src/lib/game/index.ts";
import type { Task } from "../src/lib/types.ts";

const TZ = "UTC";

function at(iso: string): number {
  return Date.parse(iso);
}

describe("gameHelpers: mapTasksToGameRuns", () => {
  it("maps sessions from multiple trainers with stable runIds, durationMs, mode, completed and metrics", () => {
    const tasks: Task[] = [
      {
        id: "t-strafe",
        name: "Strafe AD",
        category: "Movement",
        subcategory: "Counter-Strafe",
        source: "openvaim",
        scenarioKey: "strafe-ad-reversal",
        sessions: [
          {
            id: "1_1",
            date: "2026-12-10",
            datetime: "2026-12-10T18:30:00Z",
            sens: 40,
            pb: 820,
            threshold: 0,
            game: "openvaim",
            fightTime: 60,
            runCompleted: true,
            runMode: "train",
            presented: 40,
            cleanHits: 28,
            aimMisses: 6,
            movementMisses: 4,
            timeouts: 2,
            adPresented: 20,
            adCleanHits: 15,
            daPresented: 20,
            daCleanHits: 13,
          },
          {
            id: "",
            date: "2026-12-10",
            datetime: "2026-12-10T18:35:00Z",
            sens: 40,
            pb: 700,
            threshold: 0,
            runCompleted: false,
            runMode: "test",
          },
        ],
      },
      {
        id: "t-kovaak",
        name: "1w4ts Voltaic",
        category: "Click Timing",
        subcategory: "Static",
        sessions: [
          {
            id: "1_1", // same raw id as task 1 — must not collide!
            date: "2026-12-11",
            sens: 45,
            pb: 1040,
            threshold: 980,
            sourceFile: "1w4ts.csv",
          },
        ],
      },
    ];

    const runs = mapTasksToGameRuns(tasks);
    assert.equal(runs.length, 3);

    const [r0, r1, r2] = runs;
    assert.equal(r0!.runId, "t-strafe::1_1");
    assert.equal(r0!.trainer, "openvaim");
    assert.equal(r0!.scenarioKey, "strafe-ad-reversal");
    assert.equal(r0!.durationMs, 60_000);
    assert.equal(r0!.completed, true);
    assert.equal(r0!.mode, "train");
    assert.equal(r0!.kind, "strafe");
    assert.equal(r0!.metrics?.adCleanHits, 15);

    assert.ok(r1!.runId.startsWith("t-strafe::"));
    assert.equal(r1!.completed, false);
    assert.equal(r1!.mode, "test");
    assert.equal(r1!.durationMs, null);
    assert.equal(r1!.metrics, null);

    assert.equal(r2!.runId, "t-kovaak::1_1");
    assert.notEqual(r2!.runId, r0!.runId);
    assert.equal(r2!.trainer, "kovaak");
    assert.equal(r2!.scenarioKey, "1w4ts Voltaic");
    assert.equal(r2!.durationMs, null);
    assert.equal(r2!.completed, true);
    assert.equal(r2!.kind, "generic");
  });

  it("parses both local ISO datetime and date-only strings safely (including pre-noon today)", () => {
    const dtMs = parseSessionEndedAt({ datetime: "2026-12-12T19:15:30", date: "2026-12-12" });
    assert.ok(Number.isFinite(dtMs) && dtMs > 0);
    const pastNoon = new Date(2026, 11, 13, 15, 0, 0).getTime();
    const dateOnlyMs = parseSessionEndedAt({ date: "2026-12-12" }, pastNoon);
    assert.ok(Number.isFinite(dateOnlyMs) && dateOnlyMs > 0);
    assert.equal(new Date(dateOnlyMs).getHours(), 12);

    const beforeNoon = new Date(2026, 11, 13, 9, 30, 0).getTime();
    const todayPreNoon = parseSessionEndedAt({ date: "2026-12-13" }, beforeNoon);
    assert.equal(todayPreNoon, beforeNoon);
  });
});

describe("gameHelpers: pause, rollover, prefs & mission swap", () => {
  it("pauses for 1, 7 or 30 days and preserves today when already trained", () => {
    const base = defaultGameSettings();
    const pausedUntrained = applyPauseDays(base, 7, "2026-12-13", false, TZ);
    assert.equal(pausedUntrained.pausedDays.length, 7);
    assert.equal(pausedUntrained.pausedDays[0], "2026-12-13");
    assert.equal(pausedUntrained.pausedDays[6], "2026-12-19");
    assert.equal(getActivePauseUntilDayKey(pausedUntrained, "2026-12-13"), "2026-12-19");

    const pausedTrained = applyPauseDays(base, 1, "2026-12-13", true, TZ);
    assert.deepEqual(pausedTrained.pausedDays, ["2026-12-14"]);

    const resumed = clearActivePause(
      { ...pausedUntrained, pausedDays: ["2026-12-10", ...pausedUntrained.pausedDays] },
      "2026-12-13",
    );
    assert.deepEqual(resumed.pausedDays, ["2026-12-10"]);
    assert.equal(resumed.reminderPauseUntilMs, null);
    assert.equal(getActivePauseUntilDayKey(resumed, "2026-12-13"), null);
  });

  it("persists ui prefs alongside pure GameSettings without breaking parseGameSettings", () => {
    const payload = buildPersistedGamePayload(
      { ...defaultGameSettings(), weeklyGoal: 5, remindersEnabled: true, reminderTimeLocal: "20:30" },
      { routineCue: "tomar café", onboardingCompleted: true, soundEnabled: false, motionEnabled: true },
    );
    const parsedSettings = parseGameSettings(payload);
    const parsedUi = parseGameUiPrefs(payload);

    assert.equal(parsedSettings.weeklyGoal, 5);
    assert.equal(parsedSettings.remindersEnabled, true);
    assert.equal(parsedSettings.reminderTimeLocal, "20:30");
    assert.equal(parsedUi.routineCue, "tomar café");
    assert.equal(parsedUi.onboardingCompleted, true);
    assert.equal(parsedUi.soundEnabled, false);
    assert.equal(parsedUi.motionEnabled, true);
  });

  it("computes positive delay to the next 04:00 rollover", () => {
    const ms = msUntilNextRollover(at("2026-12-13T23:00:00Z"), TZ);
    assert.ok(ms >= 5 * 3_600_000 && ms <= 5 * 3_600_000 + 2000);
  });

  it("swaps to a distinct feasible mission template", () => {
    const runs: GameRun[] = [
      {
        runId: "r-prior",
        trainer: "kovaak",
        scenarioKey: "1w4ts",
        endedAt: at("2026-12-12T12:00:00Z"),
        durationMs: 60_000,
        completed: true,
        mode: "train",
        score: 900,
        metrics: null,
      },
    ];
    const now = at("2026-12-13T12:00:00Z");
    const state = computeGame(runs, defaultGameSettings(), now, TZ);
    const candidate = pickNextMissionSwapTemplate(runs, state.todayKey, state.mission.templateId, now, TZ);
    assert.ok(candidate !== null);
    assert.notEqual(candidate.template.id, state.mission.templateId);
    // Strafe-only missions must not be picked when prior runs lack strafe metrics
    assert.ok(!["ad-rate", "da-rate", "aim-rate", "clean-rate", "no-timeout"].includes(candidate.template.id));
  });

  it("aggregates multi-run batches and major moments in buildCelebration", () => {
    const baseRun: GameRun = {
      runId: "r-old",
      trainer: "openvaim",
      scenarioKey: "strafe-ad",
      endedAt: at("2026-12-06T12:00:00Z"),
      durationMs: 60_000,
      completed: true,
      mode: "train",
      score: 700,
      metrics: null,
    };
    const now = at("2026-12-13T12:00:00Z");
    const before = computeGame([baseRun], defaultGameSettings(), now, TZ);
    const after = computeGame(
      [
        baseRun,
        { ...baseRun, runId: "r-new-1", endedAt: at("2026-12-13T11:50:00Z") },
        { ...baseRun, runId: "r-new-2", endedAt: at("2026-12-13T11:55:00Z") },
      ],
      defaultGameSettings(),
      now,
      TZ,
    );

    const cel = buildCelebration(before, after, 2, now);
    assert.ok(cel !== null);
    assert.equal(cel.newRunsCount, 2);
    assert.equal(cel.diff.dayDoneNow, true);
    assert.equal(cel.comebackNow, true);
    assert.equal(cel.isMajor, true);
    assert.ok(cel.diff.bossDamageDealt >= 2);
    assert.ok(cel.diff.xpGained >= 105); // 50 + 40 comeback + 15 second run
  });

  it("compares boss locks and resolves next scenario cleanly", () => {
    assert.equal(
      bossLocksEqual(
        { weekKey: "2026-12-07", component: "ad", targetRate: 0.6 },
        { weekKey: "2026-12-07", component: "ad", targetRate: 0.6 },
      ),
      true,
    );
    assert.equal(
      bossLocksEqual(
        { weekKey: "2026-12-07", component: "ad", targetRate: 0.6 },
        { weekKey: "2026-12-07", component: "da", targetRate: 0.6 },
      ),
      false,
    );
    const state = computeGame([], defaultGameSettings(), at("2026-12-13T12:00:00Z"), TZ);
    assert.equal(
      resolveNextScenarioKey({ state, tasks: [], activeTaskId: null }),
      "strafe-ad-reversal",
    );
  });
});

describe("Today view: zero emojis, i18n parity & guardrail copy", () => {
  it("contains zero visual emojis across all new Today view and game hook files", () => {
    const emojiRegex = /\p{Extended_Pictographic}/u;
    const files = [
      "src/hooks/gameBridge.ts",
      "src/hooks/gameHelpers.ts",
      "src/hooks/useGame.ts",
      "src/components/views/today/index.tsx",
      "src/components/views/today/BossEntity.tsx",
      "src/components/views/today/FlameIcon.tsx",
      "src/components/views/today/CelebrationBanner.tsx",
      "src/components/views/today/CoachCard.tsx",
      "src/components/views/today/InsightsCard.tsx",
      "src/components/views/today/GameOnboardingDialog.tsx",
      "src/components/views/today/soundEffects.ts",
    ];
    for (const rel of files) {
      const content = fs.readFileSync(path.resolve(rel), "utf-8");
      assert.equal(emojiRegex.test(content), false, `Found emoji in ${rel}`);
    }
  });

  it("has PT/EN key parity for all today.* and game.* keys and zero shaming/countdown copy", () => {
    const src = fs.readFileSync(path.resolve("src/lib/i18n.tsx"), "utf-8");
    const ptStart = src.indexOf("  pt: {");
    const enStart = src.indexOf("  en: {");
    assert.ok(ptStart >= 0 && enStart > ptStart);
    const ptBlock = src.slice(ptStart, enStart);
    const enBlock = src.slice(enStart);

    const extractKeys = (block: string) =>
      [...block.matchAll(/"((?:today|game)\.[^"]+)":\s*"([^"]*)"/g)].map((m) => ({
        key: m[1]!,
        val: m[2]!,
      }));

    const ptEntries = extractKeys(ptBlock);
    const enEntries = extractKeys(enBlock);
    const ptKeys = new Set(ptEntries.map((e) => e.key));
    const enKeys = new Set(enEntries.map((e) => e.key));

    assert.ok(ptKeys.size >= 80, `Expected >= 80 today/game keys, got ${ptKeys.size}`);
    for (const k of ptKeys) assert.ok(enKeys.has(k), `Missing EN translation for ${k}`);
    for (const k of enKeys) assert.ok(ptKeys.has(k), `Missing PT translation for ${k}`);

    // Guardrails: no broken streak, no loss countdown, no exclamation overload
    const forbidden = /sequ[êe]ncia\s+quebrada|streak\s+broken|n[ãa]o\s+perca|don't\s+lose|perdeu\s+sua|you\s+failed|!/i;
    for (const entry of [...ptEntries, ...enEntries]) {
      assert.equal(
        forbidden.test(entry.val),
        false,
        `Forbidden or shaming/exclamation copy in ${entry.key}: ${entry.val}`,
      );
    }
  });
});
