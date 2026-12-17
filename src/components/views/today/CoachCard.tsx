import { Compass, Play } from "@phosphor-icons/react";
import { Button } from "@/components/ui";
import type { CoachAdvice } from "@/lib/game";
import { useI18n, type Key } from "@/lib/i18n";
import { isTrainerDrill } from "@/hooks/gameHelpers";
import { cn } from "@/lib/utils";

export interface CoachCardProps {
  coach: CoachAdvice;
  onStartSuggestedDrill: (scenarioKey: string) => void;
  launching?: boolean;
  className?: string;
}

export function CoachCard({
  coach,
  onStartSuggestedDrill,
  launching = false,
  className,
}: CoachCardProps) {
  const { t } = useI18n();

  // Hidden until there is real strafe/metrics data from a run
  if (coach.cause === "insufficient-data") return null;

  const formattedSentence = t(coach.causeKey as Key, {
    movementPct: Math.round((coach.params.movementShare ?? 0) * 100),
    aimPct: Math.round((coach.params.aimShare ?? 0) * 100),
    timeoutPct: Math.round((coach.params.timeoutShare ?? 0) * 100),
  });

  return (
    <section
      aria-label={t("today.coach.title")}
      className={cn(
        "liquid-surface liquid-interactive px-4 py-3.5 sm:px-5 flex flex-col sm:flex-row sm:items-center justify-between gap-3",
        className,
      )}
    >
      <div className="flex items-start gap-3 min-w-0">
        <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-control liquid-well text-score">
          <Compass size={16} weight="duotone" />
        </div>
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-text-faint">
              {t("today.coach.title")}
            </span>
            {coach.timingRate !== null && (
              <span className="px-2 py-0.5 rounded-full liquid-well text-[10px] font-mono tabular text-text-secondary">
                {t("today.coach.timing", { pct: Math.round(coach.timingRate * 100) })}
              </span>
            )}
            {coach.aimRate !== null && (
              <span className="px-2 py-0.5 rounded-full liquid-well text-[10px] font-mono tabular text-text-secondary">
                {t("today.coach.aim", { pct: Math.round(coach.aimRate * 100) })}
              </span>
            )}
          </div>
          <p className="text-xs sm:text-[13px] text-text-main leading-relaxed">
            {formattedSentence}
          </p>
        </div>
      </div>

      {isTrainerDrill(coach.suggestedScenarioKey) && (
        <Button
          type="button"
          variant="secondary"
          size="sm"
          loading={launching}
          icon={<Play size={12} weight="fill" />}
          onClick={() => onStartSuggestedDrill(coach.suggestedScenarioKey!)}
          className="shrink-0 self-start sm:self-center max-w-full sm:max-w-[230px]"
        >
          <span className="truncate block">
            {t("today.coach.tryDrill", { name: t(`today.drill.${coach.suggestedScenarioKey}`) })}
          </span>
        </Button>
      )}
    </section>
  );
}
