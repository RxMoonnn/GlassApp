import { useEffect, useRef } from "react";

const BAR = 3;
const GAP = 3;
const STEP_MS = 70;

/** The voice being recorded, as bars that enter on the right and move to the left. */
export function RecordingWave({ stream }: { stream: MediaStream | null }) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    const pen = canvas?.getContext("2d");
    if (!canvas || !pen || !stream || typeof AudioContext === "undefined") return;
    const audio = new AudioContext();
    const analyser = audio.createAnalyser();
    analyser.fftSize = 1024;
    audio.createMediaStreamSource(stream).connect(analyser);
    const samples = new Float32Array(analyser.fftSize);
    const levels: number[] = [];
    const color = getComputedStyle(canvas).color;
    let last = performance.now();
    let peak = 0;
    let request = 0;

    const draw = (now: number) => {
      request = requestAnimationFrame(draw);
      analyser.getFloatTimeDomainData(samples);
      let sum = 0;
      for (const s of samples) sum += s * s;
      peak = Math.max(peak, Math.min(1, Math.sqrt(sum / samples.length) * 6));
      while (now - last >= STEP_MS) {
        levels.push(peak);
        peak = 0;
        last += STEP_MS;
      }
      const ratio = devicePixelRatio || 1;
      const width = canvas.clientWidth;
      const height = canvas.clientHeight;
      if (canvas.width !== Math.round(width * ratio)) canvas.width = Math.round(width * ratio);
      if (canvas.height !== Math.round(height * ratio)) canvas.height = Math.round(height * ratio);
      const room = Math.ceil(width / (BAR + GAP)) + 1;
      if (levels.length > room) levels.splice(0, levels.length - room);
      pen.setTransform(ratio, 0, 0, ratio, 0, 0);
      pen.clearRect(0, 0, width, height);
      pen.fillStyle = color;
      const slide = ((now - last) / STEP_MS) * (BAR + GAP);
      for (let i = 0; i < room; i++) {
        const level = levels[levels.length - 1 - i];
        const x = width - slide - i * (BAR + GAP);
        const tall = Math.max(BAR, (level ?? 0) * height);
        pen.globalAlpha = level === undefined ? 0.3 : 1;
        pen.beginPath();
        pen.roundRect(x, (height - tall) / 2, BAR, tall, BAR / 2);
        pen.fill();
      }
    };
    request = requestAnimationFrame(draw);
    return () => {
      cancelAnimationFrame(request);
      void audio.close();
    };
  }, [stream]);

  return <canvas ref={canvasRef} className="recording-wave" aria-hidden="true" />;
}
