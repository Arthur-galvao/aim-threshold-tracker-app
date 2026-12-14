// Pure v2 loop state: day bucketing (04:00 rollover), records, boss week,
// trophies, and per-scenario stats. Clock and time zone are injected.
import { addDays, dayKeyOf, gameDayStartMs, mondayOf } from "../game/day.ts";
import {
  BOSS_HP,
  BOSS_DEFEAT_DAMAGE,
  DAY_COUNTS_MS,
  dayDamage,
  defaultLoopSettings,
  parseLoopSettings,
  weekVariant,
} from "./core.ts";
import {
  computeShotVerdict,
  pairedFirstShots,
  scenarioFirstShotHitRate,
  scenarioTrend,
  wilsonEstimate,
} from "./stats.ts";
import type {
  LoopDay,
  LoopRecord,
  LoopRound,
  LoopSettings,
  LoopState,
  ScenarioStat,
} from "./types.ts";

export { mondayOf };

interface DecoratedRound {
  round: LoopRound;
  dayKey: string;
  score: number;
  durationMs: number;
}

function finiteScore(r: LoopRound): number {
  return typeof r.score === "number" && Number.isFinite(r.score) ? r.score : 0;
}

function roundDurationMs(r: LoopRound): number {
  if (typeof r.durationMs === "number" && Number.isFinite(r.durationMs)) {
    return Math.max(0, r.durationMs);
  }
  return 60_000;
}

function compareTime(a: LoopRound, b: LoopRound): number {
  if (a.endedAt !== b.endedAt) return a.endedAt - b.endedAt;
  if (a.startedAt !== b.startedAt) return a.startedAt - b.startedAt;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

interface DayAgg {
  dayKey: string;
  activeMs: number;
  rounds: number;
}

function toLoopDay(agg: DayAgg | undefined, dayKey: string, settings: LoopSettings): LoopDay {
  if (!agg) return { dayKey, activeMs: 0, rounds: 0, counted: false, damage: 0 };
  return {
    dayKey,
    activeMs: agg.activeMs,
    rounds: agg.rounds,
    counted: agg.activeMs >= DAY_COUNTS_MS,
    damage: dayDamage(agg.activeMs, settings),
  };
}

function zeroDay(dayKey: string): LoopDay {
  return { dayKey, activeMs: 0, rounds: 0, counted: false, damage: 0 };
}

/**
 * Compute the full loop state from normalized rounds. Rounds of a later game
 * day than `nowMs` are ignored.
 */
export function computeLoop(
  rounds: readonly LoopRound[],
  settings: LoopSettings,
  nowMs: number,
  timeZone: string,
): LoopState {
  const clean = parseLoopSettings(settings);
  const todayKey = dayKeyOf(nowMs, timeZone);

  // Valid, not-future rounds in time order. Never mutates the input.
  const valid: LoopRound[] = [];
  for (const r of rounds) {
    if (!r || typeof r !== "object") continue;
    if (!Number.isFinite(r.endedAt) || r.endedAt <= 0) continue;
    // A manual entry for today is stored at noon, which may still be ahead.
    if (r.endedAt > nowMs && dayKeyOf(r.endedAt, timeZone) !== todayKey) continue;
    valid.push(r);
  }
  valid.sort(compareTime);

  // Day bucketing. Rounds are time-sorted, so when they cluster into far
  // fewer days than rounds we walk day boundaries (one Intl-backed
  // gameDayStartMs per distinct day); otherwise an hour-bucket cache bounds
  // Intl calls to one per distinct epoch hour present.
  const dayKeys: string[] = new Array(valid.length);
  if (valid.length > 0) {
    const first = valid[0]!;
    const last = valid[valid.length - 1]!;
    const spanDays = (last.endedAt - first.endedAt) / 86_400_000;
    if (spanDays * 2 <= valid.length) {
      let curKey = dayKeyOf(first.endedAt, timeZone);
      let curStart = gameDayStartMs(curKey, timeZone);
      let nextStart = gameDayStartMs(addDays(curKey, 1), timeZone);
      for (let i = 0; i < valid.length; i++) {
        const ms = valid[i]!.endedAt;
        while (ms >= nextStart) {
          curKey = addDays(curKey, 1);
          curStart = nextStart;
          nextStart = gameDayStartMs(addDays(curKey, 1), timeZone);
        }
        while (ms < curStart) {
          nextStart = curStart;
          curKey = addDays(curKey, -1);
          curStart = gameDayStartMs(curKey, timeZone);
        }
        dayKeys[i] = curKey;
      }
    } else {
      const dayCache = new Map<number, string>();
      for (let i = 0; i < valid.length; i++) {
        const ms = valid[i]!.endedAt;
        const bucket = Math.floor(ms / 3_600_000);
        let key = dayCache.get(bucket);
        if (key === undefined) {
          key = dayKeyOf(ms, timeZone);
          dayCache.set(bucket, key);
        }
        dayKeys[i] = key;
      }
    }
  }

  const decorated: DecoratedRound[] = new Array(valid.length);
  const dayAggs = new Map<string, DayAgg>();
  for (let i = 0; i < valid.length; i++) {
    const round = valid[i]!;
    const dayKey = dayKeys[i]!;
    const durationMs = roundDurationMs(round);
    decorated[i] = { round, dayKey, score: finiteScore(round), durationMs };
    let agg = dayAggs.get(dayKey);
    if (!agg) {
      agg = { dayKey, activeMs: 0, rounds: 0 };
      dayAggs.set(dayKey, agg);
    }
    agg.activeMs += durationMs;
    agg.rounds += 1;
  }

  // Records in time order: strictly above every earlier round of the same
  // (trainer, scenarioKey), with at least 3 earlier rounds.
  const allRecords: (LoopRecord & { dayKey: string })[] = [];
  const bestByKey = new Map<string, { count: number; best: number }>();
  for (const d of decorated) {
    const key = `${d.round.trainer}\u0000${d.round.scenarioKey}`;
    let st = bestByKey.get(key);
    if (!st) {
      st = { count: 0, best: -Infinity };
      bestByKey.set(key, st);
    }
    if (st.count >= 3 && d.score > st.best) {
      allRecords.push({
        roundId: d.round.id,
        scenarioKey: d.round.scenarioKey,
        scenarioName: d.round.scenarioName,
        score: d.score,
        previousBest: st.best,
        attempt: st.count + 1,
        endedAt: d.round.endedAt,
        dayKey: d.dayKey,
      });
    }
    st.count += 1;
    if (d.score > st.best) st.best = d.score;
  }

  // History: every day with play, oldest first.
  const historyKeys = [...dayAggs.keys()].sort();
  const history: LoopDay[] = historyKeys.map((k) => toLoopDay(dayAggs.get(k), k, clean));

  // Today.
  const todayAgg = dayAggs.get(todayKey);
  const todayActiveMs = todayAgg ? todayAgg.activeMs : 0;
  const targetMs = clean.targetMinutes * 60_000;
  const todayRounds: LoopRound[] = [];
  for (const d of decorated) {
    if (d.dayKey === todayKey) todayRounds.push(d.round);
  }
  const todayRecords: LoopRecord[] = [];
  for (const r of allRecords) {
    if (r.dayKey === todayKey) {
      const { dayKey: _ignored, ...rec } = r;
      todayRecords.push(rec);
    }
  }
  const todayDamage = dayDamage(todayActiveMs, clean);

  // Rolling last 7 game days, today last.
  const last7: LoopDay[] = [];
  let trainedIn7 = 0;
  for (let i = 6; i >= 0; i--) {
    const key = addDays(todayKey, -i);
    const day = dayAggs.has(key) ? toLoopDay(dayAggs.get(key), key, clean) : zeroDay(key);
    last7.push(day);
    if (day.counted) trainedIn7 += 1;
  }

  // Boss week: Monday 04:00 to Monday 04:00 (game days Monday..Sunday).
  const weekKey = mondayOf(todayKey);
  const bossDays: LoopDay[] = [];
  let bossDamageTotal = 0;
  for (let i = 0; i < 7; i++) {
    const key = addDays(weekKey, i);
    const day = dayAggs.has(key) ? toLoopDay(dayAggs.get(key), key, clean) : zeroDay(key);
    bossDays.push(day);
    bossDamageTotal += day.damage;
  }
  const bossDefeated = bossDamageTotal >= BOSS_DEFEAT_DAMAGE;

  // Trophies: past or current weeks totalling >= 100 damage. Also tried with the
  // default settings, so raising the goal later does not take a trophy away.
  const defaults = defaultLoopSettings();
  const weekDamage = new Map<string, { now: number; byDefault: number }>();
  for (const [key, agg] of dayAggs) {
    const monday = mondayOf(key);
    const w = weekDamage.get(monday) ?? { now: 0, byDefault: 0 };
    w.now += dayDamage(agg.activeMs, clean);
    w.byDefault += dayDamage(agg.activeMs, defaults);
    weekDamage.set(monday, w);
  }
  const trophies = [...weekDamage.entries()]
    .filter(([wk, w]) => (wk === weekKey ? w.now : Math.max(w.now, w.byDefault)) >= BOSS_DEFEAT_DAMAGE)
    .map(([wk]) => ({ weekKey: wk, variant: weekVariant(wk) }))
    .sort((a, b) => (a.weekKey < b.weekKey ? -1 : a.weekKey > b.weekKey ? 1 : 0));

  // Per-scenario stats.
  interface ScenarioAgg {
    trainer: string;
    scenarioKey: string;
    scenarioName: string;
    roundsList: LoopRound[];
    activeMs: number;
    kills: number;
    killsActiveMs: number;
    hasKills: boolean;
    bestScore: number;
    lastPlayedAt: number;
  }
  const scenarioMap = new Map<string, ScenarioAgg>();
  for (const d of decorated) {
    const r = d.round;
    const key = `${r.trainer}\u0000${r.scenarioKey}`;
    let agg = scenarioMap.get(key);
    if (!agg) {
      agg = {
        trainer: r.trainer,
        scenarioKey: r.scenarioKey,
        scenarioName: r.scenarioName,
        roundsList: [],
        activeMs: 0,
        kills: 0,
        killsActiveMs: 0,
        hasKills: false,
        bestScore: d.score,
        lastPlayedAt: r.endedAt,
      };
      scenarioMap.set(key, agg);
    }
    agg.roundsList.push(r);
    agg.activeMs += d.durationMs;
    if (d.score > agg.bestScore) agg.bestScore = d.score;
    if (r.endedAt >= agg.lastPlayedAt) {
      agg.lastPlayedAt = r.endedAt;
      agg.scenarioName =
        typeof r.scenarioName === "string" && r.scenarioName.trim() !== ""
          ? r.scenarioName
          : r.scenarioKey;
    }
    if (typeof r.kills === "number" && Number.isFinite(r.kills) && r.kills >= 0) {
      agg.hasKills = true;
      agg.kills += r.kills;
      agg.killsActiveMs += d.durationMs;
    }
  }

  const scenarios: ScenarioStat[] = [];
  for (const agg of scenarioMap.values()) {
    let targetsPerMinute: number | null = null;
    if (agg.hasKills && agg.killsActiveMs > 0) {
      targetsPerMinute = agg.kills / (agg.killsActiveMs / 60_000);
    }
    // Wilson rate via the paired totals (same selection as stats helper).
    let shots = 0;
    let hits = 0;
    for (const r of agg.roundsList) {
      const p = pairedFirstShots(r);
      if (p) {
        shots += p.shots;
        hits += p.hits;
      }
    }
    const firstShotHitRate =
      shots >= 30 ? wilsonEstimate(hits, shots) : scenarioFirstShotHitRate(agg.roundsList);

    scenarios.push({
      trainer: agg.trainer,
      scenarioKey: agg.scenarioKey,
      scenarioName: agg.scenarioName,
      rounds: agg.roundsList.length,
      activeMs: agg.activeMs,
      targetsPerMinute,
      bestScore: agg.bestScore,
      firstShotHitRate,
      trend: scenarioTrend(agg.roundsList),
      lastPlayedAt: agg.lastPlayedAt,
    });
  }
  scenarios.sort((a, b) => {
    if (a.lastPlayedAt !== b.lastPlayedAt) return b.lastPlayedAt - a.lastPlayedAt;
    if (a.trainer !== b.trainer) return a.trainer < b.trainer ? -1 : 1;
    return a.scenarioKey < b.scenarioKey ? -1 : a.scenarioKey > b.scenarioKey ? 1 : 0;
  });

  return {
    today: {
      dayKey: todayKey,
      activeMs: todayActiveMs,
      targetMs,
      progress: targetMs > 0 ? Math.min(1, todayActiveMs / targetMs) : 0,
      counted: todayActiveMs >= DAY_COUNTS_MS,
      targetReached: todayActiveMs >= targetMs,
      rounds: todayRounds,
      records: todayRecords,
      damage: todayDamage,
      damageMaxed: todayActiveMs >= targetMs,
    },
    last7,
    trainedIn7,
    weeklyGoal: clean.weeklyGoal,
    boss: {
      weekKey,
      variant: weekVariant(weekKey),
      maxHp: BOSS_HP,
      hp: Math.max(0, BOSS_HP - bossDamageTotal),
      defeated: bossDefeated,
      days: bossDays,
    },
    trophies,
    shots: computeShotVerdict(valid),
    scenarios,
    history,
  };
}
