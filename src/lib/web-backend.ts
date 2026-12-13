import type {
  AppData,
  AppDataSnapshot,
  CreateTaskResult,
  Playlist,
  ReplaceAllReason,
  RevisionResult,
  Session,
  SessionFocus,
  SyncGamePlaylistsResult,
  Task,
  TaskMetaPatch,
  UpsertPlaylistResult,
} from "./types.ts";
import { BackendError } from "./backend-error.ts";
import { SAMPLE_DATA } from "./sample-data.ts";

/**
 * Backend web (sem Tauri): implementa os MESMOS comandos do Rust sobre `localStorage`,
 * com contador de revisão em memória e um emissor de eventos simples. Usado em
 * `INICIAR_WEB.bat` / dev no browser. Mantém o contrato: erros são códigos curtos.
 */

export const WEB_STORAGE_KEY = "AIM_THRESHOLD_TRACKER_DATA";
export const WEB_GAME_SETTINGS_KEY = "AIM_GAME_SETTINGS";
export const WEB_TRAINER_PATH_KEY = "AIM_TRAINER_PATH";
export const WEB_AUTOSTART_KEY = "AIM_AUTOSTART";

/** Input for `launchTraining` (see `tauri-bridge.ts`). */
export interface LaunchTrainingInput {
  scenarioKey: string;
  /** `"train" | "test"`; the bridge defaults an omitted mode to `"train"`. */
  mode?: string;
}

/** Result of `launchTraining`; `detail` carries the clear failure reason. */
export interface LaunchTrainingResult {
  ok: boolean;
  code?: "not_configured" | "not_found" | "failed";
  detail?: string;
}

/** Input for `scheduleReminder` (`null` cancels). */
export interface ScheduleReminderInput {
  atMs: number;
  title: string;
  body: string;
}

/** Scenario keys accepted by the trainer: `^[a-z0-9-]{1,64}$`. */
export function isValidScenarioKey(key: string): boolean {
  return /^[a-z0-9-]{1,64}$/.test(key);
}
const DEFAULT_CATEGORY = "Click Timing";
const DEFAULT_SUBCATEGORY = "Precision";
const MAX_INTENT_CUE_CHARS = 80;

export interface WebStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface WebBackendOptions {
  storage?: WebStorage | null;
  initial?: () => AppData;
}

export type WebSnapshotListener = (snapshot: AppDataSnapshot) => void;

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

let idCounter = 0;
function uniqueId(prefix: string): string {
  idCounter += 1;
  return `${prefix}_${Date.now()}_${idCounter}_${Math.random().toString(36).slice(2, 7)}`;
}

function defaultStorage(): WebStorage | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

function sanitize(data: AppData): AppData {
  const out: AppData = {
    activeTaskId: data.activeTaskId ?? null,
    tasks: Array.isArray(data.tasks) ? data.tasks : [],
    playlists: Array.isArray(data.playlists) ? data.playlists : [],
  };
  const seenTasks = new Set<string>();
  const seenSessions = new Set<string>();
  for (const task of out.tasks) {
    if (!task.id || seenTasks.has(task.id)) task.id = uniqueId("task");
    seenTasks.add(task.id);
    task.sessions = Array.isArray(task.sessions) ? task.sessions : [];
    for (const session of task.sessions) {
      if (!session.id || seenSessions.has(session.id)) session.id = uniqueId("sess");
      seenSessions.add(session.id);
    }
  }
  if (!out.tasks.some((t) => t.id === out.activeTaskId)) {
    out.activeTaskId = out.tasks[0]?.id ?? null;
  }
  return out;
}

export function createWebBackend(options: WebBackendOptions = {}) {
  const storage = options.storage === undefined ? defaultStorage() : options.storage;
  const initial = options.initial ?? (() => SAMPLE_DATA);

  let revision = 0;
  let data: AppData = load();
  const listeners = new Set<WebSnapshotListener>();

  function load(): AppData {
    try {
      const stored = storage?.getItem(WEB_STORAGE_KEY);
      if (stored) return sanitize(JSON.parse(stored) as AppData);
    } catch {
      // cai no dado inicial
    }
    return sanitize(clone(initial()));
  }

  function persist() {
    try {
      storage?.setItem(WEB_STORAGE_KEY, JSON.stringify(data));
    } catch {
      // storage cheio/indisponível: segue em memória
    }
  }

  // --- Habit-game desktop bridge fallbacks (browser: harmless no-ops) ---

  function loadGameSettings(): unknown {
    try {
      const stored = storage?.getItem(WEB_GAME_SETTINGS_KEY);
      return stored ? (JSON.parse(stored) as unknown) : null;
    } catch {
      return null;
    }
  }

  function saveGameSettingsValue(value: unknown): void {
    try {
      storage?.setItem(WEB_GAME_SETTINGS_KEY, JSON.stringify(value ?? null));
    } catch {
      // ignored: in-memory only in the browser
    }
  }

  function loadTrainerPath(): string | null {
    try {
      const stored = storage?.getItem(WEB_TRAINER_PATH_KEY);
      return stored && stored.trim() ? stored : null;
    } catch {
      return null;
    }
  }

  let reminderTimer: ReturnType<typeof setTimeout> | null = null;

  function clearReminderTimer(): void {
    if (reminderTimer !== null) {
      clearTimeout(reminderTimer);
      reminderTimer = null;
    }
  }

  /** Aplica `f` numa cópia; só confirma (revisão + persistência + evento) se não lançar. */
  function mutate<R>(f: (draft: AppData) => R): { result: R; revision: number } {
    const draft = clone(data);
    const result = f(draft);
    data = draft;
    revision += 1;
    persist();
    const snapshot: AppDataSnapshot = { revision, data: clone(data) };
    for (const listener of [...listeners]) listener(snapshot);
    return { result, revision };
  }

  function findTask(draft: AppData, taskId: string): Task {
    const task = draft.tasks.find((t) => t.id === taskId);
    if (!task) throw new BackendError("task_not_found");
    return task;
  }

  return {
    getAppData(): AppDataSnapshot {
      return { revision, data: clone(data) };
    },

    /** Equivalente a `listen("app_data_changed")`. Devolve a função de cancelamento. */
    subscribe(listener: WebSnapshotListener): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    createTask(name: string, category: string, subcategory: string): CreateTaskResult {
      const trimmed = name.trim();
      if (!trimmed) throw new BackendError("empty_name");
      const { result, revision: rev } = mutate((d) => {
        const task: Task = {
          id: uniqueId("task"),
          name: trimmed,
          category: category.trim() || DEFAULT_CATEGORY,
          subcategory: subcategory.trim() || DEFAULT_SUBCATEGORY,
          sessions: [],
        };
        d.tasks.push(task);
        d.activeTaskId = task.id;
        return task.id;
      });
      return { revision: rev, taskId: result };
    },

    updateTaskMeta(taskId: string, patch: TaskMetaPatch): RevisionResult {
      if (patch.name !== undefined && !patch.name.trim()) throw new BackendError("empty_name");
      const { revision: rev } = mutate((d) => {
        const task = findTask(d, taskId);
        if (patch.name !== undefined) task.name = patch.name.trim();
        if (patch.category !== undefined) task.category = patch.category.trim();
        if (patch.subcategory !== undefined) task.subcategory = patch.subcategory.trim();
        if (patch.intentCue !== undefined) {
          const cue = patch.intentCue.trim().slice(0, MAX_INTENT_CUE_CHARS).trimEnd();
          if (cue) task.intentCue = cue;
          else delete task.intentCue;
        }
      });
      return { revision: rev };
    },

    deleteTask(taskId: string): RevisionResult {
      const { revision: rev } = mutate((d) => {
        const idx = d.tasks.findIndex((t) => t.id === taskId);
        if (idx < 0) throw new BackendError("task_not_found");
        d.tasks.splice(idx, 1);
        if (d.activeTaskId === taskId) d.activeTaskId = d.tasks[0]?.id ?? null;
      });
      return { revision: rev };
    },

    setActiveTask(taskId: string | null): RevisionResult {
      const { revision: rev } = mutate((d) => {
        if (taskId !== null) findTask(d, taskId);
        d.activeTaskId = taskId;
      });
      return { revision: rev };
    },

    addManualSessions(taskId: string, date: string, sensCm: number, scores: number[]): RevisionResult {
      if (
        !date.trim() ||
        !Number.isFinite(sensCm) ||
        sensCm <= 0 ||
        scores.length === 0 ||
        scores.some((s) => !Number.isFinite(s) || s <= 0)
      ) {
        throw new BackendError("invalid_payload");
      }
      const { revision: rev } = mutate((d) => {
        const task = findTask(d, taskId);
        for (const score of scores) {
          const session: Session = {
            id: uniqueId("sess"),
            date: date.trim(),
            sens: sensCm,
            pb: score,
            threshold: 0,
          };
          task.sessions.push(session);
        }
      });
      return { revision: rev };
    },

    setSessionFocus(taskId: string, sessionId: string, focus: SessionFocus): RevisionResult {
      if (focus !== null && focus !== "on" && focus !== "auto") {
        throw new BackendError("invalid_payload");
      }
      const { revision: rev } = mutate((d) => {
        const task = findTask(d, taskId);
        const session = task.sessions.find((s) => s.id === sessionId);
        if (!session) throw new BackendError("session_not_found");
        if (focus === null) delete session.focus;
        else session.focus = focus;
      });
      return { revision: rev };
    },

    deleteSession(taskId: string, sessionId: string): RevisionResult {
      const { revision: rev } = mutate((d) => {
        const task = findTask(d, taskId);
        const idx = task.sessions.findIndex((s) => s.id === sessionId);
        if (idx < 0) throw new BackendError("session_not_found");
        task.sessions.splice(idx, 1);
      });
      return { revision: rev };
    },

    upsertPlaylist(playlist: Playlist): UpsertPlaylistResult {
      const name = playlist.name.trim();
      if (!name) throw new BackendError("empty_name");
      const { result, revision: rev } = mutate((d) => {
        const next: Playlist = {
          ...playlist,
          name,
          id: playlist.id?.trim() ? playlist.id : uniqueId("pl"),
          createdAt: playlist.createdAt?.trim() ? playlist.createdAt : new Date().toISOString(),
          source: playlist.source ?? "user",
          items: playlist.items.map((item) => ({
            ...item,
            id: item.id?.trim() ? item.id : uniqueId("item"),
          })),
        };
        const idx = d.playlists.findIndex((p) => p.id === next.id);
        if (idx >= 0) d.playlists[idx] = next;
        else d.playlists.push(next);
        return next.id;
      });
      return { revision: rev, playlistId: result };
    },

    deletePlaylist(playlistId: string): RevisionResult {
      const { revision: rev } = mutate((d) => {
        const idx = d.playlists.findIndex((p) => p.id === playlistId);
        if (idx < 0) throw new BackendError("playlist_not_found");
        d.playlists.splice(idx, 1);
      });
      return { revision: rev };
    },

    /** O web não lê playlists dos jogos: sincronização vazia, sem mudança de revisão. */
    syncGamePlaylists(): SyncGamePlaylistsResult {
      return { revision, imported: 0, total: 0 };
    },

    replaceAllData(next: AppData, reason: ReplaceAllReason): RevisionResult {
      if (reason !== "demo" && reason !== "clear" && reason !== "import") {
        throw new BackendError("invalid_payload");
      }
      const { revision: rev } = mutate((d) => {
        const replacement = sanitize(clone(next));
        d.activeTaskId = replacement.activeTaskId;
        d.tasks = replacement.tasks;
        d.playlists = replacement.playlists;
      });
      return { revision: rev };
    },

    importJsonBackup(json: string): RevisionResult {
      let parsed: AppData;
      try {
        parsed = JSON.parse(json) as AppData;
      } catch {
        throw new BackendError("invalid_backup");
      }
      if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.tasks)) {
        throw new BackendError("invalid_backup");
      }
      const result = this.replaceAllData(parsed, "import");
      // Backups exported by the desktop app carry `gameSettings` next to the tasks.
      if ("gameSettings" in parsed) {
        const gs = (parsed as { gameSettings?: unknown }).gameSettings;
        if (gs !== null && gs !== undefined) saveGameSettingsValue(gs);
      }
      return result;
    },

    /** Game settings blob (opaque here; parsing is `parseGameSettings`). */
    getGameSettings(): unknown {
      return loadGameSettings();
    },

    saveGameSettings(value: unknown): void {
      saveGameSettingsValue(value);
    },

    /** The browser cannot start the trainer; validation mirrors the Rust side. */
    launchTraining(input: LaunchTrainingInput): LaunchTrainingResult {
      if (!input || typeof input.scenarioKey !== "string" || !isValidScenarioKey(input.scenarioKey)) {
        return { ok: false, code: "failed", detail: "invalid_scenario_key" };
      }
      if (input.mode !== "train" && input.mode !== "test") {
        return { ok: false, code: "failed", detail: "invalid_mode" };
      }
      return { ok: false, code: "not_found", detail: "browser_unavailable" };
    },

    getTrainerPath(): string | null {
      return loadTrainerPath();
    },

    setTrainerPath(path: string | null): void {
      try {
        if (path === null || !path.trim()) storage?.setItem(WEB_TRAINER_PATH_KEY, "");
        else storage?.setItem(WEB_TRAINER_PATH_KEY, path.trim());
      } catch {
        // ignored
      }
    },

    getAutostart(): boolean {
      try {
        return storage?.getItem(WEB_AUTOSTART_KEY) === "1";
      } catch {
        return false;
      }
    },

    setAutostart(on: boolean): void {
      try {
        storage?.setItem(WEB_AUTOSTART_KEY, on ? "1" : "0");
      } catch {
        // ignored
      }
    },

    /** One pending reminder, replaced/cancelled per call. Browser: timer only. */
    scheduleReminder(reminder: ScheduleReminderInput | null): void {
      clearReminderTimer();
      if (!reminder || !Number.isFinite(reminder.atMs)) return;
      const delay = reminder.atMs - Date.now();
      if (delay > 2_147_483_647) return;
      const fire = () => {
        reminderTimer = null;
        try {
          const Ctor = (globalThis as { Notification?: typeof Notification }).Notification;
          if (Ctor) new Ctor(reminder.title, { body: reminder.body });
        } catch {
          // notifications unavailable: tray-less browser fallback stays silent
        }
      };
      reminderTimer = setTimeout(fire, Math.max(0, delay));
      // Do not keep a Node test process alive just for a pending reminder.
      (reminderTimer as unknown as { unref?: () => void }).unref?.();
    },
  };
}

export type WebBackend = ReturnType<typeof createWebBackend>;

let singleton: WebBackend | null = null;

/** Instância única usada pelo bridge quando não há Tauri. */
export function getWebBackend(): WebBackend {
  if (!singleton) singleton = createWebBackend();
  return singleton;
}
