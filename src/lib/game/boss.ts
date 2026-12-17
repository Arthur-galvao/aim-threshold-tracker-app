// Weekly boss: locked Monday 04:00 game time for that week, 12 HP.
// Damage: 1 per counting run, +1 once a day for beating the previous
// 7-day median of the locked component (consistency boss: +1 for the
// day's first run), capped at 3 per day. Surviving the week: no penalty.

import { addDays, compareDayKeys, mondayOf, nonPausedDaysBefore } from "./day.ts";
import { safeRate } from "./mission.ts";
import type { BossComponent, BossLock, CountingRun, GameRun } from "./types.ts";

export const BOSS_MAX_HP = 12;
export const BOSS_MAX_DAMAGE_PER_DAY = 3;
export const BOSS_MIN_STRAFE_RUNS = 2;

export interface BossState {
  weekKey: string;
  component: BossComponent;
  targetRate: number | null;
  isFallback: boolean;
  maxHp: number;
  hpRemaining: number;
  damageThisWeek: number;
  damageToday: number;
  defeated: boolean;
  /** Latest run's component rate minus its previous-7-day median. */
  lastRunDeltaVsMedian: number | null;
  lastRunComponentRate: number | null;
  lastRunMedianRate: number | null;
}

function num(v: number | null | undefined): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

/** Component rate of one run, or null when not computable. */
export function bossComponentRate(run: GameRun, component: BossComponent): number | null {
  const m = run.metrics;
  if (m == null || component === "consistency") return null;
  if (component === "ad") return safeRate(num(m.adCleanHits), num(m.adPresented));
  if (component === "da") return safeRate(num(m.daCleanHits), num(m.daPresented));
  return safeRate(num(m.cleanHits), num(m.cleanHits) + num(m.aimMisses));
}

export function isStrafeRun(run: GameRun): boolean {
  const m = run.metrics;
  if (m == null) return false;
  return num(m.presented) > 0 || num(m.adPresented) > 0 || num(m.daPresented) > 0;
}

export function median(values: readonly number[]): number | null {
  const clean = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (clean.length === 0) return null;
  const mid = Math.floor(clean.length / 2);
  return clean.length % 2 === 1 ? clean[mid]! : (clean[mid - 1]! + clean[mid]!) / 2;
}

function aggregateRate(runs: readonly CountingRun[], component: Exclude<BossComponent, "consistency">): number | null {
  let n = 0;
  let d = 0;
  for (const cr of runs) {
    const m = cr.run.metrics;
    if (m == null) continue;
    if (component === "ad") {
      n += num(m.adCleanHits);
      d += num(m.adPresented);
    } else if (component === "da") {
      n += num(m.daCleanHits);
      d += num(m.daPresented);
    } else {
      n += num(m.cleanHits);
      d += num(m.cleanHits) + num(m.aimMisses);
    }
  }
  return safeRate(n, d);
}

/**
 * Resolve this week's boss lock. A persisted lock for this Monday wins.
 * Otherwise the lock is derived from the 7 non-paused days before Monday:
 * the lowest of the ad / da / aim aggregate rates (needs >= 2 strafe runs),
 * else the consistency fallback. The caller persists the returned lock.
 */
export function resolveBossLock(input: {
  persistedLock: BossLock | null;
  countingRuns: readonly CountingRun[];
  todayKey: string;
  pausedDays: ReadonlySet<string>;
}): BossLock {
  const weekKey = mondayOf(input.todayKey);
  if (input.persistedLock && input.persistedLock.weekKey === weekKey) {
    return { ...input.persistedLock };
  }
  const windowDays = new Set(nonPausedDaysBefore(weekKey, 7, input.pausedDays));
  const windowRuns = input.countingRuns.filter((cr) => windowDays.has(cr.dayKey));
  const strafeRuns = windowRuns.filter((cr) => isStrafeRun(cr.run)).length;
  if (strafeRuns >= BOSS_MIN_STRAFE_RUNS) {
    const candidates: Array<{ component: Exclude<BossComponent, "consistency">; rate: number }> = [];
    for (const component of ["ad", "da", "aim"] as const) {
      const rate = aggregateRate(windowRuns, component);
      if (rate !== null) candidates.push({ component, rate });
    }
    if (candidates.length > 0) {
      candidates.sort((a, b) => a.rate - b.rate);
      const best = candidates[0]!;
      return { weekKey, component: best.component, targetRate: best.rate };
    }
  }
  return { weekKey, component: "consistency", targetRate: null };
}

/** Previous-7-day (non-paused) median component rate before `dayKey`. */
export function previousWeekMedian(
  component: BossComponent,
  countingRuns: readonly CountingRun[],
  dayKey: string,
  pausedDays: ReadonlySet<string>,
): number | null {
  if (component === "consistency") return null;
  const days = new Set(nonPausedDaysBefore(dayKey, 7, pausedDays));
  const rates: number[] = [];
  for (const cr of countingRuns) {
    if (!days.has(cr.dayKey)) continue;
    const r = bossComponentRate(cr.run, component);
    if (r !== null) rates.push(r);
  }
  return median(rates);
}

export function computeBossState(input: {
  lock: BossLock;
  countingRuns: readonly CountingRun[];
  todayKey: string;
  pausedDays: ReadonlySet<string>;
}): BossState {
  const { lock, countingRuns, todayKey, pausedDays } = input;
  const weekKey = lock.weekKey;
  const weekEnd = addDays(weekKey, 6);

  const byDay = new Map<string, CountingRun[]>();
  for (const cr of countingRuns) {
    if (compareDayKeys(cr.dayKey, weekKey) < 0 || compareDayKeys(cr.dayKey, weekEnd) > 0) continue;
    const list = byDay.get(cr.dayKey);
    if (list) list.push(cr);
    else byDay.set(cr.dayKey, [cr]);
  }

  let damageThisWeek = 0;
  let damageToday = 0;
  for (const [dayKey, dayRuns] of [...byDay.entries()].sort((a, b) => compareDayKeys(a[0], b[0]))) {
    let dayDamage = 0;
    let bonusAwarded = false;
    dayRuns.forEach((cr, idx) => {
      dayDamage += 1;
      if (lock.component === "consistency") {
        if (idx === 0) dayDamage += 1;
      } else if (!bonusAwarded) {
        const rate = bossComponentRate(cr.run, lock.component);
        if (rate !== null) {
          const med = previousWeekMedian(lock.component, countingRuns, dayKey, pausedDays);
          if (med !== null && rate > med) {
            dayDamage += 1;
            bonusAwarded = true;
          }
        }
      }
    });
    dayDamage = Math.min(BOSS_MAX_DAMAGE_PER_DAY, dayDamage);
    damageThisWeek += dayDamage;
    if (dayKey === todayKey) damageToday = dayDamage;
  }
  damageThisWeek = Math.min(BOSS_MAX_HP, damageThisWeek);
  if (compareDayKeys(todayKey, weekKey) >= 0 && compareDayKeys(todayKey, weekEnd) <= 0) {
    // damageToday already computed from today's bucket when present.
  } else {
    damageToday = 0;
  }

  // Latest run inside the week, for the post-run median delta.
  let lastRunDeltaVsMedian: number | null = null;
  let lastRunComponentRate: number | null = null;
  let lastRunMedianRate: number | null = null;
  const weekRuns = countingRuns.filter(
    (cr) => compareDayKeys(cr.dayKey, weekKey) >= 0 && compareDayKeys(cr.dayKey, weekEnd) <= 0,
  );
  const last = weekRuns[weekRuns.length - 1];
  if (last && lock.component !== "consistency") {
    lastRunComponentRate = bossComponentRate(last.run, lock.component);
    lastRunMedianRate = previousWeekMedian(lock.component, countingRuns, last.dayKey, pausedDays);
    if (lastRunComponentRate !== null && lastRunMedianRate !== null) {
      lastRunDeltaVsMedian = lastRunComponentRate - lastRunMedianRate;
    }
  }

  return {
    weekKey,
    component: lock.component,
    targetRate: lock.targetRate,
    isFallback: lock.component === "consistency",
    maxHp: BOSS_MAX_HP,
    hpRemaining: Math.max(0, BOSS_MAX_HP - damageThisWeek),
    damageThisWeek,
    damageToday,
    defeated: damageThisWeek >= BOSS_MAX_HP,
    lastRunDeltaVsMedian,
    lastRunComponentRate,
    lastRunMedianRate,
  };
}
