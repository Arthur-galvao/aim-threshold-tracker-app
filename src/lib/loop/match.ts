// Match focus: which shooting skill is behind the rest of the lobby in the
// player's own downloaded replays. Pure; match summaries in, a verdict out.

/** Shooting counts of one player in one match (contract: match reader). */
export interface MatchPlayerView {
  agent: string;
  team: number;
  kills: number;
  deaths: number;
  /** First bullets of a burst in real fights, and how many landed. */
  firstShots: number;
  firstHits: number;
  /** First bullets fired with the feet already stopped. */
  steady: number;
  /** Bullets 2 to 4 of a burst. */
  followShots: number;
  followHits: number;
  /** Bursts whose first bullet missed and bullets 2 to 4 landed. */
  lateFix: number;
}

export interface MatchView {
  id: string;
  playedAtMs: number;
  map: string;
  build: string;
  rounds: number;
  players: MatchPlayerView[];
  /** Index of the player using the app; null until they say who they are. */
  me: number | null;
}

export type MatchSkill = "first" | "stop" | "follow";

export interface MatchSkillRow {
  skill: MatchSkill;
  me: number | null;
  lobby: number | null;
  verdict: "collecting" | "weak" | "even" | "strong";
}

export interface MatchFocus {
  /** Matches behind the numbers (the newest ones). */
  matches: number;
  rows: MatchSkillRow[];
  /** The skill furthest behind the lobby; null when no gap is larger than luck. */
  weakest: MatchSkill | null;
  /** Share of fights where the first bullet missed and the next ones landed. */
  lateFix: { me: number; lobby: number } | null;
  /** Every match with a known player, oldest first. */
  history: { id: string; playedAtMs: number; map: string; agent: string; shots: number; rate: number | null }[];
  /** Matches still waiting for "which one is you?", newest first. */
  pending: MatchView[];
}

/** Only recent matches count, so an improvement can show. */
export const MATCH_WINDOW = 10;
/** Below this many of the player's own shots, say nothing. */
export const MATCH_MIN_SHOTS = 40;
/** 95% across the three skills together (Bonferroni). */
const Z = 2.394;

const SKILLS: Record<MatchSkill, (p: MatchPlayerView) => [hits: number, shots: number]> = {
  first: (p) => [p.firstHits, p.firstShots],
  stop: (p) => [p.steady, p.firstShots],
  follow: (p) => [p.followHits, p.followShots],
};

function pool(players: readonly MatchPlayerView[], of: (p: MatchPlayerView) => [number, number]) {
  let hits = 0;
  let shots = 0;
  for (const p of players) {
    const [h, n] = of(p);
    hits += h;
    shots += n;
  }
  return { hits, shots, rate: shots > 0 ? hits / shots : null };
}

export function computeMatchFocus(matches: readonly MatchView[]): MatchFocus {
  const newest = [...matches].sort((a, b) => b.playedAtMs - a.playedAtMs || (a.id < b.id ? 1 : -1));
  const known: { match: MatchView; me: MatchPlayerView }[] = [];
  const pending: MatchView[] = [];
  for (const match of newest) {
    const me = match.me === null ? undefined : match.players[match.me];
    if (me) known.push({ match, me });
    else pending.push(match);
  }

  const recent = known.slice(0, MATCH_WINDOW);
  const mine = recent.map((k) => k.me);
  const lobby = recent.flatMap((k) => k.match.players.filter((p) => p !== k.me));

  let weakest: MatchSkill | null = null;
  let lowest = -Z;
  const rows = (Object.keys(SKILLS) as MatchSkill[]).map((skill): MatchSkillRow => {
    const a = pool(mine, SKILLS[skill]);
    const b = pool(lobby, SKILLS[skill]);
    if (a.rate === null || b.rate === null || a.shots < MATCH_MIN_SHOTS || b.shots < MATCH_MIN_SHOTS) {
      return { skill, me: a.rate, lobby: b.rate, verdict: "collecting" };
    }
    const p = (a.hits + b.hits) / (a.shots + b.shots);
    const se = Math.sqrt(p * (1 - p) * (1 / a.shots + 1 / b.shots));
    const z = se > 0 ? (a.rate - b.rate) / se : 0;
    if (z < lowest) {
      lowest = z;
      weakest = skill;
    }
    return { skill, me: a.rate, lobby: b.rate, verdict: z < -Z ? "weak" : z > Z ? "strong" : "even" };
  });

  const fix = (p: MatchPlayerView): [number, number] => [p.lateFix, p.firstShots];
  const lateMe = pool(mine, fix).rate;
  const lateLobby = pool(lobby, fix).rate;

  return {
    matches: recent.length,
    rows,
    weakest,
    lateFix: lateMe !== null && lateLobby !== null ? { me: lateMe, lobby: lateLobby } : null,
    history: known
      .map(({ match, me }) => ({
        id: match.id,
        playedAtMs: match.playedAtMs,
        map: match.map,
        agent: me.agent,
        shots: me.firstShots,
        rate: me.firstShots > 0 ? me.firstHits / me.firstShots : null,
      }))
      .reverse(),
    pending,
  };
}
