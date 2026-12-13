// Input and persisted-settings types for the habit-game rules engine.
// Pure data only: no I/O, no user-facing text.

import type { BossState } from "./boss.ts";
import type { CoachAdvice } from "./coach.ts";
import type { Insights } from "./insights.ts";
import type { MissionState } from "./mission.ts";
import type { Reminder } from "./reminders.ts";

/** Strafe metrics exactly as in the `central-aim-run` v1 contract. */
export interface StrafeMetrics {
  presented?: number | null;
  cleanHits?: number | null;
  aimMisses?: number | null;
  movementMisses?: number | null;
  timeouts?: number | null;
  adPresented?: number | null;
  adCleanHits?: number | null;
  daPresented?: number | null;
  daCleanHits?: number | null;
  medianReversalToShotMs?: number | null;
  shots?: number | null;
  hits?: number | null;
  overlaps?: number | null;
}

/** One stored trainer run, normalized to millisecond timestamps. */
export interface GameRun {
  runId: string;
  trainer: string;
  scenarioKey: string;
  /** Run end time, ms since epoch. */
  endedAt: number;
  /** Session length in ms, or null when unknown (unknown still counts). */
  durationMs: number | null;
  completed: boolean;
  mode: "train" | "test";
  score: number;
  kind?: "strafe" | "generic";
  metrics?: StrafeMetrics | null;
}

/** A run that counts toward the game, tagged with its game day. */
export interface CountingRun {
  run: GameRun;
  /** Game day key (`YYYY-MM-DD`) of the run end in the injected time zone. */
  dayKey: string;
}

export type BossComponent = "ad" | "da" | "aim" | "consistency";

/** Persisted weekly-boss lock (locked Monday 04:00 game time). */
export interface BossLock {
  /** Monday game-day key of the boss week. */
  weekKey: string;
  component: BossComponent;
  /** Target rate in 0..1, or null for the consistency boss. */
  targetRate: number | null;
}

/** Persisted game settings (versioned, tolerant parser below). */
export interface GameSettings {
  version: 1;
  /** Weekly goal in trained-ish days, 2..6 (default 4). */
  weeklyGoal: number;
  /** Game-day keys skipped in every window. */
  pausedDays: string[];
  /** Boss lock for the current week once persisted by the caller. */
  bossLock: BossLock | null;
  /** Day key the free mission swap was used on, if any. */
  missionSwapDayKey: string | null;
  /** Template id chosen by that swap. */
  missionSwapTemplateId: string | null;
  remindersEnabled: boolean;
  /** Local reminder time `HH:MM`, or null when no plan was set. */
  reminderTimeLocal: string | null;
  /** Reminder pause expiry, ms since epoch, or null. */
  reminderPauseUntilMs: number | null;
  /** Onboarding time, ms since epoch, or null when unknown. */
  startedAtMs: number | null;
}

export const DEFAULT_WEEKLY_GOAL = 4;
export const MIN_WEEKLY_GOAL = 2;
export const MAX_WEEKLY_GOAL = 6;

export function defaultGameSettings(): GameSettings {
  return {
    version: 1,
    weeklyGoal: DEFAULT_WEEKLY_GOAL,
    pausedDays: [],
    bossLock: null,
    missionSwapDayKey: null,
    missionSwapTemplateId: null,
    remindersEnabled: false,
    reminderTimeLocal: null,
    reminderPauseUntilMs: null,
    startedAtMs: null,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isDayKeyString(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

function parseWeeklyGoal(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_WEEKLY_GOAL;
  const n = Math.round(value);
  return Math.min(MAX_WEEKLY_GOAL, Math.max(MIN_WEEKLY_GOAL, n));
}

function parsePausedDays(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out = new Set<string>();
  for (const v of value) if (isDayKeyString(v)) out.add(v);
  return [...out].sort();
}

function parseBossLock(value: unknown): BossLock | null {
  if (!isRecord(value)) return null;
  if (!isDayKeyString(value.weekKey)) return null;
  const component = value.component;
  if (component !== "ad" && component !== "da" && component !== "aim" && component !== "consistency") {
    return null;
  }
  let targetRate: number | null = null;
  if (component !== "consistency") {
    const t = value.targetRate;
    if (typeof t !== "number" || !Number.isFinite(t) || t < 0 || t > 1) return null;
    targetRate = t;
  }
  return { weekKey: value.weekKey, component, targetRate };
}

function parseOptionalString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function parseReminderTime(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value);
  return m ? value : null;
}

function parseOptionalMs(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * Tolerant parser: any missing or corrupt field falls back to a safe
 * default for that field only. Unknown/corrupt top-level values yield
 * full defaults. Never throws.
 */
export function parseGameSettings(input: unknown): GameSettings {
  const d = defaultGameSettings();
  if (!isRecord(input)) return d;
  return {
    version: 1,
    weeklyGoal: parseWeeklyGoal(input.weeklyGoal),
    pausedDays: parsePausedDays(input.pausedDays),
    bossLock: parseBossLock(input.bossLock),
    missionSwapDayKey: isDayKeyString(input.missionSwapDayKey) ? input.missionSwapDayKey : null,
    missionSwapTemplateId: parseOptionalString(input.missionSwapTemplateId),
    remindersEnabled: input.remindersEnabled === true,
    reminderTimeLocal: parseReminderTime(input.reminderTimeLocal),
    reminderPauseUntilMs: parseOptionalMs(input.reminderPauseUntilMs),
    startedAtMs: parseOptionalMs(input.startedAtMs),
  };
}

// ---------------------------------------------------------------------------
// Derived state
// ---------------------------------------------------------------------------

export type SessionStatus = "none" | "floor" | "standard";
export type FlameTier = "ember" | "small" | "steady" | "strong" | "blazing";

export interface WindowDay {
  dayKey: string;
  trained: boolean;
  /** Covered by the shield (counts in X/7, but is not a trained day). */
  shieldCovered: boolean;
  countingRuns: number;
}

export interface TodayState {
  dayKey: string;
  trained: boolean;
  countingRuns: number;
  status: SessionStatus;
  /** True once the standard session (3 runs) is reached. */
  ready: boolean;
  /** True after 45 minutes of play today. */
  suggestStop: boolean;
  playMinutesToday: number;
}

export interface XpState {
  total: number;
  level: number;
  /** XP earned inside the current level. */
  xpIntoLevel: number;
  /** XP still needed for the next level. */
  xpToNextLevel: number;
}

export interface GameState {
  todayKey: string;
  /** 1-based week index since onboarding / first trained day. */
  weekIndex: number;
  /** Last 7 non-paused game days, ascending, today included when not paused. */
  window: WindowDay[];
  /** Trained + shield-covered days inside the window, 0..7. */
  xOf7: number;
  trainedInWindow: number;
  weeklyGoal: number;
  goalMet: boolean;
  shieldAvailable: boolean;
  /** Trained days banked toward recharging a spent shield (0..2). */
  shieldRechargeTrainedDays: number;
  flameTier: FlameTier;
  today: TodayState;
  /** True when today is the first trained day after >= 2 uncovered misses. */
  comebackToday: boolean;
  /** Consecutive uncovered missed days immediately before today. */
  missedStreakBeforeToday: number;
  xp: XpState;
  mission: MissionState;
  boss: BossState;
  /** Resolved boss lock for this week; persist `bossLock` from settings. */
  bossLock: BossLock;
  coach: CoachAdvice;
  insights: Insights | null;
  nextReminder: Reminder | null;
}

/** Post-run celebration diff between two states around one new run. */
export interface RunDiff {
  bossDamageDealt: number;
  /** New run's component rate minus its previous-7-day median, or null. */
  deltaVsMedian: number | null;
  xpGained: number;
  levelUp: boolean;
  missionDoneNow: boolean;
  /** Today became a trained day with this run. */
  dayDoneNow: boolean;
  bossDefeatedNow: boolean;
}
