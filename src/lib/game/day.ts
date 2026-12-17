// Game-day bucketing: local 04:00 rollover in an injected IANA time zone.
// DST-safe because every conversion goes through Intl wall-clock parts.

const DAY_MS = 86_400_000;

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function formatDayKey(y: number, m: number, d: number): string {
  return `${String(y).padStart(4, "0")}-${pad2(m)}-${pad2(d)}`;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let fmt = formatters.get(timeZone);
  if (!fmt) {
    try {
      fmt = new Intl.DateTimeFormat("en-US", {
        timeZone,
        hourCycle: "h23",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      });
    } catch {
      // Kind fallback: an unknown zone behaves as UTC instead of crashing.
      fmt = formatterFor("UTC");
      formatters.set(timeZone, fmt);
      return fmt;
    }
    formatters.set(timeZone, fmt);
  }
  return fmt;
}

interface WallParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

function wallParts(ms: number, timeZone: string): WallParts {
  const parts = formatterFor(timeZone).formatToParts(new Date(ms));
  const get = (type: string): number => {
    const p = parts.find((x) => x.type === type);
    return p ? Number(p.value) : 0;
  };
  let hour = get("hour");
  if (hour === 24) hour = 0;
  return {
    year: get("year"),
    month: get("month"),
    day: get("day"),
    hour,
    minute: get("minute"),
    second: get("second"),
  };
}

/** True for a real calendar date in `YYYY-MM-DD` form. */
export function isValidDayKey(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

function splitDayKey(dayKey: string): { y: number; m: number; d: number } {
  return {
    y: Number(dayKey.slice(0, 4)),
    m: Number(dayKey.slice(5, 7)),
    d: Number(dayKey.slice(8, 10)),
  };
}

/** Add (or subtract) calendar days to a day key. Pure calendar arithmetic. */
export function addDays(dayKey: string, days: number): string {
  const { y, m, d } = splitDayKey(dayKey);
  const dt = new Date(Date.UTC(y, m - 1, d) + days * DAY_MS);
  return formatDayKey(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
}

/** Whole days from `a` to `b` (positive when `b` is later). */
export function daysBetween(a: string, b: string): number {
  const pa = splitDayKey(a);
  const pb = splitDayKey(b);
  const ms =
    Date.UTC(pb.y, pb.m - 1, pb.d) - Date.UTC(pa.y, pa.m - 1, pa.d);
  return Math.round(ms / DAY_MS);
}

/** -1 / 0 / 1 ordering for day keys. */
export function compareDayKeys(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Weekday of a calendar day key: 0 = Sunday .. 6 = Saturday. */
export function weekdayOf(dayKey: string): number {
  const { y, m, d } = splitDayKey(dayKey);
  return new Date(Date.UTC(y, m - 1, d, 12)).getUTCDay();
}

/** Monday game-day key of the week containing `dayKey`. */
export function mondayOf(dayKey: string): string {
  const wd = weekdayOf(dayKey);
  const sinceMonday = (wd + 6) % 7;
  return addDays(dayKey, -sinceMonday);
}

/**
 * Game day containing instant `ms` in `timeZone`: local times before
 * 04:00 belong to the previous game day.
 */
export function dayKeyOf(ms: number, timeZone: string): string {
  if (!Number.isFinite(ms)) throw new RangeError("dayKeyOf: ms must be finite");
  const w = wallParts(ms, timeZone);
  const key = formatDayKey(w.year, w.month, w.day);
  return w.hour < 4 ? addDays(key, -1) : key;
}

/** Instant of a wall-clock time on a calendar day in `timeZone` (DST-aware). */
export function zonedWallTimeToMs(dayKey: string, hour: number, minute: number, timeZone: string): number {
  const { y, m, d } = splitDayKey(dayKey);
  const desired = Date.UTC(y, m - 1, d, hour, minute, 0);
  let guess = desired;
  for (let i = 0; i < 4; i++) {
    const w = wallParts(guess, timeZone);
    const asUtc = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second);
    const offset = asUtc - Math.floor(guess / 1000) * 1000;
    const next = desired - offset;
    if (next === guess) break;
    guess = next;
  }
  return guess;
}

/** Instant a game day starts: 04:00 local on its calendar date. */
export function gameDayStartMs(dayKey: string, timeZone: string): number {
  return zonedWallTimeToMs(dayKey, 4, 0, timeZone);
}

/**
 * Instant of `HH:MM` inside a game day. Times before 04:00 occur on the
 * next calendar date (they still belong to this game day).
 */
export function gameDayWallTimeMs(dayKey: string, hhmm: string, timeZone: string): number {
  const hour = Number(hhmm.slice(0, 2));
  const minute = Number(hhmm.slice(3, 5));
  const calendarDay = hour < 4 ? addDays(dayKey, 1) : dayKey;
  return zonedWallTimeToMs(calendarDay, hour, minute, timeZone);
}

/**
 * The last `count` non-paused game days ending at `endDayKey` (inclusive),
 * ascending. Paused days are skipped, so the window extends backwards.
 * When `endDayKey` itself is paused it is excluded.
 */
export function lastNonPausedDays(
  endDayKey: string,
  count: number,
  pausedDays: ReadonlySet<string>,
): string[] {
  const out: string[] = [];
  let cur = endDayKey;
  while (out.length < count) {
    if (!pausedDays.has(cur)) out.push(cur);
    cur = addDays(cur, -1);
  }
  return out.reverse();
}

/**
 * The `count` non-paused game days strictly before `dayKey`, ascending.
 */
export function nonPausedDaysBefore(
  dayKey: string,
  count: number,
  pausedDays: ReadonlySet<string>,
): string[] {
  return lastNonPausedDays(addDays(dayKey, -1), count, pausedDays);
}
