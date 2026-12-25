import { Loader2, Pause, Play } from "lucide-react";
import {
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ChatMessage } from "../types";
import { useMessageExtras } from "../utils/messageExtras";
import { readWaveform, toBars, WAVE_BARS } from "../utils/waveform";

interface AudioPlayerProps {
  message: ChatMessage;
  downloading?: boolean;
  onDownload: () => Promise<ChatMessage | null>;
  /** Time and ticks, at the end of the same line. */
  meta: ReactNode;
}

const STORAGE_SPEED = "glassapp.audioSpeed";
const SPEEDS = [1, 1.5, 2];

function readSpeed(): number {
  try {
    const saved = Number(localStorage.getItem(STORAGE_SPEED));
    return SPEEDS.includes(saved) ? saved : 1;
  } catch {
    return 1;
  }
}

function formatLength(seconds: number): string {
  const whole = Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds) : 0;
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

export function AudioPlayer({ message, downloading = false, onDownload, meta }: AudioPlayerProps) {
  const src = message.audio_data_url;
  const extras = useMessageExtras(message.chat_jid, message.id);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const waveRef = useRef<HTMLDivElement | null>(null);
  const playWhenReadyRef = useRef(false);
  const draggingRef = useRef(false);

  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [measured, setMeasured] = useState(0);
  const [heard, setHeard] = useState<number[] | null>(null);
  const [speed, setSpeed] = useState(readSpeed);

  // Some recordings do not say their length, so WhatsApp's own figure completes it.
  const length = measured || extras.seconds || 0;
  const sent = extras.waveform;
  const bars = useMemo(() => (sent?.length ? toBars(sent) : heard ?? new Array<number>(WAVE_BARS).fill(0)), [sent, heard]);

  useEffect(() => {
    if (!src || sent?.length) return;
    let gone = false;
    void readWaveform(src).then((value) => !gone && value && setHeard(value));
    return () => {
      gone = true;
    };
  }, [src, sent]);

  useEffect(() => {
    if (audioRef.current) audioRef.current.playbackRate = speed;
    if (src && playWhenReadyRef.current) {
      playWhenReadyRef.current = false;
      void audioRef.current?.play().catch(() => {});
    }
  }, [src, speed]);

  const toggle = () => {
    if (!src) {
      if (downloading) return;
      playWhenReadyRef.current = true;
      void onDownload().then((updated) => {
        if (!updated?.audio_data_url) playWhenReadyRef.current = false;
      });
      return;
    }
    if (playing) audioRef.current?.pause();
    else void audioRef.current?.play().catch(() => {});
  };

  const moveTo = (seconds: number) => {
    const el = audioRef.current;
    if (!el || !length) return;
    el.currentTime = Math.max(0, Math.min(length, seconds));
    setTime(el.currentTime);
  };

  const moveToPointer = (e: PointerEvent<HTMLDivElement>) => {
    const box = waveRef.current?.getBoundingClientRect();
    if (box?.width) moveTo(((e.clientX - box.left) / box.width) * length);
  };

  const handleKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const steps: Record<string, number> = { ArrowRight: 5, ArrowUp: 5, ArrowLeft: -5, ArrowDown: -5 };
    const target = e.key === "Home" ? 0 : e.key === "End" ? length - 0.5 : e.key in steps ? time + steps[e.key] : null;
    if (target === null || !src) return;
    e.preventDefault();
    moveTo(target);
  };

  const nextSpeed = () => {
    const next = SPEEDS[(SPEEDS.indexOf(speed) + 1) % SPEEDS.length];
    setSpeed(next);
    try {
      localStorage.setItem(STORAGE_SPEED, String(next));
    } catch {
      // Only the preference is lost.
    }
  };

  const started = playing || time > 0;
  const played = length > 0 ? (time / length) * WAVE_BARS : 0;

  return (
    <div className="audio-row">
      {src && (
        <audio
          ref={audioRef}
          src={src}
          preload="metadata"
          onPlay={(e) => {
            e.currentTarget.playbackRate = speed;
            setPlaying(true);
          }}
          onPause={() => setPlaying(false)}
          onEnded={() => {
            setPlaying(false);
            setTime(0);
          }}
          onDurationChange={(e) => {
            const value = e.currentTarget.duration;
            if (Number.isFinite(value)) setMeasured(value);
          }}
          onTimeUpdate={(e) => {
            if (!draggingRef.current && !e.currentTarget.ended) setTime(e.currentTarget.currentTime);
          }}
        />
      )}
      <button
        type="button"
        className="audio-play"
        onClick={toggle}
        disabled={downloading}
        aria-label={downloading ? "Descargando audio" : playing ? "Pausar audio" : "Reproducir audio"}
      >
        {downloading ? (
          <Loader2 className="h-4 w-4 animate-spin" />
        ) : playing ? (
          <Pause className="h-4 w-4 fill-current" strokeWidth={0} />
        ) : (
          <Play className="h-4 w-4 translate-x-px fill-current" strokeWidth={0} />
        )}
      </button>
      <div
        ref={waveRef}
        role="slider"
        tabIndex={src ? 0 : -1}
        aria-label="Posición del audio"
        aria-valuemin={0}
        aria-valuemax={Math.round(length)}
        aria-valuenow={Math.round(time)}
        aria-valuetext={`${formatLength(time)} de ${formatLength(length)}`}
        className="audio-wave"
        onPointerDown={(e) => {
          if (!src || e.button !== 0) return;
          draggingRef.current = true;
          e.currentTarget.setPointerCapture(e.pointerId);
          moveToPointer(e);
        }}
        onPointerMove={(e) => draggingRef.current && moveToPointer(e)}
        onLostPointerCapture={() => {
          draggingRef.current = false;
        }}
        onKeyDown={handleKey}
      >
        {bars.map((height, i) => (
          <i key={i} data-played={i < played || undefined} style={{ height: `${Math.round(14 + height * 86)}%` }} />
        ))}
      </div>
      {started && (
        <button type="button" className="audio-speed" onClick={nextSpeed} title="Cambiar velocidad" aria-label={`Velocidad ${speed}x`}>
          {speed}×
        </button>
      )}
      <span className="audio-length">{length || started ? formatLength(started ? time : length) : ""}</span>
      {meta}
    </div>
  );
}
