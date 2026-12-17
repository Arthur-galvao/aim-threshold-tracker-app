// v2 loop public API. Pure: no React, no I/O, no ambient clock/randomness.
// `toLoopRounds` normalizes stored tasks/sessions; `computeLoop` (engine.ts)
// derives the state; first-shot statistics live in stats.ts.
import type { Session, Task } from "../types.ts";
import type { LoopRound } from "./types.ts";

export {
  BOSS_DEFEAT_DAMAGE,
  BOSS_HP,
  DAY_COUNTS_MS,
  MAX_TARGET_MINUTES,
  MAX_WEEKLY_GOAL,
  MIN_TARGET_MINUTES,
  MIN_WEEKLY_GOAL,
  dayDamage,
  defaultLoopSettings,
  fullDayDamage,
  parseLoopSettings,
  weekVariant,
} from "./core.ts";
export { computeLoop } from "./engine.ts";
export { computeFirstShotFocus } from "./focus.ts";
export type { FirstShotFocus, FocusScene } from "./focus.ts";
export { computeMatchFocus } from "./match.ts";
export type { MatchFocus, MatchPlayerView, MatchSkill, MatchView } from "./match.ts";
export {
  BOOTSTRAP_RESAMPLES,
  BOOTSTRAP_SEED,
  MOVEMENT_THRESHOLD,
  SCENARIO_MIN_FIRST_SHOTS,
  TREND_MIN_FIRST_SHOTS_PER_HALF,
  VERDICT_MIN_FIRST_SHOTS,
  bootstrapShotEstimates,
  computeScenarioTrend,
  computeShotVerdict,
  firstShotHitRateEstimate,
  hitRate,
  movementCeiling,
  mulberry32,
  pairedFirstShots,
  scenarioFirstShotHitRate,
  scenarioTrend,
  shotVerdict,
  steadyShare,
  verdictForRounds,
  wilsonEstimate,
  wilsonInterval,
} from "./stats.ts";
export type {
  Estimate,
  LoopBoss,
  LoopDay,
  LoopRecord,
  LoopRound,
  LoopSettings,
  LoopState,
  LoopToday,
  ScenarioStat,
  ShotVerdict,
} from "./types.ts";

/** Optional v2 session fields read through a local intersection type. */
type LoopSessionExtra = Session & {
  kills?: unknown;
  firstShots?: unknown;
  firstShotHits?: unknown;
  firstShotsKnown?: unknown;
  firstShotHitsKnown?: unknown;
  steadyFirstShots?: unknown;
  steadyFirstShotHits?: unknown;
};

function nonNegFiniteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * Parse a session END into ms since epoch (the backend stores when the round
 * ended, see `session_wall_time` in data_store.rs), mirroring `parseSessionEndedAt`
 * in src/hooks/gameHelpers.ts (local ISO parsed in local time, explicit
 * offsets via Date.parse, date-only at local noon). No ambient clock: the
 * noon fallback is used as-is.
 */
export function parseSessionEndedAt(session: Pick<Session, "datetime" | "date">): number {
  const dt = session.datetime?.trim();
  if (dt) {
    const localIso = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?$/.exec(dt);
    if (localIso) {
      const y = Number(localIso[1]);
      const mo = Number(localIso[2]);
      const d = Number(localIso[3]);
      const h = Number(localIso[4]);
      const mi = Number(localIso[5]);
      const s = Number(localIso[6] ?? "0");
      const ms = Number((localIso[7] ?? "0").slice(0, 3).padEnd(3, "0"));
      const parsed = new Date(y, mo - 1, d, h, mi, s, ms).getTime();
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
    const parsed = Date.parse(dt);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  const date = session.date?.trim();
  if (date) {
    const ymd = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
    if (ymd) {
      const noon = new Date(Number(ymd[1]), Number(ymd[2]) - 1, Number(ymd[3]), 12, 0, 0, 0).getTime();
      if (Number.isFinite(noon) && noon > 0) return noon;
    }
    const parsed = Date.parse(date);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return Number.NaN;
}

/** Demo fingerprint (design-v2.md): these tasks, sessions lacking both fields. */
const DEMO_TASKS: ReadonlyArray<{ id: string; name: string }> = [
  { id: "task_1", name: "1w2ts Pasu Perfected" },
  { id: "task_2", name: "WALLHACK - VBRClick Easy" },
];

function isDemoSession(task: Task, session: Session): boolean {
  const taskId = task.id?.trim() ?? "";
  const taskName = task.name?.trim() ?? "";
  const isDemoTask = DEMO_TASKS.some((d) => d.id === taskId && d.name === taskName);
  if (!isDemoTask) return false;
  const hasSourceFile = typeof session.sourceFile === "string" && session.sourceFile.trim() !== "";
  const hasDatetime = typeof session.datetime === "string" && session.datetime.trim() !== "";
  return !hasSourceFile && !hasDatetime;
}

/**
 * Normalize stored tasks/sessions into loop rounds.
 * - `session.datetime` is the round END (local time); `fightTime` is its
 *   duration in seconds. Unknown duration counts as 60 000 ms.
 * - Sessions with `runCompleted === false` and demo-fingerprint sessions are
 *   skipped.
 * - trainer = session.game or "kovaaks";
 *   scenarioKey = session.scenarioKey, else task.scenarioKey, else task.name.
 */
export function toLoopRounds(tasks: readonly Task[]): LoopRound[] {
  const out: LoopRound[] = [];
  if (!Array.isArray(tasks)) return out;
  for (let tIdx = 0; tIdx < tasks.length; tIdx++) {
    const task = tasks[tIdx];
    if (!task || !Array.isArray(task.sessions)) continue;
    const taskKey = task.id?.trim() || `task-${tIdx}`;
    for (let sIdx = 0; sIdx < task.sessions.length; sIdx++) {
      const session = task.sessions[sIdx] as LoopSessionExtra | undefined;
      if (!session) continue;
      if (session.runCompleted === false) continue;
      if (isDemoSession(task, session)) continue;

      const endedAt = parseSessionEndedAt(session);
      if (!Number.isFinite(endedAt) || endedAt <= 0) continue;

      const durationMs =
        typeof session.fightTime === "number" && Number.isFinite(session.fightTime) && session.fightTime > 0
          ? Math.round(session.fightTime * 1000)
          : 60_000;

      const trainer = session.game?.trim() || "kovaaks";
      const scenarioKey =
        session.scenarioKey?.trim() || task.scenarioKey?.trim() || task.name?.trim() || taskKey;
      const scenarioName = task.name?.trim() || scenarioKey;

      const rawId = typeof session.id === "string" ? session.id.trim() : "";
      const sourcePart = typeof session.sourceFile === "string" ? session.sourceFile.trim() : "";
      const id = rawId
        ? `${taskKey}::${rawId}`
        : sourcePart
          ? `${taskKey}::${sourcePart}`
          : `${taskKey}::${endedAt}::${sIdx}`;

      out.push({
        id,
        trainer,
        scenarioKey,
        scenarioName,
        startedAt: endedAt - durationMs,
        endedAt,
        durationMs,
        score: typeof session.pb === "number" && Number.isFinite(session.pb) ? session.pb : 0,
        kills: nonNegFiniteOrNull(session.kills),
        firstShots: nonNegFiniteOrNull(session.firstShots),
        firstShotHits: nonNegFiniteOrNull(session.firstShotHits),
        firstShotsKnown: nonNegFiniteOrNull(session.firstShotsKnown),
        firstShotHitsKnown: nonNegFiniteOrNull(session.firstShotHitsKnown),
        steadyFirstShots: nonNegFiniteOrNull(session.steadyFirstShots),
        steadyFirstShotHits: nonNegFiniteOrNull(session.steadyFirstShotHits),
      });
    }
  }
  return out;
}
