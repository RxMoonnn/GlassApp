export const STORAGE_SOUND_ENABLED = "glassapp.soundEnabled";

let sharedAudioCtx: AudioContext | null = null;

function getAudioContext(): AudioContext | null {
  if (typeof window === "undefined") return null;
  const Ctx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctx) return null;
  if (!sharedAudioCtx) {
    sharedAudioCtx = new Ctx();
  }
  return sharedAudioCtx;
}

export function isSoundEnabled(): boolean {
  try {
    return localStorage.getItem(STORAGE_SOUND_ENABLED) !== "false";
  } catch {
    return true;
  }
}

export function setSoundEnabled(enabled: boolean): void {
  try {
    localStorage.setItem(STORAGE_SOUND_ENABLED, enabled ? "true" : "false");
  } catch {
    // ignore storage errors
  }
}

/**
 * Plays a soft, warm Apple-style two-note glassy droplet chime (C6 -> E6)
 * using the Web Audio API with zero harshness.
 */
export function playMessageChime(force = false): void {
  if (!force && !isSoundEnabled()) return;

  const ctx = getAudioContext();
  if (!ctx) return;

  const scheduleNotes = () => {
    const now = ctx.currentTime + 0.01;
    const notes: { freq: number; start: number; peak: number; decay: number }[] = [
      { freq: 1046.5, start: now, peak: 0.07, decay: 0.24 }, // C6
      { freq: 1318.5, start: now + 0.085, peak: 0.062, decay: 0.25 }, // E6
    ];

    for (const note of notes) {
      // Primary soft sine wave
      const sineOsc = ctx.createOscillator();
      const sineGain = ctx.createGain();
      sineOsc.type = "sine";
      sineOsc.frequency.setValueAtTime(note.freq, note.start);

      sineGain.gain.setValueAtTime(0.0001, note.start);
      sineGain.gain.exponentialRampToValueAtTime(note.peak, note.start + 0.012);
      sineGain.gain.exponentialRampToValueAtTime(0.0001, note.start + note.decay);

      sineOsc.connect(sineGain);
      sineGain.connect(ctx.destination);
      sineOsc.start(note.start);
      sineOsc.stop(note.start + note.decay + 0.02);

      // Gentle triangle harmonic for glassy warmth
      const triOsc = ctx.createOscillator();
      const triGain = ctx.createGain();
      triOsc.type = "triangle";
      triOsc.frequency.setValueAtTime(note.freq * 2, note.start);

      triGain.gain.setValueAtTime(0.0001, note.start);
      triGain.gain.exponentialRampToValueAtTime(note.peak * 0.16, note.start + 0.01);
      triGain.gain.exponentialRampToValueAtTime(0.0001, note.start + note.decay * 0.65);

      triOsc.connect(triGain);
      triGain.connect(ctx.destination);
      triOsc.start(note.start);
      triOsc.stop(note.start + note.decay + 0.02);
    }
  };

  if (ctx.state === "suspended") {
    void ctx.resume().then(scheduleNotes).catch(() => {});
  } else {
    scheduleNotes();
  }
}
