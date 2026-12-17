// Subtle Web Audio harmonic cues for post-run celebrations.
// Zero external assets; fails silently if AudioContext is unavailable or locked.

let sharedCtx: AudioContext | null = null;

function getAudioContext(): AudioContext | null {
  if (typeof window === "undefined") return null;
  const Ctor =
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  try {
    if (!sharedCtx) sharedCtx = new Ctor();
    if (sharedCtx.state === "suspended") {
      void sharedCtx.resume().catch(() => {});
    }
    return sharedCtx;
  } catch {
    return null;
  }
}

function playTone(
  ctx: AudioContext,
  freq: number,
  startOffsetSec: number,
  durationSec: number,
  gainPeak: number,
  type: OscillatorType = "triangle",
) {
  const now = ctx.currentTime + startOffsetSec;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, now);

  gain.gain.setValueAtTime(0.0001, now);
  gain.gain.exponentialRampToValueAtTime(gainPeak, now + 0.02);
  gain.gain.exponentialRampToValueAtTime(0.0001, now + durationSec);

  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.start(now);
  osc.stop(now + durationSec + 0.02);
}

/** Play a brief, pleasant chime when a new run lands. */
export function playCelebrationChime(kind: "standard" | "major", enabled: boolean): void {
  if (!enabled) return;
  const ctx = getAudioContext();
  if (!ctx) return;
  try {
    if (kind === "major") {
      // Warm major-ninth arpeggio (C5 -> E5 -> G5 -> D6)
      playTone(ctx, 523.25, 0.0, 0.28, 0.07, "triangle");
      playTone(ctx, 659.25, 0.07, 0.32, 0.075, "triangle");
      playTone(ctx, 783.99, 0.14, 0.38, 0.08, "sine");
      playTone(ctx, 1174.66, 0.22, 0.52, 0.065, "sine");
    } else {
      // Clean two-note hit confirmation (E5 -> B5)
      playTone(ctx, 659.25, 0.0, 0.2, 0.06, "triangle");
      playTone(ctx, 987.77, 0.07, 0.28, 0.055, "sine");
    }
  } catch {
    // ignore audio playback restrictions
  }
}
