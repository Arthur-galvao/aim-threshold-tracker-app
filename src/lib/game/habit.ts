// Habit core: X/7, shield, flame, today's session status, comebacks.
// Shield simulation starts on the first trained day (kind to new users:
// days before they ever trained never spend the shield).

import { addDays, compareDayKeys, lastNonPausedDays } from "./day.ts";
import type { CountingRun, FlameTier, SessionStatus, WindowDay } from "./types.ts";

// A one-minute round can be recorded slightly short, so allow 5 s of slack.
export const MIN_DURATION_MS = 55_000;
export const FLOOR_RUNS = 1;
export const STANDARD_RUNS = 3;
export const STOP_SUGGESTION_MS = 45 * 60_000;
export const SHIELD_RECHARGE_TRAINED_DAYS = 2;
export const COMEBACK_MISSES = 2;

/** A completed run, train or test mode, of about a minute or more (unknown duration counts). */
export function isCountingRun(run: {
  completed: boolean;
  mode: string;
  durationMs: number | null;
}): boolean {
  if (run.completed !== true) return false;
  if (run.durationMs === null) return true;
  return Number.isFinite(run.durationMs) && run.durationMs >= MIN_DURATION_MS;
}

export function flameTierFor(xOf7: number): FlameTier {
  if (xOf7 <= 0) return "ember";
  if (xOf7 <= 2) return "small";
  if (xOf7 <= 4) return "steady";
  if (xOf7 <= 6) return "strong";
  return "blazing";
}

export interface HabitInput {
  /** Counting runs, sorted ascending by end time. */
  countingRuns: readonly CountingRun[];
  todayKey: string;
  pausedDays: ReadonlySet<string>;
}

export interface HabitState {
  window: WindowDay[];
  xOf7: number;
  trainedInWindow: number;
  shieldAvailable: boolean;
  shieldRechargeTrainedDays: number;
  /** Game days whose miss was covered by the shield. */
  shieldCoveredDays: Set<string>;
  /** Trained days that follow >= 2 consecutive uncovered misses. */
  comebackDays: Set<string>;
  comebackToday: boolean;
  missedStreakBeforeToday: number;
  todayRuns: CountingRun[];
  todayStatus: SessionStatus;
  /** Total play today in ms (unknown durations contribute 0). */
  todayPlayMs: number;
  firstTrainedDayKey: string | null;
}

export function computeHabit(input: HabitInput): HabitState {
  const { countingRuns, todayKey, pausedDays } = input;

  const byDay = new Map<string, CountingRun[]>();
  for (const cr of countingRuns) {
    const list = byDay.get(cr.dayKey);
    if (list) list.push(cr);
    else byDay.set(cr.dayKey, [cr]);
  }

  const trainedDays = new Set<string>(byDay.keys());
  let firstTrainedDayKey: string | null = null;
  for (const k of trainedDays) {
    if (firstTrainedDayKey === null || compareDayKeys(k, firstTrainedDayKey) < 0) {
      firstTrainedDayKey = k;
    }
  }

  // --- Shield + comeback simulation over non-paused days -------------------
  const shieldCoveredDays = new Set<string>();
  const comebackDays = new Set<string>();
  let shieldAvailable = true;
  let rechargeTrained = 0;
  let uncoveredStreak = 0;

  let missedStreakBeforeToday = 0;
  if (firstTrainedDayKey !== null && compareDayKeys(firstTrainedDayKey, todayKey) <= 0) {
    let cur = firstTrainedDayKey;
    for (;;) {
      const isToday = cur === todayKey;
      if (!pausedDays.has(cur)) {
        const trained = trainedDays.has(cur);
        if (trained) {
          if (uncoveredStreak >= COMEBACK_MISSES) comebackDays.add(cur);
          uncoveredStreak = 0;
          if (!shieldAvailable) {
            rechargeTrained += 1;
            if (rechargeTrained >= SHIELD_RECHARGE_TRAINED_DAYS) {
              shieldAvailable = true;
              rechargeTrained = 0;
            }
          }
        } else if (!isToday) {
          // A completed past day. Today is never a "miss" while still open.
          if (shieldAvailable) {
            shieldAvailable = false;
            rechargeTrained = 0;
            shieldCoveredDays.add(cur);
            uncoveredStreak = 0;
          } else {
            uncoveredStreak += 1;
          }
        }
        if (isToday) missedStreakBeforeToday = uncoveredStreak;
      }
      if (isToday) break;
      cur = addDays(cur, 1);
    }
  }

  // Streak immediately before today: walk back over uncovered misses,
  // never before the first trained day.
  if (firstTrainedDayKey !== null) {
    let streak = 0;
    let cur = addDays(todayKey, -1);
    while (compareDayKeys(cur, firstTrainedDayKey) >= 0) {
      if (!pausedDays.has(cur)) {
        if (trainedDays.has(cur) || shieldCoveredDays.has(cur)) break;
        streak += 1;
      }
      cur = addDays(cur, -1);
    }
    missedStreakBeforeToday = streak;
  }

  // --- 7-day window ---------------------------------------------------------
  const windowKeys = lastNonPausedDays(todayKey, 7, pausedDays);
  const window: WindowDay[] = windowKeys.map((dayKey) => ({
    dayKey,
    trained: trainedDays.has(dayKey),
    shieldCovered: shieldCoveredDays.has(dayKey),
    countingRuns: byDay.get(dayKey)?.length ?? 0,
  }));
  const trainedInWindow = window.filter((w) => w.trained).length;
  const xOf7 = Math.min(7, trainedInWindow + window.filter((w) => w.shieldCovered).length);

  // --- Today ----------------------------------------------------------------
  const todayRuns = byDay.get(todayKey) ?? [];
  const todayPlayMs = todayRuns.reduce(
    (sum, cr) => sum + (cr.run.durationMs !== null && Number.isFinite(cr.run.durationMs) ? cr.run.durationMs : 0),
    0,
  );
  const todayStatus: SessionStatus =
    todayRuns.length === 0 ? "none" : todayRuns.length >= STANDARD_RUNS ? "standard" : "floor";

  return {
    window,
    xOf7,
    trainedInWindow,
    shieldAvailable,
    shieldRechargeTrainedDays: shieldAvailable ? 0 : rechargeTrained,
    shieldCoveredDays,
    comebackDays,
    comebackToday: comebackDays.has(todayKey),
    missedStreakBeforeToday,
    todayRuns: [...todayRuns],
    todayStatus,
    todayPlayMs,
    firstTrainedDayKey,
  };
}
