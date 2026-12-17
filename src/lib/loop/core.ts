// Pure loop constants, settings, and boss damage (design-v2.md).
import type { LoopSettings } from "./types.ts";

/** A game day counts at >= 60 s of active play. */
export const DAY_COUNTS_MS = 60_000;
/** Boss hit points. */
export const BOSS_HP = 100;
/** Damage already dealt at the moment the day counts. */
export const DAY_COUNTS_DAMAGE = 10;
/** Total damage that defeats a boss / earns a trophy. */
export const BOSS_DEFEAT_DAMAGE = 100;

export const MIN_TARGET_MINUTES = 1;
export const MAX_TARGET_MINUTES = 15;
export const MIN_WEEKLY_GOAL = 2;
export const MAX_WEEKLY_GOAL = 6;

export function defaultLoopSettings(): LoopSettings {
  return { targetMinutes: 3, weeklyGoal: 4 };
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  let n: number;
  if (typeof value === "number") n = value;
  else if (typeof value === "string" && value.trim() !== "") n = Number(value);
  else return fallback;
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

/** Tolerant parse: unknown / partial input falls back to defaults, values clamped. */
export function parseLoopSettings(input: unknown): LoopSettings {
  const d = defaultLoopSettings();
  if (typeof input !== "object" || input === null) return { ...d };
  const rec = input as Record<string, unknown>;
  return {
    targetMinutes: clampInt(rec.targetMinutes, d.targetMinutes, MIN_TARGET_MINUTES, MAX_TARGET_MINUTES),
    weeklyGoal: clampInt(rec.weeklyGoal, d.weeklyGoal, MIN_WEEKLY_GOAL, MAX_WEEKLY_GOAL),
  };
}

/** Damage of a day that met the target: the weekly goal in full days beats the boss. */
export function fullDayDamage(settings: LoopSettings): number {
  return Math.ceil(BOSS_HP / settings.weeklyGoal);
}

/**
 * Damage of one day: 0..10 over the first 60 s, then linear up to the full day
 * at the daily target, flat after that. A 1 min target is a single 0..full line.
 */
export function dayDamage(activeMs: number, settings: LoopSettings): number {
  const ms = Number.isFinite(activeMs) ? Math.max(0, activeMs) : 0;
  const full = fullDayDamage(settings);
  const target = settings.targetMinutes * 60_000;
  if (ms >= target) return full;
  if (target <= DAY_COUNTS_MS) return (ms / target) * full;
  if (ms <= DAY_COUNTS_MS) return (ms / DAY_COUNTS_MS) * DAY_COUNTS_DAMAGE;
  return DAY_COUNTS_DAMAGE + ((ms - DAY_COUNTS_MS) / (target - DAY_COUNTS_MS)) * (full - DAY_COUNTS_DAMAGE);
}

/** FNV-1a 32-bit hash of a string, unsigned. */
export function stableHash32(value: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** Boss/trophy variant: stable hash of the week key modulo 6. */
export function weekVariant(weekKey: string): number {
  return stableHash32(weekKey) % 6;
}
