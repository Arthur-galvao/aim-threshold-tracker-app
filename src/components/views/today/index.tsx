import { useMemo, useState } from "react";
import {
  ArrowCounterClockwise,
  ArrowsClockwise,
  Bell,
  BellSlash,
  Check,
  CheckCircle,
  FolderOpen,
  Pause,
  Play,
  Playlist as PlaylistIcon,
  Plus,
  Shield,
  ShieldCheck,
  SlidersHorizontal,
  Sparkle,
  SpeakerHigh,
  SpeakerSlash,
  Target,
  WarningCircle,
} from "@phosphor-icons/react";
import {
  Button,
  Popover,
  PopoverPopup,
  PopoverPortal,
  PopoverPositioner,
  PopoverTrigger,
  Tooltip,
  TooltipProvider,
} from "@/components/ui";
import { useApp } from "@/hooks/useAppData";
import { useGame } from "@/hooks/useGame";
import type { MissionState, WindowDay } from "@/lib/game";
import { useI18n, type Key, type Lang } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { BossEntity } from "./BossEntity";
import { CelebrationBanner } from "./CelebrationBanner";
import { CoachCard } from "./CoachCard";
import { FlameIcon } from "./FlameIcon";
import { GameOnboardingDialog } from "./GameOnboardingDialog";
import { InsightsCard } from "./InsightsCard";

export interface TodayViewProps {
  onOpenPlaylists: () => void;
  onOpenManualSession: () => void;
  className?: string;
}

const WEEKDAY_LABELS: Record<Lang, readonly string[]> = {
  pt: ["D", "S", "T", "Q", "Q", "S", "S"],
  en: ["S", "M", "T", "W", "T", "F", "S"],
};

function formatDayShort(dayKey: string, lang: Lang): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dayKey);
  if (!m) return dayKey;
  const d = m[3];
  const mo = m[2];
  return lang === "pt" ? `${d}/${mo}` : `${mo}/${d}`;
}

function weekdayInitial(dayKey: string, lang: Lang): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dayKey);
  if (!m) return "";
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12));
  return WEEKDAY_LABELS[lang][dt.getUTCDay()] ?? "";
}

function formatMissionText(
  mission: MissionState,
  t: (key: Key, params?: Record<string, string | number>) => string,
): { title: string; progressText: string } {
  const params: Record<string, string | number> = {};
  for (const [k, v] of Object.entries(mission.params)) {
    params[k] = k === "rate" ? Math.round(v * 100) : v;
  }
  const title = t(mission.i18nKey as Key, params);

  const { current, target } = mission.progress;
  let progressText: string;
  if ("rate" in mission.params) {
    progressText = `${Math.round(current * 100)}% / ${Math.round(target * 100)}%`;
  } else if ("minutes" in mission.params) {
    progressText = `${current.toFixed(1)} / ${target} min`;
  } else {
    progressText = `${Math.min(Math.round(current), target)} / ${target}`;
  }
  return { title, progressText };
}

export function TodayView({
  onOpenPlaylists,
  onOpenManualSession,
  className,
}: TodayViewProps) {
  const { t, lang } = useI18n();
  const { appData } = useApp();
  const {
    loaded,
    state,
    settings,
    uiPrefs,
    trainerPath,
    autostart,
    isPausedNow,
    pausedUntilDayKey,
    canSwapMission,
    celebration,
    launching,
    lastLaunchError,
    nextScenarioKey,
    effectiveMotion,
    trainNow,
    clearLaunchError,
    dismissCelebration,
    swapTodayMission,
    pauseForDays,
    resumeFromPause,
    updatePlan,
    skipOnboarding,
    toggleSound,
    toggleMotion,
    toggleReminders,
  } = useGame();

  const [planDialogOpen, setPlanDialogOpen] = useState(false);
  const [pauseMenuOpen, setPauseMenuOpen] = useState(false);

  const showFirstLaunchOnboarding = loaded && !uiPrefs.onboardingCompleted;
  const dialogOpen = showFirstLaunchOnboarding || planDialogOpen;

  const hasPlaylists = appData.playlists.length > 0;
  const runsToday = state.today.countingRuns;
  const remainingForSession = Math.max(0, 3 - runsToday);

  // Single cue line tailored to the user's current moment (warm, calm, never shaming)
  const cueLine = useMemo(() => {
    if (isPausedNow && pausedUntilDayKey) {
      return t("today.cuePaused", { date: formatDayShort(pausedUntilDayKey, lang) });
    }
    if (state.today.ready) {
      return state.today.suggestStop ? t("today.ctaStopSub") : t("today.ctaReadySub");
    }
    if (state.boss.defeated && runsToday === 0) {
      return t("today.cueBossDefeated");
    }
    if (runsToday === 0 && state.missedStreakBeforeToday >= 2) {
      return t("today.cueComeback");
    }
    if (runsToday > 0 && runsToday < 3) {
      return remainingForSession === 1
        ? t("today.cueFloor", { n: 1 })
        : t("today.cueFloorPlural", { n: remainingForSession });
    }
    if (!state.boss.defeated && state.boss.hpRemaining <= 3) {
      return t("today.cueBossAlmost");
    }
    if (uiPrefs.routineCue.trim().length > 0) {
      return t("today.cueRoutine", { cue: uiPrefs.routineCue.trim() });
    }
    return t("today.cueFresh");
  }, [
    isPausedNow,
    pausedUntilDayKey,
    lang,
    state.today.ready,
    state.today.suggestStop,
    state.boss.defeated,
    state.boss.hpRemaining,
    state.missedStreakBeforeToday,
    runsToday,
    remainingForSession,
    uiPrefs.routineCue,
    t,
  ]);

  const xpSpan = state.xp.xpIntoLevel + state.xp.xpToNextLevel;
  const xpRatio = xpSpan > 0 ? Math.min(1, state.xp.xpIntoLevel / xpSpan) : 0;

  const missionDisplay = useMemo(
    () => formatMissionText(state.mission, t),
    [state.mission, t],
  );

  const hitEvent = useMemo(
    () =>
      celebration && celebration.diff.bossDamageDealt > 0
        ? { id: celebration.id, damage: celebration.diff.bossDamageDealt }
        : null,
    [celebration],
  );

  // Show clear trainer notice when launch failed OR user skipped setup with no trainer configured
  const showTrainerNotice =
    lastLaunchError !== null || (loaded && !trainerPath && uiPrefs.onboardingCompleted);

  const noticeTitleKey: Key =
    lastLaunchError === "not_found"
      ? "today.notFoundTitle"
      : lastLaunchError === "failed"
        ? "today.launchFailedTitle"
        : "today.notConfiguredTitle";

  const noticeDescKey: Key =
    lastLaunchError === "not_found"
      ? "today.notFoundDesc"
      : lastLaunchError === "failed"
        ? "today.launchFailedDesc"
        : "today.notConfiguredDesc";

  return (
    <TooltipProvider>
      <div className={cn("flex flex-col gap-3.5 pb-2", className)}>
        {/* Non-blocking Post-Run Celebration */}
        <CelebrationBanner
          celebration={celebration}
          soundEnabled={uiPrefs.soundEnabled}
          motionEnabled={effectiveMotion}
          onDismiss={dismissCelebration}
        />

        {/* 1. HERO ARENA STAGE — One dominant button, Weekly Boss (12 HP), One cue line */}
        <section
          aria-label={t("today.tabLabel")}
          className={cn(
            "liquid-surface liquid-interactive p-5 sm:p-6 overflow-hidden",
            state.today.ready && "border-emerald-edge/60",
          )}
        >
          {/* Subtle atmospheric top sheen */}
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 top-0 h-px"
            style={{
              background: state.today.ready
                ? "linear-gradient(90deg, transparent, rgb(var(--emerald-rgb) / 0.65), transparent)"
                : "linear-gradient(90deg, transparent, rgb(var(--score-rgb) / 0.65), transparent)",
            }}
          />

          <div className="grid grid-cols-1 md:grid-cols-12 gap-5 items-stretch">
            {/* Left Stage: Cue + Dominant CTA */}
            <div className="md:col-span-7 flex flex-col justify-between gap-5 min-w-0">
              {/* Quiet top session progress + routine tag */}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2.5">
                  <div
                    className="flex items-center gap-1.5"
                    aria-label={t("today.sessionPips", { n: Math.min(runsToday, 3) })}
                  >
                    {[0, 1, 2].map((idx) => {
                      const done = runsToday > idx;
                      return (
                        <span
                          key={idx}
                          className={cn(
                            "h-2.5 w-6 rounded-full transition-all duration-300",
                            done
                              ? idx === 0
                                ? "bg-emerald shadow-[0_0_10px_rgb(var(--emerald-rgb)/0.55)]"
                                : "bg-score shadow-[0_0_10px_rgb(var(--score-rgb)/0.5)]"
                              : "bg-white/[0.08] border border-white/[0.08]",
                          )}
                        />
                      );
                    })}
                  </div>
                  <span className="text-xs font-mono tabular text-text-secondary">
                    {t("today.sessionPips", { n: Math.min(runsToday, 3) })}
                  </span>
                </div>

                <div className="flex items-center gap-2">
                  {isPausedNow && pausedUntilDayKey ? (
                    <button
                      type="button"
                      onClick={() => void resumeFromPause()}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-amber-soft text-amber border border-amber-edge text-[11px] font-medium cursor-pointer press"
                    >
                      <Pause size={11} weight="fill" />
                      <span>
                        {t("today.controls.pausedBadge", {
                          date: formatDayShort(pausedUntilDayKey, lang),
                        })}
                      </span>
                      <span className="underline underline-offset-2 ml-0.5">
                        {t("today.controls.resume")}
                      </span>
                    </button>
                  ) : (
                    uiPrefs.routineCue.trim() && (
                      <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full liquid-well text-[11px] text-text-secondary max-w-[230px] truncate">
                        <span className="truncate">
                          {t("today.routineTag", { cue: uiPrefs.routineCue.trim() })}
                        </span>
                        {settings.reminderTimeLocal && (
                          <span className="font-mono tabular text-text-faint shrink-0">
                            · {settings.reminderTimeLocal}
                          </span>
                        )}
                      </span>
                    )
                  )}
                </div>
              </div>

              {/* Main Cue + Dominant Button */}
              <div className="space-y-5 my-auto py-1">
                {state.today.ready ? (
                  /* Calm, satisfying "Pronto por hoje" state after 3 runs */
                  <div className="space-y-4">
                    <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-emerald-soft text-emerald border border-emerald-edge text-xs font-semibold">
                      <CheckCircle size={15} weight="fill" />
                      <span>{t("today.ctaReadyTitle")}</span>
                    </div>

                    <div className="space-y-1.5">
                      <h1 className="text-2xl sm:text-[28px] font-semibold tracking-tight text-text-main leading-tight">
                        {t("today.ctaReadyTitle")}
                      </h1>
                      <p className="text-sm text-text-secondary max-w-[42ch] leading-relaxed">
                        {cueLine}
                      </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-3 pt-1">
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        loading={launching}
                        icon={<Play size={13} weight="fill" />}
                        onClick={() => void trainNow()}
                        className="rounded-full px-4"
                      >
                        {t("today.ctaMoreOne")}
                      </Button>
                    </div>
                  </div>
                ) : (
                  /* Active invitation: one cue line + one dominant button */
                  <div className="space-y-5">
                    <h1 className="text-xl sm:text-[26px] font-semibold tracking-tight text-text-main leading-snug max-w-[30ch]">
                      {cueLine}
                    </h1>

                    <div className="relative inline-flex flex-col items-start gap-2 w-full sm:w-auto">
                      {/* Ambient breathing halo behind the primary game button */}
                      <div
                        aria-hidden="true"
                        className={cn(
                          "pointer-events-none absolute -inset-1.5 rounded-[22px] blur-lg",
                          effectiveMotion && "cta-halo",
                        )}
                        style={{
                          background:
                            "radial-gradient(60% 80% at 50% 50%, rgb(var(--score-rgb) / 0.42), transparent 80%)",
                        }}
                      />

                      <button
                        type="button"
                        disabled={launching}
                        onClick={() => void trainNow()}
                        className={cn(
                          "group relative z-10 inline-flex items-center justify-center gap-3.5 w-full sm:w-auto sm:min-w-[310px] min-h-[64px] sm:min-h-[68px] px-7 py-4 rounded-[18px]",
                          "bg-score text-base font-bold text-base sm:text-lg tracking-tight cursor-pointer select-none overflow-hidden",
                          "shadow-[inset_0_1px_1px_rgba(255,255,255,0.6),0_10px_28px_-6px_rgb(var(--score-rgb)/0.6)]",
                          "hover:brightness-105 hover:shadow-[inset_0_1px_1px_rgba(255,255,255,0.75),0_14px_34px_-6px_rgb(var(--score-rgb)/0.72)]",
                          "transition-[transform,filter,box-shadow] duration-150 ease-out active:scale-[0.97] disabled:opacity-60 disabled:pointer-events-none focus-visible:outline-none",
                        )}
                      >
                        {/* Specular hover sheen */}
                        <span
                          aria-hidden="true"
                          className="pointer-events-none absolute inset-0 -translate-x-full bg-gradient-to-r from-transparent via-white/30 to-transparent transition-transform duration-500 ease-out group-hover:translate-x-full"
                        />
                        <span className="relative z-10 flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-black/15">
                          <Play size={18} weight="fill" className="translate-x-[1px]" />
                        </span>
                        <span className="relative z-10">
                          {launching
                            ? t("today.ctaLaunching")
                            : runsToday === 0
                              ? t("today.ctaPrimary")
                              : t("today.ctaContinue")}
                        </span>
                      </button>

                      {trainerPath && (
                        <span className="text-[11px] text-text-faint pl-1 truncate max-w-full">
                          {t("today.nextDrillLabel", { name: t(`today.drill.${nextScenarioKey}`) })}
                        </span>
                      )}
                    </div>
                  </div>
                )}
              </div>

              {/* Clear notice + fallback when openVaim is not configured / launch failed */}
              {showTrainerNotice && (
                <div
                  role="status"
                  className={cn(
                    "liquid-well px-3.5 py-3 flex flex-col gap-2.5 border",
                    lastLaunchError ? "border-amber-edge/60" : "border-glass-edge",
                  )}
                >
                  <div className="flex items-start gap-2.5">
                    <WarningCircle
                      size={16}
                      weight="duotone"
                      className={cn(
                        "shrink-0 mt-0.5",
                        lastLaunchError ? "text-amber" : "text-score",
                      )}
                    />
                    <div className="min-w-0">
                      <div className="text-xs font-semibold text-text-main">
                        {t(noticeTitleKey)}
                      </div>
                      <p className="text-[11px] text-text-secondary leading-snug mt-0.5">
                        {t(noticeDescKey)}
                      </p>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 pl-6">
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      icon={<FolderOpen size={13} />}
                      onClick={() => {
                        clearLaunchError();
                        setPlanDialogOpen(true);
                      }}
                    >
                      {t("today.configureOpenVaim")}
                    </Button>
                    {hasPlaylists && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        icon={<PlaylistIcon size={13} />}
                        onClick={onOpenPlaylists}
                      >
                        {t("today.fallbackPlaylist")}
                      </Button>
                    )}
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      icon={<Plus size={13} />}
                      onClick={onOpenManualSession}
                    >
                      {t("today.fallbackManual")}
                    </Button>
                  </div>
                </div>
              )}
            </div>

            {/* Right Stage: Weekly Boss (12 HP) */}
            <BossEntity
              boss={state.boss}
              motionEnabled={effectiveMotion}
              hitEvent={hitEvent}
              className="md:col-span-5"
            />
          </div>
        </section>

        {/* 2. QUIET SECONDARY STRIP — 7-day flame & shield, Level & XP, Today's Mission */}
        <div className="grid grid-cols-1 md:grid-cols-12 gap-3.5">
          {/* 2a. X of the last 7 days + Flame + Shield */}
          <section
            aria-label={t("today.habit.title")}
            className="md:col-span-5 liquid-surface liquid-interactive p-4 flex flex-col justify-between gap-3.5"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <FlameIcon tier={state.flameTier} motionEnabled={effectiveMotion} />
                <div className="min-w-0">
                  <div className="text-[11px] text-text-faint font-medium leading-tight">
                    {t("today.habit.title")}
                  </div>
                  <div className="flex items-baseline gap-2 flex-wrap">
                    <span className="text-base lg:text-lg font-semibold font-mono tabular text-text-main leading-tight whitespace-nowrap">
                      {t("today.habit.of7", { x: state.xOf7 })}
                    </span>
                    <span
                      className={cn(
                        "text-[11px] font-medium whitespace-nowrap",
                        state.goalMet ? "text-emerald" : "text-text-faint",
                      )}
                    >
                      {state.goalMet
                        ? t("today.habit.goalMet")
                        : t("today.habit.goal", { goal: state.weeklyGoal })}
                    </span>
                  </div>
                </div>
              </div>

              {/* Shield status pill */}
              <Tooltip side="top" sideOffset={6} content={t("today.habit.shieldHint")}>
                <div
                  className={cn(
                    "shrink-0 inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] font-medium border",
                    state.shieldAvailable
                      ? "bg-score-soft text-score border-glass-edge-strong"
                      : "liquid-well text-text-secondary border-glass-edge",
                  )}
                >
                  {state.shieldAvailable ? (
                    <ShieldCheck size={13} weight="fill" />
                  ) : (
                    <Shield size={12} weight="duotone" />
                  )}
                  <span className="whitespace-nowrap">
                    {state.shieldAvailable
                      ? t("today.habit.shieldReady")
                      : t("today.habit.shieldRecharging", {
                          n: state.shieldRechargeTrainedDays,
                        })}
                  </span>
                </div>
              </Tooltip>
            </div>

            {/* 7-day tactile strip (shield days clearly distinct from trained days) */}
            <div className="grid grid-cols-7 gap-1.5">
              {state.window.map((day: WindowDay) => {
                const isToday = day.dayKey === state.todayKey;
                const statusLabel = day.trained
                  ? t("today.habit.dayTrained")
                  : day.shieldCovered
                    ? t("today.habit.dayShield")
                    : isToday
                      ? t("today.habit.dayToday")
                      : t("today.habit.dayOpen");
                return (
                  <Tooltip
                    key={day.dayKey}
                    side="bottom"
                    sideOffset={6}
                    content={`${formatDayShort(day.dayKey, lang)} · ${statusLabel}`}
                  >
                    <div
                      aria-label={`${formatDayShort(day.dayKey, lang)} ${statusLabel}`}
                      className="flex flex-col items-center gap-1"
                    >
                      <div
                        className={cn(
                          "flex h-8 w-full items-center justify-center rounded-[10px] border transition-colors",
                          day.trained
                            ? "bg-emerald-soft border-emerald-edge text-emerald"
                            : day.shieldCovered
                              ? "bg-score-soft border-glass-edge-strong text-score"
                              : isToday
                                ? "liquid-well border-score/60 text-text-secondary"
                                : "liquid-well border-white/[0.05] text-text-faint/60",
                        )}
                      >
                        {day.trained ? (
                          <Check size={13} weight="bold" />
                        ) : day.shieldCovered ? (
                          <Shield size={13} weight="fill" />
                        ) : (
                          <span
                            className={cn(
                              "h-1.5 w-1.5 rounded-full",
                              isToday ? "bg-score/80" : "bg-white/15",
                            )}
                          />
                        )}
                      </div>
                      <span
                        className={cn(
                          "text-[10px] font-mono leading-none",
                          isToday ? "text-text-main font-semibold" : "text-text-faint",
                        )}
                      >
                        {weekdayInitial(day.dayKey, lang)}
                      </span>
                    </div>
                  </Tooltip>
                );
              })}
            </div>
          </section>

          {/* 2b. XP & Level */}
          <section
            aria-label={t("today.xp.title")}
            className="md:col-span-3 liquid-surface liquid-interactive p-4 flex flex-col justify-between gap-3"
          >
            <div className="flex items-start justify-between gap-2">
              <div>
                <div className="text-[11px] text-text-faint font-medium">
                  {t("today.xp.title")}
                </div>
                <div className="mt-0.5 text-lg font-semibold text-text-main leading-tight">
                  {t("today.xp.level", { level: state.xp.level })}
                </div>
              </div>
              <span className="px-2.5 py-1 rounded-full liquid-well text-xs font-mono tabular font-semibold text-score">
                {t("today.xp.total", { xp: state.xp.total.toLocaleString() })}
              </span>
            </div>

            <div className="space-y-1.5">
              <div
                role="progressbar"
                aria-label={t("today.xp.level", { level: state.xp.level })}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={Math.round(xpRatio * 100)}
                className="h-2 w-full rounded-full bg-white/[0.07] overflow-hidden"
              >
                <div
                  className="h-full rounded-full bg-score transition-[width] duration-300 ease-out"
                  style={{ width: `${Math.max(4, Math.round(xpRatio * 100))}%` }}
                />
              </div>
              <div className="text-[11px] text-text-faint font-mono tabular">
                {t("today.xp.toNext", {
                  xp: state.xp.xpToNextLevel,
                  next: state.xp.level + 1,
                })}
              </div>
            </div>
          </section>

          {/* 2c. Today's Mission + One Free Swap */}
          <section
            aria-label={t("today.mission.title")}
            className={cn(
              "md:col-span-4 liquid-surface liquid-interactive p-4 flex flex-col justify-between gap-3",
              state.mission.done && "border-emerald-edge/60",
            )}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-[11px] font-medium text-text-faint">
                <Target
                  size={13}
                  weight="duotone"
                  className={state.mission.done ? "text-emerald" : "text-score"}
                />
                <span>{t("today.mission.title")}</span>
              </div>

              {state.mission.done ? (
                <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald">
                  <CheckCircle size={13} weight="fill" />
                  {t("today.mission.done")}
                </span>
              ) : canSwapMission ? (
                <Tooltip side="top" sideOffset={6} content={t("today.mission.swapHint")}>
                  <button
                    type="button"
                    onClick={() => void swapTodayMission()}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full liquid-well text-[11px] text-text-secondary hover:text-text-main cursor-pointer press focus-visible:outline-none"
                  >
                    <ArrowsClockwise size={11} weight="bold" />
                    <span>{t("today.mission.swap")}</span>
                  </button>
                </Tooltip>
              ) : (
                <span className="text-[11px] font-mono tabular text-text-faint">
                  {state.mission.swapped
                    ? t("today.mission.swapUsed")
                    : t("today.mission.reward")}
                </span>
              )}
            </div>

            <p className="text-xs sm:text-[13px] font-medium text-text-main leading-snug">
              {missionDisplay.title}
            </p>

            <div className="space-y-1.5">
              <div
                role="progressbar"
                aria-label={missionDisplay.title}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={Math.round(state.mission.progress.ratio * 100)}
                className="h-2 w-full rounded-full bg-white/[0.07] overflow-hidden"
              >
                <div
                  className={cn(
                    "h-full rounded-full transition-[width] duration-300 ease-out",
                    state.mission.done ? "bg-emerald" : "bg-score",
                  )}
                  style={{
                    width: `${Math.round(state.mission.progress.ratio * 100)}%`,
                  }}
                />
              </div>
              <div className="flex items-center justify-between text-[11px] font-mono tabular text-text-faint">
                <span>{missionDisplay.progressText}</span>
                {!state.mission.done && <span>{t("today.mission.reward")}</span>}
              </div>
            </div>
          </section>
        </div>

        {/* 3. CONTEXTUAL CARDS (hidden until there is real data) */}
        <CoachCard
          coach={state.coach}
          launching={launching}
          onStartSuggestedDrill={(key) => void trainNow(key)}
        />

        <InsightsCard insights={state.insights} />

        {/* 4. QUIET UTILITY CONTROLS (Plan, Pause 1/7/30d, Sound, Motion, Reminders) */}
        <footer className="flex flex-wrap items-center justify-between gap-2 pt-1 text-[11px] text-text-secondary">
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => setPlanDialogOpen(true)}
              className="inline-flex items-center gap-1.5 h-8 px-3 rounded-full liquid-well hover:text-text-main transition-colors cursor-pointer press focus-visible:outline-none"
            >
              <SlidersHorizontal size={13} weight="bold" />
              <span>{t("today.controls.plan")}</span>
            </button>

            {isPausedNow && pausedUntilDayKey ? (
              <button
                type="button"
                onClick={() => void resumeFromPause()}
                className="inline-flex items-center gap-1.5 h-8 px-3 rounded-full bg-amber-soft text-amber border border-amber-edge cursor-pointer press focus-visible:outline-none"
              >
                <ArrowCounterClockwise size={13} weight="bold" />
                <span>{t("today.controls.resume")}</span>
              </button>
            ) : (
              <Popover open={pauseMenuOpen} onOpenChange={setPauseMenuOpen}>
                <PopoverTrigger
                  render={
                    <button
                      type="button"
                      className="inline-flex items-center gap-1.5 h-8 px-3 rounded-full liquid-well hover:text-text-main transition-colors cursor-pointer press focus-visible:outline-none"
                    />
                  }
                >
                  <Pause size={13} weight="bold" />
                  <span>{t("today.controls.pause")}</span>
                </PopoverTrigger>
                <PopoverPortal>
                  <PopoverPositioner side="top" align="start" sideOffset={8}>
                    <PopoverPopup className="liquid-float w-60 p-2.5 shadow-float space-y-2">
                      <p className="px-2 pt-0.5 text-[11px] text-text-secondary leading-snug">
                        {t("today.controls.pauseDesc")}
                      </p>
                      <div className="flex flex-col gap-1">
                        {([1, 7, 30] as const).map((days) => (
                          <button
                            key={days}
                            type="button"
                            onClick={() => {
                              void pauseForDays(days);
                              setPauseMenuOpen(false);
                            }}
                            className="w-full text-left px-2.5 py-1.5 rounded-control text-xs text-text-main hover:bg-surface-hover transition-colors cursor-pointer press"
                          >
                            {t(`today.controls.pause${days}` as Key)}
                          </button>
                        ))}
                      </div>
                    </PopoverPopup>
                  </PopoverPositioner>
                </PopoverPortal>
              </Popover>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              aria-pressed={uiPrefs.soundEnabled}
              onClick={() => void toggleSound()}
              className={cn(
                "inline-flex items-center gap-1.5 h-8 px-3 rounded-full border transition-colors cursor-pointer press focus-visible:outline-none",
                uiPrefs.soundEnabled
                  ? "liquid-well border-glass-edge text-text-main"
                  : "liquid-well border-transparent text-text-faint",
              )}
            >
              {uiPrefs.soundEnabled ? <SpeakerHigh size={13} /> : <SpeakerSlash size={13} />}
              <span>
                {uiPrefs.soundEnabled
                  ? t("today.controls.soundOn")
                  : t("today.controls.soundOff")}
              </span>
            </button>

            <button
              type="button"
              aria-pressed={uiPrefs.motionEnabled}
              onClick={() => void toggleMotion()}
              className={cn(
                "inline-flex items-center gap-1.5 h-8 px-3 rounded-full border transition-colors cursor-pointer press focus-visible:outline-none",
                uiPrefs.motionEnabled
                  ? "liquid-well border-glass-edge text-text-main"
                  : "liquid-well border-transparent text-text-faint",
              )}
            >
              <Sparkle size={13} />
              <span>
                {uiPrefs.motionEnabled
                  ? t("today.controls.motionOn")
                  : t("today.controls.motionOff")}
              </span>
            </button>

            <button
              type="button"
              aria-pressed={settings.remindersEnabled}
              onClick={() => void toggleReminders()}
              className={cn(
                "inline-flex items-center gap-1.5 h-8 px-3 rounded-full border transition-colors cursor-pointer press focus-visible:outline-none",
                settings.remindersEnabled
                  ? "liquid-well border-glass-edge text-text-main"
                  : "liquid-well border-transparent text-text-faint",
              )}
            >
              {settings.remindersEnabled ? <Bell size={13} /> : <BellSlash size={13} />}
              <span>
                {settings.remindersEnabled
                  ? t("today.controls.remindersOn")
                  : t("today.controls.remindersOff")}
              </span>
            </button>
          </div>
        </footer>

        {/* 30-Second Onboarding / Plan Editor */}
        <GameOnboardingDialog
          open={dialogOpen}
          isFirstLaunch={showFirstLaunchOnboarding}
          initialRoutineCue={uiPrefs.routineCue}
          initialTime={settings.reminderTimeLocal}
          initialWeeklyGoal={settings.weeklyGoal}
          initialRemindersEnabled={settings.remindersEnabled}
          initialAutostart={autostart}
          initialTrainerPath={trainerPath}
          onSave={updatePlan}
          onSkip={skipOnboarding}
          onClose={() => setPlanDialogOpen(false)}
        />
      </div>
    </TooltipProvider>
  );
}

export default TodayView;
