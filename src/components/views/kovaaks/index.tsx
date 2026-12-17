import { lazy, Suspense } from "react";
import {
  ChartLineUp,
  Flask,
  Playlist as PlaylistIcon,
  Plus,
  Shuffle,
  Timer,
  Warning,
} from "@phosphor-icons/react";
import { Button } from "@/components/ui";
import { ScenarioSwitcher } from "@/components/shell/ScenarioSwitcher";
import { WatcherOrb } from "@/components/shell/WatcherOrb";
import { DashboardView } from "@/components/views/dashboard";
import { useApp } from "@/hooks/useAppData";
import { useLiveSession } from "@/hooks/useLiveSession";
import {
  useSensRandomizer,
  type RandomizerActiveRole,
  type RandomizerMuscleCue,
} from "@/hooks/useSensRandomizer";
import { useI18n, type Key } from "@/lib/i18n";
import type { Task } from "@/lib/types";
import { cn } from "@/lib/utils";

const RandomizerView = lazy(() => import("@/components/views/randomizer"));
const PlaylistView = lazy(() => import("@/components/views/playlist"));
const LabView = lazy(() => import("@/components/views/lab"));

export type KovaaksSubTab = "dashboard" | "randomizer" | "playlist" | "lab";

const ROLE_KEYS: Record<RandomizerActiveRole, Key> = {
  base: "playlistSens.roleBase",
  anchor: "playlistSens.roleAnchor",
  random: "playlistSens.roleRandom",
  off: "playlistSens.roleOff",
};

const CUE_KEYS: Record<RandomizerMuscleCue, Key> = {
  fast: "playlistSens.cueFast",
  slow: "playlistSens.cueSlow",
  base: "playlistSens.cueBase",
};

function SubViewSkeleton() {
  return (
    <div
      aria-busy="true"
      className="flex-1 min-h-[320px] rounded-tile liquid-surface opacity-60 animate-pulse"
    />
  );
}

export interface KovaaksViewProps {
  subTab: KovaaksSubTab;
  onSubTabChange: (tab: KovaaksSubTab) => void;
  tasks: Task[];
  activeTaskId: string | null;
  onSelectTask: (taskId: string) => void;
  onNewScenario: () => void;
  onOpenSessionSheet: () => void;
  onOpenPlaylistManager: () => void;
  watcherActive: boolean;
  onToggleWatcher: () => void;
  className?: string;
}

export function KovaaksView({
  subTab,
  onSubTabChange,
  tasks,
  activeTaskId,
  onSelectTask,
  onNewScenario,
  onOpenSessionSheet,
  onOpenPlaylistManager,
  watcherActive,
  onToggleWatcher,
  className,
}: KovaaksViewProps) {
  const { t } = useI18n();
  const { playlistRunner } = useApp();
  const { settings: randomizerSettings, randomizerState } = useSensRandomizer();
  const live = useLiveSession();

  const isPlaylistRunning = Boolean(
    playlistRunner?.isRunning && !playlistRunner?.isFinished,
  );
  const roleKey = randomizerState.activeRole ? ROLE_KEYS[randomizerState.activeRole] : null;
  const cueKey = randomizerState.muscleCue ? CUE_KEYS[randomizerState.muscleCue] : null;

  const subTabs: Array<{
    id: KovaaksSubTab;
    label: string;
    badge?: boolean;
    icon: (active: boolean) => React.ReactNode;
  }> = [
    {
      id: "dashboard",
      label: t("header.guide"),
      icon: (active) => <ChartLineUp size={15} weight={active ? "fill" : "regular"} />,
    },
    {
      id: "randomizer",
      label: "Randomizer",
      icon: (active) => <Shuffle size={15} weight={active ? "fill" : "regular"} />,
    },
    {
      id: "playlist",
      label: "Playlists",
      badge: isPlaylistRunning,
      icon: (active) => <PlaylistIcon size={15} weight={active ? "fill" : "regular"} />,
    },
    {
      id: "lab",
      label: t("lab.tabLabel"),
      icon: (active) => <Flask size={15} weight={active ? "fill" : "regular"} />,
    },
  ];

  return (
    <div className={cn("flex flex-col gap-3.5", className)}>
      {/* KovaaK's dedicated toolbar: scenario switcher, 4 sub-views, watcher chip & manual log */}
      <div className="liquid-surface px-3 py-2.5 flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <ScenarioSwitcher
            tasks={tasks}
            activeTaskId={activeTaskId}
            onSelectTask={onSelectTask}
            onNewScenario={onNewScenario}
          />

          <nav
            aria-label={t("nav.kovaaks")}
            className="liquid-well p-1 inline-flex items-center gap-0.5 rounded-full"
          >
            {subTabs.map((item) => {
              const active = subTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => onSubTabChange(item.id)}
                  aria-current={active ? "page" : undefined}
                  className={cn(
                    "inline-flex items-center gap-1.5 h-7 px-3 rounded-full text-xs font-medium whitespace-nowrap transition-colors cursor-pointer press focus-visible:outline-none",
                    active
                      ? "liquid-pill text-text-main font-semibold"
                      : "text-text-secondary hover:text-text-main",
                  )}
                >
                  <span className={active ? "text-score" : undefined}>{item.icon(active)}</span>
                  <span>{item.label}</span>
                  {item.badge && <span className="h-1.5 w-1.5 rounded-full bg-emerald" />}
                </button>
              );
            })}
          </nav>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {randomizerSettings.enabled && (
            <div
              className="hidden xl:flex items-center gap-1.5 px-2.5 py-1 rounded-full liquid-well text-[11px] font-mono text-text-secondary whitespace-nowrap"
              title={t("topbar.randomizerChip")}
            >
              <span className="tabular-nums text-text-main">
                {randomizerState.activeSensCm.toFixed(2)} cm/360
              </span>
              {roleKey && (
                <>
                  <span className="text-text-faint">·</span>
                  <span>{t(roleKey)}</span>
                </>
              )}
              {cueKey && (
                <>
                  <span className="text-text-faint">·</span>
                  <span className="truncate">{t(cueKey)}</span>
                </>
              )}
            </div>
          )}

          {randomizerSettings.enabled && randomizerState.rawaccelGuiRunning && (
            <span
              role="status"
              className="hidden md:flex items-center gap-1 px-2 py-1 rounded-full border border-amber-edge bg-amber-soft text-amber text-[11px] whitespace-nowrap"
            >
              <Warning size={12} weight="bold" />
              {t("topbar.rawaccelGui")}
            </span>
          )}

          {(live.openKey || live.endedKey) && (
            <button
              type="button"
              onClick={() => live.openSummary()}
              aria-label={t("session.summary.title")}
              className="flex items-center gap-1.5 h-8 px-3 rounded-full liquid-pill text-[11px] text-text-main whitespace-nowrap cursor-pointer focus-visible:outline-none press"
            >
              <Timer
                size={13}
                weight="bold"
                className={live.openKey ? "text-emerald" : "text-score"}
              />
              <span className="tabular-nums">
                {live.openKey
                  ? t("session.live.badge", { n: live.openRuns })
                  : t("session.live.ready")}
              </span>
            </button>
          )}

          <WatcherOrb active={watcherActive} onToggle={onToggleWatcher} />

          <Button
            variant="primary"
            size="sm"
            icon={<Plus size={14} weight="bold" />}
            onClick={onOpenSessionSheet}
            className="rounded-full px-3"
          >
            <span>{t("session.title")}</span>
          </Button>
        </div>
      </div>

      {/* Selected legacy KovaaK's screen */}
      <Suspense fallback={<SubViewSkeleton />}>
        {subTab === "dashboard" && <DashboardView />}
        {subTab === "randomizer" && <RandomizerView />}
        {subTab === "playlist" && <PlaylistView onOpenManager={onOpenPlaylistManager} />}
        {subTab === "lab" && <LabView />}
      </Suspense>
    </div>
  );
}

export default KovaaksView;
