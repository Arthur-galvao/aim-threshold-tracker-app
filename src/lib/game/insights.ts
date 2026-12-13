// 4-week success card: trained days in each of the last four 7-day blocks
// (non-paused days), and the return-after-miss rate — uncovered misses
// followed by a counting run within 48 h of the miss day ending. Returns
// null with too little data (< 28 non-paused days since first training, or
// no fully-elapsed uncovered misses yet).

import { addDays, compareDayKeys, gameDayStartMs, lastNonPausedDays } from "./day.ts";
import type { CountingRun } from "./types.ts";

export interface InsightWeek {
  startDayKey: string;
  endDayKey: string;
  trainedDays: number;
}

export interface Insights {
  /** Oldest to newest; the last block is the current 7 non-paused days. */
  weeks: InsightWeek[];
  /** Trained days, last block minus first block. */
  trainedDaysDeltaVsWeek1: number;
  returnAfterMissRate: number | null;
  returnedMisses: number;
  eligibleMisses: number;
}

const RETURN_WINDOW_MS = 48 * 3_600_000;

export function computeInsights(input: {
  countingRuns: readonly CountingRun[];
  todayKey: string;
  nowMs: number;
  timeZone: string;
  pausedDays: ReadonlySet<string>;
  shieldCoveredDays: ReadonlySet<string>;
  firstTrainedDayKey: string | null;
}): Insights | null {
  const { countingRuns, todayKey, nowMs, timeZone, pausedDays, shieldCoveredDays, firstTrainedDayKey } = input;
  if (!firstTrainedDayKey) return null;

  const trainedByDay = new Map<string, CountingRun[]>();
  for (const cr of countingRuns) {
    const list = trainedByDay.get(cr.dayKey);
    if (list) list.push(cr);
    else trainedByDay.set(cr.dayKey, [cr]);
  }

  // 28 non-paused days ending today, split into four 7-day blocks.
  const days28 = lastNonPausedDays(todayKey, 28, pausedDays);
  const blockStart = days28[0]!;
  if (compareDayKeys(firstTrainedDayKey, blockStart) > 0) return null;

  const weeks: InsightWeek[] = [];
  for (let b = 0; b < 4; b++) {
    const keys = days28.slice(b * 7, b * 7 + 7);
    weeks.push({
      startDayKey: keys[0]!,
      endDayKey: keys[keys.length - 1]!,
      trainedDays: keys.filter((k) => trainedByDay.has(k)).length,
    });
  }

  // Eligible misses: uncovered, untrained, non-paused days since first
  // training whose 48 h return window has fully elapsed.
  let eligibleMisses = 0;
  let returnedMisses = 0;
  let cur = firstTrainedDayKey;
  while (compareDayKeys(cur, todayKey) < 0) {
    if (!pausedDays.has(cur) && !trainedByDay.has(cur) && !shieldCoveredDays.has(cur)) {
      const missEndMs = gameDayStartMs(addDays(cur, 1), timeZone);
      if (missEndMs + RETURN_WINDOW_MS <= nowMs) {
        eligibleMisses += 1;
        const returned = countingRuns.some(
          (cr) => cr.run.endedAt > missEndMs && cr.run.endedAt <= missEndMs + RETURN_WINDOW_MS,
        );
        if (returned) returnedMisses += 1;
      }
    }
    cur = addDays(cur, 1);
  }
  if (eligibleMisses === 0) return null;

  return {
    weeks,
    trainedDaysDeltaVsWeek1: weeks[3]!.trainedDays - weeks[0]!.trainedDays,
    returnAfterMissRate: returnedMisses / eligibleMisses,
    returnedMisses,
    eligibleMisses,
  };
}
