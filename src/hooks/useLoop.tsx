import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { computeLoop, toLoopRounds, type LoopRound, type LoopState } from "@/lib/loop";
import { addDays, dayKeyOf, gameDayStartMs } from "@/lib/game/day";
import { dataStore } from "@/lib/data-store";
import { getAutostart, setAutostart } from "@/lib/tauri-bridge";
import {
  defaultLoopPersistedSettings,
  defaultLoopStatus,
  getCueLog,
  getLoopFixture,
  getLoopSettings,
  getLoopStatus,
  isDemoTasks,
  localTimeZone,
  onLoopStatus,
  openValorant,
  saveLoopSettings,
  setKeepAlive,
  startAimpro,
  type CueLogEntry,
  type LaunchActionResult,
  type LaunchErrorCode,
  type LoopPersistedSettings,
  type LoopStatus,
} from "@/lib/loop-bridge";
import { useApp } from "./useAppData";

const AUTOSTART_DISMISSED_KEY = "ATT_AUTOSTART_CARD_DISMISSED_V2";

export interface LoopHitEvent {
  id: string;
  damage: number;
  isRecord: boolean;
}

export interface LoopContextValue {
  loaded: boolean;
  state: LoopState;
  rounds: LoopRound[];
  settings: LoopPersistedSettings;
  status: LoopStatus;
  cueLog: CueLogEntry[];
  nowMs: number;
  isLive: boolean;
  isDemoData: boolean;
  autostart: boolean;
  autostartDismissed: boolean;
  dismissAutostartCard: () => void;
  toggleAutostart: (on: boolean) => Promise<void>;
  updateLoopSettings: (patch: Partial<LoopPersistedSettings>) => Promise<void>;
  launching: "aimpro" | "valorant" | null;
  launchError: LaunchErrorCode | null;
  clearLaunchError: () => void;
  launchAimpro: () => Promise<LaunchActionResult>;
  launchValorant: () => Promise<LaunchActionResult>;
  /** Round ids newly arrived since previous snapshot (empty on first load or bulk import > 3). */
  recentRoundIds: ReadonlySet<string>;
  /** Transient boss hit trigger for recoil & floating damage number. */
  hitEvent: LoopHitEvent | null;
}

const LoopContext = createContext<LoopContextValue | null>(null);

function msUntilNextGameRollover(nowMs: number, tz: string): number {
  const today = dayKeyOf(nowMs, tz);
  const nextStart = gameDayStartMs(addDays(today, 1), tz);
  const delta = nextStart - nowMs;
  if (!Number.isFinite(delta) || delta <= 0) return 60_000;
  // Cap at 24h + 1s and add 500ms buffer past the 04:00 boundary.
  return Math.min(delta + 500, 86_405_000);
}

function readDismissedFlag(): boolean {
  const fixture = getLoopFixture();
  if (fixture && typeof fixture.autostartDismissed === "boolean") {
    return fixture.autostartDismissed;
  }
  try {
    return localStorage.getItem(AUTOSTART_DISMISSED_KEY) === "1";
  } catch {
    return false;
  }
}

export function LoopProvider({ children }: { children: ReactNode }) {
  const { appData, playlistRunner } = useApp();
  const dataLoaded =
    useSyncExternalStore(dataStore.subscribe, dataStore.getSnapshot).revision >= 0;
  const timeZone = useMemo(() => localTimeZone(), []);
  const fixture = getLoopFixture();

  const [loaded, setLoaded] = useState(Boolean(fixture));
  const [settings, setSettings] = useState<LoopPersistedSettings>(() => {
    const base = defaultLoopPersistedSettings();
    return fixture?.settings ? { ...base, ...fixture.settings } : base;
  });
  const [status, setStatus] = useState<LoopStatus>(() => {
    const base = defaultLoopStatus(fixture?.nowMs ?? Date.now());
    return fixture?.status ? { ...base, ...fixture.status } : base;
  });
  const [cueLog, setCueLog] = useState<CueLogEntry[]>(() =>
    Array.isArray(fixture?.cueLog) ? fixture.cueLog : [],
  );
  const [autostart, setAutostartState] = useState<boolean>(() =>
    typeof fixture?.autostart === "boolean" ? fixture.autostart : false,
  );
  const [autostartDismissed, setAutostartDismissed] = useState<boolean>(readDismissedFlag);
  const [nowMs, setNowMs] = useState<number>(() => fixture?.nowMs ?? Date.now());
  const [launching, setLaunching] = useState<"aimpro" | "valorant" | null>(null);
  const [launchError, setLaunchError] = useState<LaunchErrorCode | null>(null);
  const [recentRoundIds, setRecentRoundIds] = useState<ReadonlySet<string>>(() => new Set());
  const [hitEvent, setHitEvent] = useState<LoopHitEvent | null>(() => {
    if (fixture?.hitEvent) {
      return {
        id: fixture.hitEvent.id,
        damage: fixture.hitEvent.damage,
        isRecord: Boolean(fixture.hitEvent.isRecord),
      };
    }
    return null;
  });

  // Initial load of persisted loop settings, status, autostart, and loop_status event subscription.
  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;

    void Promise.all([getLoopSettings(), getLoopStatus(), getAutostart(), getCueLog()])
      .then(([s, st, auto, log]) => {
        if (cancelled) return;
        const fx = getLoopFixture();
        setSettings(s);
        setStatus(st);
        setCueLog(log);
        setAutostartState(typeof fx?.autostart === "boolean" ? fx.autostart : auto);
        setLoaded(true);
      })
      .catch(() => {
        if (!cancelled) setLoaded(true);
      });

    void onLoopStatus((next) => {
      if (cancelled) return;
      setStatus(next);
      void getCueLog().then((log) => {
        if (!cancelled) setCueLog(log);
      });
    }).then((fn) => {
      if (cancelled) fn();
      else unlisten = fn;
    });

    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);

  // Recompute automatically at the local 04:00 game-day rollover.
  useEffect(() => {
    if (getLoopFixture()?.nowMs !== undefined) return;
    let timerId = 0;
    const schedule = () => {
      const now = Date.now();
      const wait = msUntilNextGameRollover(now, timeZone);
      timerId = window.setTimeout(() => {
        setNowMs(Date.now());
        schedule();
      }, wait);
    };
    schedule();
    return () => window.clearTimeout(timerId);
  }, [timeZone]);

  // Keep-alive ONLY while a KovaaK's playlist is actively running.
  const kovaaksPlaylistRunning = Boolean(
    playlistRunner?.isRunning && !playlistRunner?.isFinished,
  );
  const lastKeepAliveRef = useRef<boolean | null>(null);
  useEffect(() => {
    if (lastKeepAliveRef.current === kovaaksPlaylistRunning) return;
    lastKeepAliveRef.current = kovaaksPlaylistRunning;
    void setKeepAlive(kovaaksPlaylistRunning);
  }, [kovaaksPlaylistRunning]);

  useEffect(() => {
    return () => {
      if (lastKeepAliveRef.current) {
        void setKeepAlive(false);
      }
    };
  }, []);

  const isDemoData = useMemo(() => {
    const fx = getLoopFixture();
    if (fx && typeof fx.isDemo === "boolean") return fx.isDemo;
    return isDemoTasks(appData.tasks);
  }, [appData.tasks]);

  const rounds = useMemo<LoopRound[]>(() => {
    const fx = getLoopFixture();
    if (fx?.rounds) return fx.rounds;
    return toLoopRounds(appData.tasks);
  }, [appData.tasks]);

  // The clock is read again on every data change, on every day change the backend
  // reports (a timer sleeps with the PC) and at the rollover above.
  const effectiveNowMs = useMemo(
    () => getLoopFixture()?.nowMs ?? Math.max(nowMs, Date.now()),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [nowMs, rounds, status.dayKey],
  );

  const state = useMemo<LoopState>(
    () =>
      computeLoop(
        rounds,
        { targetMinutes: settings.targetMinutes, weeklyGoal: settings.weeklyGoal },
        effectiveNowMs,
        timeZone,
      ),
    [rounds, settings.targetMinutes, settings.weeklyGoal, effectiveNowMs, timeZone],
  );

  // Detect newly added rounds for the live bar animation and the boss hit recoil.
  // Never triggers on first load or on a bulk import of more than 3 rounds.
  // Sounds come from the backend, which also works with this window closed.
  const initializedRef = useRef(false);
  const seenIdsRef = useRef<Set<string>>(new Set());
  const prevDamageRef = useRef<number>(state.today.damage);
  const prevRecordCountRef = useRef<number>(state.today.records.length);

  useEffect(() => {
    if (!loaded || !dataLoaded) return;

    const currentIds = new Set(rounds.map((r) => r.id));

    if (!initializedRef.current) {
      initializedRef.current = true;
      seenIdsRef.current = currentIds;
      prevDamageRef.current = state.today.damage;
      prevRecordCountRef.current = state.today.records.length;
      return;
    }

    const added: LoopRound[] = [];
    for (const r of rounds) {
      if (!seenIdsRef.current.has(r.id)) added.push(r);
    }
    seenIdsRef.current = currentIds;

    const prevDamage = prevDamageRef.current;
    const prevRecords = prevRecordCountRef.current;

    prevDamageRef.current = state.today.damage;
    prevRecordCountRef.current = state.today.records.length;

    if (added.length === 0 || added.length > 3) {
      return;
    }

    const addedIds = new Set(added.map((r) => r.id));
    setRecentRoundIds(addedIds);

    const dmgDelta = Math.max(0, state.today.damage - prevDamage);
    const newRecord = state.today.records.length > prevRecords;

    // Records never deal boss damage; only real damage deltas trigger boss hit recoil/pop.
    if (dmgDelta >= 0.5) {
      const hitId = `${added[added.length - 1]!.id}-${Date.now()}`;
      setHitEvent({
        id: hitId,
        damage: Math.round(dmgDelta),
        isRecord: newRecord,
      });
    }
  }, [loaded, dataLoaded, rounds, state.today.damage, state.today.records.length]);

  useEffect(() => {
    if (!hitEvent || getLoopFixture()) return;
    const timer = window.setTimeout(() => setHitEvent(null), 1500);
    return () => window.clearTimeout(timer);
  }, [hitEvent]);

  useEffect(() => {
    if (recentRoundIds.size === 0) return;
    const timer = window.setTimeout(() => setRecentRoundIds(new Set()), 1400);
    return () => window.clearTimeout(timer);
  }, [recentRoundIds]);

  const updateLoopSettings = useCallback(
    async (patch: Partial<LoopPersistedSettings>) => {
      const next: LoopPersistedSettings = {
        ...settings,
        ...patch,
        targetMinutes: Math.max(
          1,
          Math.min(15, Math.round(patch.targetMinutes ?? settings.targetMinutes)),
        ),
        weeklyGoal: Math.max(2, Math.min(6, Math.round(patch.weeklyGoal ?? settings.weeklyGoal))),
      };
      setSettings(next);
      await saveLoopSettings(next);
    },
    [settings],
  );

  const toggleAutostart = useCallback(async (on: boolean) => {
    setAutostartState(on);
    try {
      await setAutostart(on);
    } catch {
      setAutostartState(!on);
    }
  }, []);

  const dismissAutostartCard = useCallback(() => {
    setAutostartDismissed(true);
    try {
      localStorage.setItem(AUTOSTART_DISMISSED_KEY, "1");
    } catch {
      // ignore
    }
  }, []);

  const clearLaunchError = useCallback(() => setLaunchError(null), []);

  const launchAimpro = useCallback(async (): Promise<LaunchActionResult> => {
    setLaunchError(null);
    setLaunching("aimpro");
    try {
      const res = await startAimpro();
      if (!res.ok) setLaunchError(res.code ?? "failed");
      return res;
    } finally {
      setLaunching(null);
    }
  }, []);

  const launchValorant = useCallback(async (): Promise<LaunchActionResult> => {
    setLaunchError(null);
    setLaunching("valorant");
    try {
      const res = await openValorant();
      if (!res.ok) setLaunchError(res.code ?? "failed");
      return res;
    } finally {
      setLaunching(null);
    }
  }, []);

  const value: LoopContextValue = {
    loaded,
    state,
    rounds,
    settings,
    status,
    cueLog,
    nowMs: effectiveNowMs,
    isLive: status.aimproRunning,
    isDemoData,
    autostart,
    autostartDismissed,
    dismissAutostartCard,
    toggleAutostart,
    updateLoopSettings,
    launching,
    launchError,
    clearLaunchError,
    launchAimpro,
    launchValorant,
    recentRoundIds,
    hitEvent,
  };

  return <LoopContext.Provider value={value}>{children}</LoopContext.Provider>;
}

export function useLoop(): LoopContextValue {
  const ctx = useContext(LoopContext);
  if (!ctx) throw new Error("useLoop must be used within LoopProvider");
  return ctx;
}
