// Contract of the v2 loop (see ../../../../design-v2.md). Pure data, no I/O, no UI text.

/** One finished round from any trainer, normalized. */
export interface LoopRound {
  id: string;
  trainer: string;
  scenarioKey: string;
  scenarioName: string;
  startedAt: number;
  endedAt: number;
  /** Active play time. Unknown durations are normalized to 60 000. */
  durationMs: number;
  score: number;
  kills: number | null;
  firstShots: number | null;
  firstShotHits: number | null;
  /** First shots with a weapon whose steady spread is known. */
  firstShotsKnown: number | null;
  firstShotHitsKnown: number | null;
  steadyFirstShots: number | null;
  steadyFirstShotHits: number | null;
}

export interface LoopSettings {
  /** Daily target in minutes, 1..15. */
  targetMinutes: number;
  /** Trained days wanted in the last 7, 2..6. */
  weeklyGoal: number;
}

export interface LoopRecord {
  roundId: string;
  scenarioKey: string;
  scenarioName: string;
  score: number;
  previousBest: number;
  attempt: number;
  endedAt: number;
}

export interface LoopToday {
  dayKey: string;
  activeMs: number;
  targetMs: number;
  /** 0..1 of the daily target. */
  progress: number;
  /** At least 60 s: the day counts. */
  counted: boolean;
  targetReached: boolean;
  rounds: LoopRound[];
  records: LoopRecord[];
  /** Boss damage today, and whether nothing more can be earned (target met). */
  damage: number;
  damageMaxed: boolean;
}

export interface LoopDay {
  dayKey: string;
  activeMs: number;
  rounds: number;
  counted: boolean;
  damage: number;
}

export interface LoopBoss {
  weekKey: string;
  variant: number;
  maxHp: 100;
  hp: number;
  defeated: boolean;
  /** Monday first, 7 entries, future days with zeros. */
  days: LoopDay[];
}

export interface LoopTrophy {
  weekKey: string;
  variant: number;
}

export interface Estimate {
  value: number;
  low: number;
  high: number;
}

/** Where first shots are lost. `needed` = first shots still missing for a verdict. */
export type ShotVerdict =
  | { kind: "insufficient"; firstShots: number; needed: number }
  | {
      kind: "aim" | "movement" | "unclear";
      firstShots: number;
      hitRate: Estimate;
      steadyShare: Estimate;
      /** Hit-rate points gained if every first shot were steady (0..1 scale). */
      movementCeiling: Estimate;
    };

export interface ScenarioStat {
  trainer: string;
  scenarioKey: string;
  scenarioName: string;
  rounds: number;
  activeMs: number;
  /** Kills per active minute; null when kills are unknown. */
  targetsPerMinute: number | null;
  bestScore: number;
  firstShotHitRate: Estimate | null;
  /** Change of first-shot hits between the older and newer half; null = not enough data. */
  trend: { kind: "up" | "down" | "flat"; delta: Estimate } | null;
  lastPlayedAt: number;
}

export interface LoopState {
  today: LoopToday;
  /** Last 7 game days, oldest first, today last. */
  last7: LoopDay[];
  trainedIn7: number;
  weeklyGoal: number;
  boss: LoopBoss;
  trophies: LoopTrophy[];
  shots: ShotVerdict;
  /** Most recently played first. */
  scenarios: ScenarioStat[];
  /** Every day with play, oldest first. */
  history: LoopDay[];
}
