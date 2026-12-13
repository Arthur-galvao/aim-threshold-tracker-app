// Coach: biggest cause of lost targets on the latest counting run, plus a
// suggested drill. Cause and wording are i18n keys; only the scenario key
// is data. No trend claims (the design forbids them with < 3 runs a side),
// so this module never compares across runs.

import { isStrafeRun } from "./boss.ts";
import { safeRate } from "./mission.ts";
import type { CountingRun } from "./types.ts";

export type CoachCause = "movement" | "aim" | "timeout" | "clean" | "insufficient-data";

export interface CoachAdvice {
  cause: CoachCause;
  causeKey: string;
  params: Record<string, number>;
  /** Scenario key present in the user's history, or null. */
  suggestedScenarioKey: string | null;
  /** (cleanHits + aimMisses) / presented, or null when not computable. */
  timingRate: number | null;
  /** cleanHits / (cleanHits + aimMisses), or null when not computable. */
  aimRate: number | null;
  cleanRate: number | null;
}

function num(v: number | null | undefined): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

const CAUSE_KEY: Record<CoachCause, string> = {
  movement: "game.coach.cause.movement",
  aim: "game.coach.cause.aim",
  timeout: "game.coach.cause.timeout",
  clean: "game.coach.cause.clean",
  "insufficient-data": "game.coach.cause.insufficientData",
};

export function computeCoach(countingRuns: readonly CountingRun[]): CoachAdvice {
  const last = countingRuns[countingRuns.length - 1];
  const latestScenario = last?.run.scenarioKey ?? null;
  const insufficient = (timingRate: number | null, aimRate: number | null, cleanRate: number | null): CoachAdvice => ({
    cause: "insufficient-data",
    causeKey: CAUSE_KEY["insufficient-data"],
    params: {},
    suggestedScenarioKey: latestScenario,
    timingRate,
    aimRate,
    cleanRate,
  });

  if (!last || last.run.metrics == null) return insufficient(null, null, null);
  const m = last.run.metrics;
  const presented = num(m.presented);
  if (presented <= 0) return insufficient(null, null, null);

  const cleanHits = num(m.cleanHits);
  const aimMisses = num(m.aimMisses);
  const movementMisses = num(m.movementMisses);
  const timeouts = num(m.timeouts);

  const timingRate = safeRate(cleanHits + aimMisses, presented);
  const aimRate = safeRate(cleanHits, cleanHits + aimMisses);
  const cleanRate = safeRate(cleanHits, presented);
  if (timingRate === null || aimRate === null || cleanRate === null) {
    return insufficient(timingRate, aimRate, cleanRate);
  }

  const params = {
    movementShare: movementMisses / presented,
    aimShare: aimMisses / presented,
    timeoutShare: timeouts / presented,
  };

  let cause: CoachCause;
  if (cleanRate >= 0.8) {
    cause = "clean";
  } else if (movementMisses >= aimMisses && movementMisses >= timeouts) {
    cause = "movement";
  } else if (timeouts >= aimMisses) {
    cause = "timeout";
  } else {
    cause = "aim";
  }

  // Suggestion: no drill catalogue is injected, so only reuse a scenario
  // from the user's own history (movement causes prefer a strafe run).
  let suggestedScenarioKey = latestScenario;
  if (cause === "movement") {
    for (let i = countingRuns.length - 1; i >= 0; i--) {
      const cr = countingRuns[i]!;
      if (isStrafeRun(cr.run)) {
        suggestedScenarioKey = cr.run.scenarioKey;
        break;
      }
    }
  }

  return {
    cause,
    causeKey: CAUSE_KEY[cause],
    params,
    suggestedScenarioKey,
    timingRate,
    aimRate,
    cleanRate,
  };
}
