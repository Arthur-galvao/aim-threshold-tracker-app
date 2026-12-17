export {
  getGameSettings,
  saveGameSettings,
  launchTraining,
  getTrainerPath,
  setTrainerPath,
  getAutostart,
  setAutostart,
  scheduleReminder,
  onTrainNow,
  GAME_IMPORT_START,
  GAME_IMPORT_END,
  pickStatsFolder as pickTrainerPathDialog,
  type LaunchTrainingInput as LaunchTrainingArgs,
  type LaunchTrainingResult,
  type ScheduleReminderInput as ScheduledReminderPayload,
} from "@/lib/tauri-bridge";

export type LaunchTrainingCode = "not_configured" | "not_found" | "failed";
