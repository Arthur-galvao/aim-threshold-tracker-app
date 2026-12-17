import { useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import {
  CheckCircle,
  Crown,
  Lightning,
  Sparkle,
  TrendUp,
  Trophy,
  X,
} from "@phosphor-icons/react";
import type { RunCelebration } from "@/hooks/useGame";
import { useI18n } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { playCelebrationChime } from "./soundEffects";

export interface CelebrationBannerProps {
  celebration: RunCelebration | null;
  soundEnabled: boolean;
  motionEnabled: boolean;
  onDismiss: () => void;
}

export function CelebrationBanner({
  celebration,
  soundEnabled,
  motionEnabled,
  onDismiss,
}: CelebrationBannerProps) {
  const { t } = useI18n();
  const [hovered, setHovered] = useState(false);
  const lastPlayedIdRef = useRef<string | null>(null);

  // Play chime once per unique celebration
  useEffect(() => {
    if (!celebration) return;
    if (lastPlayedIdRef.current === celebration.id) return;
    lastPlayedIdRef.current = celebration.id;
    playCelebrationChime(celebration.isMajor ? "major" : "standard", soundEnabled);
  }, [celebration, soundEnabled]);

  // Auto-dismiss timer (pauses on hover or hidden tab)
  useEffect(() => {
    if (!celebration || hovered) return;
    if (typeof document !== "undefined" && document.hidden) return;
    const ms = celebration.isMajor ? 9000 : 6500;
    const timer = window.setTimeout(onDismiss, ms);
    return () => window.clearTimeout(timer);
  }, [celebration, hovered, onDismiss]);

  // Escape key dismisses cleanly
  useEffect(() => {
    if (!celebration) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onDismiss();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [celebration, onDismiss]);

  const headline = (() => {
    if (!celebration) return "";
    if (celebration.diff.bossDefeatedNow) return t("today.celebration.bossDefeated");
    if (celebration.diff.levelUp) {
      return t("today.celebration.levelUp", { level: celebration.newLevel });
    }
    if (celebration.comebackNow) return t("today.celebration.comeback");
    if (celebration.newRunsCount > 1) {
      return t("today.celebration.batchTitle", { n: celebration.newRunsCount });
    }
    return t("today.celebration.runTitle");
  })();

  const deltaPct =
    celebration && celebration.diff.deltaVsMedian !== null
      ? Math.round(celebration.diff.deltaVsMedian * 1000) / 10
      : null;

  return (
    <div
      aria-live="polite"
      aria-atomic="true"
      className="pointer-events-none fixed inset-x-0 top-[76px] z-40 flex justify-center px-4"
    >
      <AnimatePresence>
        {celebration && (
          <motion.div
            key={celebration.id}
            role="status"
            onMouseEnter={() => setHovered(true)}
            onMouseLeave={() => setHovered(false)}
            initial={
              motionEnabled
                ? { opacity: 0, transform: "translateY(-10px) scale(0.95)" }
                : { opacity: 0 }
            }
            animate={
              motionEnabled
                ? { opacity: 1, transform: "translateY(0px) scale(1)" }
                : { opacity: 1 }
            }
            exit={
              motionEnabled
                ? { opacity: 0, transform: "translateY(-8px) scale(0.96)" }
                : { opacity: 0 }
            }
            transition={{ duration: 0.24, ease: [0.23, 1, 0.32, 1] }}
            className={cn(
              "pointer-events-auto liquid-float max-w-xl w-full px-4 py-3.5 shadow-float border",
              celebration.diff.bossDefeatedNow
                ? "border-emerald-edge shadow-[0_14px_42px_-8px_rgb(var(--emerald-rgb)/0.38)]"
                : celebration.isMajor
                  ? "border-amber-edge shadow-[0_14px_42px_-8px_rgb(var(--amber-rgb)/0.35)]"
                  : "border-glass-edge-strong",
            )}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-start gap-3 min-w-0">
                <div
                  className={cn(
                    "mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-control border",
                    celebration.diff.bossDefeatedNow
                      ? "bg-emerald-soft text-emerald border-emerald-edge"
                      : celebration.isMajor
                        ? "bg-amber-soft text-amber border-amber-edge"
                        : "bg-score-soft text-score border-glass-edge-strong",
                  )}
                >
                  {celebration.diff.bossDefeatedNow ? (
                    <Crown size={18} weight="fill" />
                  ) : celebration.diff.levelUp ? (
                    <Trophy size={18} weight="fill" />
                  ) : celebration.comebackNow ? (
                    <Sparkle size={18} weight="fill" />
                  ) : (
                    <Lightning size={18} weight="fill" />
                  )}
                </div>

                <div className="min-w-0">
                  <div className="text-sm font-semibold text-text-main leading-snug">
                    {headline}
                  </div>
                  <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px] font-medium">
                    {celebration.diff.bossDamageDealt > 0 && (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-amber-soft text-amber border border-amber-edge font-mono tabular">
                        <Lightning size={11} weight="fill" />
                        {t("today.celebration.bossHit", {
                          dmg: celebration.diff.bossDamageDealt,
                        })}
                      </span>
                    )}

                    {deltaPct !== null && (
                      <span
                        className={cn(
                          "inline-flex items-center gap-1 px-2 py-0.5 rounded-full border font-mono tabular",
                          deltaPct >= 0
                            ? "bg-emerald-soft text-emerald border-emerald-edge"
                            : "liquid-well text-text-secondary border-glass-edge",
                        )}
                      >
                        {deltaPct >= 0 && <TrendUp size={11} weight="bold" />}
                        {deltaPct >= 0
                          ? t("today.celebration.vsMedianPos", { pct: deltaPct.toFixed(1) })
                          : t("today.celebration.vsMedianNeg", { pct: deltaPct.toFixed(1) })}
                      </span>
                    )}

                    {celebration.diff.xpGained > 0 && (
                      <span className="inline-flex items-center px-2 py-0.5 rounded-full bg-score-soft text-score border border-glass-edge font-mono tabular">
                        {t("today.celebration.xp", { xp: celebration.diff.xpGained })}
                      </span>
                    )}

                    {celebration.diff.dayDoneNow && (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-soft text-emerald border border-emerald-edge">
                        <CheckCircle size={11} weight="fill" />
                        {t("today.celebration.dayDone")}
                      </span>
                    )}

                    {celebration.diff.missionDoneNow && (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-soft text-emerald border border-emerald-edge">
                        <CheckCircle size={11} weight="fill" />
                        {t("today.celebration.missionDone")}
                      </span>
                    )}
                  </div>
                </div>
              </div>

              <button
                type="button"
                onClick={onDismiss}
                aria-label={t("today.celebration.dismiss")}
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full liquid-well text-text-secondary hover:text-text-main cursor-pointer press focus-visible:outline-none"
              >
                <X size={13} weight="bold" />
              </button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
