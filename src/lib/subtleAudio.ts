export type SubtleChimeKind = "complete" | "attention";

let lastChimeAtMs = 0;

export function shouldPlayChimeNow(
  nowMs: number,
  lastMs: number,
  cooldownMs = 2500
): boolean {
  return nowMs - lastMs >= cooldownMs;
}

/**
 * Zero-dependency Web Audio API two-tone soft chime (default OFF in settings).
 * Safe no-op in headless/test environments without AudioContext.
 */
export function playSubtleChime(
  kind: SubtleChimeKind,
  opts?: { force?: boolean }
): boolean {
  const now = Date.now();
  if (!opts?.force && !shouldPlayChimeNow(now, lastChimeAtMs)) {
    return false;
  }
  const AudioCtx =
    typeof window !== "undefined"
      ? window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext })
          .webkitAudioContext
      : undefined;
  if (!AudioCtx) return false;

  try {
    const ctx = new AudioCtx();
    const t0 = ctx.currentTime + 0.01;
    const notes =
      kind === "complete"
        ? [
            { freq: 587.33, dur: 0.11, delay: 0 }, // D5
            { freq: 880.0, dur: 0.16, delay: 0.09 }, // A5
          ]
        : [
            { freq: 523.25, dur: 0.1, delay: 0 }, // C5
            { freq: 659.25, dur: 0.14, delay: 0.09 }, // E5
          ];

    for (const n of notes) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(n.freq, t0 + n.delay);
      gain.gain.setValueAtTime(0.0001, t0 + n.delay);
      gain.gain.exponentialRampToValueAtTime(0.045, t0 + n.delay + 0.018);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + n.delay + n.dur);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(t0 + n.delay);
      osc.stop(t0 + n.delay + n.dur + 0.02);
    }

    lastChimeAtMs = now;
    window.setTimeout(() => {
      ctx.close().catch(() => {});
    }, 600);
    return true;
  } catch {
    return false;
  }
}
