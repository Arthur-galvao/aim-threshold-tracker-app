// Reminders: at most two a day — the chosen-time primary, plus one gentle
// rescue 3 h later when the day is not done. From week 3 only the primary
// remains (taper). Paused days and an active pause window suppress both.

import { addDays, compareDayKeys, dayKeyOf, daysBetween, gameDayWallTimeMs } from "./day.ts";
import type { GameSettings } from "./types.ts";

export type ReminderKind = "primary" | "rescue";

export interface Reminder {
  /** Instant to fire, ms since epoch. */
  atMs: number;
  kind: ReminderKind;
  /** Game day the reminder belongs to. */
  dayKey: string;
}

export interface ReminderTodayState {
  dayKey: string;
  trainedToday: boolean;
}

export const RESCUE_DELAY_MS = 3 * 3_600_000;
const SEARCH_DAYS = 370;

/**
 * 1-based week index of `dayKey` since onboarding (`startedAtMs`), falling
 * back to the first trained day, else week 1.
 */
export function weekIndexForDay(
  settings: Pick<GameSettings, "startedAtMs">,
  dayKey: string,
  timeZone: string,
  firstTrainedDayKey?: string | null,
): number {
  let startKey: string | null = null;
  if (settings.startedAtMs !== null && Number.isFinite(settings.startedAtMs)) {
    startKey = dayKeyOf(settings.startedAtMs, timeZone);
  } else if (firstTrainedDayKey) {
    startKey = firstTrainedDayKey;
  }
  if (!startKey) return 1;
  const elapsed = daysBetween(startKey, dayKey);
  return elapsed < 0 ? 1 : Math.floor(elapsed / 7) + 1;
}

/**
 * Next notification strictly after `now`, or null when reminders are off
 * or no plan time is set. Today already trained means today stays silent
 * and the next candidate is tomorrow's primary.
 */
export function nextReminder(
  settings: GameSettings,
  nowMs: number,
  today: ReminderTodayState,
  timeZone: string,
  firstTrainedDayKey?: string | null,
): Reminder | null {
  if (!settings.remindersEnabled) return null;
  const timeLocal = settings.reminderTimeLocal;
  if (!timeLocal || !Number.isFinite(nowMs)) return null;
  const paused = new Set(settings.pausedDays);
  const pauseUntil = settings.reminderPauseUntilMs;

  for (let offset = 0; offset <= SEARCH_DAYS; offset++) {
    const dayKey = addDays(today.dayKey, offset);
    if (paused.has(dayKey)) continue;
    if (offset === 0 && today.trainedToday) continue;
    const weekIndex = weekIndexForDay(settings, dayKey, timeZone, firstTrainedDayKey);
    const primaryAt = gameDayWallTimeMs(dayKey, timeLocal, timeZone);
    const candidates: Reminder[] = [{ atMs: primaryAt, kind: "primary", dayKey }];
    if (weekIndex < 3) {
      candidates.push({ atMs: primaryAt + RESCUE_DELAY_MS, kind: "rescue", dayKey });
    }
    for (const c of candidates) {
      if (c.atMs <= nowMs) continue;
      if (pauseUntil !== null && c.atMs <= pauseUntil) continue;
      if (compareDayKeys(c.dayKey, today.dayKey) < 0) continue;
      return c;
    }
  }
  return null;
}
