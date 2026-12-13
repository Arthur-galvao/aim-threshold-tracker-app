import { it } from "node:test";
import assert from "node:assert/strict";
import { buildRunPoints } from "../src/lib/run-points.ts";
import type { Task } from "../src/lib/types.ts";

it("unfinished runs never reach the sensitivity model", () => {
  const base = { date: "2026-10-01", sens: 45, threshold: 0 };
  const task: Task = {
    id: "t",
    name: "Strafe",
    category: "Click Timing",
    subcategory: "Dynamic",
    sessions: [
      { ...base, id: "done", pb: 800, runCompleted: true },
      { ...base, id: "abandoned", pb: 120, runCompleted: false },
      { ...base, id: "legacy", pb: 790 },
    ],
  };

  const ids = buildRunPoints([task], { dpi: 800 }).map((p) => p.sessionId);
  assert.deepEqual(ids, ["done", "legacy"]);
});
