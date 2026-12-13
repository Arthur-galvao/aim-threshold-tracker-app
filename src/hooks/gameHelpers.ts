import type { Session, Task } from "../lib/types.ts";
import {
  addDays,
  compareDayKeys,
  gameDayStartMs,
  isValidDayKey,
} from "../lib/game/day.ts";
import {
  diffAfterRun,
  isCountingRun,
  MISSION_TEMPLATES,
  type BossComponent,
  type BossLock,
  type CountingRun,
  type GameRun,
  type GameSettings,
  type GameState,
  type MissionTemplate,
  type RunDiff,
  type StrafeMetrics,
} from "../lib/game/index.ts";
import { dayKeyOf } from "../lib/game/day.ts";

export interface GameUiPrefs {
  routineCue: string;
  onboardingCompleted: boolean;
  soundEnabled: boolean;
  motionEnabled: boolean;
}

export const DEFAULT_GAME_UI_PREFS: GameUiPrefs = {
  routineCue: "",
  onboardingCompleted: false,
  soundEnabled: true,
  motionEnabled: true,
};

export interface PersistedGamePayload extends GameSettings {
  ui: GameUiPrefs;
}

export interface RunCelebration {
  id: string;
  diff: RunDiff;
  newRunsCount: number;
  comebackNow: boolean;
  newLevel: number;
  bossComponent: BossComponent;
  bossHpBefore: number;
  bossHpAfter: number;
  bossMaxHp: number;
  isMajor: boolean;
  createdAtMs: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseGameUiPrefs(input: unknown): GameUiPrefs {
  if (!isRecord(input)) return { ...DEFAULT_GAME_UI_PREFS };
  const rawUi = isRecord(input.ui) ? input.ui : input;
  const routineCue =
    typeof rawUi.routineCue === "string" ? rawUi.routineCue.trim().slice(0, 80) : "";
  const onboardingCompleted =
    typeof rawUi.onboardingCompleted === "boolean"
      ? rawUi.onboardingCompleted
      : typeof input.startedAtMs === "number" && Number.isFinite(input.startedAtMs);
  const soundEnabled = rawUi.soundEnabled !== false;
  const motionEnabled = rawUi.motionEnabled !== false;
  return {
    routineCue,
    onboardingCompleted,
    soundEnabled,
    motionEnabled,
  };
}

export function buildPersistedGamePayload(
  settings: GameSettings,
  ui: GameUiPrefs,
): PersistedGamePayload {
  return {
    ...settings,
    ui: {
      routineCue: ui.routineCue.trim().slice(0, 80),
      onboardingCompleted: ui.onboardingCompleted,
      soundEnabled: ui.soundEnabled,
      motionEnabled: ui.motionEnabled,
    },
  };
}

/**
 * Parse a session timestamp into ms since epoch.
 * - Local ISO (`YYYY-MM-DDTHH:MM:SS` without offset) is parsed in local time.
 * - Explicit ISO strings with Z or offset use `Date.parse`.
 * - Date-only (`YYYY-MM-DD`) maps to local 12:00:00 (or `nowMs` when logging
 *   on today's calendar date before noon so it is never treated as future-dated).
 */
export function parseSessionEndedAt(
  session: Pick<Session, "datetime" | "date">,
  nowMs: number = Date.now(),
): number {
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
      const y = Number(ymd[1]);
      const mo = Number(ymd[2]);
      const d = Number(ymd[3]);
      const noon = new Date(y, mo - 1, d, 12, 0, 0, 0).getTime();
      if (Number.isFinite(noon) && noon > 0) {
        const nowDate = new Date(nowMs);
        const isSameCalendarDay =
          nowDate.getFullYear() === y &&
          nowDate.getMonth() === mo - 1 &&
          nowDate.getDate() === d;
        if (isSameCalendarDay && noon > nowMs) return nowMs;
        return noon;
      }
    }
    const parsed = Date.parse(date);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }

  return Number.NaN;
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function extractMetrics(session: Session): StrafeMetrics | null {
  const candidates: StrafeMetrics = {
    presented: finiteOrNull(session.presented),
    cleanHits: finiteOrNull(session.cleanHits),
    aimMisses: finiteOrNull(session.aimMisses),
    movementMisses: finiteOrNull(session.movementMisses),
    timeouts: finiteOrNull(session.timeouts),
    adPresented: finiteOrNull(session.adPresented),
    adCleanHits: finiteOrNull(session.adCleanHits),
    daPresented: finiteOrNull(session.daPresented),
    daCleanHits: finiteOrNull(session.daCleanHits),
    medianReversalToShotMs: finiteOrNull(session.medianReversalToShotMs),
    shots: finiteOrNull(session.shots),
    hits: finiteOrNull(session.hits),
    overlaps: finiteOrNull(session.overlaps),
  };

  const hasAny = Object.values(candidates).some((v) => v !== null);
  return hasAny ? candidates : null;
}

/**
 * Map every stored session across all tasks/trainers into pure `GameRun` entries.
 */
export function mapTasksToGameRuns(
  tasks: readonly Task[],
  nowMs: number = Date.now(),
): GameRun[] {
  const out: GameRun[] = [];
  for (let tIdx = 0; tIdx < tasks.length; tIdx++) {
    const task = tasks[tIdx];
    if (!task || !Array.isArray(task.sessions)) continue;
    const taskKey = task.id?.trim() || `task-${tIdx}`;
    const taskScenario = task.scenarioKey?.trim() || task.name?.trim() || taskKey;

    for (let sIdx = 0; sIdx < task.sessions.length; sIdx++) {
      const session = task.sessions[sIdx];
      if (!session) continue;

      const endedAt = parseSessionEndedAt(session, nowMs);
      if (!Number.isFinite(endedAt) || endedAt <= 0) continue;

      const rawId = session.id?.trim();
      const sourcePart = session.sourceFile?.trim();
      const runId = rawId
        ? `${taskKey}::${rawId}`
        : sourcePart
          ? `${taskKey}::${sourcePart}`
          : `${taskKey}::${endedAt}::${session.pb ?? 0}::${sIdx}`;

      const trainer =
        session.game?.trim() ||
        task.source?.trim() ||
        (sourcePart ? "kovaak" : "manual");

      const scenarioKey = session.scenarioKey?.trim() || taskScenario;

      const durationMs =
        typeof session.fightTime === "number" &&
        Number.isFinite(session.fightTime) &&
        session.fightTime > 0
          ? Math.round(session.fightTime * 1000)
          : null;

      const completed = session.runCompleted !== false;
      const mode: "train" | "test" = session.runMode === "test" ? "test" : "train";
      const score = typeof session.pb === "number" && Number.isFinite(session.pb) ? session.pb : 0;
      const metrics = extractMetrics(session);
      const isStrafe =
        metrics !== null &&
        ((metrics.presented ?? 0) > 0 ||
          (metrics.adPresented ?? 0) > 0 ||
          (metrics.daPresented ?? 0) > 0);

      out.push({
        runId,
        trainer,
        scenarioKey,
        endedAt,
        durationMs,
        completed,
        mode,
        score,
        kind: isStrafe ? "strafe" : "generic",
        metrics,
      });
    }
  }
  return out;
}

export function bossLocksEqual(a: BossLock | null, b: BossLock | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.weekKey === b.weekKey && a.component === b.component && a.targetRate === b.targetRate;
}

/**
 * Compute milliseconds until the next local 04:00 game-day rollover (+250ms buffer).
 */
export function msUntilNextRollover(nowMs: number, timeZone: string): number {
  const todayKey = dayKeyOf(nowMs, timeZone);
  const nextStart = gameDayStartMs(addDays(todayKey, 1), timeZone);
  const delta = nextStart - nowMs + 250;
  return Math.max(1000, Math.min(delta, 24 * 3_600_000 + 60_000));
}

/**
 * Build updated `GameSettings` pausing the game and reminders for `days` (1, 7 or 30).
 * If today already has a counting run, the pause starts tomorrow so today's credit stays.
 */
export function applyPauseDays(
  settings: GameSettings,
  days: number,
  todayKey: string,
  trainedToday: boolean,
  timeZone: string,
): GameSettings {
  const count = Math.max(1, Math.min(30, Math.round(days)));
  const startKey = trainedToday ? addDays(todayKey, 1) : todayKey;
  const set = new Set<string>(settings.pausedDays);
  for (let i = 0; i < count; i++) {
    set.add(addDays(startKey, i));
  }
  const resumeDayKey = addDays(startKey, count);
  const reminderPauseUntilMs = gameDayStartMs(resumeDayKey, timeZone);
  return {
    ...settings,
    pausedDays: [...set].sort(),
    reminderPauseUntilMs,
  };
}

/**
 * Clear today and any future paused days and lift the reminder pause immediately.
 */
export function clearActivePause(settings: GameSettings, todayKey: string): GameSettings {
  return {
    ...settings,
    pausedDays: settings.pausedDays.filter((k) => isValidDayKey(k) && compareDayKeys(k, todayKey) < 0),
    reminderPauseUntilMs: null,
  };
}

/**
 * Return the last active paused day key (today or future) when a pause is active, else null.
 */
export function getActivePauseUntilDayKey(
  settings: GameSettings,
  todayKey: string,
): string | null {
  const active = settings.pausedDays.filter(
    (k) => isValidDayKey(k) && compareDayKeys(k, todayKey) >= 0,
  );
  if (active.length === 0) return null;
  return active[active.length - 1] ?? null;
}

/**
 * Pick the next feasible mission template for today's free swap.
 */
export function pickNextMissionSwapTemplate(
  runs: readonly GameRun[],
  todayKey: string,
  currentTemplateId: string,
  nowMs: number,
  timeZone: string,
): { template: MissionTemplate; priorRuns: CountingRun[] } | null {
  const priorRuns: CountingRun[] = [];
  const seen = new Set<string>();
  const sorted = [...runs]
    .filter((r) => r && typeof r.runId === "string" && r.runId.length > 0 && Number.isFinite(r.endedAt) && r.endedAt > 0 && r.endedAt <= nowMs)
    .sort((a, b) => a.endedAt - b.endedAt || (a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0));

  for (const run of sorted) {
    if (seen.has(run.runId)) continue;
    seen.add(run.runId);
    if (!isCountingRun(run)) continue;
    const dayKey = dayKeyOf(run.endedAt, timeZone);
    if (compareDayKeys(dayKey, todayKey) < 0) {
      priorRuns.push({ run, dayKey });
    }
  }

  const feasible = MISSION_TEMPLATES.filter((tpl) => tpl.isFeasible(priorRuns));
  if (feasible.length <= 1) return null;
  const idx = feasible.findIndex((tpl) => tpl.id === currentTemplateId);
  const next = feasible[(idx + 1 + feasible.length) % feasible.length];
  if (!next || next.id === currentTemplateId) return null;
  return { template: next, priorRuns };
}

/**
 * Build a post-run celebration payload from a `before` and `after` game state.
 * Works cleanly both for single runs and multi-run batches arriving at once or
 * while the window was hidden.
 */
export function buildCelebration(
  before: GameState,
  after: GameState,
  newRunsCount: number,
  nowMs: number,
): RunCelebration | null {
  if (newRunsCount <= 0) return null;
  const diff = diffAfterRun(before, after);
  const comebackNow = after.comebackToday && !before.comebackToday;
  const isMajor = diff.bossDefeatedNow || diff.levelUp || comebackNow;
  const sameWeek = before.boss.weekKey === after.boss.weekKey;

  return {
    id: `cel-${nowMs}-${newRunsCount}-${after.xp.total}`,
    diff,
    newRunsCount,
    comebackNow,
    newLevel: after.xp.level,
    bossComponent: after.boss.component,
    bossHpBefore: sameWeek ? before.boss.hpRemaining : after.boss.maxHp,
    bossHpAfter: after.boss.hpRemaining,
    bossMaxHp: after.boss.maxHp,
    isMajor,
    createdAtMs: nowMs,
  };
}

/** Drills the openVaim fork can open directly (mirror of its `drill-launch.js`). */
export const TRAINER_DRILLS = [
  "strafe-ad-reversal",
  "strafe-ad-reversal-burst",
  "strafe-wide-swing",
] as const;
export type TrainerDrill = (typeof TRAINER_DRILLS)[number];

export function isTrainerDrill(key: string | null | undefined): key is TrainerDrill {
  return (TRAINER_DRILLS as readonly string[]).includes(key ?? "");
}

/** The second reminder of a day only exists once the first has passed, so re-evaluate shortly after it. */
const REMINDER_RECHECK_MARGIN_MS = 90_000;
const MAX_TIMEOUT_MS = 2_147_483_647;

export function msUntilReminderRecheck(reminderAtMs: number, nowMs: number): number {
  return Math.min(MAX_TIMEOUT_MS, Math.max(0, reminderAtMs - nowMs) + REMINDER_RECHECK_MARGIN_MS);
}

/**
 * Pick the best drill scenarioKey for the one-button "Treinar" action.
 * Only drills the trainer can open are returned.
 */
export function resolveNextScenarioKey(input: {
  state: GameState;
  tasks: readonly Task[];
  activeTaskId: string | null;
  playlistScenarioName?: string | null;
}): TrainerDrill {
  const { state, tasks, activeTaskId, playlistScenarioName } = input;
  const candidates: Array<string | null | undefined> = [
    state.coach.suggestedScenarioKey,
    ...tasks
      .filter(
        (t) =>
          t.source === "openvaim" ||
          t.sessions.some((s) => (s.presented ?? 0) > 0 || (s.adPresented ?? 0) > 0),
      )
      .map((t) => t.scenarioKey ?? t.name),
    playlistScenarioName,
    tasks.find((t) => t.id === activeTaskId)?.scenarioKey,
    tasks[0]?.scenarioKey,
  ];
  for (const raw of candidates) {
    const trimmed = raw?.trim();
    if (isTrainerDrill(trimmed)) return trimmed;
  }
  return "strafe-ad-reversal";
}

export function getCountingRunIds(runs: readonly GameRun[], nowMs: number): Set<string> {
  const ids = new Set<string>();
  for (const run of runs) {
    if (!run || !run.runId) continue;
    if (!Number.isFinite(run.endedAt) || run.endedAt <= 0 || run.endedAt > nowMs) continue;
    if (!isCountingRun(run)) continue;
    ids.add(run.runId);
  }
  return ids;
}
