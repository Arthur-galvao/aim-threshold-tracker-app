import { useEffect, useState } from "react";
import { CheckCircle } from "@phosphor-icons/react";
import type { LoopBoss } from "@/lib/loop";
import type { LoopHitEvent } from "@/hooks/useLoop";
import { useI18n, type Key } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { bossStageFor, LoopBossArt } from "./LoopBossArt";

export interface LoopBossCardProps {
  boss: LoopBoss;
  todayDamage: number;
  damageMaxed: boolean;
  live?: boolean;
  motionEnabled?: boolean;
  hitEvent?: LoopHitEvent | null;
  className?: string;
}

export function LoopBossCard({
  boss,
  todayDamage,
  damageMaxed,
  live = false,
  motionEnabled = true,
  hitEvent = null,
  className,
}: LoopBossCardProps) {
  const { t } = useI18n();
  const stage = bossStageFor(boss.hp, boss.defeated);
  const hpDisplay = boss.defeated ? 0 : Math.max(1, Math.round(boss.hp));
  const hpPct = boss.defeated ? 0 : Math.max(0, Math.min(100, (boss.hp / boss.maxHp) * 100));
  const damageDisplay = Math.round(todayDamage);

  const [activeHit, setActiveHit] = useState<LoopHitEvent | null>(hitEvent);

  useEffect(() => {
    if (!hitEvent || hitEvent.damage <= 0) return;
    setActiveHit(hitEvent);
    const timer = window.setTimeout(() => {
      setActiveHit((cur) => (cur?.id === hitEvent.id ? null : cur));
    }, 1500);
    return () => window.clearTimeout(timer);
  }, [hitEvent]);

  const variantKey = `loop.boss.name.${((boss.variant % 6) + 6) % 6}` as Key;

  return (
    <div
      className={cn(
        "relative flex flex-col justify-between rounded-tile liquid-well overflow-hidden",
        live ? "p-5 short:!p-3.5" : "p-4 sm:p-5 short:!p-3.5",
        stage === "critical" && "border-amber-edge/70",
        stage === "defeated" && "border-emerald-edge/70",
        className,
      )}
    >
      {/* Top Meta Row — minimal, calm, <= 3 words in live mode */}
      <div className="flex items-center justify-between gap-2 z-10">
        <div className="min-w-0">
          {!live && (
            <div className="text-[11px] font-medium text-text-secondary">
              {t("loop.boss.label")}
            </div>
          )}
          <div
            className={cn(
              "font-semibold text-text-main truncate",
              live ? "text-lg tracking-tight" : "text-[16px]",
            )}
          >
            {t(variantKey)}
          </div>
        </div>

        {boss.defeated ? (
          <span className="shrink-0 inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-emerald-soft text-emerald border border-emerald-edge text-xs font-semibold">
            <CheckCircle size={13} weight="fill" />
            <span>{t("loop.boss.defeated")}</span>
          </span>
        ) : damageMaxed ? (
          <span className="shrink-0 px-2.5 py-1 rounded-full liquid-pill text-text-secondary text-[11px] font-medium">
            {t("loop.boss.maxedShort")}
          </span>
        ) : null}
      </div>

      {/* Generative Boss Visual Stage */}
      <div
        className={cn(
          "relative flex-1 flex items-center justify-center my-1 min-h-[140px] sm:min-h-[168px] short:!min-h-[96px]",
          activeHit && motionEnabled && "boss-hit-active",
        )}
      >
        <LoopBossArt
          variant={boss.variant}
          stage={stage}
          motionEnabled={motionEnabled}
          className={cn(live ? "max-h-[260px]" : "max-h-[235px]", "short:!max-h-[min(235px,34vh)]")}
        />

        {activeHit && (
          <div
            key={activeHit.id}
            aria-hidden="true"
            className={cn(
              "boss-damage-pop pointer-events-none absolute top-12 right-3 px-3 py-1 rounded-full font-mono font-bold text-[#030712] shadow-[0_6px_22px_rgb(var(--amber-rgb)/0.55)]",
              live ? "text-[15px]" : "text-xs",
              activeHit.isRecord
                ? "bg-amber"
                : "bg-score",
            )}
          >
            -{activeHit.damage} HP
          </div>
        )}
      </div>

      {/* 100 HP Readout + Crystalline Progress Bar */}
      <div className="space-y-2 z-10">
        <div className="flex items-baseline justify-between gap-2">
          <span
            className={cn(
              "font-mono tabular font-bold text-text-main",
              live ? "text-2xl sm:text-3xl tracking-tight" : "text-sm",
            )}
          >
            {t("loop.boss.hp", { hp: hpDisplay, max: boss.maxHp })}
          </span>
          {!boss.defeated && damageDisplay > 0 && (
            <span
              className={cn(
                "font-mono tabular text-text-secondary",
                live ? "text-sm font-semibold" : "text-xs",
              )}
            >
              {t("loop.boss.damageToday", { dmg: damageDisplay })}
            </span>
          )}
        </div>

        <div
          role="progressbar"
          aria-label={t(variantKey)}
          aria-valuemin={0}
          aria-valuemax={boss.maxHp}
          aria-valuenow={hpDisplay}
          className={cn(
            "relative w-full rounded-full overflow-hidden bg-white/[0.08] border border-white/[0.08]",
            live ? "h-3.5" : "h-2.5",
          )}
        >
          <div
            className={cn(
              "h-full rounded-full transition-[width] duration-300 ease-out",
              stage === "defeated"
                ? "bg-emerald"
                : stage === "critical"
                  ? "bg-amber shadow-[0_0_12px_rgb(var(--amber-rgb)/0.55)]"
                  : "bg-score shadow-[0_0_12px_rgb(var(--score-rgb)/0.45)]",
            )}
            style={{ width: `${hpPct}%` }}
          />
        </div>
      </div>
    </div>
  );
}
