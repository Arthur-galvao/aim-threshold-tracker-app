// XP: 50 / 15 / 15 for the first three counting runs of a day, 40 comeback
// bonus on the first run after >= 2 uncovered misses, 30 per daily mission
// (awarded by the mission layer). Levels: level n at round(100*(n-1)^1.5).

import type { CountingRun, XpState } from "./types.ts";

export const XP_FIRST_RUN = 50;
export const XP_SECOND_RUN = 15;
export const XP_THIRD_RUN = 15;
export const XP_COMEBACK = 40;
export const XP_MISSION = 30;

/** XP for the run at 1-based position `positionInDay` within its game day. */
export function xpForPosition(positionInDay: number): number {
  if (positionInDay === 1) return XP_FIRST_RUN;
  if (positionInDay === 2) return XP_SECOND_RUN;
  if (positionInDay === 3) return XP_THIRD_RUN;
  return 0;
}

/** Total XP to reach level `n` (n >= 1; level 1 is 0 XP). */
export function xpForLevel(level: number): number {
  if (!Number.isFinite(level) || level < 1) return 0;
  return Math.round(100 * Math.pow(level - 1, 1.5));
}

/** Highest level whose threshold is <= `totalXp`. */
export function levelForXp(totalXp: number): number {
  if (!Number.isFinite(totalXp) || totalXp <= 0) return 1;
  let level = 1;
  // Thresholds grow super-linearly; this loop stays tiny for sane XP totals.
  while (xpForLevel(level + 1) <= totalXp) level += 1;
  return level;
}

export function xpProgress(totalXp: number): XpState {
  const total = Number.isFinite(totalXp) && totalXp > 0 ? Math.floor(totalXp) : 0;
  const level = levelForXp(total);
  return {
    total,
    level,
    xpIntoLevel: total - xpForLevel(level),
    xpToNextLevel: xpForLevel(level + 1) - total,
  };
}

/**
 * Run XP only (missions add XP_MISSION each, handled by the caller).
 * `countingRuns` must be sorted ascending by end time; `comebackDays` are
 * game days whose first run earns the comeback bonus.
 */
export function computeRunXp(
  countingRuns: readonly CountingRun[],
  comebackDays: ReadonlySet<string>,
): number {
  let total = 0;
  const perDay = new Map<string, number>();
  for (const cr of countingRuns) {
    const pos = (perDay.get(cr.dayKey) ?? 0) + 1;
    perDay.set(cr.dayKey, pos);
    total += xpForPosition(pos);
    if (pos === 1 && comebackDays.has(cr.dayKey)) total += XP_COMEBACK;
  }
  return total;
}
