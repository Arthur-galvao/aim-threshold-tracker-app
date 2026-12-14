import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { computeFirstShotFocus, type LoopRound } from "../src/lib/loop/index.ts";

let seq = 0;
let clock = 1_000_000;

/** One round of `seconds` on `scene` with `shots` first shots, `hits` of them landing. */
function round(scene: string, seconds: number, shots: number | null, hits: number | null): LoopRound {
  seq += 1;
  const startedAt = clock;
  clock += seconds * 1000 + 2000;
  return {
    id: `focus-${seq}`,
    trainer: "aimpro",
    scenarioKey: scene,
    scenarioName: `Scene ${scene}`,
    startedAt,
    endedAt: startedAt + seconds * 1000,
    durationMs: seconds * 1000,
    score: 0,
    kills: null,
    firstShots: shots,
    firstShotHits: hits,
    firstShotsKnown: null,
    firstShotHitsKnown: null,
    steadyFirstShots: null,
    steadyFirstShotHits: null,
  };
}

describe("first-shot focus", () => {
  it("compares today only with the same scenes played before today", () => {
    const before = [round("easy", 120, 100, 80), round("hard", 120, 100, 20)];
    const today = [round("hard", 60, 50, 15), round("new", 60, 50, 50)];
    const f = computeFirstShotFocus([...before, ...today], today);
    assert.equal(f.shots, 50, "a scene without history has nothing to be compared with");
    assert.equal(f.rate, 0.3);
    assert.equal(f.usual, 0.2);
  });

  it("weights the usual rate by how much of each scene was played today", () => {
    const before = [round("easy", 120, 100, 80), round("hard", 120, 100, 20)];
    const today = [round("easy", 60, 30, 24), round("hard", 60, 10, 2)];
    const f = computeFirstShotFocus([...before, ...today], today);
    assert.ok(Math.abs(f.usual! - (30 * 0.8 + 10 * 0.2) / 40) < 1e-9);
    assert.equal(f.verdict, "same");
  });

  it("says better or worse only when the difference is larger than luck", () => {
    const before = [round("a", 600, 400, 160)];
    const verdict = (shots: number, hits: number) => {
      const today = [round("a", 60, shots, hits)];
      return computeFirstShotFocus([...before, ...today], today).verdict;
    };
    assert.equal(verdict(60, 28), "same", "47% against 40% on 60 shots is luck");
    assert.equal(verdict(60, 36), "up");
    assert.equal(verdict(60, 12), "down");
    assert.equal(verdict(10, 10), "collecting", "10 shots never decide");
  });

  it("asks for a scene change after 90 s in a row on the same scene", () => {
    const before = [round("a", 120, 70, 30), round("b", 120, 70, 30)];
    const first = [round("a", 45, 25, 10), round("a", 40, 25, 10)];
    assert.equal(computeFirstShotFocus([...before, ...first], first).rotate, false);
    const second = [...first, round("a", 10, 5, 2)];
    const f = computeFirstShotFocus([...before, ...second], second);
    assert.equal(f.rotate, true);
    assert.equal(f.next?.scenarioKey, "b");
    const third = [...second, round("b", 10, 5, 2)];
    assert.equal(computeFirstShotFocus([...before, ...third], third).rotate, false, "the change was made");
  });

  it("suggests scenes rich in first shots, oldest first, never the current one", () => {
    const slow = round("slow", 180, 40, 20); // 13 per minute
    const older = round("older", 120, 70, 30); // 35 per minute
    const newer = round("newer", 120, 80, 30); // 40 per minute
    const thin = round("thin", 20, 15, 5); // 45 per minute, too little data
    const all = [slow, older, newer, thin];
    assert.equal(computeFirstShotFocus(all, []).next?.scenarioKey, "older");
    assert.equal(Math.round(computeFirstShotFocus(all, []).next!.perMinute), 35);
    const today = [round("older", 95, 50, 20)];
    assert.equal(computeFirstShotFocus([...all, ...today], today).next?.scenarioKey, "newer");
  });

  it("still shows today's rate when every scene is new, without comparing it", () => {
    const before = [round("old", 120, 100, 40)];
    const today = [round("new1", 60, 20, 5), round("new2", 60, 20, 7)];
    const f = computeFirstShotFocus([...before, ...today], today);
    assert.equal(f.verdict, "new");
    assert.equal(f.rate, 0.3);
    assert.equal(f.usual, null);
    const few = [round("new3", 30, 10, 5)];
    assert.equal(computeFirstShotFocus([...before, ...few], few).verdict, "collecting");
  });

  it("stays empty without first-shot data", () => {
    const today = [round("kovaaks", 60, null, null)];
    const f = computeFirstShotFocus(today, today);
    assert.deepEqual(
      { shots: f.shots, rate: f.rate, usual: f.usual, verdict: f.verdict, next: f.next },
      { shots: 0, rate: null, usual: null, verdict: "collecting", next: null },
    );
  });
});
