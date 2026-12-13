import { ChartBar, ArrowCounterClockwise } from "@phosphor-icons/react";
import type { Insights } from "@/lib/game";
import { useI18n } from "@/lib/i18n";
import { cn } from "@/lib/utils";

export interface InsightsCardProps {
  insights: Insights | null;
  className?: string;
}

export function InsightsCard({ insights, className }: InsightsCardProps) {
  const { t } = useI18n();

  // Hidden until 4 weeks of data + eligible misses exist
  if (!insights) return null;

  const delta = insights.trainedDaysDeltaVsWeek1;
  const deltaText =
    delta > 0
      ? t("today.insights.deltaPos", { n: delta })
      : delta < 0
        ? t("today.insights.deltaNeg", { n: delta })
        : t("today.insights.deltaFlat");

  const returnPct =
    insights.returnAfterMissRate !== null
      ? Math.round(insights.returnAfterMissRate * 100)
      : null;

  const latestWeekDays = insights.weeks[insights.weeks.length - 1]?.trainedDays ?? 0;

  return (
    <section
      aria-label={t("today.insights.title")}
      className={cn(
        "liquid-surface liquid-interactive px-4 py-3.5 sm:px-5 space-y-3",
        className,
      )}
    >
      <div className="flex items-baseline justify-between gap-2">
        <div className="flex items-center gap-2">
          <ChartBar size={14} weight="duotone" className="text-score" />
          <h3 className="text-xs font-semibold text-text-main">
            {t("today.insights.title")}
          </h3>
        </div>
        <span className="text-[11px] text-text-faint">
          {t("today.insights.subtitle")}
        </span>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        {/* Metric 1: Trained days per week across the 4 blocks */}
        <div className="liquid-well px-3.5 py-2.5 flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="text-[11px] text-text-secondary">
              {t("today.insights.daysPerWeek")}
            </div>
            <div className="mt-1 flex items-baseline gap-2">
              <span className="text-lg font-mono tabular font-semibold text-text-main">
                {latestWeekDays}/7
              </span>
              <span
                className={cn(
                  "text-[11px] font-mono tabular font-medium",
                  delta > 0 ? "text-emerald" : "text-text-secondary",
                )}
              >
                {deltaText}
              </span>
            </div>
          </div>

          {/* 4-week mini bar sparkline */}
          <div className="flex items-end gap-1.5 h-10 shrink-0" aria-hidden="true">
            {insights.weeks.map((wk, idx) => {
              const heightPct = Math.max(18, Math.round((wk.trainedDays / 7) * 100));
              const isLatest = idx === insights.weeks.length - 1;
              return (
                <div key={wk.startDayKey} className="flex flex-col items-center gap-1 h-full justify-end">
                  <span
                    className={cn(
                      "w-3.5 rounded-[3px] transition-all",
                      isLatest ? "bg-score" : "bg-white/20",
                    )}
                    style={{ height: `${heightPct}%` }}
                  />
                  <span className="text-[9px] font-mono text-text-faint leading-none">
                    {t("today.insights.weekShort", { n: idx + 1 })}
                  </span>
                </div>
              );
            })}
          </div>
        </div>

        {/* Metric 2: Return within 48h after an uncovered miss */}
        <div className="liquid-well px-3.5 py-2.5 flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-1.5 text-[11px] text-text-secondary">
              <ArrowCounterClockwise size={12} weight="bold" className="text-score shrink-0" />
              <span className="truncate">{t("today.insights.returnRate")}</span>
            </div>
            <div className="mt-1 flex items-baseline gap-2">
              <span className="text-lg font-mono tabular font-semibold text-text-main">
                {returnPct !== null ? `${returnPct}%` : "--"}
              </span>
              <span className="text-[11px] text-text-faint font-mono tabular">
                {t("today.insights.returnDetail", {
                  returned: insights.returnedMisses,
                  total: insights.eligibleMisses,
                })}
              </span>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
