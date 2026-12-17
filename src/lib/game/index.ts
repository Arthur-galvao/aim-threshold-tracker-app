// Public entry point: derive the whole game state from stored runs plus
// persisted settings. Pure: clock and time zone are injected, no I/O.
//
// Normalization choices (kind, simplest reading):
// - Future-dated runs (endedAt > now) and runs with invalid/missing end
//   times are ignored. Duplicate runIds keep the earliest ending copy.
// - Input order does not matter; runs are sorted by end time.
// - Test-mode and incomplete runs never count anywhere.
// - Settings are re-parsed tolerantly, so corrupt persisted values are safe.

import { computeBossState, resolveBossLock } from "./boss.ts";
import { computeCoach } from "./coach.ts";
import { dayKeyOf } from "./day.ts";
import { computeHabit, flameTierFor, isCountingRun, STOP_SUGGESTION_MS } from "./habit.ts";
import { computeInsights } from "./insights.ts";
import { countMissionDoneDays, missionStateForDay } from "./mission.ts";
import { nextReminder, weekIndexForDay } from "./reminders.ts";
import { computeRunXp, xpProgress, XP_MISSION } from "./xp.ts";
import {
  parseGameSettings,
  type CountingRun,
  type GameRun,
  type GameSettings,
  type GameState,
  type RunDiff,
} from "./types.ts";

export {
  parseGameSettings,
  defaultGameSettings,
  DEFAULT_WEEKLY_GOAL,
  MIN_WEEKLY_GOAL,
  MAX_WEEKLY_GOAL,
} from "./types.ts";
export type {
  GameRun,
  GameSettings,
  GameState,
  CountingRun,
  StrafeMetrics,
  BossLock,
  BossComponent,
  SessionStatus,
  FlameTier,
  WindowDay,
  TodayState,
  XpState,
  RunDiff,
} from "./types.ts";
export { dayKeyOf, addDays, daysBetween, mondayOf } from "./day.ts";
export { flameTierFor, isCountingRun } from "./habit.ts";
export { xpForLevel, levelForXp, xpProgress } from "./xp.ts";
export { MISSION_TEMPLATES, selectMissionForDay, applyMissionSwap } from "./mission.ts";
export type { MissionTemplate, MissionState, MissionProgress } from "./mission.ts";
export { resolveBossLock, computeBossState } from "./boss.ts";
export type { BossState } from "./boss.ts";
export { computeCoach } from "./coach.ts";
export type { CoachAdvice, CoachCause } from "./coach.ts";
export { nextReminder, weekIndexForDay } from "./reminders.ts";
export type { Reminder, ReminderKind } from "./reminders.ts";
export { computeInsights } from "./insights.ts";
export type { Insights, InsightWeek } from "./insights.ts";

function normalizeRuns(
  runs: readonly GameRun[],
  nowMs: number,
  timeZone: string,
): CountingRun[] {
  const valid: GameRun[] = [];
  for (const run of runs) {
    if (!run || typeof run !== "object") continue;
    if (typeof run.runId !== "string" || run.runId.length === 0) continue;
    if (!Number.isFinite(run.endedAt) || run.endedAt <= 0) continue;
    if (run.endedAt > nowMs) continue; // future-dated: ignore
    valid.push(run);
  }
  valid.sort((a, b) => a.endedAt - b.endedAt || (a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0));

  const seen = new Set<string>();
  const out: CountingRun[] = [];
  for (const run of valid) {
    if (seen.has(run.runId)) continue;
    seen.add(run.runId);
    if (!isCountingRun(run)) continue;
    out.push({ run, dayKey: dayKeyOf(run.endedAt, timeZone) });
  }
  return out;
}

export function computeGame(
  runs: readonly GameRun[],
  settingsInput: GameSettings,
  nowMs: number,
  timeZone: string,
): GameState {
  if (!Number.isFinite(nowMs)) throw new RangeError("computeGame: nowMs must be finite");
  const settings = parseGameSettings(settingsInput);
  const todayKey = dayKeyOf(nowMs, timeZone);
  const pausedDays = new Set(settings.pausedDays);

  const countingRuns = normalizeRuns(runs, nowMs, timeZone);
  const habit = computeHabit({ countingRuns, todayKey, pausedDays });

  const mission = missionStateForDay({
    dayKey: todayKey,
    runsUpToDay: countingRuns,
    swapTemplateId: todayKey === settings.missionSwapDayKey ? settings.missionSwapTemplateId : null,
  });
  const missionDoneDays = countMissionDoneDays(countingRuns, todayKey, settings);
  const runXp = computeRunXp(countingRuns, habit.comebackDays);
  const xp = xpProgress(runXp + XP_MISSION * missionDoneDays);

  const bossLock = resolveBossLock({ persistedLock: settings.bossLock, countingRuns, todayKey, pausedDays });
  const boss = computeBossState({ lock: bossLock, countingRuns, todayKey, pausedDays });

  const coach = computeCoach(countingRuns);
  const insights = computeInsights({
    countingRuns,
    todayKey,
    nowMs,
    timeZone,
    pausedDays,
    shieldCoveredDays: habit.shieldCoveredDays,
    firstTrainedDayKey: habit.firstTrainedDayKey,
  });

  const weekIndex = weekIndexForDay(settings, todayKey, timeZone, habit.firstTrainedDayKey);
  const reminder = nextReminder(
    settings,
    nowMs,
    { dayKey: todayKey, trainedToday: habit.todayRuns.length > 0 },
    timeZone,
    habit.firstTrainedDayKey,
  );

  return {
    todayKey,
    weekIndex,
    window: habit.window,
    xOf7: habit.xOf7,
    trainedInWindow: habit.trainedInWindow,
    weeklyGoal: settings.weeklyGoal,
    goalMet: habit.xOf7 >= settings.weeklyGoal,
    shieldAvailable: habit.shieldAvailable,
    shieldRechargeTrainedDays: habit.shieldRechargeTrainedDays,
    flameTier: flameTierFor(habit.xOf7),
    today: {
      dayKey: todayKey,
      trained: habit.todayRuns.length > 0,
      countingRuns: habit.todayRuns.length,
      status: habit.todayStatus,
      ready: habit.todayStatus === "standard",
      suggestStop: habit.todayPlayMs >= STOP_SUGGESTION_MS,
      playMinutesToday: habit.todayPlayMs / 60_000,
    },
    comebackToday: habit.comebackToday,
    missedStreakBeforeToday: habit.missedStreakBeforeToday,
    xp,
    mission,
    boss,
    bossLock,
    coach,
    insights,
    nextReminder: reminder,
  };
}

/**
 * Celebration diff for the run that produced `after` (it should be the
 * latest run in `after`). Boss damage is clamped at 0 across week changes.
 */
export function diffAfterRun(before: GameState, after: GameState): RunDiff {
  const sameWeek = before.boss.weekKey === after.boss.weekKey;
  return {
    bossDamageDealt: sameWeek ? Math.max(0, after.boss.damageThisWeek - before.boss.damageThisWeek) : 0,
    deltaVsMedian: after.boss.lastRunDeltaVsMedian,
    xpGained: Math.max(0, after.xp.total - before.xp.total),
    levelUp: after.xp.level > before.xp.level,
    missionDoneNow: after.mission.done && !before.mission.done,
    dayDoneNow: after.today.trained && !before.today.trained,
    bossDefeatedNow: after.boss.defeated && !before.boss.defeated,
  };
}
