import { useState } from "react";
import { Check, Gear, Palette, Target } from "@phosphor-icons/react";
import {
  Popover,
  PopoverPopup,
  PopoverPortal,
  PopoverPositioner,
  PopoverTrigger,
  Tooltip,
  TooltipProvider,
} from "@/components/ui";
import { Dock, type NavTab } from "./Dock";
import { useI18n } from "@/lib/i18n";
import { APP_THEMES, type AppTheme } from "@/lib/theme";
import { cn } from "@/lib/utils";

export interface TopBarProps {
  activeTab: NavTab;
  onTabChange: (tab: NavTab) => void;
  onOpenSettings: () => void;
  currentTheme?: AppTheme;
  onThemeChange?: (theme: AppTheme) => void;
  className?: string;
}

export function TopBar({
  activeTab,
  onTabChange,
  onOpenSettings,
  currentTheme = "cyber-lab",
  onThemeChange,
  className,
}: TopBarProps) {
  const { t, lang } = useI18n();
  const [themeOpen, setThemeOpen] = useState(false);

  return (
    <header className={cn("w-full pt-3 pb-2.5 select-none shrink-0 z-30", className)}>
      <div className="liquid-surface liquid-interactive px-3 py-2 rounded-full flex items-center justify-between gap-3">
        {/* Left: Minimal Brand Mark */}
        <div className="flex items-center gap-2.5 min-w-0">
          <div
            aria-hidden="true"
            className="flex h-8 w-8 items-center justify-center rounded-full liquid-well text-score shrink-0"
          >
            <Target size={17} weight="bold" />
          </div>
          <span className="hidden sm:inline text-xs font-semibold tracking-tight text-text-main">
            Central Aim
          </span>
        </div>

        {/* Center: Hoje + Evolução (and secondary KovaaK's entry) */}
        <div className="hidden md:flex items-center justify-center">
          <Dock
            activeTab={activeTab}
            onTabChange={onTabChange}
            onOpenSettings={onOpenSettings}
            variant="inline"
          />
        </div>

        {/* Right: Theme + Settings only */}
        <div className="flex items-center gap-2 shrink-0">
          {onThemeChange && (
            <Popover open={themeOpen} onOpenChange={setThemeOpen}>
              <PopoverTrigger
                render={
                  <button
                    type="button"
                    aria-label={t("topbar.themeVisual")}
                    title={t("topbar.themeVisual")}
                    className="group flex h-8 w-8 items-center justify-center rounded-full liquid-pill text-score hover:text-text-main cursor-pointer focus-visible:outline-none press"
                  />
                }
              >
                <Palette
                  size={16}
                  weight="duotone"
                  className={cn(
                    "transition-transform duration-300 group-hover:rotate-12 group-hover:scale-110",
                    themeOpen && "rotate-12 scale-110",
                  )}
                />
              </PopoverTrigger>
              <PopoverPortal>
                <PopoverPositioner side="bottom" align="end" sideOffset={10}>
                  <PopoverPopup className="liquid-float w-60 p-2.5 shadow-float">
                    <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-text-secondary">
                      {lang === "pt" ? "Tema" : "Theme"}
                    </div>
                    <div className="mt-1 flex flex-col gap-1">
                      {APP_THEMES.map((item) => {
                        const isSelected = currentTheme === item.id;
                        return (
                          <button
                            key={item.id}
                            type="button"
                            onClick={() => {
                              onThemeChange(item.id);
                              setThemeOpen(false);
                            }}
                            className={cn(
                              "group flex items-center justify-between gap-2.5 px-2.5 py-2 rounded-control text-xs transition-all duration-200 cursor-pointer select-none press text-left",
                              isSelected
                                ? "liquid-pill text-text-main font-semibold"
                                : "hover:bg-surface-hover text-text-secondary hover:text-text-main",
                            )}
                          >
                            <div className="flex items-center gap-2.5 min-w-0">
                              <span
                                className="h-3 w-3 rounded-full shrink-0 border border-white/25"
                                style={{
                                  backgroundColor: item.color,
                                  boxShadow: `0 0 10px ${item.color}`,
                                }}
                              />
                              <span className="truncate">{item.name}</span>
                            </div>
                            {isSelected && (
                              <Check size={13} weight="bold" className="text-score shrink-0" />
                            )}
                          </button>
                        );
                      })}
                    </div>
                  </PopoverPopup>
                </PopoverPositioner>
              </PopoverPortal>
            </Popover>
          )}

          <TooltipProvider>
            <Tooltip side="bottom" sideOffset={8} content={t("header.settings")}>
              <button
                type="button"
                onClick={onOpenSettings}
                aria-label={t("header.settings")}
                className="group hidden md:flex h-8 w-8 items-center justify-center rounded-full liquid-pill text-text-secondary hover:text-text-main cursor-pointer focus-visible:outline-none press"
              >
                <Gear
                  size={16}
                  weight="regular"
                  className="transition-transform duration-300 group-hover:rotate-90"
                />
              </button>
            </Tooltip>
          </TooltipProvider>
        </div>
      </div>
    </header>
  );
}
