const STORAGE_KEY = "glassapp.ringtone";
const RATE = 44_100;

type Tone = "incoming" | "outgoing" | "waiting";
/** Seconds of the loop, then [frequency, start, length, volume] of each note. */
const TONES: Record<Tone, { length: number; notes: [number, number, number, number][] }> = {
  // Two rising phrases and a rest.
  incoming: {
    length: 3.6,
    notes: [
      [659.3, 0, 0.5, 0.2],
      [784, 0.18, 0.5, 0.2],
      [987.8, 0.36, 0.5, 0.2],
      [1318.5, 0.54, 0.9, 0.18],
      [587.3, 1.3, 0.5, 0.2],
      [784, 1.48, 0.5, 0.2],
      [987.8, 1.66, 0.5, 0.2],
      [1174.7, 1.84, 1, 0.18],
    ],
  },
  // The usual "it is ringing there".
  outgoing: { length: 5, notes: [[425, 0, 1, 0.05]] },
  // Two short beeps, quiet enough to keep talking.
  waiting: { length: 4, notes: [[440, 0, 0.18, 0.06], [440, 0.3, 0.18, 0.06]] },
};

let context: AudioContext | null = null;
const loops = new Map<Tone, Promise<AudioBuffer>>();

export function isRingtoneEnabled(): boolean {
  return localStorage.getItem(STORAGE_KEY) !== "false";
}

export function setRingtoneEnabled(enabled: boolean): void {
  localStorage.setItem(STORAGE_KEY, String(enabled));
}

/** Drawn once and looped, so it keeps time even with the window hidden. */
function loop(tone: Tone): Promise<AudioBuffer> {
  let ready = loops.get(tone);
  if (!ready) {
    const { length, notes } = TONES[tone];
    const offline = new OfflineAudioContext(1, Math.round(length * RATE), RATE);
    for (const [frequency, start, duration, volume] of notes) {
      const bell = tone === "incoming";
      for (const [multiple, share] of bell ? [[1, 1], [2, 0.28], [3, 0.08]] : [[1, 1]]) {
        const oscillator = offline.createOscillator();
        const gain = offline.createGain();
        oscillator.frequency.value = frequency * multiple;
        gain.gain.setValueAtTime(0.0001, start);
        gain.gain.exponentialRampToValueAtTime(volume * share, start + 0.015);
        if (!bell) gain.gain.setValueAtTime(volume * share, start + duration - 0.03);
        gain.gain.exponentialRampToValueAtTime(0.0001, start + duration);
        oscillator.connect(gain).connect(offline.destination);
        oscillator.start(start);
        oscillator.stop(start + duration);
      }
    }
    ready = offline.startRendering();
    loops.set(tone, ready);
  }
  return ready;
}

/** Plays until the returned function is called. */
export function startRingtone(tone: Tone): () => void {
  if (typeof AudioContext === "undefined" || typeof OfflineAudioContext === "undefined") return () => {};
  let stopped = false;
  let source: AudioBufferSourceNode | null = null;
  void (async () => {
    context ??= new AudioContext();
    const buffer = await loop(tone);
    await context.resume();
    if (stopped) return;
    source = context.createBufferSource();
    source.buffer = buffer;
    source.loop = true;
    source.connect(context.destination);
    source.start();
  })().catch(() => {});
  return () => {
    stopped = true;
    source?.stop();
  };
}
