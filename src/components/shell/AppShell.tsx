import { useCallback } from "react";
import { Backdrop } from "./Backdrop";
import { Dock, type NavTab } from "./Dock";
import { TopBar } from "./TopBar";
import type { AppTheme } from "@/lib/theme";
import type { AnimationLevel } from "@/lib/frame-throttle";
import { cn } from "@/lib/utils";

export interface AppShellProps {
  activeTab: NavTab;
  onTabChange: (tab: NavTab) => void;
  onOpenSettings: () => void;
  currentTheme?: AppTheme;
  onThemeChange?: (theme: AppTheme) => void;
  animationLevel?: AnimationLevel;
  className?: string;
  children: React.ReactNode;
}

export function AppShell({
  activeTab,
  onTabChange,
  onOpenSettings,
  currentTheme,
  onThemeChange,
  animationLevel = "moderado",
  className,
  children,
}: AppShellProps) {
  const handleStagePointerMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement | null;
    if (!target) return;
    const card = target.closest<HTMLElement>(".glass, .liquid-surface, .liquid-interactive");
    if (card) {
      const rect = card.getBoundingClientRect();
      card.style.setProperty("--mx", `${e.clientX - rect.left}px`);
      card.style.setProperty("--my", `${e.clientY - rect.top}px`);
    }
  }, []);

  return (
    <div
      onPointerMove={handleStagePointerMove}
      className={cn(
        "relative isolate h-screen w-screen overflow-hidden bg-transparent text-text-main flex flex-col",
        className,
      )}
    >
      <Backdrop animationLevel={animationLevel} />

      <Dock
        activeTab={activeTab}
        onTabChange={onTabChange}
        onOpenSettings={onOpenSettings}
        variant="mobile-float"
      />

      <div className="relative z-10 flex-1 flex flex-col h-full min-w-0 pb-16 md:pb-0 overflow-hidden">
        <div className="w-full max-w-[1600px] mx-auto px-4 md:px-6 flex flex-col h-full">
          <TopBar
            activeTab={activeTab}
            onTabChange={onTabChange}
            onOpenSettings={onOpenSettings}
            currentTheme={currentTheme}
            onThemeChange={onThemeChange}
          />

          <main
            key={activeTab}
            className={cn(
              "flex-1 min-h-0 pb-4 pr-0.5",
              activeTab === "today" ? "overflow-y-auto md:overflow-hidden" : "scroll-y",
            )}
          >
            {children}
          </main>
        </div>
      </div>
    </div>
  );
}
