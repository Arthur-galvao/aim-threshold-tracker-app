import { useEffect, useMemo, useState } from "react";
import {
  Check,
  CheckCircle,
  Copy,
  Diamond,
  Play,
  Sparkle,
  WarningCircle,
  X,
} from "@phosphor-icons/react";
import { Switch, Tooltip, TooltipProvider } from "@/components/ui";
import { useApp } from "@/hooks/useAppData";
import { useLoop } from "@/hooks/useLoop";
import { useMatches } from "@/hooks/useMatches";
import {
  computeFirstShotFocus,
  type FirstShotFocus,
  type LoopDay,
  type LoopRound,
  type ShotVerdict,
} from "@/lib/loop";
import { useI18n, type Key, type Lang } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { LoopBossCard } from "./LoopBossCard";

export interface TodayViewProps {
  animationsActive?: boolean;
  className?: string;
}

const WEEKDAY_LABELS: Record<Lang, readonly string[]> = {
  pt: ["D", "S", "T", "Q", "Q", "S", "S"],
  en: ["S", "M", "T", "W", "T", "F", "S"],
};

function weekdayInitial(dayKey: string, lang: Lang): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dayKey);
  if (!m) return "";
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12));
  return WEEKDAY_LABELS[lang][dt.getUTCDay()] ?? "";
}

function formatDayShort(dayKey: string, lang: Lang): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dayKey);
  if (!m) return dayKey;
  return lang === "pt" ? `${m[3]}/${m[2]}` : `${m[2]}/${m[3]}`;
}

function formatClock(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

function formatMinutes(ms: number, lang: Lang): string {
  const mins = ms / 60_000;
  const val = mins >= 10 ? Math.round(mins).toString() : mins.toFixed(1);
  return lang === "pt" ? val.replace(".", ",") : val;
}

function formatScore(score: number, lang: Lang): string {
  const rounded = Math.round(score);
  return rounded.toLocaleString(lang === "pt" ? "pt-BR" : "en-US");
}

function formatPoints(value01: number, lang: Lang): string {
  const pts = Math.max(0, value01 * 100);
  const str = pts.toFixed(1);
  return lang === "pt" ? str.replace(".", ",") : str;
}

function formatCoachSentence(
  shots: ShotVerdict,
  lang: Lang,
  t: (key: Key, params?: Record<string, string | number>) => string,
): string {
  if (shots.kind === "insufficient") {
    return t("loop.coach.insufficient", { needed: shots.needed });
  }
  const pts = formatPoints(shots.movementCeiling.value, lang);
  if (shots.kind === "aim") {
    return t("loop.coach.aim", { pts });
  }
  if (shots.kind === "movement") {
    return t("loop.coach.movement", { pts });
  }
  return t("loop.coach.unclear", { n: shots.firstShots, pts });
}

/** Best score per scenario: bars compare a round with the person's own best there. */
function bestScores(rounds: readonly LoopRound[]): Map<string, number> {
  const best = new Map<string, number>();
  for (const r of rounds) {
    const key = `${r.trainer}\n${r.scenarioKey}`;
    if (r.score > (best.get(key) ?? 0)) best.set(key, r.score);
  }
  return best;
}

function RoundBarStrip({
  rounds,
  best,
  recordIds,
  recentRoundIds,
  targetReached,
  animationsActive,
  waitingLabel,
}: {
  rounds: readonly LoopRound[];
  best: ReadonlyMap<string, number>;
  recordIds: ReadonlySet<string>;
  recentRoundIds: ReadonlySet<string>;
  targetReached: boolean;
  animationsActive: boolean;
  waitingLabel: string;
}) {
  // Show up to the latest 48 rounds so bars stay readable from 2-3 m on a 2nd monitor.
  const visible = rounds.length > 48 ? rounds.slice(rounds.length - 48) : rounds;

  if (visible.length === 0) {
    return (
      <div className="h-24 lg:h-28 short:!h-16 rounded-control liquid-well px-4 flex items-center justify-center">
        <span className="text-sm font-medium text-text-secondary">{waitingLabel}</span>
      </div>
    );
  }

  return (
    <div
      className="h-24 lg:h-28 short:!h-16 rounded-control liquid-well px-3.5 pt-5 short:!pt-3 pb-2.5 short:!pb-2 flex items-end gap-1.5 overflow-hidden"
      aria-label={`${rounds.length}`}
    >
      {visible.map((round) => {
        const isRecord = recordIds.has(round.id);
        const isNew = recentRoundIds.has(round.id);
        const top = best.get(`${round.trainer}\n${round.scenarioKey}`) ?? 0;
        const ratio = Math.max(0.12, top > 0 ? Math.min(1, round.score / top) : 0);
        const pct = Math.round(ratio * 100);
        return (
          <div
            key={round.id}
            className="relative flex-1 min-w-[6px] max-w-[26px] h-full flex flex-col justify-end items-center"
          >
            {isRecord && (
              <span
                aria-hidden="true"
                className="mb-1 text-amber drop-shadow-[0_0_6px_rgb(var(--amber-rgb)/0.8)] shrink-0"
              >
                <Diamond size={10} weight="fill" />
              </span>
            )}
            <div
              className={cn(
                "w-full rounded-t-[5px] rounded-b-[2px] transition-[height,background-color] duration-300 ease-out",
                isNew && animationsActive && "live-bar-enter",
                isRecord
                  ? "bg-amber ring-1 ring-white/55 shadow-[0_0_16px_rgb(var(--amber-rgb)/0.7)]"
                  : targetReached
                    ? "bg-emerald/85 shadow-[0_0_10px_rgb(var(--emerald-rgb)/0.35)]"
                    : "bg-score/85 shadow-[0_0_10px_rgb(var(--score-rgb)/0.35)]",
              )}
              style={{ height: `${pct}%` }}
            />
          </div>
        );
      })}
    </div>
  );
}

/** Scene name that copies on click: AimPro cannot be told to open a scene. */
function SceneName({ name }: { name: string }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const id = window.setTimeout(() => setCopied(false), 1800);
    return () => window.clearTimeout(id);
  }, [copied]);
  const label = t(copied ? "loop.focus.copied" : "loop.focus.copy");
  return (
    <button
      type="button"
      title={label}
      aria-label={`${name}. ${label}`}
      onClick={() => {
        navigator.clipboard.writeText(name).then(() => setCopied(true), () => setCopied(false));
      }}
      className="press inline-flex items-center gap-2 min-w-0 max-w-full px-3.5 py-1.5 rounded-full bg-score-soft border border-score/60 text-[15px] font-semibold text-text-main hover:border-score focus-visible:outline-2 focus-visible:outline-score"
    >
      <span className="truncate tracking-normal">{name}</span>
      {copied ? (
        <Check weight="bold" className="size-4 shrink-0 text-emerald" />
      ) : (
        <Copy className="size-4 shrink-0 text-text-secondary" />
      )}
    </button>
  );
}

/** First shot today against the usual on the same scenes, plus when to change scene. */
function FirstShotLine({ focus }: { focus: FirstShotFocus }) {
  const { t } = useI18n();
  const pct = (v: number) => `${Math.round(v * 100)}%`;
  const hasRate = focus.rate !== null && focus.verdict !== "collecting";
  if (!hasRate && !focus.rotate) return null;
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5">
      {hasRate && (
        <div className="flex items-baseline gap-2.5 font-mono tabular">
          <span className="font-sans text-[16px] sm:text-lg font-semibold text-text-secondary">
            {t("loop.focus.label")}
          </span>
          <span
            className={cn(
              "text-3xl sm:text-4xl short:!text-2xl font-bold",
              focus.verdict === "up" ? "text-emerald" : "text-text-main",
            )}
          >
            {pct(focus.rate!)}
          </span>
          <span className="font-sans text-[15px] text-text-secondary">
            {t(`loop.focus.${focus.verdict}` as Key, { usual: pct(focus.usual ?? 0) })}
          </span>
        </div>
      )}
      {focus.rotate && focus.next && (
        <div className="flex items-center gap-2.5 min-w-0 max-w-full">
          <span className="shrink-0 text-[15px] font-semibold text-text-main">{t("loop.focus.rotate")}</span>
          <SceneName name={focus.next.scenarioName} />
        </div>
      )}
    </div>
  );
}

export function TodayView({ animationsActive = true, className }: TodayViewProps) {
  const { t, lang } = useI18n();
  const { clearAllData } = useApp();
  const {
    state,
    rounds,
    settings,
    isLive,
    isDemoData,
    autostart,
    autostartDismissed,
    dismissAutostartCard,
    toggleAutostart,
    launching,
    launchError,
    launchAimpro,
    launchValorant,
    recentRoundIds,
    hitEvent,
  } = useLoop();

  const { today, boss, last7, trainedIn7, weeklyGoal, shots } = state;
  const mode: "idle" | "live" | "done" = isLive
    ? "live"
    : today.counted
      ? "done"
      : "idle";

  const recordIds = useMemo(
    () => new Set(today.records.map((r) => r.roundId)),
    [today.records],
  );

  const best = useMemo(() => bestScores(rounds), [rounds]);

  const { focus: matchFocus } = useMatches();
  const weak = matchFocus.rows.find((r) => r.skill === matchFocus.weakest);
  const focus = useMemo(() => computeFirstShotFocus(rounds, today.rounds), [rounds, today.rounds]);

  const lastRecord = today.records.length > 0 ? today.records[today.records.length - 1]! : null;

  const idleSentence = useMemo(() => {
    if (today.activeMs > 0 && today.activeMs < 60_000) {
      const remainingSec = Math.max(1, Math.ceil((60_000 - today.activeMs) / 1000));
      return t("loop.idle.sentenceAlmost", { sec: remainingSec });
    }
    if (rounds.length === 0) {
      return t("loop.idle.sentenceFirst", { min: settings.targetMinutes });
    }
    return t("loop.idle.sentence", { min: settings.targetMinutes });
  }, [today.activeMs, rounds.length, settings.targetMinutes, t]);

  const coachSentence = useMemo(
    () => formatCoachSentence(shots, lang, t),
    [shots, lang, t],
  );

  const errorMessage = useMemo(() => {
    if (!launchError) return null;
    if (launchError === "not_found") return t("loop.error.not_found");
    if (launchError === "valorant_running") return t("loop.error.valorant_running");
    if (launchError === "aimpro_still_open") return t("loop.error.aimpro_still_open");
    return t("loop.error.failed");
  }, [launchError, t]);

  const showDemoBar = isDemoData && mode !== "live";
  const showAutostartBar = !autostart && !autostartDismissed && mode !== "live";
  const targetHitInLive = mode === "live" && today.targetReached;
  const goalMet = trainedIn7 >= weeklyGoal;

  return (
    <TooltipProvider>
      <div
        className={cn(
          "h-full min-h-0 flex flex-col justify-center gap-2.5 max-w-[1180px] mx-auto w-full",
          className,
        )}
      >
        {/* One-line demo data notice (never clears by itself) */}
        {showDemoBar && (
          <div
            role="status"
            className="shrink-0 liquid-surface px-4 py-2 rounded-full flex items-center justify-between gap-3 border-amber-edge/50"
          >
            <div className="flex items-center gap-2 text-xs text-text-secondary min-w-0">
              <Sparkle size={14} weight="duotone" className="text-amber shrink-0" />
              <span className="truncate">{t("loop.demo.notice")}</span>
            </div>
            <button
              type="button"
              onClick={() => {
                if (window.confirm(t("settings.clearConfirm"))) {
                  void clearAllData();
                }
              }}
              className="shrink-0 text-xs font-semibold text-text-main hover:text-amber transition-colors cursor-pointer underline underline-offset-4 press"
            >
              {t("loop.demo.remove")}
            </button>
          </div>
        )}

        {/* ONE UNIFIED STAGE COMPOSITION (Idle / Live / Done) */}
        <section
          aria-label={t("nav.today")}
          data-mode={mode}
          data-target-reached={today.targetReached ? "true" : "false"}
          className={cn(
            "liquid-surface liquid-interactive flex-1 min-h-0 flex flex-col justify-between p-5 sm:p-6 lg:p-7 short:!p-4 overflow-hidden transition-[border-color,box-shadow] duration-500",
            targetHitInLive &&
              "border-emerald-edge shadow-[inset_0_1px_0_rgba(255,255,255,0.22),0_0_42px_-12px_rgb(var(--emerald-rgb)/0.45)]",
            mode === "done" && "border-emerald-edge/50",
          )}
        >
          {/* Atmospheric top edge highlight — shifts to emerald when target reached */}
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 top-0 h-[2px] transition-opacity duration-500"
            style={{
              background:
                targetHitInLive || mode === "done"
                  ? "linear-gradient(90deg, transparent, rgb(var(--emerald-rgb) / 0.85), transparent)"
                  : "linear-gradient(90deg, transparent, rgb(var(--score-rgb) / 0.7), transparent)",
            }}
          />

          {/* Ambient victory wash in Live Target Reached state */}
          {targetHitInLive && (
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-0"
              style={{
                background:
                  "radial-gradient(62% 70% at 24% 38%, rgb(var(--emerald-rgb) / 0.16), transparent 72%)",
              }}
            />
          )}

          {/* MAIN 2-COLUMN STAGE: Left Action/Telemetry + Right Boss */}
          <div className="relative z-10 flex-1 min-h-0 grid grid-cols-1 md:grid-cols-12 gap-5 lg:gap-7 items-stretch">
            {/* LEFT COLUMN */}
            <div className="md:col-span-7 flex flex-col justify-center min-w-0">
              {mode === "idle" && (
                <div className="space-y-6 my-auto">
                  <div className="space-y-2.5">
                    <h1 className="text-2xl sm:text-3xl lg:text-[34px] font-semibold tracking-tight text-text-main leading-[1.16] max-w-[24ch]">
                      {idleSentence}
                    </h1>
                    {focus.next && (
                      <div className="flex flex-col items-start gap-2 max-w-full">
                        <p className="text-[15px] text-text-secondary max-w-[54ch]">
                          {weak
                            ? `${t(`loop.match.${weak.skill}` as Key, {
                                me: `${Math.round(weak.me! * 100)}%`,
                                lobby: `${Math.round(weak.lobby! * 100)}%`,
                              })} ${t("loop.match.start")}`
                            : t("loop.focus.start")}
                        </p>
                        <SceneName name={focus.next.scenarioName} />
                      </div>
                    )}
                  </div>

                  <div className="flex flex-col items-start gap-3">
                    <div className="relative inline-flex w-full sm:w-auto">
                      <div
                        aria-hidden="true"
                        className={cn(
                          "pointer-events-none absolute -inset-1.5 rounded-[22px] blur-lg",
                          animationsActive && "cta-halo",
                        )}
                        style={{
                          background:
                            "radial-gradient(60% 80% at 50% 50%, rgb(var(--score-rgb) / 0.42), transparent 80%)",
                        }}
                      />
                      <button
                        type="button"
                        disabled={launching !== null}
                        onClick={() => void launchAimpro()}
                        className={cn(
                          "group relative z-10 inline-flex items-center justify-center gap-3.5 w-full sm:w-auto sm:min-w-[360px] min-h-[68px] sm:min-h-[74px] short:!min-h-[58px] px-7 py-4 short:!py-2.5 rounded-[18px]",
                          "bg-score text-[#030712] font-bold text-[16px] sm:text-lg tracking-tight cursor-pointer select-none overflow-hidden",
                          "shadow-[inset_0_1px_1px_rgba(255,255,255,0.6),0_12px_32px_-6px_rgb(var(--score-rgb)/0.6)]",
                          "hover:brightness-105 hover:shadow-[inset_0_1px_1px_rgba(255,255,255,0.75),0_16px_36px_-6px_rgb(var(--score-rgb)/0.72)]",
                          "transition-[transform,filter,box-shadow] duration-150 ease-out active:scale-[0.98] disabled:opacity-60 disabled:pointer-events-none focus-visible:outline-none",
                        )}
                      >
                        <span
                          aria-hidden="true"
                          className="pointer-events-none absolute inset-0 -translate-x-full bg-gradient-to-r from-transparent via-white/30 to-transparent transition-transform duration-500 ease-out group-hover:translate-x-full"
                        />
                        <span className="relative z-10 flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-black/15">
                          <Play size={18} weight="fill" className="translate-x-[1px]" />
                        </span>
                        <span className="relative z-10">
                          {launching === "aimpro"
                            ? t("loop.idle.ctaOpening")
                            : t("loop.idle.ctaPrimary", { min: settings.targetMinutes })}
                        </span>
                      </button>
                    </div>

                    <button
                      type="button"
                      disabled={launching !== null}
                      onClick={() => void launchValorant()}
                      className="pl-1.5 text-sm font-medium text-text-secondary hover:text-text-main transition-colors cursor-pointer underline-offset-4 hover:underline disabled:opacity-50 focus-visible:outline-none"
                    >
                      {launching === "valorant"
                        ? t("loop.idle.openingValorant")
                        : t("loop.idle.onlyValorant")}
                    </button>

                    {errorMessage && (
                      <div
                        role="alert"
                        className="inline-flex items-center gap-2 text-xs text-amber pt-0.5"
                      >
                        <WarningCircle size={14} weight="fill" className="shrink-0" />
                        <span>{errorMessage}</span>
                      </div>
                    )}
                  </div>
                </div>
              )}

              {mode === "live" && (
                <div className="flex flex-col justify-between gap-4 short:!gap-2 my-auto">
                  {/* Top status row (<= 3 words) */}
                  <div className="flex items-center justify-between gap-3">
                    <span
                      className={cn(
                        "inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full text-sm font-bold tracking-wide uppercase",
                        targetHitInLive
                          ? "bg-emerald text-[#030712] shadow-[0_0_20px_rgb(var(--emerald-rgb)/0.5)]"
                          : "bg-score-soft text-text-main border border-glass-edge-strong",
                      )}
                    >
                      <span
                        className={cn(
                          "h-2.5 w-2.5 rounded-full",
                          targetHitInLive
                            ? "bg-base"
                            : "bg-score",
                          !targetHitInLive && animationsActive && "live-dot-pulse",
                        )}
                      />
                      <span>
                        {targetHitInLive ? t("loop.live.targetDone") : t("loop.live.badge")}
                      </span>
                    </span>

                    {lastRecord && (
                      <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-amber-soft border border-amber-edge text-amber text-sm font-mono font-bold tabular">
                        <Diamond size={12} weight="fill" />
                        <span>
                          {t("loop.live.lastRecord", {
                            score: formatScore(lastRecord.score, lang),
                          })}
                        </span>
                      </span>
                    )}
                  </div>

                  {/* HUGE Active Time vs Target — legible from 2-3 m */}
                  <div className="space-y-3">
                    <div className="flex items-baseline gap-3 font-mono tabular leading-none">
                      <span
                        className={cn(
                          "text-6xl sm:text-7xl lg:text-[78px] short:!text-[56px] font-bold tracking-tight",
                          targetHitInLive ? "text-emerald" : "text-text-main",
                        )}
                      >
                        {formatClock(today.activeMs)}
                      </span>
                      <span className="text-2xl sm:text-3xl font-semibold text-text-secondary">
                        / {formatClock(today.targetMs)}
                      </span>
                    </div>

                    <div
                      role="progressbar"
                      aria-label={t("loop.live.badge")}
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={Math.round(today.progress * 100)}
                      className="h-3.5 w-full rounded-full bg-white/[0.08] border border-white/[0.08] overflow-hidden"
                    >
                      <div
                        className={cn(
                          "h-full rounded-full transition-[width,background-color] duration-300 ease-out",
                          targetHitInLive
                            ? "bg-emerald shadow-[0_0_16px_rgb(var(--emerald-rgb)/0.65)]"
                            : "bg-score shadow-[0_0_16px_rgb(var(--score-rgb)/0.55)]",
                        )}
                        style={{ width: `${Math.max(2, Math.round(today.progress * 100))}%` }}
                      />
                    </div>
                  </div>

                  <FirstShotLine focus={focus} />

                  {/* Growing Round Strip: 1 bar per round (height = score / own best there) */}
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between text-xs font-mono font-semibold text-text-secondary tabular">
                      <span>
                        {today.rounds.length === 1
                          ? t("loop.live.roundOne")
                          : t("loop.live.roundsCount", { n: today.rounds.length })}
                      </span>
                      {today.rounds.length > 0 && <span>{t("loop.live.barLegend")}</span>}
                    </div>
                    <RoundBarStrip
                      rounds={today.rounds}
                      best={best}
                      recordIds={recordIds}
                      recentRoundIds={recentRoundIds}
                      targetReached={targetHitInLive}
                      animationsActive={animationsActive}
                      waitingLabel={t("loop.live.waiting")}
                    />
                  </div>

                  {/* Target reached -> clear primary button to launch VALORANT */}
                  {targetHitInLive && (
                    <div className="pt-1 flex flex-wrap items-center gap-3">
                      <button
                        type="button"
                        disabled={launching !== null}
                        onClick={() => void launchValorant()}
                        className={cn(
                          "inline-flex items-center justify-center gap-3 min-h-[58px] short:!min-h-[46px] px-7 py-3.5 short:!py-2 rounded-[16px]",
                          "bg-emerald text-[#030712] font-bold text-lg tracking-tight cursor-pointer select-none",
                          "shadow-[inset_0_1px_1px_rgba(255,255,255,0.6),0_12px_30px_-6px_rgb(var(--emerald-rgb)/0.6)]",
                          "hover:brightness-105 active:scale-[0.98] transition-[transform,filter] duration-150 focus-visible:outline-none",
                        )}
                      >
                        <Play size={18} weight="fill" />
                        <span>{t("loop.live.openValorant")}</span>
                      </button>

                      {errorMessage && (
                        <span role="alert" className="text-xs font-medium text-amber">
                          {errorMessage}
                        </span>
                      )}
                    </div>
                  )}
                </div>
              )}

              {mode === "done" && (
                <div className="flex flex-col justify-center gap-5 short:!gap-2.5 my-auto">
                  {/* Calm status header + plain damageMaxed notice */}
                  <div className="flex flex-wrap items-center gap-2.5">
                    <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-emerald-soft text-emerald border border-emerald-edge text-xs font-semibold">
                      <CheckCircle size={14} weight="fill" />
                      <span>
                        {today.targetReached ? t("loop.done.badgeTarget") : t("loop.done.badge")}
                      </span>
                    </span>
                    {today.damageMaxed && (
                      <span className="text-xs font-medium text-text-secondary">
                        {t("loop.done.maxed")}
                      </span>
                    )}
                  </div>

                  {/* Today's Triad: Minutes, Rounds, Records */}
                  <div className="grid grid-cols-3 gap-3">
                    <div className="rounded-control liquid-well px-4 py-3.5 short:!py-2">
                      <div className="text-xs text-text-secondary">{t("loop.done.active")}</div>
                      <div className="mt-1 flex items-baseline gap-1 font-mono tabular">
                        <span className="text-2xl sm:text-3xl font-bold text-text-main">
                          {formatMinutes(today.activeMs, lang)}
                        </span>
                        <span className="text-xs text-text-secondary">min</span>
                      </div>
                    </div>

                    <div className="rounded-control liquid-well px-4 py-3.5 short:!py-2">
                      <div className="text-xs text-text-secondary">{t("loop.done.rounds")}</div>
                      <div className="mt-1 font-mono tabular text-2xl sm:text-3xl font-bold text-text-main">
                        {today.rounds.length}
                      </div>
                    </div>

                    <div className="rounded-control liquid-well px-4 py-3.5 short:!py-2">
                      <div className="text-xs text-text-secondary">{t("loop.done.records")}</div>
                      <div
                        className={cn(
                          "mt-1 font-mono tabular text-2xl sm:text-3xl font-bold",
                          today.records.length > 0 ? "text-amber" : "text-text-main",
                        )}
                      >
                        {today.records.length}
                      </div>
                    </div>
                  </div>

                  <FirstShotLine focus={{ ...focus, rotate: false }} />

                  {/* One Coach Sentence from ShotVerdict */}
                  <div className="rounded-control liquid-well px-4 py-3.5 short:!py-2 border border-glass-edge">
                    <div className="text-[11px] font-semibold uppercase tracking-wider text-text-secondary">
                      {t("loop.coach.label")}
                    </div>
                    <p className="mt-1 text-sm text-text-main leading-relaxed">
                      {coachSentence}
                    </p>
                  </div>

                  {/* Calm actions — playing more is welcome, never pushed */}
                  <div className="flex flex-wrap items-center gap-3">
                    <button
                      type="button"
                      disabled={launching !== null}
                      onClick={() => void launchValorant()}
                      className={cn(
                        "inline-flex items-center justify-center gap-2.5 h-11 px-5 rounded-[14px]",
                        "bg-score text-[#030712] font-bold text-sm tracking-tight cursor-pointer select-none",
                        "shadow-[inset_0_1px_1px_rgba(255,255,255,0.55),0_8px_22px_-6px_rgb(var(--score-rgb)/0.5)]",
                        "hover:brightness-105 active:scale-[0.98] transition-[transform,filter] duration-150 disabled:opacity-60 focus-visible:outline-none",
                      )}
                    >
                      <Play size={15} weight="fill" />
                      <span>
                        {launching === "valorant"
                          ? t("loop.idle.openingValorant")
                          : t("loop.done.openValorant")}
                      </span>
                    </button>

                    <button
                      type="button"
                      disabled={launching !== null}
                      onClick={() => void launchAimpro()}
                      className="inline-flex items-center justify-center gap-2 h-11 px-4 rounded-[14px] liquid-pill text-sm font-medium text-text-main cursor-pointer disabled:opacity-60 focus-visible:outline-none"
                    >
                      <span>
                        {launching === "aimpro"
                          ? t("loop.idle.ctaOpening")
                          : t("loop.done.trainMore")}
                      </span>
                    </button>

                    {errorMessage && (
                      <span role="alert" className="text-xs font-medium text-amber">
                        {errorMessage}
                      </span>
                    )}
                  </div>
                </div>
              )}
            </div>

            {/* RIGHT COLUMN: Weekly Boss (same slot across Idle, Live, Done) */}
            <LoopBossCard
              boss={boss}
              todayDamage={today.damage}
              damageMaxed={today.damageMaxed}
              live={mode === "live"}
              motionEnabled={animationsActive}
              hitEvent={hitEvent}
              className="md:col-span-5"
            />
          </div>

          {/* BOTTOM ANCHOR: 7-Day Rhythm Dots (shared across all 3 modes) */}
          <div className="relative z-10 shrink-0 mt-4 pt-4 short:!mt-2.5 short:!pt-2.5 border-t border-edge flex items-center justify-between gap-4">
            <div className="flex items-baseline gap-2.5 shrink-0">
              <span className="font-mono tabular text-sm sm:text-[15px] font-semibold text-text-main">
                {mode === "live"
                  ? `${trainedIn7} / 7`
                  : t("loop.dots.of7", { x: trainedIn7 })}
              </span>
              {mode !== "live" && (
                <span
                  className={cn(
                    "text-xs font-medium",
                    goalMet ? "text-emerald" : "text-text-secondary",
                  )}
                >
                  {goalMet
                    ? t("loop.dots.goalMet")
                    : t("loop.dots.goal", { goal: weeklyGoal })}
                </span>
              )}
            </div>

            <div className="flex items-center gap-2 sm:gap-3">
              {last7.map((day: LoopDay) => {
                const isToday = day.dayKey === today.dayKey;
                const partial = !day.counted && day.activeMs > 0;
                const dayLabel = day.counted
                  ? t("loop.dots.trained")
                  : partial
                    ? t("loop.dots.partial")
                    : t("loop.dots.open");
                return (
                  <Tooltip
                    key={day.dayKey}
                    side="top"
                    sideOffset={6}
                    content={`${formatDayShort(day.dayKey, lang)} · ${dayLabel}`}
                  >
                    <div
                      aria-label={`${formatDayShort(day.dayKey, lang)} ${dayLabel}`}
                      className="flex flex-col items-center gap-1"
                    >
                      <span
                        className={cn(
                          "flex h-7 w-7 sm:h-8 sm:w-8 short:!h-6 short:!w-6 items-center justify-center rounded-full border transition-colors",
                          day.counted
                            ? "bg-emerald-soft border-emerald-edge text-emerald shadow-[0_0_12px_rgb(var(--emerald-rgb)/0.28)]"
                            : partial
                              ? "bg-score-soft border-score/60 text-text-main"
                              : isToday
                                ? "liquid-well border-score/70 text-text-secondary"
                                : "liquid-well border-white/[0.08] text-text-faint",
                        )}
                      >
                        {day.counted ? (
                          <Check size={13} weight="bold" />
                        ) : (
                          <span
                            className={cn(
                              "h-2 w-2 rounded-full",
                              partial
                                ? "bg-score"
                                : isToday
                                  ? "bg-score/75"
                                  : "bg-white/20",
                            )}
                          />
                        )}
                      </span>
                      <span
                        className={cn(
                          "text-[10px] font-mono leading-none",
                          isToday ? "text-text-main font-semibold" : "text-text-secondary",
                        )}
                      >
                        {weekdayInitial(day.dayKey, lang)}
                      </span>
                    </div>
                  </Tooltip>
                );
              })}
            </div>
          </div>
        </section>

        {/* One dismissible inline card: Start with Windows (replaces onboarding dialog) */}
        {showAutostartBar && (
          <div className="shrink-0 liquid-surface px-4 py-2.5 flex items-center justify-between gap-3">
            <div className="flex items-center gap-3 min-w-0">
              <Switch
                checked={autostart}
                onCheckedChange={(on) => void toggleAutostart(on)}
                aria-label={t("loop.autostart.title")}
              />
              <div className="min-w-0 text-xs">
                <span className="font-semibold text-text-main">
                  {t("loop.autostart.title")}
                </span>
                <span className="text-text-secondary"> — {t("loop.autostart.desc")}</span>
              </div>
            </div>
            <button
              type="button"
              onClick={dismissAutostartCard}
              aria-label={t("loop.autostart.dismiss")}
              className="shrink-0 h-7 w-7 rounded-full flex items-center justify-center text-text-secondary hover:text-text-main hover:bg-surface-hover transition-colors cursor-pointer"
            >
              <X size={14} weight="bold" />
            </button>
          </div>
        )}
      </div>
    </TooltipProvider>
  );
}

export default TodayView;
