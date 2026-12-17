import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import { openUrl, revealItemInDir } from "@tauri-apps/plugin-opener";
import type {
  AppData,
  AppDataSnapshot,
  AppSettings,
  CreateTaskResult,
  DetectedPlaylistEvent,
  ImportStats,
  KovaakPlaylistRaw,
  LoadReport,
  Playlist,
  ReplaceAllReason,
  RevisionResult,
  RunRecordedEvent,
  ScenarioMeta,
  SessionFocus,
  SyncGamePlaylistsResult,
  TaskMetaPatch,
  UpsertPlaylistResult,
  WatcherStatus,
} from "./types";
import { DEFAULT_LAB_SETTINGS, DEFAULT_TRAINING_SETTINGS } from "./types";
import { toBackendError } from "./backend-error";
import {
  getWebBackend,
  type LaunchTrainingInput,
  type LaunchTrainingResult,
  type ScheduleReminderInput,
} from "./web-backend";

export type { LaunchTrainingInput, LaunchTrainingResult, ScheduleReminderInput };

const isTauri = () =>
  typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

// ---------------------------------------------------------------------------
// Dados do app (Plano 02): o Rust é o dono do AppData. O front chama comandos de
// mutação e recebe snapshots versionados via "app_data_changed". Sem Tauri, o
// `web-backend` implementa o mesmo contrato sobre localStorage.
// ---------------------------------------------------------------------------

async function cmd<T>(name: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(name, args);
  } catch (err) {
    throw toBackendError(err);
  }
}

/** Executa o comando web (síncrono) com o mesmo formato de erro do Rust. */
async function web<T>(run: () => T): Promise<T> {
  try {
    return run();
  } catch (err) {
    throw toBackendError(err);
  }
}

export async function getAppData(): Promise<AppDataSnapshot> {
  if (!isTauri()) return web(() => getWebBackend().getAppData());
  return cmd<AppDataSnapshot>("get_app_data");
}

export function onAppDataChanged(
  callback: (snapshot: AppDataSnapshot) => void
): Promise<UnlistenFn> {
  if (!isTauri()) return Promise.resolve(getWebBackend().subscribe(callback));
  return listen<AppDataSnapshot>("app_data_changed", (event) => callback(event.payload));
}

export function onRunRecorded(callback: (event: RunRecordedEvent) => void): Promise<UnlistenFn> {
  if (!isTauri()) return Promise.resolve(() => {});
  return listen<RunRecordedEvent>("run_recorded", (event) => callback(event.payload));
}

export async function createTask(
  name: string,
  category: string,
  subcategory: string
): Promise<CreateTaskResult> {
  if (!isTauri()) return web(() => getWebBackend().createTask(name, category, subcategory));
  return cmd<CreateTaskResult>("create_task", { name, category, subcategory });
}

export async function updateTaskMeta(taskId: string, patch: TaskMetaPatch): Promise<RevisionResult> {
  if (!isTauri()) return web(() => getWebBackend().updateTaskMeta(taskId, patch));
  return cmd<RevisionResult>("update_task_meta", { taskId, ...patch });
}

export async function deleteTask(taskId: string): Promise<RevisionResult> {
  if (!isTauri()) return web(() => getWebBackend().deleteTask(taskId));
  return cmd<RevisionResult>("delete_task", { taskId });
}

export async function setActiveTask(taskId: string | null): Promise<RevisionResult> {
  if (!isTauri()) return web(() => getWebBackend().setActiveTask(taskId));
  return cmd<RevisionResult>("set_active_task", { taskId });
}

export async function addManualSessions(
  taskId: string,
  date: string,
  sensCm: number,
  scores: number[]
): Promise<RevisionResult> {
  if (!isTauri()) return web(() => getWebBackend().addManualSessions(taskId, date, sensCm, scores));
  return cmd<RevisionResult>("add_manual_sessions", { taskId, date, sensCm, scores });
}

/** Plano 07: "on" | "auto" | null (limpa o foco da sessão). */
export async function setSessionFocus(
  taskId: string,
  sessionId: string,
  focus: SessionFocus
): Promise<RevisionResult> {
  if (!isTauri()) return web(() => getWebBackend().setSessionFocus(taskId, sessionId, focus));
  return cmd<RevisionResult>("set_session_focus", { taskId, sessionId, focus });
}

/** Plano 05: substitui `set_scenario_centers`. Chave = nome normalizado do cenário. */
export async function setScenarioMeta(meta: Record<string, ScenarioMeta>): Promise<void> {
  if (!isTauri()) return;
  await cmd<null>("set_scenario_meta", { meta });
}

/** Plano 05/07: passo de medição ativo => randomizer pausado. Sem Tauri é no-op. */
export async function setMeasuring(measuring: boolean): Promise<void> {
  if (!isTauri()) return;
  await cmd<null>("set_measuring", { measuring });
}

export async function deleteSession(taskId: string, sessionId: string): Promise<RevisionResult> {
  if (!isTauri()) return web(() => getWebBackend().deleteSession(taskId, sessionId));
  return cmd<RevisionResult>("delete_session", { taskId, sessionId });
}

export async function upsertPlaylist(playlist: Playlist): Promise<UpsertPlaylistResult> {
  if (!isTauri()) return web(() => getWebBackend().upsertPlaylist(playlist));
  return cmd<UpsertPlaylistResult>("upsert_playlist", { playlist });
}

export async function deletePlaylist(playlistId: string): Promise<RevisionResult> {
  if (!isTauri()) return web(() => getWebBackend().deletePlaylist(playlistId));
  return cmd<RevisionResult>("delete_playlist", { playlistId });
}

export async function syncGamePlaylistsCommand(
  detected?: DetectedPlaylistEvent
): Promise<SyncGamePlaylistsResult> {
  if (!isTauri()) return web(() => getWebBackend().syncGamePlaylists());
  return cmd<SyncGamePlaylistsResult>("sync_game_playlists", { detected: detected ?? null });
}

export async function replaceAllData(
  data: AppData,
  reason: ReplaceAllReason
): Promise<RevisionResult> {
  if (!isTauri()) return web(() => getWebBackend().replaceAllData(data, reason));
  return cmd<RevisionResult>("replace_all_data", { data, reason });
}

/** Around a backup import, so the game layer neither saves over nor keeps stale settings. */
export const GAME_IMPORT_START = "att:game-import-start";
export const GAME_IMPORT_END = "att:game-import-end";

export async function importJsonBackup(json: string): Promise<RevisionResult> {
  const notify = (name: string) => {
    if (typeof window !== "undefined") window.dispatchEvent(new Event(name));
  };
  notify(GAME_IMPORT_START);
  try {
    if (!isTauri()) return await web(() => getWebBackend().importJsonBackup(json));
    return await cmd<RevisionResult>("import_json_backup", { json });
  } finally {
    notify(GAME_IMPORT_END);
  }
}

/** Rust grava o snapshot atual dos dados no caminho escolhido (Plano 08, T8.8). */
export async function exportAppData(path: string): Promise<{ path: string }> {
  if (!isTauri()) return { path };
  return cmd<{ path: string }>("export_app_data", { path });
}

/** Rótulos do menu da bandeja (Plano 08, T8.6). Sem Tauri é no-op. */
export async function setTrayLabels(open: string, quit: string, trainNow?: string): Promise<void> {
  if (!isTauri()) return;
  await cmd<null>("set_tray_labels", { open, quit, trainNow: trainNow ?? null });
}

/** Progresso do backfill de estatísticas a partir dos CSVs antigos no primeiro boot pós-update. */
export function onMigrationProgress(
  callback: (progress: { done: number; total: number }) => void
): Promise<UnlistenFn> {
  if (!isTauri()) return Promise.resolve(() => {});
  return listen<{ done: number; total: number }>("migration_progress", (event) =>
    callback(event.payload)
  );
}

export async function detectKovaakPath(): Promise<string | null> {
  if (!isTauri()) return null;
  return invoke<string | null>("detect_kovaak_path");
}

export async function getAimlabPlaylists(): Promise<KovaakPlaylistRaw[]> {
  if (!isTauri()) return [];
  return invoke<KovaakPlaylistRaw[]>("get_aimlab_playlists");
}

export async function getKovaakPlaylists(): Promise<KovaakPlaylistRaw[]> {
  if (!isTauri()) return [];
  return invoke<KovaakPlaylistRaw[]>("get_kovaak_playlists");
}

export function normalizeDetectedPlaylistPayload(
  raw: any
): DetectedPlaylistEvent | null {
  if (!raw) return null;
  const name = raw.playlist_name || raw.playlistName || "";
  const id = raw.playlist_id ?? raw.playlistId;
  const listRaw = raw.scenario_list || raw.scenarioList || [];
  const normalizedList = Array.isArray(listRaw)
    ? listRaw.map((s: any) => ({
        scenario_name: s.scenario_name || s.scenarioName || "",
        play_count: Number(s.play_count ?? s.playCount ?? 1),
      }))
    : [];
  return {
    playlist_name: name,
    playlist_id: id !== undefined && id !== null ? String(id) : undefined,
    scenario_list: normalizedList,
  };
}

export async function getPlaylistInProgress(): Promise<DetectedPlaylistEvent | null> {
  if (!isTauri()) return null;
  try {
    const raw = await invoke<any>("get_playlist_in_progress");
    return normalizeDetectedPlaylistPayload(raw);
  } catch (err) {
    console.error("Erro ao obter playlist em andamento:", err);
    return null;
  }
}

export async function pickStatsFolder(title?: string): Promise<string | null> {
  if (!isTauri()) return null;
  const selected = await open({
    directory: true,
    multiple: false,
    title,
  });
  if (Array.isArray(selected)) return selected[0] ?? null;
  return selected ?? null;
}

export async function pickAimlabCsvFile(title?: string): Promise<string | null> {
  if (!isTauri()) return null;
  const selected = await open({
    directory: false,
    multiple: false,
    title,
    filters: [{ name: "CSV", extensions: ["csv"] }],
  });
  if (Array.isArray(selected)) return selected[0] ?? null;
  return selected ?? null;
}

export async function getSettings(): Promise<AppSettings> {
  if (!isTauri()) {
    if (typeof localStorage !== "undefined") {
      const stored = localStorage.getItem("AIM_SETTINGS");
      if (stored) {
        try {
          const parsed = JSON.parse(stored);
          return {
            kovaak_stats_path: null,
            watcher_active: false,
            import_on_first_run: true,
            close_to_tray: true,
            auto_detect_playlist: true,
            notify_step_advance: true,
            auto_advance_on_threshold: true,
            ...parsed,
            training: { ...DEFAULT_TRAINING_SETTINGS, ...(parsed.training ?? {}) },
            lab: { ...DEFAULT_LAB_SETTINGS, ...(parsed.lab ?? {}) },
          };
        } catch {}
      }
    }
    return {
      kovaak_stats_path: null,
      watcher_active: false,
      import_on_first_run: true,
      close_to_tray: true,
      auto_detect_playlist: true,
      notify_step_advance: true,
      auto_advance_on_threshold: true,
      training: DEFAULT_TRAINING_SETTINGS,
      lab: DEFAULT_LAB_SETTINGS,
    };
  }
  return invoke<AppSettings>("get_settings");
}

export async function saveSettings(settings: AppSettings): Promise<void> {
  if (!isTauri()) {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem("AIM_SETTINGS", JSON.stringify(settings));
    }
    return;
  }
  await invoke("save_settings", { settings });
}

export async function setStatsPath(path: string): Promise<void> {
  if (!isTauri()) return;
  await invoke("set_stats_path", { path });
}

export async function startWatcher(): Promise<void> {
  if (!isTauri()) return;
  await invoke("start_watcher");
}

export async function stopWatcher(): Promise<void> {
  if (!isTauri()) return;
  await invoke("stop_watcher");
}

export async function getWatcherStatus(): Promise<WatcherStatus> {
  if (!isTauri()) {
    return { active: false, path: null, error: null };
  }
  return invoke<WatcherStatus>("get_watcher_status");
}

export async function importExistingCsvs(): Promise<ImportStats> {
  if (!isTauri()) {
    return { total: 0, new: 0, skipped: 0 };
  }
  return invoke<ImportStats>("import_existing_csvs");
}

export async function syncAimlabSqlite(): Promise<ImportStats> {
  if (!isTauri()) return { total: 0, new: 0, skipped: 0 };
  return invoke<ImportStats>("sync_aimlab_sqlite");
}

export async function importAimlabCsv(path: string): Promise<ImportStats> {
  if (!isTauri()) return { total: 0, new: 0, skipped: 0 };
  return invoke<ImportStats>("import_aimlab_csv", { path });
}

export function onWatcherError(callback: (error: string) => void): Promise<UnlistenFn> {
  if (!isTauri()) {
    return Promise.resolve(() => {});
  }
  return listen<string>("watcher_error", (event) => callback(event.payload));
}

export function onImportComplete(
  callback: (stats: ImportStats) => void
): Promise<UnlistenFn> {
  if (!isTauri()) {
    return Promise.resolve(() => {});
  }
  return listen<ImportStats>("import_complete", (event) =>
    callback(event.payload)
  );
}

export function listenKovaakPlaylistActive(
  handler: (event: DetectedPlaylistEvent) => void
): Promise<UnlistenFn> {
  if (!isTauri()) {
    return Promise.resolve(() => {});
  }
  return listen<any>("kovaak_playlist_active", (event) => {
    const normalized = normalizeDetectedPlaylistPayload(event.payload);
    if (normalized) {
      handler(normalized);
    }
  });
}

export async function getLoadReport(): Promise<LoadReport | null> {
  if (!isTauri()) return null;
  return invoke<LoadReport | null>("get_load_report");
}

export async function openExternalUrl(url: string): Promise<void> {
  if (isTauri()) {
    try {
      await openUrl(url);
    } catch (err) {
      console.error("Erro ao abrir URL no Tauri:", err);
    }
    return;
  }
  window.open(url, "_blank", "noopener,noreferrer");
}

export async function revealInFolder(path: string): Promise<void> {
  if (!isTauri()) return;
  try {
    await revealItemInDir(path);
  } catch (err) {
    console.error("Erro ao abrir pasta:", err);
  }
}

// ---------------------------------------------------------------------------
// Habit game desktop bridge. The Rust side owns storage, the trainer launch,
// autostart, the reminder timer and the tray "train now" item. Without Tauri,
// `web-backend` provides harmless fallbacks with the same shapes.
// ---------------------------------------------------------------------------

/** Opaque game-settings JSON (`null` when absent/corrupt); parsing belongs to `parseGameSettings`. */
export async function getGameSettings(): Promise<unknown> {
  if (!isTauri()) return web(() => getWebBackend().getGameSettings());
  return cmd<unknown>("get_game_settings");
}

export async function saveGameSettings(value: unknown): Promise<void> {
  if (!isTauri()) return web(() => getWebBackend().saveGameSettings(value));
  await cmd<null>("save_game_settings", { value });
}

/**
 * Starts openVaim on `scenarioKey` (`--drill=<key> --mode=train|test`).
 * Runtime failures come back as `{ ok: false, code, detail }`, never thrown:
 * `not_configured` (no trainer path and no detected default), `not_found`
 * (configured/detected path does not resolve), `failed` (e.g. VALORANT
 * running, spawn error, invalid key/mode; see `detail`).
 */
export async function launchTraining(input: LaunchTrainingInput): Promise<LaunchTrainingResult> {
  const normalized: LaunchTrainingInput = { ...input, mode: input.mode ?? "train" };
  if (!isTauri()) return web(() => getWebBackend().launchTraining(normalized));
  return cmd<LaunchTrainingResult>("launch_training", { input: normalized });
}

/** Effective trainer path: the configured one, else the detected default. */
export async function getTrainerPath(): Promise<string | null> {
  if (!isTauri()) return web(() => getWebBackend().getTrainerPath());
  return cmd<string | null>("get_trainer_path");
}

/** An openVaim `.exe`, or a fork folder containing `app/`; `null`/blank clears. */
export async function setTrainerPath(path: string | null): Promise<void> {
  if (!isTauri()) return web(() => getWebBackend().setTrainerPath(path));
  await cmd<null>("set_trainer_path", { path });
}

/** Windows autostart (opt-in, off by default); starts hidden in the tray. */
export async function getAutostart(): Promise<boolean> {
  if (!isTauri()) return web(() => getWebBackend().getAutostart());
  return cmd<boolean>("get_autostart");
}

export async function setAutostart(on: boolean): Promise<void> {
  if (!isTauri()) return web(() => getWebBackend().setAutostart(on));
  await cmd<null>("set_autostart", { on });
}

/**
 * Schedules the single pending reminder (replaces any earlier one; `null`
 * cancels). Kept by the Rust side so it fires while the window is hidden.
 */
export async function scheduleReminder(reminder: ScheduleReminderInput | null): Promise<void> {
  if (!isTauri()) return web(() => getWebBackend().scheduleReminder(reminder));
  await cmd<null>("schedule_reminder", { reminder });
}

/** Fired by the tray "Train now" item (and the notification click where supported). */
export function onTrainNow(callback: () => void): Promise<UnlistenFn> {
  if (!isTauri()) return Promise.resolve(() => {});
  return listen<unknown>("train_now", () => callback());
}
