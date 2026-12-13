import { useEffect, useState } from "react";
import { Bell, CalendarCheck, FolderOpen, Sparkle } from "@phosphor-icons/react";
import {
  Button,
  Dialog,
  DialogBackdrop,
  DialogDescription,
  DialogPopup,
  DialogPortal,
  DialogTitle,
  Input,
  Switch,
} from "@/components/ui";
import { pickTrainerPathDialog } from "@/hooks/gameBridge";
import type { UpdatePlanInput } from "@/hooks/useGame";
import { MAX_WEEKLY_GOAL, MIN_WEEKLY_GOAL } from "@/lib/game";
import { useI18n } from "@/lib/i18n";
import { cn } from "@/lib/utils";

export interface GameOnboardingDialogProps {
  open: boolean;
  /** True when opened automatically on first launch; false when editing later. */
  isFirstLaunch: boolean;
  initialRoutineCue: string;
  initialTime: string | null;
  initialWeeklyGoal: number;
  initialRemindersEnabled: boolean;
  initialAutostart: boolean;
  /** Non-null when openVaim path was detected or already saved. */
  initialTrainerPath: string | null;
  onSave: (input: UpdatePlanInput) => Promise<void>;
  onSkip: () => Promise<void>;
  onClose: () => void;
}

const GOAL_OPTIONS = Array.from(
  { length: MAX_WEEKLY_GOAL - MIN_WEEKLY_GOAL + 1 },
  (_, idx) => MIN_WEEKLY_GOAL + idx,
);

export function GameOnboardingDialog({
  open,
  isFirstLaunch,
  initialRoutineCue,
  initialTime,
  initialWeeklyGoal,
  initialRemindersEnabled,
  initialAutostart,
  initialTrainerPath,
  onSave,
  onSkip,
  onClose,
}: GameOnboardingDialogProps) {
  const { t } = useI18n();
  const [routineCue, setRoutineCue] = useState(initialRoutineCue);
  const [timeLocal, setTimeLocal] = useState(initialTime ?? "19:00");
  const [weeklyGoal, setWeeklyGoal] = useState(initialWeeklyGoal);
  const [remindersEnabled, setRemindersEnabled] = useState(
    isFirstLaunch ? true : initialRemindersEnabled,
  );
  const [autostart, setAutostart] = useState(initialAutostart);
  const [trainerPath, setTrainerPath] = useState(initialTrainerPath ?? "");
  const [saving, setSaving] = useState(false);

  // Show openVaim path field only if not detected (or if user is editing and wants to change it)
  const trainerWasDetected = Boolean(initialTrainerPath && initialTrainerPath.trim().length > 0);
  const [showTrainerOverride, setShowTrainerOverride] = useState(!trainerWasDetected);

  useEffect(() => {
    if (!open) return;
    setRoutineCue(initialRoutineCue);
    setTimeLocal(initialTime ?? "19:00");
    setWeeklyGoal(initialWeeklyGoal);
    setRemindersEnabled(isFirstLaunch ? true : initialRemindersEnabled);
    setAutostart(initialAutostart);
    setTrainerPath(initialTrainerPath ?? "");
    setShowTrainerOverride(!initialTrainerPath);
  }, [
    open,
    isFirstLaunch,
    initialRoutineCue,
    initialTime,
    initialWeeklyGoal,
    initialRemindersEnabled,
    initialAutostart,
    initialTrainerPath,
  ]);

  const handleBrowseTrainer = async () => {
    const picked = await pickTrainerPathDialog(t("today.onboarding.trainerLabel"));
    if (picked) setTrainerPath(picked);
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      await onSave({
        routineCue,
        reminderTimeLocal: timeLocal && /^\d{2}:\d{2}$/.test(timeLocal) ? timeLocal : "19:00",
        weeklyGoal,
        remindersEnabled,
        autostart,
        trainerPath: showTrainerOverride ? (trainerPath.trim() || null) : undefined,
      });
      onClose();
    } finally {
      setSaving(false);
    }
  };

  const handleSkip = async () => {
    setSaving(true);
    try {
      await onSkip();
      onClose();
    } finally {
      setSaving(false);
    }
  };

  const chips = [
    t("today.onboarding.chip1"),
    t("today.onboarding.chip2"),
    t("today.onboarding.chip3"),
  ];

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) {
          if (isFirstLaunch) void handleSkip();
          else onClose();
        }
      }}
    >
      <DialogPortal>
        <DialogBackdrop />
        <DialogPopup
          variant="dialog"
          className="max-w-lg max-h-[92vh] p-0 overflow-hidden flex flex-col"
        >
          {/* Header */}
          <div className="px-5 pt-4 pb-3 border-b border-edge shrink-0 pr-12">
            <div className="flex items-center gap-2">
              <div className="flex h-7 w-7 items-center justify-center rounded-control bg-score-soft text-score border border-glass-edge">
                <Sparkle size={15} weight="duotone" />
              </div>
              <DialogTitle className="text-base font-semibold text-text-main">
                {t("today.onboarding.title")}
              </DialogTitle>
            </div>
            <DialogDescription className="mt-1 text-xs text-text-secondary leading-snug">
              {t("today.onboarding.subtitle")}
            </DialogDescription>
          </div>

          {/* Body */}
          <div className="flex-1 overflow-y-auto scroll-y px-5 py-3 space-y-2.5">
            {/* 1. Routine cue + Time */}
            <div className="liquid-well p-3 space-y-2">
              <label
                htmlFor="game-routine-input"
                className="block text-xs font-semibold text-text-main"
              >
                {t("today.onboarding.routineLabel")}
              </label>

              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs text-text-secondary shrink-0">
                  {t("today.onboarding.routinePrefix")}
                </span>
                <Input
                  id="game-routine-input"
                  type="text"
                  value={routineCue}
                  onChange={(e) => setRoutineCue(e.target.value)}
                  placeholder={t("today.onboarding.routinePlaceholder")}
                  maxLength={80}
                  className="flex-1 min-w-[150px] py-1.5 text-xs"
                />
                <span className="text-xs text-text-secondary shrink-0">
                  {t("today.onboarding.routineSuffix")}
                </span>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                <div className="flex flex-wrap items-center gap-1.5">
                  {chips.map((chip) => (
                    <button
                      key={chip}
                      type="button"
                      onClick={() => setRoutineCue(chip)}
                      className={cn(
                        "px-2.5 py-1 rounded-full text-[11px] transition-colors cursor-pointer press",
                        routineCue.trim().toLowerCase() === chip.toLowerCase()
                          ? "bg-score-soft text-score border border-glass-edge-strong font-medium"
                          : "glass-control text-text-secondary hover:text-text-main",
                      )}
                    >
                      {chip}
                    </button>
                  ))}
                </div>

                <label className="inline-flex items-center gap-2 text-xs text-text-secondary shrink-0">
                  <span>{t("today.onboarding.timeLabel")}</span>
                  <input
                    type="time"
                    value={timeLocal}
                    onChange={(e) => setTimeLocal(e.target.value)}
                    aria-label={t("today.onboarding.timeLabel")}
                    className="field w-[104px] py-1 px-2 text-xs font-mono tabular"
                  />
                </label>
              </div>
            </div>

            {/* 2. Weekly goal (2..6 days) */}
            <div className="liquid-well p-3 space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 text-xs font-semibold text-text-main">
                  <CalendarCheck size={14} weight="duotone" className="text-score" />
                  {t("today.onboarding.goalLabel")}
                </span>
                <span className="text-xs font-mono tabular text-score font-semibold">
                  {t("today.onboarding.goalDays", { n: weeklyGoal })}
                </span>
              </div>
              <div className="grid grid-cols-5 gap-1.5">
                {GOAL_OPTIONS.map((goal) => {
                  const active = weeklyGoal === goal;
                  return (
                    <button
                      key={goal}
                      type="button"
                      onClick={() => setWeeklyGoal(goal)}
                      aria-pressed={active}
                      className={cn(
                        "py-1.5 rounded-control text-xs font-mono tabular font-semibold transition-all cursor-pointer press",
                        active
                          ? "bg-score text-base shadow-[0_4px_14px_-3px_rgb(var(--score-rgb)/0.5)]"
                          : "glass-control text-text-secondary hover:text-text-main",
                      )}
                    >
                      {goal}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* 3. Reminders & Start with Windows */}
            <div className="liquid-well p-3 space-y-2.5">
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-text-main">
                    <Bell size={13} weight="duotone" className="text-score" />
                    <span>{t("today.onboarding.remindersLabel")}</span>
                  </div>
                  <p className="mt-0.5 text-[11px] text-text-faint leading-snug">
                    {t("today.onboarding.remindersDesc")}
                  </p>
                </div>
                <Switch
                  checked={remindersEnabled}
                  onCheckedChange={setRemindersEnabled}
                  aria-label={t("today.onboarding.remindersLabel")}
                />
              </div>

              <div className="h-px bg-edge" />

              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-xs font-semibold text-text-main">
                    {t("today.onboarding.autostartLabel")}
                  </div>
                  <p className="mt-0.5 text-[11px] text-text-faint leading-snug">
                    {t("today.onboarding.autostartDesc")}
                  </p>
                </div>
                <Switch
                  checked={autostart}
                  onCheckedChange={setAutostart}
                  aria-label={t("today.onboarding.autostartLabel")}
                />
              </div>
            </div>

            {/* 4. openVaim path — shown automatically ONLY when not detected */}
            {showTrainerOverride && (
              <div className="liquid-well p-3 space-y-1.5">
                <label
                  htmlFor="game-trainer-path"
                  className="block text-xs font-semibold text-text-main"
                >
                  {t("today.onboarding.trainerLabel")}
                </label>
                <div className="flex items-center gap-2">
                  <Input
                    id="game-trainer-path"
                    type="text"
                    value={trainerPath}
                    onChange={(e) => setTrainerPath(e.target.value)}
                    placeholder={t("today.onboarding.trainerPlaceholder")}
                    className="flex-1 text-xs font-mono py-1.5"
                  />
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    icon={<FolderOpen size={14} />}
                    onClick={() => void handleBrowseTrainer()}
                  >
                    {t("today.onboarding.trainerPick")}
                  </Button>
                </div>
                <p className="text-[11px] text-text-faint">
                  {t("today.onboarding.trainerHint")}
                </p>
              </div>
            )}

            {!showTrainerOverride && !isFirstLaunch && (
              <button
                type="button"
                onClick={() => setShowTrainerOverride(true)}
                className="text-[11px] text-text-faint hover:text-text-main transition-colors cursor-pointer underline underline-offset-2"
              >
                {t("today.onboarding.trainerLabel")}: {initialTrainerPath}
              </button>
            )}
          </div>

          {/* Footer */}
          <div className="px-5 py-3 border-t border-edge flex items-center justify-between gap-2 shrink-0">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={saving}
              onClick={() => (isFirstLaunch ? void handleSkip() : onClose())}
            >
              {isFirstLaunch ? t("today.onboarding.skip") : t("hist.cancel")}
            </Button>

            <Button
              type="button"
              variant="primary"
              size="md"
              loading={saving}
              onClick={() => void handleSave()}
            >
              {t("today.onboarding.save")}
            </Button>
          </div>
        </DialogPopup>
      </DialogPortal>
    </Dialog>
  );
}
