import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useApp } from "@/hooks/useAppData";
import { useI18n } from "@/lib/i18n";
import { dataStore } from "@/lib/data-store";
import {
  applyMissionSwap,
  computeGame,
  defaultGameSettings,
  parseGameSettings,
  type GameRun,
  type GameSettings,
  type GameState,
} from "@/lib/game";
import {
  GAME_IMPORT_END,
  GAME_IMPORT_START,
  getAutostart,
  getGameSettings,
  getTrainerPath,
  launchTraining,
  onTrainNow,
  saveGameSettings,
  scheduleReminder,
  setAutostart,
  setTrainerPath,
  type LaunchTrainingCode,
  type LaunchTrainingResult,
} from "./gameBridge";
import {
  applyPauseDays,
  bossLocksEqual,
  buildCelebration,
  buildPersistedGamePayload,
  clearActivePause,
  DEFAULT_GAME_UI_PREFS,
  getActivePauseUntilDayKey,
  getCountingRunIds,
  mapTasksToGameRuns,
  msUntilNextRollover,
  msUntilReminderRecheck,
  parseGameUiPrefs,
  pickNextMissionSwapTemplate,
  resolveNextScenarioKey,
  type GameUiPrefs,
  type RunCelebration,
  type TrainerDrill,
} from "./gameHelpers";

export type { GameUiPrefs, RunCelebration };

export interface UpdatePlanInput {
  routineCue: string;
  reminderTimeLocal: string | null;
  weeklyGoal: number;
  remindersEnabled: boolean;
  autostart: boolean;
  trainerPath?: string | null;
}

export interface GameContextValue {
  loaded: boolean;
  timeZone: string;
  runs: GameRun[];
  state: GameState;
  settings: GameSettings;
  uiPrefs: GameUiPrefs;
  trainerPath: string | null;
  autostart: boolean;
  isPausedNow: boolean;
  pausedUntilDayKey: string | null;
  canSwapMission: boolean;
  celebration: RunCelebration | null;
  launching: boolean;
  lastLaunchError: LaunchTrainingCode | null;
  nextScenarioKey: TrainerDrill;
  reducedMotion: boolean;
  effectiveMotion: boolean;
  trainNow: (scenarioKeyOverride?: string) => Promise<LaunchTrainingResult>;
  clearLaunchError: () => void;
  dismissCelebration: () => void;
  swapTodayMission: () => Promise<boolean>;
  pauseForDays: (days: 1 | 7 | 30) => Promise<void>;
  resumeFromPause: () => Promise<void>;
  updatePlan: (input: UpdatePlanInput) => Promise<void>;
  skipOnboarding: () => Promise<void>;
  updateTrainerPath: (path: string | null) => Promise<void>;
  toggleSound: () => Promise<void>;
  toggleMotion: () => Promise<void>;
  toggleReminders: () => Promise<void>;
}

const GameContext = createContext<GameContextValue | null>(null);

function detectTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

function readReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export function GameProvider({
  children,
  onTrayTrainTriggered,
}: {
  children: ReactNode;
  onTrayTrainTriggered?: () => void;
}) {
  const { appData, activeTask, playlistRunner } = useApp();
  const { t, lang } = useI18n();

  const [timeZone] = useState<string>(detectTimeZone);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [loaded, setLoaded] = useState(false);
  const [settings, setSettings] = useState<GameSettings>(() => defaultGameSettings());
  const [uiPrefs, setUiPrefs] = useState<GameUiPrefs>(() => ({ ...DEFAULT_GAME_UI_PREFS }));
  const [trainerPath, setTrainerPathState] = useState<string | null>(null);
  const [autostart, setAutostartState] = useState<boolean>(false);
  const [celebration, setCelebration] = useState<RunCelebration | null>(null);
  const [launching, setLaunching] = useState(false);
  const [lastLaunchError, setLastLaunchError] = useState<LaunchTrainingCode | null>(null);
  const [reducedMotion, setReducedMotion] = useState<boolean>(readReducedMotion);

  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const uiPrefsRef = useRef(uiPrefs);
  uiPrefsRef.current = uiPrefs;
  const nowMsRef = useRef(nowMs);
  nowMsRef.current = nowMs;

  // Track OS reduced-motion preference
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mql = window.matchMedia("(prefers-reduced-motion: reduce)");
    const onChange = (event: MediaQueryListEvent) => setReducedMotion(event.matches);
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, []);

  // Nothing is saved until the stored settings were read: saving defaults would erase them.
  const loadedRef = useRef(false);
  const baselineReadyRef = useRef(false);

  // Load persisted settings, trainer path and autostart; reload after a backup import
  useEffect(() => {
    let generation = 0;
    let retryTimer: number | undefined;
    const suspend = () => {
      generation += 1;
      window.clearTimeout(retryTimer);
      loadedRef.current = false;
      baselineReadyRef.current = false; // imported history is not a new run to celebrate
      setLoaded(false);
    };
    const load = () => {
      const current = ++generation;
      void Promise.all([
        getGameSettings(),
        getTrainerPath().catch(() => null),
        getAutostart().catch(() => false),
      ])
        .then(([rawSettings, path, auto]) => {
          if (current !== generation) return;
          setSettings(parseGameSettings(rawSettings));
          setUiPrefs(parseGameUiPrefs(rawSettings));
          setTrainerPathState(path);
          setAutostartState(Boolean(auto));
          loadedRef.current = true;
          setLoaded(true);
        })
        .catch(() => {
          if (current === generation) retryTimer = window.setTimeout(load, 2000);
        });
    };
    load();
    window.addEventListener(GAME_IMPORT_START, suspend);
    window.addEventListener(GAME_IMPORT_END, load);
    return () => {
      generation += 1;
      window.clearTimeout(retryTimer);
      window.removeEventListener(GAME_IMPORT_START, suspend);
      window.removeEventListener(GAME_IMPORT_END, load);
    };
  }, []);

  const persist = useCallback(
    async (nextSettings: GameSettings, nextUi: GameUiPrefs) => {
      if (!loadedRef.current) return;
      setSettings(nextSettings);
      setUiPrefs(nextUi);
      await saveGameSettings(buildPersistedGamePayload(nextSettings, nextUi));
    },
    [],
  );

  // Refresh clock whenever tasks change so newly recorded runs are never treated as future-dated
  const effectiveNowMs = useMemo(() => Math.max(nowMs, Date.now()), [nowMs, appData.tasks]);

  // Map every stored session across all tasks/sources to GameRun[]
  const runs = useMemo(
    () => mapTasksToGameRuns(appData.tasks, effectiveNowMs),
    [appData.tasks, effectiveNowMs],
  );

  // Derived pure game state
  const state = useMemo(
    () => computeGame(runs, settings, effectiveNowMs, timeZone),
    [runs, settings, effectiveNowMs, timeZone],
  );

  // Recompute at the local 04:00 rollover
  useEffect(() => {
    const delay = msUntilNextRollover(nowMs, timeZone);
    const timer = window.setTimeout(() => {
      setNowMs(Date.now());
    }, delay);
    return () => window.clearTimeout(timer);
  }, [nowMs, timeZone]);

  // Recompute after a reminder fires, so the next one is scheduled even while hidden in the tray
  const nextReminderAtMs = state.nextReminder?.atMs ?? null;
  useEffect(() => {
    if (nextReminderAtMs === null) return;
    const timer = window.setTimeout(
      () => setNowMs(Date.now()),
      msUntilReminderRecheck(nextReminderAtMs, Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [nextReminderAtMs, nowMs]);

  // Recompute on window focus & visibility return
  useEffect(() => {
    if (typeof window === "undefined" || typeof document === "undefined") return;
    const refreshClock = () => setNowMs(Date.now());
    const handleVisibility = () => {
      if (document.visibilityState === "visible") refreshClock();
    };
    window.addEventListener("focus", refreshClock);
    document.addEventListener("visibilitychange", handleVisibility);
    return () => {
      window.removeEventListener("focus", refreshClock);
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, []);

  // Persist the weekly boss lock whenever it changes for the current week
  useEffect(() => {
    if (!loaded) return;
    if (bossLocksEqual(settings.bossLock, state.bossLock)) return;
    const nextSettings: GameSettings = { ...settings, bossLock: state.bossLock };
    void persist(nextSettings, uiPrefsRef.current);
  }, [loaded, settings, state.bossLock, persist]);

  // Schedule (or clear) the next reminder through the bridge
  const lastReminderKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!loaded) return;
    const reminder = state.nextReminder;
    const cue = uiPrefs.routineCue.trim();
    let payload: { atMs: number; title: string; body: string } | null = null;
    if (reminder) {
      if (reminder.kind === "primary") {
        payload = {
          atMs: reminder.atMs,
          title: t("game.reminder.primaryTitle"),
          body: cue
            ? t("game.reminder.primaryBodyWithCue", { cue })
            : t("game.reminder.primaryBody"),
        };
      } else {
        payload = {
          atMs: reminder.atMs,
          title: t("game.reminder.rescueTitle"),
          body: t("game.reminder.rescueBody"),
        };
      }
    }
    const key = JSON.stringify(payload);
    if (key === lastReminderKeyRef.current) return;
    lastReminderKeyRef.current = key;
    void scheduleReminder(payload);
  }, [loaded, state.nextReminder, uiPrefs.routineCue, lang, t]);

  // Post-run celebration diff detection (handles batches & hidden window)
  const prevStateRef = useRef<GameState | null>(null);
  const prevCountingIdsRef = useRef<Set<string>>(new Set());
  const hiddenBeforeStateRef = useRef<GameState | null>(null);
  const hiddenNewRunsCountRef = useRef<number>(0);

  const flushHiddenCelebration = useCallback(
    (latestState: GameState) => {
      if (hiddenNewRunsCountRef.current <= 0 || !hiddenBeforeStateRef.current) return;
      const built = buildCelebration(
        hiddenBeforeStateRef.current,
        latestState,
        hiddenNewRunsCountRef.current,
        Date.now(),
      );
      hiddenBeforeStateRef.current = null;
      hiddenNewRunsCountRef.current = 0;
      if (built) setCelebration(built);
    },
    [],
  );

  const latestStateRef = useRef(state);
  latestStateRef.current = state;

  useEffect(() => {
    if (!loaded || !dataStore.isLoaded()) return;

    const currentIds = getCountingRunIds(runs, effectiveNowMs);

    if (!baselineReadyRef.current) {
      baselineReadyRef.current = true;
      prevStateRef.current = state;
      prevCountingIdsRef.current = currentIds;
      return;
    }

    let newCount = 0;
    for (const id of currentIds) {
      if (!prevCountingIdsRef.current.has(id)) newCount += 1;
    }

    const prevState = prevStateRef.current;
    prevStateRef.current = state;
    prevCountingIdsRef.current = currentIds;

    if (newCount > 0 && prevState) {
      const isHidden =
        typeof document !== "undefined" && document.visibilityState === "hidden";
      if (isHidden) {
        if (!hiddenBeforeStateRef.current) {
          hiddenBeforeStateRef.current = prevState;
        }
        hiddenNewRunsCountRef.current += newCount;
      } else {
        const beforeState = hiddenBeforeStateRef.current ?? prevState;
        const totalNew = hiddenNewRunsCountRef.current + newCount;
        hiddenBeforeStateRef.current = null;
        hiddenNewRunsCountRef.current = 0;
        const built = buildCelebration(beforeState, state, totalNew, Date.now());
        if (built) setCelebration(built);
      }
    }
  }, [loaded, runs, state, effectiveNowMs]);

  useEffect(() => {
    if (typeof document === "undefined" || typeof window === "undefined") return;
    const onResume = () => {
      if (document.visibilityState === "visible") {
        flushHiddenCelebration(latestStateRef.current);
      }
    };
    document.addEventListener("visibilitychange", onResume);
    window.addEventListener("focus", onResume);
    return () => {
      document.removeEventListener("visibilitychange", onResume);
      window.removeEventListener("focus", onResume);
    };
  }, [flushHiddenCelebration]);

  // Determine next scenario key for the one-button launch
  const playlistScenarioName = useMemo(() => {
    if (!playlistRunner.isRunning) return null;
    return playlistRunner.predictNextScenarioName();
  }, [playlistRunner]);

  const nextScenarioKey = useMemo(
    () =>
      resolveNextScenarioKey({
        state,
        tasks: appData.tasks,
        activeTaskId: activeTask?.id ?? appData.activeTaskId,
        playlistScenarioName,
      }),
    [state, appData.tasks, activeTask?.id, appData.activeTaskId, playlistScenarioName],
  );

  const nextScenarioKeyRef = useRef(nextScenarioKey);
  nextScenarioKeyRef.current = nextScenarioKey;

  const trainNow = useCallback(
    async (scenarioKeyOverride?: string): Promise<LaunchTrainingResult> => {
      const scenarioKey = scenarioKeyOverride?.trim() || nextScenarioKeyRef.current;
      setLaunching(true);
      setLastLaunchError(null);
      try {
        const res = await launchTraining({ scenarioKey, mode: "train" });
        if (!res.ok) {
          setLastLaunchError(res.code ?? "failed");
        }
        return res;
      } finally {
        setLaunching(false);
      }
    },
    [],
  );

  // Subscribe to tray / notification "Treinar agora" trigger
  const onTrayTriggeredRef = useRef(onTrayTrainTriggered);
  onTrayTriggeredRef.current = onTrayTrainTriggered;
  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    void onTrainNow(() => {
      if (cancelled) return;
      onTrayTriggeredRef.current?.();
      void trainNow();
    }).then((fn) => {
      if (cancelled) fn();
      else unlisten = fn;
    });
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [trainNow]);

  const swapCandidate = useMemo(
    () =>
      state.mission.swapped || state.mission.done
        ? null
        : pickNextMissionSwapTemplate(
            runs,
            state.todayKey,
            state.mission.templateId,
            nowMs,
            timeZone,
          ),
    [runs, state.todayKey, state.mission.templateId, state.mission.swapped, state.mission.done, nowMs, timeZone],
  );

  const swapTodayMission = useCallback(async (): Promise<boolean> => {
    if (!swapCandidate) return false;
    const nextSettings = applyMissionSwap(
      settingsRef.current,
      state.todayKey,
      swapCandidate.template.id,
      swapCandidate.priorRuns,
    );
    if (!nextSettings) return false;
    await persist(nextSettings, uiPrefsRef.current);
    return true;
  }, [swapCandidate, state.todayKey, persist]);

  const pauseForDays = useCallback(
    async (days: 1 | 7 | 30) => {
      const nextSettings = applyPauseDays(
        settingsRef.current,
        days,
        state.todayKey,
        state.today.trained,
        timeZone,
      );
      await persist(nextSettings, uiPrefsRef.current);
    },
    [state.todayKey, state.today.trained, timeZone, persist],
  );

  const resumeFromPause = useCallback(async () => {
    const nextSettings = clearActivePause(settingsRef.current, state.todayKey);
    await persist(nextSettings, uiPrefsRef.current);
  }, [state.todayKey, persist]);

  const updatePlan = useCallback(
    async (input: UpdatePlanInput) => {
      const prev = settingsRef.current;
      const nextSettings = parseGameSettings({
        ...prev,
        weeklyGoal: input.weeklyGoal,
        remindersEnabled: input.remindersEnabled,
        reminderTimeLocal: input.reminderTimeLocal,
        startedAtMs: prev.startedAtMs ?? nowMsRef.current,
      });
      const nextUi: GameUiPrefs = {
        ...uiPrefsRef.current,
        routineCue: input.routineCue.trim().slice(0, 80),
        onboardingCompleted: true,
      };
      await persist(nextSettings, nextUi);
      await setAutostart(input.autostart);
      setAutostartState(input.autostart);
      if (input.trainerPath !== undefined) {
        const cleaned = input.trainerPath && input.trainerPath.trim() ? input.trainerPath.trim() : null;
        await setTrainerPath(cleaned);
        setTrainerPathState(cleaned);
        if (cleaned) setLastLaunchError(null);
      }
    },
    [persist],
  );

  const skipOnboarding = useCallback(async () => {
    const prev = settingsRef.current;
    const nextSettings: GameSettings = {
      ...prev,
      startedAtMs: prev.startedAtMs ?? nowMsRef.current,
    };
    const nextUi: GameUiPrefs = {
      ...uiPrefsRef.current,
      onboardingCompleted: true,
    };
    await persist(nextSettings, nextUi);
  }, [persist]);

  const updateTrainerPath = useCallback(async (path: string | null) => {
    const cleaned = path && path.trim() ? path.trim() : null;
    await setTrainerPath(cleaned);
    setTrainerPathState(cleaned);
    if (cleaned) setLastLaunchError(null);
  }, []);

  const toggleSound = useCallback(async () => {
    const nextUi: GameUiPrefs = {
      ...uiPrefsRef.current,
      soundEnabled: !uiPrefsRef.current.soundEnabled,
    };
    await persist(settingsRef.current, nextUi);
  }, [persist]);

  const toggleMotion = useCallback(async () => {
    const nextUi: GameUiPrefs = {
      ...uiPrefsRef.current,
      motionEnabled: !uiPrefsRef.current.motionEnabled,
    };
    await persist(settingsRef.current, nextUi);
  }, [persist]);

  const toggleReminders = useCallback(async () => {
    const prev = settingsRef.current;
    const nextEnabled = !prev.remindersEnabled;
    const nextSettings: GameSettings = {
      ...prev,
      remindersEnabled: nextEnabled,
      reminderTimeLocal: nextEnabled ? (prev.reminderTimeLocal ?? "19:00") : prev.reminderTimeLocal,
    };
    await persist(nextSettings, uiPrefsRef.current);
  }, [persist]);

  const dismissCelebration = useCallback(() => setCelebration(null), []);
  const clearLaunchError = useCallback(() => setLastLaunchError(null), []);

  const pausedUntilDayKey = useMemo(
    () => getActivePauseUntilDayKey(settings, state.todayKey),
    [settings, state.todayKey],
  );
  const isPausedNow = pausedUntilDayKey !== null;
  const effectiveMotion = uiPrefs.motionEnabled && !reducedMotion;

  // Apply global motion toggle class for CSS animations
  useEffect(() => {
    if (typeof document === "undefined") return;
    document.documentElement.classList.toggle("game-motion-off", !effectiveMotion);
    return () => {
      document.documentElement.classList.remove("game-motion-off");
    };
  }, [effectiveMotion]);

  const value: GameContextValue = {
    loaded,
    timeZone,
    runs,
    state,
    settings,
    uiPrefs,
    trainerPath,
    autostart,
    isPausedNow,
    pausedUntilDayKey,
    canSwapMission: swapCandidate !== null,
    celebration,
    launching,
    lastLaunchError,
    nextScenarioKey,
    reducedMotion,
    effectiveMotion,
    trainNow,
    clearLaunchError,
    dismissCelebration,
    swapTodayMission,
    pauseForDays,
    resumeFromPause,
    updatePlan,
    skipOnboarding,
    updateTrainerPath,
    toggleSound,
    toggleMotion,
    toggleReminders,
  };

  return createElement(GameContext.Provider, { value }, children);
}

export function useGame(): GameContextValue {
  const ctx = useContext(GameContext);
  if (!ctx) throw new Error("useGame must be used within GameProvider");
  return ctx;
}
