import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  createWebBackend,
  isValidScenarioKey,
  WEB_AUTOSTART_KEY,
  WEB_GAME_SETTINGS_KEY,
  WEB_TRAINER_PATH_KEY,
  type WebStorage,
} from "../src/lib/web-backend.ts";

function memoryStorage(): WebStorage & { raw: Map<string, string> } {
  const raw = new Map<string, string>();
  return { raw, getItem: (k) => raw.get(k) ?? null, setItem: (k, v) => void raw.set(k, v) };
}

function fresh() {
  const storage = memoryStorage();
  const backend = createWebBackend({ storage, initial: () => ({ activeTaskId: null, tasks: [], playlists: [] }) });
  return { backend, storage };
}

describe("game bridge web fallbacks (same shapes as the Tauri bridge)", () => {
  it("game settings round-trip and corrupt storage reads as null", () => {
    const { backend, storage } = fresh();
    assert.equal(backend.getGameSettings(), null);

    const value = { version: 1, weeklyGoal: 5, pausedDays: ["2026-12-13"] };
    backend.saveGameSettings(value);
    assert.deepEqual(backend.getGameSettings(), value);
    assert.deepEqual(JSON.parse(storage.raw.get(WEB_GAME_SETTINGS_KEY)!), value);

    storage.raw.set(WEB_GAME_SETTINGS_KEY, "{ corrupt");
    assert.equal(backend.getGameSettings(), null);
  });

  it("trainer path round-trips and blank clears it", () => {
    const { backend, storage } = fresh();
    assert.equal(backend.getTrainerPath(), null);

    backend.setTrainerPath("C:\\fork");
    assert.equal(backend.getTrainerPath(), "C:\\fork");
    assert.equal(storage.raw.get(WEB_TRAINER_PATH_KEY), "C:\\fork");

    backend.setTrainerPath(null);
    assert.equal(backend.getTrainerPath(), null);

    backend.setTrainerPath("  ");
    assert.equal(backend.getTrainerPath(), null);
  });

  it("autostart defaults off and toggles", () => {
    const { backend, storage } = fresh();
    assert.equal(backend.getAutostart(), false);

    backend.setAutostart(true);
    assert.equal(backend.getAutostart(), true);
    assert.equal(storage.raw.get(WEB_AUTOSTART_KEY), "1");

    backend.setAutostart(false);
    assert.equal(backend.getAutostart(), false);
  });

  it("launchTraining validates key/mode and never launches in the browser", () => {
    const { backend } = fresh();
    assert.deepEqual(backend.launchTraining({ scenarioKey: "Bad Key", mode: "train" }), {
      ok: false,
      code: "failed",
      detail: "invalid_scenario_key",
    });
    assert.deepEqual(backend.launchTraining({ scenarioKey: "ok-key", mode: "practice" }), {
      ok: false,
      code: "failed",
      detail: "invalid_mode",
    });
    const valid = backend.launchTraining({ scenarioKey: "strafe-ad-reversal", mode: "test" });
    assert.equal(valid.ok, false);
    assert.equal(valid.detail, "browser_unavailable");
  });

  it("scheduleReminder accepts, replaces and cancels without throwing", () => {
    const { backend } = fresh();
    backend.scheduleReminder({ atMs: Date.now() + 3_600_000, title: "Train", body: "60 s counts" });
    backend.scheduleReminder({ atMs: Date.now() + 7_200_000, title: "Later", body: "replaced" });
    backend.scheduleReminder(null);
    backend.scheduleReminder({ atMs: Number.NaN, title: "x", body: "y" });
  });

  it("importJsonBackup restores gameSettings carried by a backup", () => {
    const { backend } = fresh();
    const backup = JSON.stringify({
      activeTaskId: null,
      tasks: [],
      playlists: [],
      gameSettings: { version: 1, weeklyGoal: 6 },
    });
    backend.importJsonBackup(backup);
    assert.deepEqual(backend.getGameSettings(), { version: 1, weeklyGoal: 6 });
  });

  it("scenario key pattern matches the launch contract", () => {
    assert.equal(isValidScenarioKey("strafe-ad-reversal"), true);
    assert.equal(isValidScenarioKey("a".repeat(64)), true);
    assert.equal(isValidScenarioKey("a".repeat(65)), false);
    assert.equal(isValidScenarioKey(""), false);
    assert.equal(isValidScenarioKey("Strafe"), false);
    assert.equal(isValidScenarioKey("a_b"), false);
    assert.equal(isValidScenarioKey("a/b"), false);
  });
});
