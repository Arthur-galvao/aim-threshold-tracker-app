import { Flame, Minus, Plus } from "@phosphor-icons/react";
import { Switch } from "@/components/ui";
import { useLoop } from "@/hooks/useLoop";
import { useI18n } from "@/lib/i18n";
import { cn } from "@/lib/utils";

const WEEKLY_GOALS = [2, 3, 4, 5, 6] as const;

export function SettingsTodaySection() {
  const { t } = useI18n();
  const { settings, autostart, updateLoopSettings, toggleAutostart } = useLoop();

  return (
    <section className="space-y-2">
      <label className="text-[11px] font-semibold uppercase tracking-wider text-text-faint px-1 flex items-center gap-1.5">
        <Flame size={13} weight="bold" />
        <span>{t("settings.today.section")}</span>
      </label>

      <div className="glass-inset divide-y divide-edge">
        {/* Prompt on/off */}
        <div className="p-4 flex items-center justify-between gap-4">
          <div className="space-y-0.5">
            <span className="text-xs font-semibold text-text-main block">
              {t("settings.today.cue")}
            </span>
            <span className="text-[11px] text-text-secondary block">
              {t("settings.today.cueDesc")}
            </span>
          </div>
          <Switch
            checked={settings.cueEnabled}
            onCheckedChange={(val) => void updateLoopSettings({ cueEnabled: val })}
          />
        </div>

        {/* Target minutes (1..15) */}
        <div className="p-4 flex items-center justify-between gap-4">
          <div className="space-y-0.5">
            <span className="text-xs font-semibold text-text-main block">
              {t("settings.today.target")}
            </span>
            <span className="text-[11px] text-text-secondary block">
              {t("settings.today.targetDesc")}
            </span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={settings.targetMinutes <= 1}
              onClick={() =>
                void updateLoopSettings({ targetMinutes: Math.max(1, settings.targetMinutes - 1) })
              }
              aria-label="-1 min"
              className="h-7 w-7 rounded-control glass-control flex items-center justify-center text-text-main disabled:opacity-40 cursor-pointer press"
            >
              <Minus size={13} weight="bold" />
            </button>
            <span className="w-14 text-center font-mono tabular text-xs font-bold text-text-main">
              {settings.targetMinutes} min
            </span>
            <button
              type="button"
              disabled={settings.targetMinutes >= 15}
              onClick={() =>
                void updateLoopSettings({ targetMinutes: Math.min(15, settings.targetMinutes + 1) })
              }
              aria-label="+1 min"
              className="h-7 w-7 rounded-control glass-control flex items-center justify-center text-text-main disabled:opacity-40 cursor-pointer press"
            >
              <Plus size={13} weight="bold" />
            </button>
          </div>
        </div>

        {/* Weekly goal (2..6) */}
        <div className="p-4 flex flex-wrap items-center justify-between gap-3">
          <div className="space-y-0.5">
            <span className="text-xs font-semibold text-text-main block">
              {t("settings.today.weeklyGoal")}
            </span>
            <span className="text-[11px] text-text-secondary block">
              {t("settings.today.weeklyGoalDesc")}
            </span>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            {WEEKLY_GOALS.map((goal) => {
              const active = settings.weeklyGoal === goal;
              return (
                <button
                  key={goal}
                  type="button"
                  onClick={() => void updateLoopSettings({ weeklyGoal: goal })}
                  className={cn(
                    "press h-7 min-w-[34px] px-2 rounded-control font-mono tabular text-xs font-semibold cursor-pointer",
                    active
                      ? "bg-score text-[#030712]"
                      : "glass-control text-text-secondary hover:text-text-main",
                  )}
                >
                  {t("settings.today.days", { n: goal })}
                </button>
              );
            })}
          </div>
        </div>

        {/* Sounds */}
        <div className="p-4 flex items-center justify-between gap-4">
          <div className="space-y-0.5">
            <span className="text-xs font-semibold text-text-main block">
              {t("settings.today.sound")}
            </span>
            <span className="text-[11px] text-text-secondary block">
              {t("settings.today.soundDesc")}
            </span>
          </div>
          <Switch
            checked={settings.soundEnabled}
            onCheckedChange={(val) => void updateLoopSettings({ soundEnabled: val })}
          />
        </div>

        {/* Start with Windows */}
        <div className="p-4 flex items-center justify-between gap-4">
          <div className="space-y-0.5">
            <span className="text-xs font-semibold text-text-main block">
              {t("settings.today.autostart")}
            </span>
            <span className="text-[11px] text-text-secondary block">
              {t("settings.today.autostartDesc")}
            </span>
          </div>
          <Switch
            checked={autostart}
            onCheckedChange={(val) => void toggleAutostart(val)}
          />
        </div>
      </div>
    </section>
  );
}
