import React, { useEffect } from "react";
import { motion } from "motion/react";
import {
  ChartBar,
  Crosshair,
  Flame,
  Gear,
} from "@phosphor-icons/react";
import { Kbd, Tooltip, TooltipProvider } from "@/components/ui";
import { useApp } from "@/hooks/useAppData";
import { useI18n } from "@/lib/i18n";
import { cn } from "@/lib/utils";

export type NavTab = "today" | "evolution" | "kovaaks";

export interface DockProps {
  activeTab: NavTab;
  onTabChange: (tab: NavTab) => void;
  onOpenSettings: () => void;
  variant?: "inline" | "mobile-float";
  className?: string;
}

export function Dock({
  activeTab,
  onTabChange,
  onOpenSettings,
  variant = "inline",
  className,
}: DockProps) {
  const { t } = useI18n();
  const { playlistRunner } = useApp();
  const isPlaylistRunning = Boolean(
    playlistRunner?.isRunning && !playlistRunner?.isFinished,
  );

  // Global keyboard shortcuts: 1 (Hoje), 2 (Evolução), 3 (KovaaK's)
  useEffect(() => {
    if (variant !== "inline") return;
    const handleKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;

      if (e.key === "1") {
        e.preventDefault();
        onTabChange("today");
      } else if (e.key === "2") {
        e.preventDefault();
        onTabChange("evolution");
      } else if (e.key === "3") {
        e.preventDefault();
        onTabChange("kovaaks");
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onTabChange, variant]);

  const primaryItems: Array<{
    id: NavTab;
    label: string;
    shortcut: string;
    icon: (active: boolean) => React.ReactNode;
  }> = [
    {
      id: "today",
      label: t("nav.today"),
      shortcut: "1",
      icon: (active) => <Flame size={15} weight={active ? "fill" : "regular"} />,
    },
    {
      id: "evolution",
      label: t("nav.evolution"),
      shortcut: "2",
      icon: (active) => <ChartBar size={15} weight={active ? "fill" : "regular"} />,
    },
  ];

  const kovaaksActive = activeTab === "kovaaks";

  if (variant === "mobile-float") {
    return (
      <nav
        aria-label={t("dock.mobileNav")}
        className={cn(
          "md:hidden fixed bottom-3 left-1/2 -translate-x-1/2 z-40 liquid-float p-1.5 flex items-center gap-1 rounded-full shadow-float",
          className,
        )}
      >
        {primaryItems.map((item) => {
          const isActive = activeTab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => onTabChange(item.id)}
              aria-label={`${item.label} (${item.shortcut})`}
              aria-current={isActive ? "page" : undefined}
              className={cn(
                "group relative flex h-9 px-3.5 items-center justify-center gap-1.5 rounded-full text-xs font-medium transition-all duration-200 cursor-pointer select-none focus-visible:outline-none active:scale-95",
                isActive
                  ? "text-text-main font-semibold"
                  : "text-text-secondary hover:text-text-main",
              )}
            >
              {isActive && (
                <motion.div
                  layoutId="dock-mobile-pill"
                  transition={{ type: "spring", stiffness: 460, damping: 30, mass: 0.75 }}
                  className="absolute inset-0 rounded-full liquid-pill -z-10"
                />
              )}
              <span>{item.icon(isActive)}</span>
              <span>{item.label}</span>
            </button>
          );
        })}

        <div className="h-4 w-[1px] bg-edge mx-0.5" />

        <button
          type="button"
          onClick={() => onTabChange("kovaaks")}
          aria-label={`${t("nav.kovaaks")} (3)`}
          aria-current={kovaaksActive ? "page" : undefined}
          className={cn(
            "relative flex h-9 px-3 items-center justify-center gap-1.5 rounded-full text-xs transition-colors cursor-pointer select-none focus-visible:outline-none press",
            kovaaksActive
              ? "liquid-pill text-text-main font-semibold"
              : "text-text-secondary hover:text-text-main",
          )}
        >
          <Crosshair size={14} weight={kovaaksActive ? "fill" : "regular"} />
          <span>{t("nav.kovaaks")}</span>
          {isPlaylistRunning && <span className="h-1.5 w-1.5 rounded-full bg-emerald" />}
        </button>

        <button
          type="button"
          onClick={onOpenSettings}
          aria-label={t("header.settings")}
          className="group flex h-9 w-9 items-center justify-center rounded-full text-text-secondary hover:text-text-main transition-colors cursor-pointer press"
        >
          <Gear
            size={17}
            weight="regular"
            className="transition-transform duration-300 group-hover:rotate-45"
          />
        </button>
      </nav>
    );
  }

  return (
    <TooltipProvider>
      <div className={cn("inline-flex items-center gap-2 select-none", className)}>
        {/* Primary 2-tab capsule: Hoje & Evolução */}
        <nav
          aria-label={t("dock.mainNav")}
          className="liquid-well p-1 inline-flex items-center gap-1 rounded-full"
        >
          {primaryItems.map((item) => {
            const isActive = activeTab === item.id;
            return (
              <Tooltip
                key={item.id}
                side="bottom"
                sideOffset={10}
                content={
                  <div className="flex items-center gap-2">
                    <span>{item.label}</span>
                    <Kbd>{item.shortcut}</Kbd>
                  </div>
                }
              >
                <button
                  type="button"
                  onClick={() => onTabChange(item.id)}
                  aria-label={`${item.label} (${item.shortcut})`}
                  aria-current={isActive ? "page" : undefined}
                  className={cn(
                    "group relative z-10 flex h-8 px-4 items-center justify-center gap-1.5 rounded-full text-xs font-medium whitespace-nowrap transition-all duration-200 cursor-pointer select-none focus-visible:outline-none active:scale-95",
                    isActive
                      ? "text-text-main font-semibold"
                      : "text-text-secondary hover:text-text-main",
                  )}
                >
                  {isActive && (
                    <motion.div
                      layoutId="dock-active-pill"
                      transition={{ type: "spring", stiffness: 460, damping: 30, mass: 0.75 }}
                      className="absolute inset-0 rounded-full liquid-pill -z-10"
                    />
                  )}
                  <span
                    className={cn(
                      "inline-flex transition-transform duration-200",
                      isActive ? "text-score scale-105" : "group-hover:text-text-main",
                    )}
                  >
                    {item.icon(isActive)}
                  </span>
                  <span>{item.label}</span>
                </button>
              </Tooltip>
            );
          })}
        </nav>

        {/* Visually secondary single entry for KovaaK's legacy tools */}
        <Tooltip
          side="bottom"
          sideOffset={10}
          content={
            <div className="flex items-center gap-2">
              <span>{t("nav.kovaaksSub")}</span>
              <Kbd>3</Kbd>
            </div>
          }
        >
          <button
            type="button"
            onClick={() => onTabChange("kovaaks")}
            aria-label={`${t("nav.kovaaks")} (3)`}
            aria-current={kovaaksActive ? "page" : undefined}
            className={cn(
              "inline-flex h-8 px-3 items-center gap-1.5 rounded-full text-xs whitespace-nowrap transition-colors cursor-pointer select-none focus-visible:outline-none press",
              kovaaksActive
                ? "liquid-pill text-text-main font-semibold"
                : "text-text-secondary hover:text-text-main hover:bg-surface-hover/70",
            )}
          >
            <Crosshair
              size={13}
              weight={kovaaksActive ? "fill" : "regular"}
              className={kovaaksActive ? "text-score" : "opacity-80"}
            />
            <span>{t("nav.kovaaks")}</span>
            {isPlaylistRunning && (
              <span
                className="h-1.5 w-1.5 rounded-full bg-emerald"
                title={t("dock.activePlaylist")}
              />
            )}
          </button>
        </Tooltip>
      </div>
    </TooltipProvider>
  );
}
