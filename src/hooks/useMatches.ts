import { useCallback, useEffect, useMemo, useState } from "react";
import { computeMatchFocus, type MatchFocus, type MatchView } from "@/lib/loop";
import { getMatches, onMatchesUpdated, setMatchPlayer } from "@/lib/match-bridge";

export interface MatchesValue {
  focus: MatchFocus;
  /** Says which player of a match the user is; null undoes it. */
  choosePlayer: (matchId: string, playerIndex: number | null) => Promise<void>;
}

export function useMatches(): MatchesValue {
  const [matches, setMatches] = useState<MatchView[]>([]);

  const refresh = useCallback(async () => setMatches(await getMatches()), []);

  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    void getMatches().then((m) => {
      if (!cancelled) setMatches(m);
    });
    void onMatchesUpdated(() => {
      if (!cancelled) void refresh();
    }).then((fn) => {
      if (cancelled) fn();
      else unlisten = fn;
    });
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [refresh]);

  const choosePlayer = useCallback(
    async (matchId: string, playerIndex: number | null) => {
      await setMatchPlayer(matchId, playerIndex);
      await refresh();
    },
    [refresh],
  );

  const focus = useMemo(() => computeMatchFocus(matches), [matches]);
  return { focus, choosePlayer };
}
