// First-shot focus: the one skill the Today screen trains, and the scene that
// trains it most per minute. Pure; rounds come in, a small summary comes out.
import { pairedFirstShots } from "./stats.ts";
import type { LoopRound } from "./types.ts";

/** Below this many comparable first shots today, say nothing about better or worse. */
export const FOCUS_MIN_SHOTS = 30;
/** A scene needs this much history before it is compared or suggested. */
export const FOCUS_SCENE_MIN_SHOTS = 30;
/** Active time in a row on one scene before suggesting another. */
export const FOCUS_ROTATE_MS = 90_000;
/** Scenes within this share of the richest one count as equally good practice. */
const RICH_SHARE = 0.7;
const Z95 = 1.959963984540054;

export interface FocusScene {
  trainer: string;
  scenarioKey: string;
  scenarioName: string;
  /** First shots per active minute. */
  perMinute: number;
}

export interface FirstShotFocus {
  /** First shots today on scenes that have history. */
  shots: number;
  /** Hit rate on those scenes; on every scene today when the verdict is "new". */
  rate: number | null;
  /** Hit rate on those same scenes before today, weighted by today's mix. */
  usual: number | null;
  /** "new": enough shots today, but on scenes with no history to compare with. */
  verdict: "collecting" | "new" | "same" | "up" | "down";
  /** True after 90 s in a row on one scene, when there is another to go to. */
  rotate: boolean;
  next: FocusScene | null;
}

interface SceneTotals extends FocusScene {
  shots: number;
  hits: number;
  ms: number;
  lastAt: number;
}

const keyOf = (r: { trainer: string; scenarioKey: string }) => `${r.trainer}\n${r.scenarioKey}`;

function totals(rounds: readonly LoopRound[]): Map<string, SceneTotals> {
  const out = new Map<string, SceneTotals>();
  for (const r of rounds) {
    const p = pairedFirstShots(r);
    if (!p) continue;
    let s = out.get(keyOf(r));
    if (!s) {
      s = { trainer: r.trainer, scenarioKey: r.scenarioKey, scenarioName: r.scenarioName, perMinute: 0, shots: 0, hits: 0, ms: 0, lastAt: 0 };
      out.set(keyOf(r), s);
    }
    s.shots += p.shots;
    s.hits += p.hits;
    s.ms += Math.max(0, r.durationMs);
    if (r.endedAt >= s.lastAt) {
      s.lastAt = r.endedAt;
      s.scenarioName = r.scenarioName;
    }
  }
  for (const s of out.values()) s.perMinute = s.ms > 0 ? s.shots / (s.ms / 60_000) : 0;
  return out;
}

export function computeFirstShotFocus(
  rounds: readonly LoopRound[],
  todayRounds: readonly LoopRound[],
): FirstShotFocus {
  const todayIds = new Set(todayRounds.map((r) => r.id));
  const before = totals(rounds.filter((r) => !todayIds.has(r.id)));
  const today = totals(todayRounds);

  let shots = 0;
  let hits = 0;
  let expected = 0;
  let variance = 0;
  let allShots = 0;
  let allHits = 0;
  for (const [key, t] of today) {
    allShots += t.shots;
    allHits += t.hits;
    const b = before.get(key);
    if (!b || b.shots < FOCUS_SCENE_MIN_SHOTS || t.shots === 0) continue;
    const p = b.hits / b.shots;
    // Smoothed, so a scene with 0% or 100% history does not claim certainty.
    const q = (b.hits + 1) / (b.shots + 2);
    shots += t.shots;
    hits += t.hits;
    expected += t.shots * p;
    variance += t.shots * q * (1 - q) * (1 + t.shots / b.shots);
  }
  let rate = shots > 0 ? hits / shots : null;
  let usual = shots > 0 ? expected / shots : null;
  let verdict: FirstShotFocus["verdict"] = "collecting";
  if (shots >= FOCUS_MIN_SHOTS) {
    const z = (hits - expected) / Math.sqrt(variance);
    verdict = z > Z95 ? "up" : z < -Z95 ? "down" : "same";
  } else if (allShots >= FOCUS_MIN_SHOTS) {
    verdict = "new";
    rate = allHits / allShots;
    usual = null;
  }

  const ordered = [...todayRounds].sort((a, b) => a.startedAt - b.startedAt);
  const current = ordered.length > 0 ? keyOf(ordered[ordered.length - 1]!) : null;
  let streakMs = 0;
  for (let i = ordered.length - 1; i >= 0 && keyOf(ordered[i]!) === current; i--) {
    streakMs += Math.max(0, ordered[i]!.durationMs);
  }

  const candidates = [...totals(rounds)].filter(([key, s]) => key !== current && s.shots >= FOCUS_SCENE_MIN_SHOTS && s.ms > 0);
  const richest = Math.max(0, ...candidates.map(([, s]) => s.perMinute));
  const pick = candidates
    .map(([, s]) => s)
    .filter((s) => s.perMinute >= richest * RICH_SHARE)
    .sort((a, b) => a.lastAt - b.lastAt || (a.scenarioKey < b.scenarioKey ? -1 : 1))[0];
  const next = pick
    ? { trainer: pick.trainer, scenarioKey: pick.scenarioKey, scenarioName: pick.scenarioName, perMinute: pick.perMinute }
    : null;

  return { shots, rate, usual, verdict, rotate: next !== null && streakMs >= FOCUS_ROTATE_MS, next };
}
