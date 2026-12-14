import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { LoopRound } from "@/lib/loop";
import type { Task } from "@/lib/types";
import { dayKeyOf } from "@/lib/game/day";

export interface LoopPersistedSettings {
  cueEnabled: boolean;
  /** Daily target in minutes, 1..15. */
  targetMinutes: number;
  soundEnabled: boolean;
  /** Trained days wanted in the last 7, 2..6. */
  weeklyGoal: number;
  aimproPath: string | null;
  askedDayKey: string | null;
}

export type CueTrainSource = "entry" | "riot" | "after";

export type CuePromptState =
  | { kind: "train"; source: CueTrainSource }
  | { kind: "play" };

export interface LoopStatus {
  aimproAvailable: boolean;
  aimproRunning: boolean;
  riotRunning: boolean;
  valorantRunning: boolean;
  valorantAvailable: boolean;
  activeMsToday: number;
  dayKey: string;
  prompt: null | CuePromptState;
}

export type LaunchErrorCode =
  | "not_found"
  | "valorant_running"
  | "aimpro_still_open"
  | "game_already_open"
  | "failed"
  | (string & {});

export interface LaunchActionResult {
  ok: boolean;
  code?: LaunchErrorCode;
}

export type CueAction = "train" | "play" | "later";

export interface CueLogEntry {
  atMs: number;
  dayKey: string;
  kind: string;
  source: string;
  answer: string;
}

/** Browser-only verification hook for deterministic screenshots and previews. */
export interface LoopFixture {
  rounds?: LoopRound[];
  settings?: Partial<LoopPersistedSettings>;
  status?: Partial<LoopStatus>;
  cueLog?: CueLogEntry[];
  nowMs?: number;
  /** Optional overrides for first-run / demo notice screenshot states. */
  isDemo?: boolean;
  autostart?: boolean;
  autostartDismissed?: boolean;
  /** Optional simulated live hit to preview recoil/damage pop. */
  hitEvent?: { id: string; damage: number; isRecord?: boolean } | null;
}

declare global {
  interface Window {
    __LOOP_FIXTURE__?: LoopFixture;
  }
}

const LOOP_SETTINGS_STORAGE_KEY = "ATT_LOOP_SETTINGS_V2";

const isTauri = () =>
  typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

export function getLoopFixture(): LoopFixture | null {
  if (typeof window === "undefined") return null;
  return window.__LOOP_FIXTURE__ ?? null;
}

export function defaultLoopPersistedSettings(): LoopPersistedSettings {
  return {
    cueEnabled: true,
    targetMinutes: 3,
    soundEnabled: true,
    weeklyGoal: 4,
    aimproPath: null,
    askedDayKey: null,
  };
}

export function localTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

export function defaultLoopStatus(nowMs = Date.now()): LoopStatus {
  return {
    aimproAvailable: true,
    aimproRunning: false,
    riotRunning: false,
    valorantRunning: false,
    valorantAvailable: true,
    activeMsToday: 0,
    dayKey: dayKeyOf(nowMs, localTimeZone()),
    prompt: null,
  };
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

export function normalizeLoopSettings(raw: unknown): LoopPersistedSettings {
  const d = defaultLoopPersistedSettings();
  if (!raw || typeof raw !== "object") return d;
  const r = raw as Record<string, unknown>;
  return {
    cueEnabled: typeof r.cueEnabled === "boolean" ? r.cueEnabled : d.cueEnabled,
    targetMinutes: clampInt(r.targetMinutes, d.targetMinutes, 1, 15),
    soundEnabled: typeof r.soundEnabled === "boolean" ? r.soundEnabled : d.soundEnabled,
    weeklyGoal: clampInt(r.weeklyGoal, d.weeklyGoal, 2, 6),
    aimproPath: typeof r.aimproPath === "string" && r.aimproPath.trim() ? r.aimproPath : null,
    askedDayKey: typeof r.askedDayKey === "string" && r.askedDayKey.trim() ? r.askedDayKey : null,
  };
}

function normalizePrompt(raw: unknown): CuePromptState | null {
  if (!raw) return null;
  if (raw === "play") return { kind: "play" };
  if (raw === "train") return { kind: "train", source: "riot" };
  if (typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    if (obj.kind === "play") return { kind: "play" };
    if (obj.kind === "train") {
      const src =
        obj.source === "entry" || obj.source === "riot" || obj.source === "after"
          ? obj.source
          : "riot";
      return { kind: "train", source: src };
    }
  }
  return null;
}

function normalizeLoopStatus(raw: unknown, nowMs = Date.now()): LoopStatus {
  const d = defaultLoopStatus(nowMs);
  if (!raw || typeof raw !== "object") return d;
  const r = raw as Record<string, unknown>;
  const prompt = normalizePrompt(r.prompt);
  return {
    aimproAvailable: typeof r.aimproAvailable === "boolean" ? r.aimproAvailable : d.aimproAvailable,
    aimproRunning: typeof r.aimproRunning === "boolean" ? r.aimproRunning : d.aimproRunning,
    riotRunning: typeof r.riotRunning === "boolean" ? r.riotRunning : d.riotRunning,
    valorantRunning: typeof r.valorantRunning === "boolean" ? r.valorantRunning : d.valorantRunning,
    valorantAvailable:
      typeof r.valorantAvailable === "boolean" ? r.valorantAvailable : d.valorantAvailable,
    activeMsToday:
      typeof r.activeMsToday === "number" && Number.isFinite(r.activeMsToday)
        ? Math.max(0, r.activeMsToday)
        : d.activeMsToday,
    dayKey: typeof r.dayKey === "string" && r.dayKey.trim() ? r.dayKey : d.dayKey,
    prompt,
  };
}

export async function getLoopSettings(): Promise<LoopPersistedSettings> {
  const fixture = getLoopFixture();
  if (!isTauri()) {
    let stored: unknown = null;
    try {
      const raw = localStorage.getItem(LOOP_SETTINGS_STORAGE_KEY);
      if (raw) stored = JSON.parse(raw);
    } catch {
      // ignore storage errors
    }
    const base = normalizeLoopSettings(stored);
    return fixture?.settings ? normalizeLoopSettings({ ...base, ...fixture.settings }) : base;
  }
  try {
    const res = await invoke<unknown>("get_loop_settings");
    return normalizeLoopSettings(res);
  } catch {
    return defaultLoopPersistedSettings();
  }
}

export async function saveLoopSettings(settings: LoopPersistedSettings): Promise<void> {
  const clean = normalizeLoopSettings(settings);
  if (!isTauri()) {
    try {
      localStorage.setItem(LOOP_SETTINGS_STORAGE_KEY, JSON.stringify(clean));
    } catch {
      // ignore
    }
    return;
  }
  await invoke("save_loop_settings", { settings: clean });
}

export async function getLoopStatus(): Promise<LoopStatus> {
  const fixture = getLoopFixture();
  if (!isTauri()) {
    const now = fixture?.nowMs ?? Date.now();
    return normalizeLoopStatus(fixture?.status, now);
  }
  try {
    const res = await invoke<unknown>("get_loop_status");
    return normalizeLoopStatus(res);
  } catch {
    return defaultLoopStatus();
  }
}

export async function startAimpro(): Promise<LaunchActionResult> {
  if (!isTauri()) {
    return { ok: true };
  }
  try {
    return await invoke<LaunchActionResult>("start_aimpro");
  } catch {
    return { ok: false, code: "failed" };
  }
}

export async function openValorant(): Promise<LaunchActionResult> {
  if (!isTauri()) {
    return { ok: true };
  }
  try {
    return await invoke<LaunchActionResult>("open_valorant");
  } catch {
    return { ok: false, code: "failed" };
  }
}

export async function answerCue(action: CueAction): Promise<LaunchActionResult> {
  if (!isTauri()) {
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("att:cue-answered", { detail: { action } }));
    }
    return { ok: true };
  }
  try {
    const res = await invoke<LaunchActionResult | null | undefined>("answer_cue", { action });
    if (res && typeof res === "object" && "ok" in res) return res;
    return { ok: true };
  } catch {
    return { ok: false, code: "failed" };
  }
}

export async function getCueLog(): Promise<CueLogEntry[]> {
  const fixture = getLoopFixture();
  if (!isTauri()) {
    return Array.isArray(fixture?.cueLog) ? fixture.cueLog : [];
  }
  try {
    const res = await invoke<unknown>("get_cue_log");
    if (!Array.isArray(res)) return [];
    return res.filter(
      (item): item is CueLogEntry =>
        Boolean(item) &&
        typeof item === "object" &&
        typeof (item as CueLogEntry).atMs === "number" &&
        typeof (item as CueLogEntry).kind === "string" &&
        typeof (item as CueLogEntry).answer === "string",
    );
  } catch {
    return [];
  }
}

export async function setKeepAlive(on: boolean): Promise<void> {
  if (!isTauri()) return;
  try {
    await invoke("set_keep_alive", { on });
  } catch {
    // non-fatal
  }
}

export function onLoopStatus(callback: (status: LoopStatus) => void): Promise<UnlistenFn> {
  if (!isTauri()) {
    if (typeof window === "undefined") return Promise.resolve(() => {});
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<Partial<LoopStatus>>).detail;
      if (detail) callback(normalizeLoopStatus(detail));
    };
    window.addEventListener("att:loop-status", handler);
    return Promise.resolve(() => window.removeEventListener("att:loop-status", handler));
  }
  return listen<unknown>("loop_status", (event) => {
    callback(normalizeLoopStatus(event.payload));
  });
}

const DEMO_FINGERPRINT: ReadonlyArray<{ id: string; name: string }> = [
  { id: "task_1", name: "1w2ts Pasu Perfected" },
  { id: "task_2", name: "WALLHACK - VBRClick Easy" },
];

/**
 * True when stored tasks are solely the built-in demo dataset (design-v2.md fingerprint).
 */
export function isDemoTasks(tasks: readonly Task[]): boolean {
  if (!Array.isArray(tasks) || tasks.length === 0) return false;
  let hasDemoSession = false;
  for (const task of tasks) {
    const id = task.id?.trim() ?? "";
    const name = task.name?.trim() ?? "";
    const matchesDemo = DEMO_FINGERPRINT.some((d) => d.id === id && d.name === name);
    if (!matchesDemo) return false;
    if (!Array.isArray(task.sessions) || task.sessions.length === 0) continue;
    for (const s of task.sessions) {
      const hasSource = typeof s.sourceFile === "string" && s.sourceFile.trim() !== "";
      const hasDatetime = typeof s.datetime === "string" && s.datetime.trim() !== "";
      if (hasSource || hasDatetime) return false;
      hasDemoSession = true;
    }
  }
  return hasDemoSession;
}
