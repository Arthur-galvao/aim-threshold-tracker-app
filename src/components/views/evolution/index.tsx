import { useMemo } from "react";
import {
  ArrowDownRight,
  ArrowUpRight,
  CalendarBlank,
  Minus,
  Sparkle,
  Trophy,
} from "@phosphor-icons/react";
import { Tooltip, TooltipProvider } from "@/components/ui";
import { useApp } from "@/hooks/useAppData";
import { useLoop } from "@/hooks/useLoop";
import { addDays, mondayOf } from "@/lib/game/day";
import type { Estimate, LoopDay, ScenarioStat } from "@/lib/loop";
import type { LoopTrophy } from "@/lib/loop/types";
import { useI18n, type Key, type Lang } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { LoopBossArt } from "@/components/views/today/LoopBossArt";
import { MatchesSection } from "./MatchesSection";

export interface EvolutionViewProps {
  className?: string;
}

const WEEKDAY_ROWS: Record<Lang, readonly string[]> = {
  pt: ["S", "T", "Q", "Q", "S", "S", "D"],
  en: ["M", "T", "W", "T", "F", "S", "S"],
};

const MONTH_SHORT: Record<Lang, readonly string[]> = {
  pt: ["Jan", "Fev", "Mar", "Abr", "Mai", "Jun", "Jul", "Ago", "Set", "Out", "Nov", "Dez"],
  en: ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"],
};

function formatDateShort(dayKey: string, lang: Lang): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dayKey);
  if (!m) return dayKey;
  return lang === "pt" ? `${m[3]}/${m[2]}` : `${m[2]}/${m[3]}`;
}

function formatNum(val: number, decimals: number, lang: Lang): string {
  const s = val.toFixed(decimals);
  return lang === "pt" ? s.replace(".", ",") : s;
}

function formatInt(val: number, lang: Lang): string {
  return Math.round(val).toLocaleString(lang === "pt" ? "pt-BR" : "en-US");
}

function trainerLabel(trainer: string): string {
  const low = trainer.toLowerCase();
  if (low === "aimpro") return "AimPro";
  if (low === "kovaaks" || low === "kovaak") return "KovaaK's";
  if (low === "openvaim") return "openVaim";
  if (low === "aimlab") return "Aim Lab";
  return trainer;
}

function FirstShotIntervalCell({
  est,
  lang,
}: {
  est: Estimate | null;
  lang: Lang;
}) {
  if (!est) {
    return <span className="font-mono text-xs text-text-faint">—</span>;
  }
  const lowPct = Math.max(0, Math.min(100, est.low * 100));
  const highPct = Math.max(lowPct, Math.min(100, est.high * 100));
  const valPct = Math.max(0, Math.min(100, est.value * 100));
  const widthPct = Math.max(2, highPct - lowPct);

  return (
    <div className="flex items-center gap-3 min-w-[150px]">
      <div
        className="relative flex-1 h-4 flex items-center"
        aria-label={`${Math.round(valPct)}% (${Math.round(lowPct)}–${Math.round(highPct)}%)`}
      >
        {/* 0..100% baseline track */}
        <div className="w-full h-1 rounded-full bg-white/[0.1]" />
        {/* 50% reference tick */}
        <div
          aria-hidden="true"
          className="absolute left-1/2 top-1/2 -translate-y-1/2 w-px h-2.5 bg-white/15"
        />
        {/* 95% confidence interval bar */}
        <div
          className="absolute top-1/2 -translate-y-1/2 h-2 rounded-full bg-score/35 border border-score/70"
          style={{ left: `${lowPct}%`, width: `${widthPct}%` }}
        />
        {/* Point estimate dot */}
        <div
          className="absolute top-1/2 -translate-y-1/2 -translate-x-1/2 h-2.5 w-2.5 rounded-full bg-score border border-base shadow-[0_0_8px_rgb(var(--score-rgb)/0.8)]"
          style={{ left: `${valPct}%` }}
        />
      </div>

      <div className="shrink-0 text-right font-mono tabular leading-tight">
        <div className="text-xs font-semibold text-text-main">
          {formatNum(valPct, 0, lang)}%
        </div>
        <div className="text-[10px] text-text-secondary">
          {Math.round(lowPct)}–{Math.round(highPct)}%
        </div>
      </div>
    </div>
  );
}

function TrendCell({
  trend,
  lang,
  noDataLabel,
  flatLabel,
  unitPp,
}: {
  trend: ScenarioStat["trend"];
  lang: Lang;
  noDataLabel: string;
  flatLabel: string;
  unitPp: string;
}) {
  if (!trend) {
    return <span className="text-xs text-text-secondary">{noDataLabel}</span>;
  }
  const deltaPts = trend.delta.value * 100;
  if (trend.kind === "up") {
    return (
      <span className="inline-flex items-center gap-1 font-mono tabular text-xs font-semibold text-emerald">
        <ArrowUpRight size={13} weight="bold" />
        <span>
          +{formatNum(Math.abs(deltaPts), 1, lang)} {unitPp}
        </span>
      </span>
    );
  }
  if (trend.kind === "down") {
    return (
      <span className="inline-flex items-center gap-1 font-mono tabular text-xs font-semibold text-amber">
        <ArrowDownRight size={13} weight="bold" />
        <span>
          -{formatNum(Math.abs(deltaPts), 1, lang)} {unitPp}
        </span>
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 text-xs text-text-secondary">
      <Minus size={12} weight="bold" />
      <span>{flatLabel}</span>
    </span>
  );
}

export function EvolutionView({ className }: EvolutionViewProps) {
  const { t, lang } = useI18n();
  const { clearAllData } = useApp();
  const { state, cueLog, nowMs, isDemoData } = useLoop();

  const { history, trophies, scenarios, today } = state;

  // Cue acceptance summary for kind "train" in the last 14 days (hidden when total is 0).
  const cueStats14d = useMemo(() => {
    const cutoffDay = addDays(today.dayKey, -13);
    const cutoffMs = nowMs - 14 * 86_400_000;
    let total = 0;
    let accepted = 0;
    for (const entry of cueLog) {
      if (entry.kind !== "train") continue;
      const inWindow = entry.dayKey ? entry.dayKey >= cutoffDay : entry.atMs >= cutoffMs;
      if (!inWindow) continue;
      total += 1;
      if (entry.answer === "train") accepted += 1;
    }
    return { accepted, total };
  }, [cueLog, today.dayKey, nowMs]);

  const historyByDay = useMemo(() => {
    const map = new Map<string, LoopDay>();
    for (const d of history) map.set(d.dayKey, d);
    return map;
  }, [history]);

  // 14-week calendar grid ending on the Sunday of the current game week.
  const weeks = useMemo(() => {
    const currentMonday = mondayOf(today.dayKey);
    const numWeeks = 14;
    const startMonday = addDays(currentMonday, -(numWeeks - 1) * 7);
    const grid: Array<{ monday: string; monthLabel: string | null; days: string[] }> = [];
    let prevMonth = "";

    for (let w = 0; w < numWeeks; w++) {
      const monday = addDays(startMonday, w * 7);
      const monthIdx = Number(monday.slice(5, 7)) - 1;
      const monthKey = monday.slice(0, 7);
      const monthLabel =
        monthKey !== prevMonth ? (MONTH_SHORT[lang][monthIdx] ?? "") : null;
      prevMonth = monthKey;
      const days: string[] = [];
      for (let d = 0; d < 7; d++) {
        days.push(addDays(monday, d));
      }
      grid.push({ monday, monthLabel, days });
    }
    return grid;
  }, [today.dayKey, lang]);

  const trainedDaysCount = useMemo(
    () => history.filter((d) => d.counted).length,
    [history],
  );

  const totalActiveMinutes = useMemo(() => {
    const ms = history.reduce((sum, d) => sum + d.activeMs, 0);
    return ms / 60_000;
  }, [history]);

  const maxTpm = useMemo(() => {
    let best = 0;
    for (const sc of scenarios) {
      if (sc.targetsPerMinute !== null && sc.targetsPerMinute > best) {
        best = sc.targetsPerMinute;
      }
    }
    return best;
  }, [scenarios]);

  return (
    <TooltipProvider>
      <div className={cn("flex flex-col gap-4 pb-4 max-w-[1280px] mx-auto w-full", className)}>
        {/* Optional demo notice when stored tasks are demo data */}
        {isDemoData && (
          <div
            role="status"
            className="liquid-surface px-4 py-2 rounded-full flex items-center justify-between gap-3 border-amber-edge/50"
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

        <MatchesSection />

        {/* Trained Days Calendar + Trophy Shelf */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
          {/* Trained Days Calendar */}
          <section
            aria-label={t("evo.calendar.title")}
            className="lg:col-span-7 liquid-surface liquid-interactive p-5 flex flex-col justify-between gap-4"
          >
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <div className="flex items-center gap-2">
                <CalendarBlank size={16} weight="duotone" className="text-score" />
                <h2 className="text-sm font-semibold text-text-main">
                  {t("evo.calendar.title")}
                </h2>
              </div>
              <div className="flex items-baseline gap-3 font-mono tabular text-xs">
                <span className="font-semibold text-text-main">
                  {trainedDaysCount === 1
                    ? t("evo.calendar.dayOne")
                    : t("evo.calendar.days", { n: trainedDaysCount })}
                </span>
                <span className="text-text-secondary">
                  {t("evo.calendar.totalMin", {
                    min: formatNum(totalActiveMinutes, totalActiveMinutes >= 100 ? 0 : 1, lang),
                  })}
                </span>
              </div>
            </div>

            {cueStats14d.total > 0 && (
              <div className="text-xs font-mono tabular text-text-secondary -mt-2">
                {t("evo.cueLog.summary", {
                  accepted: cueStats14d.accepted,
                  total: cueStats14d.total,
                })}
              </div>
            )}

            {/* 14-week grid */}
            <div className="overflow-x-auto">
              <div className="inline-flex gap-1.5 min-w-full">
                {/* Weekday labels */}
                <div className="flex flex-col gap-1.5 pt-5 pr-1 shrink-0">
                  {WEEKDAY_ROWS[lang].map((lbl, idx) => (
                    <span
                      key={idx}
                      className="h-4 flex items-center text-[10px] font-mono text-text-secondary leading-none"
                    >
                      {lbl}
                    </span>
                  ))}
                </div>

                {/* Week columns */}
                <div className="grid grid-cols-14 gap-1.5 flex-1" style={{ gridTemplateColumns: `repeat(${weeks.length}, minmax(16px, 1fr))` }}>
                  {weeks.map((wk) => (
                    <div key={wk.monday} className="flex flex-col gap-1.5 items-center">
                      <span className="h-3.5 text-[10px] font-mono text-text-secondary leading-none whitespace-nowrap">
                        {wk.monthLabel ?? ""}
                      </span>
                      {wk.days.map((dayKey) => {
                        const day = historyByDay.get(dayKey);
                        const isFuture = dayKey > today.dayKey;
                        const isToday = dayKey === today.dayKey;
                        const mins = day ? day.activeMs / 60_000 : 0;
                        const level = !day || day.activeMs <= 0
                          ? 0
                          : !day.counted
                            ? 1
                            : mins >= 12
                              ? 4
                              : mins >= 5
                                ? 3
                                : 2;
                        const tipText = day
                          ? t("evo.calendar.tooltip", {
                              date: formatDateShort(dayKey, lang),
                              min: formatNum(mins, 1, lang),
                              rounds: day.rounds,
                            })
                          : `${formatDateShort(dayKey, lang)} · ${t("loop.dots.open")}`;
                        return (
                          <Tooltip key={dayKey} side="top" sideOffset={5} content={tipText}>
                            <span
                              aria-label={tipText}
                              className={cn(
                                "h-4 w-4 rounded-[4px] border transition-colors",
                                isFuture && "opacity-25",
                                level === 0 && "bg-white/[0.04] border-white/[0.06]",
                                level === 1 && "bg-score/25 border-score/50",
                                level === 2 && "bg-emerald/40 border-emerald/60",
                                level === 3 && "bg-emerald/70 border-emerald",
                                level === 4 && "bg-emerald border-emerald shadow-[0_0_8px_rgb(var(--emerald-rgb)/0.55)]",
                                isToday && "ring-1 ring-text-main/70 ring-offset-1 ring-offset-base",
                              )}
                            />
                          </Tooltip>
                        );
                      })}
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </section>

          {/* Trophy Shelf of Defeated Bosses */}
          <section
            aria-label={t("evo.trophies.title")}
            className="lg:col-span-5 liquid-surface liquid-interactive p-5 flex flex-col justify-start gap-4"
          >
            <div className="flex items-baseline justify-between gap-2">
              <div className="flex items-center gap-2">
                <Trophy size={16} weight="duotone" className="text-emerald" />
                <h2 className="text-sm font-semibold text-text-main">
                  {t("evo.trophies.title")}
                </h2>
              </div>
              <span className="font-mono tabular text-xs font-semibold text-text-secondary">
                {trophies.length === 1
                  ? t("evo.trophies.countOne")
                  : t("evo.trophies.count", { n: trophies.length })}
              </span>
            </div>

            {trophies.length === 0 ? (
              <div className="flex-1 flex flex-col justify-center gap-3">
                <div className="grid grid-cols-3 gap-2.5 opacity-35">
                  {[0, 2, 5].map((variant) => (
                    <div
                      key={variant}
                      className="rounded-control liquid-well p-2.5 flex items-center justify-center h-[84px]"
                    >
                      <LoopBossArt variant={variant} stage="healthy" motionEnabled={false} trophy className="max-h-[60px] grayscale" />
                    </div>
                  ))}
                </div>
                <p className="text-xs text-text-secondary leading-relaxed">
                  {t("evo.trophies.empty")}
                </p>
              </div>
            ) : (
              <div className="grid grid-cols-3 gap-2.5 overflow-y-auto max-h-[178px] pr-0.5">
                {trophies.map((tr: LoopTrophy) => {
                  const nameKey = `loop.boss.name.${((tr.variant % 6) + 6) % 6}` as Key;
                  return (
                    <div
                      key={tr.weekKey}
                      className="rounded-control liquid-well border-emerald-edge/40 p-2.5 flex flex-col items-center gap-1 text-center"
                    >
                      <div className="h-14 w-16 flex items-center justify-center">
                        <LoopBossArt
                          variant={tr.variant}
                          stage="defeated"
                          motionEnabled={false}
                          trophy
                          className="max-h-14"
                        />
                      </div>
                      <span className="text-[11px] font-semibold text-text-main truncate max-w-full">
                        {t(nameKey)}
                      </span>
                      <span className="text-[10px] font-mono tabular text-text-secondary">
                        {t("evo.trophies.week", { date: formatDateShort(tr.weekKey, lang) })}
                      </span>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>

        {/* SCENARIO TABLE: Actionable Targets/min + 1st-shot CI + Record + Trend */}
        <section
          aria-label={t("evo.table.title")}
          className="liquid-surface liquid-interactive p-5 space-y-4"
        >
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-text-main">{t("evo.table.title")}</h2>
              <p className="text-xs text-text-secondary mt-0.5">{t("evo.table.subtitle")}</p>
            </div>
          </div>

          {scenarios.length === 0 ? (
            <div className="rounded-control liquid-well px-5 py-8 text-center text-sm text-text-secondary">
              {t("evo.table.empty")}
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full table-fixed border-collapse text-left min-w-[720px]">
                <colgroup>
                  <col className="w-[34%]" />
                  <col className="w-[18%]" />
                  <col className="w-[24%]" />
                  <col className="w-[12%]" />
                  <col className="w-[12%]" />
                </colgroup>
                <thead>
                  <tr className="border-b border-edge text-[11px] font-semibold uppercase tracking-wider text-text-secondary">
                    <th className="pb-2.5 pr-4 font-semibold">{t("evo.table.colScenario")}</th>
                    <th className="pb-2.5 pr-4 font-semibold text-text-main">
                      {t("evo.table.colTpm")}
                    </th>
                    <th className="pb-2.5 pr-4 font-semibold">{t("evo.table.colFirstShot")}</th>
                    <th className="pb-2.5 pr-4 font-semibold text-right">
                      {t("evo.table.colRecord")}
                    </th>
                    <th className="pb-2.5 font-semibold text-right">{t("evo.table.colTrend")}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-edge">
                  {scenarios.map((sc) => {
                    const mins = sc.activeMs / 60_000;
                    const tpmRatio =
                      sc.targetsPerMinute !== null && maxTpm > 0
                        ? Math.max(0.08, Math.min(1, sc.targetsPerMinute / maxTpm))
                        : 0;
                    return (
                      <tr
                        key={`${sc.trainer}:${sc.scenarioKey}`}
                        className="hover:bg-surface-hover/50 transition-colors"
                      >
                        {/* Scenario Name — safely truncated for long or CJK names */}
                        <td className="py-3 pr-4 min-w-0">
                          <div
                            title={sc.scenarioName}
                            className="text-sm font-medium text-text-main truncate"
                          >
                            {sc.scenarioName}
                          </div>
                          <div className="mt-0.5 flex items-center gap-2 text-[11px] text-text-secondary font-mono tabular">
                            <span className="px-1.5 py-0.5 rounded bg-white/[0.06] text-[10px] font-sans text-text-secondary">
                              {trainerLabel(sc.trainer)}
                            </span>
                            <span className="truncate">
                              {sc.rounds === 1
                                ? t("evo.table.roundOneMin", {
                                    min: formatNum(mins, mins >= 10 ? 0 : 1, lang),
                                  })
                                : t("evo.table.roundsMin", {
                                    rounds: sc.rounds,
                                    min: formatNum(mins, mins >= 10 ? 0 : 1, lang),
                                  })}
                            </span>
                          </div>
                        </td>

                        {/* Targets per minute (actionable density metric) */}
                        <td className="py-3 pr-4">
                          {sc.targetsPerMinute !== null ? (
                            <div className="space-y-1.5">
                              <div className="flex items-baseline gap-1 font-mono tabular">
                                <span className="text-sm font-bold text-text-main">
                                  {formatNum(sc.targetsPerMinute, 1, lang)}
                                </span>
                                <span className="text-[11px] text-text-secondary">
                                  {t("evo.table.unitTpm")}
                                </span>
                              </div>
                              <div className="h-1.5 w-full rounded-full bg-white/[0.08] overflow-hidden">
                                <div
                                  className="h-full rounded-full bg-score"
                                  style={{ width: `${Math.round(tpmRatio * 100)}%` }}
                                />
                              </div>
                            </div>
                          ) : (
                            <span className="font-mono text-xs text-text-faint">—</span>
                          )}
                        </td>

                        {/* First-shot hit rate with 95% confidence interval drawn */}
                        <td className="py-3 pr-4">
                          <FirstShotIntervalCell est={sc.firstShotHitRate} lang={lang} />
                        </td>

                        {/* Record with pts unit */}
                        <td className="py-3 pr-4 text-right font-mono tabular whitespace-nowrap">
                          <span className="text-sm font-semibold text-text-main">
                            {formatInt(sc.bestScore, lang)}
                          </span>
                          <span className="ml-1 text-[11px] text-text-secondary">
                            {t("evo.table.unitPts")}
                          </span>
                        </td>

                        {/* Trend (only when not null, else short 'faltam dados') */}
                        <td className="py-3 text-right whitespace-nowrap">
                          <TrendCell
                            trend={sc.trend}
                            lang={lang}
                            noDataLabel={t("evo.table.noData")}
                            flatLabel={t("evo.table.flat")}
                            unitPp={t("evo.table.unitPp")}
                          />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>
    </TooltipProvider>
  );
}

export default EvolutionView;
