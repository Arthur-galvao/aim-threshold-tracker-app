import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { MatchPlayerView, MatchView } from "@/lib/loop";
import { getLoopFixture } from "@/lib/loop-bridge";

const isTauri = () => typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

const COUNTS = [
  "team", "kills", "deaths", "firstShots", "firstHits", "steady", "followShots", "followHits", "lateFix",
] as const satisfies readonly (keyof MatchPlayerView)[];

function isPlayer(raw: unknown): raw is MatchPlayerView {
  if (!raw || typeof raw !== "object") return false;
  const p = raw as Record<string, unknown>;
  return typeof p.agent === "string" && COUNTS.every((k) => typeof p[k] === "number" && Number.isFinite(p[k]));
}

function isMatch(raw: unknown): raw is MatchView {
  if (!raw || typeof raw !== "object") return false;
  const m = raw as Record<string, unknown>;
  return (
    typeof m.id === "string" &&
    typeof m.map === "string" &&
    typeof m.playedAtMs === "number" &&
    Array.isArray(m.players) &&
    m.players.every(isPlayer)
  );
}

export async function getMatches(): Promise<MatchView[]> {
  if (!isTauri()) return (getLoopFixture()?.matches ?? []).map((m) => ({ ...m }));
  try {
    const res = await invoke<unknown>("get_matches");
    if (!Array.isArray(res)) return [];
    return res.filter(isMatch).map((m) => ({ ...m, me: typeof m.me === "number" ? m.me : null }));
  } catch {
    return [];
  }
}

export async function setMatchPlayer(matchId: string, playerIndex: number | null): Promise<void> {
  if (!isTauri()) {
    const match = getLoopFixture()?.matches?.find((m) => m.id === matchId);
    if (match) match.me = playerIndex;
    return;
  }
  await invoke("set_match_player", { matchId, playerIndex });
}

export function onMatchesUpdated(callback: () => void): Promise<UnlistenFn> {
  if (!isTauri()) return Promise.resolve(() => {});
  return listen("matches_updated", () => callback());
}
