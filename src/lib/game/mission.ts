// Daily mission: one per game day, picked by a date seed from templates
// made feasible by the user's *prior* history (stable within the day, so
// progress never rewrites itself mid-session) and fittable in a 3-run
// session. Only stored run fields are used. Text stays in i18n: templates
// expose a key plus numeric params, never prose.

import { compareDayKeys } from "./day.ts";
import type { CountingRun, GameSettings } from "./types.ts";

export interface MissionProgress {
  current: number;
  target: number;
  /** 0..1, clamped. */
  ratio: number;
  done: boolean;
}

export interface MissionTemplate {
  id: string;
  i18nKey: string;
  /** Numeric i18n params (target thresholds). */
  params: Record<string, number>;
  /** Feasibility from runs strictly before the mission day. */
  isFeasible: (priorRuns: readonly CountingRun[]) => boolean;
  /** Progress from the mission day's own counting runs. */
  progress: (dayRuns: readonly CountingRun[]) => MissionProgress;
}

export interface MissionState {
  dayKey: string;
  templateId: string;
  i18nKey: string;
  params: Record<string, number>;
  progress: MissionProgress;
  done: boolean;
  swapped: boolean;
}

type Metrics = NonNullable<CountingRun["run"]["metrics"]>;

function num(v: number | null | undefined): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

function hasField(runs: readonly CountingRun[], pick: (m: Metrics) => number | null | undefined): boolean {
  return runs.some((cr) => cr.run.metrics != null && (pick(cr.run.metrics) ?? 0) > 0);
}

function bestRate(
  runs: readonly CountingRun[],
  rate: (m: Metrics) => number | null,
): number {
  let best = 0;
  for (const cr of runs) {
    if (cr.run.metrics == null) continue;
    const r = rate(cr.run.metrics);
    if (r !== null && r > best) best = r;
  }
  return best;
}

/** Safe ratio in 0..1; null denominator yields null (no division by zero). */
export function safeRate(numerator: number, denominator: number): number | null {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator <= 0) return null;
  const r = numerator / denominator;
  return Number.isFinite(r) ? Math.min(1, Math.max(0, r)) : null;
}

function rateMission(
  target: number,
  rate: (m: Metrics) => number | null,
): (dayRuns: readonly CountingRun[]) => MissionProgress {
  return (dayRuns) => {
    const current = bestRate(dayRuns, rate);
    return { current, target, ratio: Math.min(1, current / target), done: current >= target };
  };
}

function countMission(
  runsPerDay: number,
): (dayRuns: readonly CountingRun[]) => MissionProgress {
  return (dayRuns) => ({
    current: dayRuns.length,
    target: runsPerDay,
    ratio: Math.min(1, dayRuns.length / runsPerDay),
    done: dayRuns.length >= runsPerDay,
  });
}

export const MISSION_TEMPLATES: readonly MissionTemplate[] = [
  {
    id: "complete-one",
    i18nKey: "game.mission.completeOne",
    params: { count: 1 },
    isFeasible: () => true,
    progress: countMission(1),
  },
  {
    id: "complete-two",
    i18nKey: "game.mission.completeTwo",
    params: { count: 2 },
    isFeasible: () => true,
    progress: countMission(2),
  },
  {
    id: "complete-three",
    i18nKey: "game.mission.completeThree",
    params: { count: 3 },
    isFeasible: () => true,
    progress: countMission(3),
  },
  {
    id: "score-500",
    i18nKey: "game.mission.scoreAtLeast",
    params: { score: 500 },
    isFeasible: (prior) => prior.some((cr) => Number.isFinite(cr.run.score)),
    progress: (dayRuns) => {
      const current = dayRuns.reduce((b, cr) => (Number.isFinite(cr.run.score) ? Math.max(b, cr.run.score) : b), 0);
      return { current, target: 500, ratio: Math.min(1, current / 500), done: current >= 500 };
    },
  },
  {
    id: "aim-rate",
    i18nKey: "game.mission.aimRate",
    params: { rate: 0.6 },
    isFeasible: (prior) =>
      hasField(prior, (m) => num(m.cleanHits) + num(m.aimMisses)),
    progress: rateMission(0.6, (m) => safeRate(num(m.cleanHits), num(m.cleanHits) + num(m.aimMisses))),
  },
  {
    id: "ad-rate",
    i18nKey: "game.mission.adRate",
    params: { rate: 0.5 },
    isFeasible: (prior) => hasField(prior, (m) => m.adPresented),
    progress: rateMission(0.5, (m) => safeRate(num(m.adCleanHits), num(m.adPresented))),
  },
  {
    id: "da-rate",
    i18nKey: "game.mission.daRate",
    params: { rate: 0.5 },
    isFeasible: (prior) => hasField(prior, (m) => m.daPresented),
    progress: rateMission(0.5, (m) => safeRate(num(m.daCleanHits), num(m.daPresented))),
  },
  {
    id: "clean-rate",
    i18nKey: "game.mission.cleanRate",
    params: { rate: 0.7 },
    isFeasible: (prior) => hasField(prior, (m) => m.presented),
    progress: rateMission(0.7, (m) => safeRate(num(m.cleanHits), num(m.presented))),
  },
  {
    id: "shot-accuracy",
    i18nKey: "game.mission.shotAccuracy",
    params: { rate: 0.65 },
    isFeasible: (prior) => hasField(prior, (m) => m.shots),
    progress: rateMission(0.65, (m) => safeRate(num(m.hits), num(m.shots))),
  },
  {
    id: "play-two-minutes",
    i18nKey: "game.mission.playMinutes",
    params: { minutes: 2 },
    isFeasible: (prior) => prior.some((cr) => cr.run.durationMs !== null),
    progress: (dayRuns) => {
      const currentMs = dayRuns.reduce(
        (s, cr) => s + (cr.run.durationMs !== null && Number.isFinite(cr.run.durationMs) ? cr.run.durationMs : 0),
        0,
      );
      const current = currentMs / 60_000;
      return { current, target: 2, ratio: Math.min(1, current / 2), done: current >= 2 };
    },
  },
  {
    id: "no-timeout",
    i18nKey: "game.mission.noTimeout",
    params: { count: 1 },
    isFeasible: (prior) => hasField(prior, (m) => m.presented),
    progress: (dayRuns) => {
      const done = dayRuns.some(
        (cr) => cr.run.metrics != null && num(cr.run.metrics.presented) > 0 && num(cr.run.metrics.timeouts) === 0,
      );
      const current = done ? 1 : 0;
      return { current, target: 1, ratio: current, done };
    },
  },
];

export function missionTemplateById(id: string): MissionTemplate | null {
  return MISSION_TEMPLATES.find((t) => t.id === id) ?? null;
}

/** FNV-1a hash of the day key: deterministic date seed. */
export function seedForDay(dayKey: string): number {
  let h = 2166136261;
  for (let i = 0; i < dayKey.length; i++) {
    h ^= dayKey.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export interface MissionSelectionInput {
  dayKey: string;
  /** All counting runs up to and including the day (sorted). */
  runsUpToDay: readonly CountingRun[];
  swapTemplateId?: string | null;
}

/**
 * Pick the mission for `dayKey`. Feasibility uses runs *before* the day;
 * progress uses the day's runs. A swap override is honored only when the
 * swapped template exists and is feasible for that day.
 */
export function selectMissionForDay(input: MissionSelectionInput): {
  template: MissionTemplate;
  progress: MissionProgress;
  swapped: boolean;
} {
  const { dayKey, runsUpToDay } = input;
  const prior = runsUpToDay.filter((cr) => compareDayKeys(cr.dayKey, dayKey) < 0);
  const dayRuns = runsUpToDay.filter((cr) => cr.dayKey === dayKey);
  const feasible = MISSION_TEMPLATES.filter((t) => t.isFeasible(prior));
  const pool = feasible.length > 0 ? feasible : MISSION_TEMPLATES.filter((t) => t.id === "complete-one");

  let template = pool[seedForDay(dayKey) % pool.length] ?? pool[0]!;
  let swapped = false;
  if (input.swapTemplateId) {
    const chosen = pool.find((t) => t.id === input.swapTemplateId);
    if (chosen) {
      template = chosen;
      swapped = true;
    }
  }
  return { template, progress: template.progress(dayRuns), swapped };
}

export function missionStateForDay(input: MissionSelectionInput): MissionState {
  const { template, progress, swapped } = selectMissionForDay(input);
  return {
    dayKey: input.dayKey,
    templateId: template.id,
    i18nKey: template.i18nKey,
    params: { ...template.params },
    progress,
    done: progress.done,
    swapped,
  };
}

/**
 * Number of days (among days with counting runs, plus today) whose mission
 * is complete. Past days use the seeded pick; today's swap applies once.
 */
export function countMissionDoneDays(
  countingRuns: readonly CountingRun[],
  todayKey: string,
  settings: Pick<GameSettings, "missionSwapDayKey" | "missionSwapTemplateId">,
): number {
  const days = new Set<string>();
  for (const cr of countingRuns) days.add(cr.dayKey);
  days.add(todayKey);
  let done = 0;
  for (const dayKey of days) {
    const runsUpToDay = countingRuns.filter((cr) => compareDayKeys(cr.dayKey, dayKey) <= 0);
    const swapTemplateId =
      dayKey === settings.missionSwapDayKey ? settings.missionSwapTemplateId : null;
    const { progress } = selectMissionForDay({ dayKey, runsUpToDay, swapTemplateId });
    if (progress.done) done += 1;
  }
  return done;
}

/**
 * Pure swap helper: returns updated settings when the day's free swap is
 * still unused and the template is feasible, otherwise null.
 */
export function applyMissionSwap(
  settings: GameSettings,
  dayKey: string,
  templateId: string,
  priorRuns: readonly CountingRun[],
): GameSettings | null {
  if (settings.missionSwapDayKey === dayKey) return null;
  const template = missionTemplateById(templateId);
  if (!template || !template.isFeasible(priorRuns)) return null;
  return { ...settings, missionSwapDayKey: dayKey, missionSwapTemplateId: templateId };
}
