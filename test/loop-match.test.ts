import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { computeMatchFocus, type MatchPlayerView, type MatchView } from "../src/lib/loop/index.ts";

const player = (p: Partial<MatchPlayerView> = {}): MatchPlayerView => ({
  agent: "Sova", team: 0, kills: 10, deaths: 10,
  firstShots: 30, firstHits: 12, steady: 24, followShots: 60, followHits: 21, lateFix: 8, ...p,
});

let seq = 0;
/** One match: `me` at index 0 and nine average players. */
function match(me: Partial<MatchPlayerView>, over: Partial<MatchView> = {}): MatchView {
  seq += 1;
  return {
    id: `m${seq}`, playedAtMs: seq * 1000, map: "Ascent", build: "1", rounds: 20,
    players: [player(me), ...Array.from({ length: 9 }, (_, i) => player({ team: i < 4 ? 0 : 1 }))],
    me: 0, ...over,
  };
}
const row = (f: ReturnType<typeof computeMatchFocus>, skill: string) => f.rows.find((r) => r.skill === skill)!;

describe("match focus", () => {
  it("names the first bullet when only the first bullet is behind the lobby", () => {
    const f = computeMatchFocus([match({ firstHits: 6, lateFix: 15 }), match({ firstHits: 6, lateFix: 15 }), match({ firstHits: 6, lateFix: 15 })]);
    assert.equal(f.weakest, "first");
    assert.equal(row(f, "first").me, 0.2);
    assert.equal(row(f, "first").lobby, 0.4);
    assert.equal(row(f, "stop").verdict, "even");
    assert.equal(row(f, "follow").verdict, "even");
    assert.equal(f.lateFix?.me, 0.5);
  });

  it("names the weakest skill of whoever is playing, not always the first bullet", () => {
    assert.equal(computeMatchFocus([match({ steady: 12 }), match({ steady: 12 }), match({ steady: 12 })]).weakest, "stop");
    assert.equal(computeMatchFocus([match({ followHits: 8 }), match({ followHits: 8 }), match({ followHits: 8 })]).weakest, "follow");
  });

  it("names nothing when the gap can be luck or the sample is small", () => {
    assert.equal(computeMatchFocus([match({ firstHits: 10 }), match({ firstHits: 10 }), match({ firstHits: 11 })]).weakest, null);
    const small = computeMatchFocus([match({ firstShots: 8, firstHits: 0, steady: 6 })]);
    assert.equal(small.weakest, null);
    assert.equal(row(small, "first").verdict, "collecting");
  });

  it("can say a skill is above the lobby", () => {
    const f = computeMatchFocus([match({ firstHits: 22 }), match({ firstHits: 22 }), match({ firstHits: 22 })]);
    assert.equal(row(f, "first").verdict, "strong");
    assert.equal(f.weakest, null);
  });

  it("keeps matches without a chosen player out of the numbers and asks about them", () => {
    const open = match({ firstHits: 0 }, { me: null });
    const f = computeMatchFocus([match({}), open]);
    assert.deepEqual(f.pending.map((m) => m.id), [open.id]);
    assert.equal(f.matches, 1);
    assert.equal(row(f, "first").me, 0.4);
  });

  it("looks at the ten newest matches and lists them oldest first", () => {
    const old = Array.from({ length: 5 }, () => match({ firstHits: 0 }));
    const recent = Array.from({ length: 10 }, () => match({}));
    const f = computeMatchFocus([...recent, ...old]);
    assert.equal(f.matches, 10);
    assert.equal(row(f, "first").me, 0.4);
    assert.deepEqual(f.history.map((h) => h.id), [...old, ...recent].map((m) => m.id));
    assert.equal(f.history[0]!.rate, 0);
  });

  it("survives empty and broken input", () => {
    assert.equal(computeMatchFocus([]).matches, 0);
    const none = computeMatchFocus([match({ firstShots: 0, firstHits: 0, steady: 0, followShots: 0, followHits: 0, lateFix: 0 }), match({}, { me: 42 })]);
    assert.equal(none.weakest, null);
    assert.equal(row(none, "first").me, null);
    assert.equal(none.history[0]!.rate, null);
  });
});
