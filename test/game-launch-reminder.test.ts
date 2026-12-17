import { it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { msUntilReminderRecheck, resolveNextScenarioKey, TRAINER_DRILLS } from "../src/hooks/gameHelpers.ts";
import { computeGame, defaultGameSettings, parseGameSettings } from "../src/lib/game/index.ts";
import type { Task } from "../src/lib/types.ts";

const NOW = Date.parse("2026-12-13T12:00:00Z");

it("never sends another trainer's scenario name to openVaim", () => {
  const state = computeGame([], defaultGameSettings(), NOW, "UTC");
  const tasks = [
    { id: "a", name: "smoothbot", category: "Tracking", subcategory: "", source: "openvaim", sessions: [] },
  ] as unknown as Task[];
  const key = resolveNextScenarioKey({ state, tasks, activeTaskId: "a", playlistScenarioName: "pasu" });
  assert.equal(key, "strafe-ad-reversal");
});

it("every drill has a name in both languages", () => {
  const i18n = fs.readFileSync(path.resolve("src/lib/i18n.tsx"), "utf-8");
  for (const drill of TRAINER_DRILLS) assert.equal(i18n.split(`"today.drill.${drill}"`).length - 1, 2, drill);
});

it("re-evaluating after the first reminder yields the same day's second one", () => {
  const settings = parseGameSettings({
    ...defaultGameSettings(),
    remindersEnabled: true,
    reminderTimeLocal: "19:00",
    startedAtMs: NOW,
  });
  const first = computeGame([], settings, NOW, "UTC").nextReminder!;
  assert.equal(first.kind, "primary");
  const recheckAt = NOW + msUntilReminderRecheck(first.atMs, NOW);
  assert.ok(recheckAt > first.atMs);
  const second = computeGame([], settings, recheckAt, "UTC").nextReminder!;
  assert.equal(second.kind, "rescue");
  assert.equal(second.dayKey, first.dayKey);
});
