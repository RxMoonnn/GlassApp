export const WAVE_BARS = 40;

/** Fits any number of loudness samples into the bars on screen, from 0 to 1. */
export function toBars(samples: ArrayLike<number>, count = WAVE_BARS): number[] {
  if (samples.length === 0) return new Array(count).fill(0);
  const bars = Array.from({ length: count }, (_, i) => {
    const from = Math.floor((i * samples.length) / count);
    const to = Math.max(from + 1, Math.floor(((i + 1) * samples.length) / count));
    let peak = 0;
    for (let k = from; k < to; k += 1) peak = Math.max(peak, Math.abs(samples[k] ?? 0));
    return peak;
  });
  const top = Math.max(...bars);
  return top > 0 ? bars.map((v) => v / top) : bars;
}

/** Reads the loudness from the sound itself, for audios sent without a waveform. */
export async function readWaveform(src: string): Promise<number[] | null> {
  if (typeof OfflineAudioContext === "undefined" || src.length > 6_000_000) return null;
  try {
    const packed = Uint8Array.from(atob(src.slice(src.indexOf(",") + 1)), (c) => c.charCodeAt(0));
    const sound = await new OfflineAudioContext(1, 1, 16_000).decodeAudioData(packed.buffer);
    return toBars(sound.getChannelData(0));
  } catch {
    return null;
  }
}
