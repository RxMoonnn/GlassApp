// Lucian UX/UI Prompt #007 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#007
// Lucian UX/UI Prompt #474 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#474

import {
  BookmarkPlus,
  Check,
  Download,
  Loader2,
  Maximize2,
  Video as VideoIcon,
  Volume2,
  VolumeX,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
} from "react";
import type { ChatMessage } from "../types";
import { StickerImage } from "./StickerImage";

const PLAY_POLY: number[][][] = [
  [
    [13, 8],
    [22.5, 13.6],
    [22.5, 26.4],
    [13, 32],
  ],
  [
    [22.5, 13.6],
    [32, 20],
    [32, 20],
    [22.5, 26.4],
  ],
];

const PAUSE_POLY: number[][][] = [
  [
    [11, 9],
    [17, 9],
    [17, 31],
    [11, 31],
  ],
  [
    [23, 9],
    [29, 9],
    [29, 31],
    [23, 31],
  ],
];

function formatTime(sec: number): string {
  if (!sec || !Number.isFinite(sec) || sec < 0) return "0:00";
  const whole = Math.floor(sec);
  const mins = Math.floor(whole / 60);
  const rem = whole % 60;
  return `${mins}:${rem.toString().padStart(2, "0")}`;
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/**
 * Ported from Lucian #007: SVG play triangle that smoothly splits & morphs into two pause bars.
 */
function PlayPauseMorphIcon({
  playing,
  size = 24,
}: {
  playing: boolean;
  size?: number;
}) {
  const leftRef = useRef<SVGPolygonElement | null>(null);
  const rightRef = useRef<SVGPolygonElement | null>(null);
  const shapeRef = useRef(playing ? 1 : 0);

  const draw = useCallback((t: number) => {
    const polys = [leftRef.current, rightRef.current];
    polys.forEach((poly, k) => {
      if (!poly) return;
      const pts = PLAY_POLY[k]
        .map((p, j) => {
          const q = PAUSE_POLY[k][j];
          const x = p[0] + (q[0] - p[0]) * t;
          const y = p[1] + (q[1] - p[1]) * t;
          return `${x.toFixed(2)},${y.toFixed(2)}`;
        })
        .join(" ");
      poly.setAttribute("points", pts);
    });
  }, []);

  useEffect(() => {
    let raf = 0;
    const target = playing ? 1 : 0;
    const from = shapeRef.current;
    if (from === target) {
      draw(target);
      return;
    }

    const dur = prefersReducedMotion() ? 1 : 420;
    const t0 = performance.now();

    const step = (now: number) => {
      const x = Math.min(1, (now - t0) / dur);
      const eased = 1 + 2.2 * Math.pow(x - 1, 3) + 1.2 * Math.pow(x - 1, 2);
      const val = from + (target - from) * eased;
      shapeRef.current = val;
      draw(val);
      if (x < 1) {
        raf = requestAnimationFrame(step);
      } else {
        shapeRef.current = target;
        draw(target);
      }
    };

    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [playing, draw]);

  return (
    <svg
      className="u007-morph-svg"
      width={size}
      height={size}
      viewBox="0 0 40 40"
      aria-hidden="true"
    >
      <polygon ref={leftRef} />
      <polygon ref={rightRef} />
    </svg>
  );
}

/* ============================================================================
   1. LiquidVideoPlayer — Custom Apple Liquid Glass Video Player (#007 + #474)
   ============================================================================ */
export interface LiquidVideoPlayerProps {
  mediaSrc?: string | null;
  fromMe?: boolean;
  downloading?: boolean;
  onDownload?: () => Promise<ChatMessage | null>;
  onExpand?: (videoSrc: string) => void;
  autoPlayOnMount?: boolean;
  isLightbox?: boolean;
}

export function LiquidVideoPlayer({
  mediaSrc,
  fromMe = false,
  downloading = false,
  onDownload,
  onExpand,
  autoPlayOnMount = false,
  isLightbox = false,
}: LiquidVideoPlayerProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const scrubRef = useRef<HTMLDivElement | null>(null);
  const previewContainerRef = useRef<HTMLDivElement | null>(null);
  const pendingPlayRef = useRef(autoPlayOnMount);
  const autoRequestedRef = useRef(false);

  const [playing, setPlaying] = useState(false);
  const [muted, setMuted] = useState(false);
  const [duration, setDuration] = useState(0);
  const [currentTime, setCurrentTime] = useState(0);
  const [scrubbing, setScrubbing] = useState(false);
  const [loadError, setLoadError] = useState(false);

  const isThumbnail = Boolean(mediaSrc && mediaSrc.startsWith("data:image/"));
  const hasPlayableVideo = Boolean(
    mediaSrc && (mediaSrc.startsWith("data:video/") || mediaSrc.startsWith("blob:"))
  );

  useEffect(() => {
    if (hasPlayableVideo) {
      setLoadError(false);
    }
  }, [hasPlayableVideo]);

  // Auto-download video preview when scrolled into view if WhatsApp proto had no jpeg_thumbnail
  useEffect(() => {
    if (hasPlayableVideo || isThumbnail || !onDownload || autoRequestedRef.current) return;
    const node = previewContainerRef.current;
    if (!node || typeof IntersectionObserver === "undefined") return;

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting) && !autoRequestedRef.current) {
          autoRequestedRef.current = true;
          observer.disconnect();
          void onDownload();
        }
      },
      { rootMargin: "120px" }
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [hasPlayableVideo, isThumbnail, onDownload]);

  // Auto-play once playable video data URL arrives after clicking play
  useEffect(() => {
    if (hasPlayableVideo && pendingPlayRef.current) {
      pendingPlayRef.current = false;
      const el = videoRef.current;
      if (el) {
        void el.play().catch(() => {});
      }
    }
  }, [hasPlayableVideo, mediaSrc]);

  const handleLoadAndPlay = () => {
    if (downloading) return;
    setLoadError(false);
    pendingPlayRef.current = true;
    void onDownload?.()
      .then((updated) => {
        if (!updated?.media_data_url?.startsWith("data:video/")) {
          pendingPlayRef.current = false;
          setLoadError(true);
        }
      })
      .catch(() => {
        pendingPlayRef.current = false;
        setLoadError(true);
      });
  };

  const togglePlay = () => {
    const el = videoRef.current;
    if (!el) return;
    if (el.paused) {
      void el.play().catch(() => {});
    } else {
      el.pause();
    }
  };

  const toggleMute = () => {
    const el = videoRef.current;
    if (!el) return;
    el.muted = !el.muted;
    setMuted(el.muted);
  };

  const seekByClientX = (clientX: number) => {
    const bar = scrubRef.current;
    const el = videoRef.current;
    if (!bar || !el) return;
    const rect = bar.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / (rect.width || 1)));
    const total = el.duration || duration || 0;
    if (total > 0) {
      el.currentTime = ratio * total;
      setCurrentTime(el.currentTime);
    }
  };

  const handleScrubPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    setScrubbing(true);
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore if capture is unavailable
    }
    seekByClientX(e.clientX);
  };

  const handleScrubPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    if (!scrubbing) return;
    e.stopPropagation();
    seekByClientX(e.clientX);
  };

  const handleScrubEnd = () => {
    if (scrubbing) setScrubbing(false);
  };

  const handleScrubKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const el = videoRef.current;
    if (!el || !duration) return;
    const deltaMap: Record<string, number> = {
      ArrowRight: 5,
      ArrowUp: 5,
      ArrowLeft: -5,
      ArrowDown: -5,
      PageUp: 15,
      PageDown: -15,
    };
    let nextTime: number | null = null;
    if (e.key === "Home") nextTime = 0;
    else if (e.key === "End") nextTime = Math.max(0, duration - 0.5);
    else if (e.key in deltaMap) {
      nextTime = Math.max(0, Math.min(duration, el.currentTime + deltaMap[e.key]));
    }
    if (nextTime !== null) {
      e.preventDefault();
      el.currentTime = nextTime;
      setCurrentTime(nextTime);
    }
  };

  // Pre-load state: thumbnail or translucent Liquid Glass card
  if (!hasPlayableVideo) {
    return (
      <div ref={previewContainerRef} className="ux mb-1.5">
        <button
          type="button"
          onClick={handleLoadAndPlay}
          disabled={downloading}
          aria-label={downloading ? "Descargando video" : "Cargar y reproducir video"}
          className="u474-vid group/vid relative flex w-full min-w-[230px] cursor-pointer items-center justify-center text-left disabled:cursor-wait"
          style={{
            minHeight: isThumbnail ? undefined : 156,
            background: isThumbnail
              ? "rgba(0,0,0,0.3)"
              : fromMe
                ? "rgba(255,255,255,0.14)"
                : "rgba(18,22,36,0.45)",
          }}
        >
          {isThumbnail ? (
            <img
              src={mediaSrc!}
              alt="Miniatura de video"
              draggable={false}
              className="max-h-[420px] w-full object-cover brightness-90 transition-transform duration-300 group-hover/vid:scale-[1.02]"
            />
          ) : (
            <div className="flex flex-col items-center justify-center gap-2 py-8">
              <span className="h-14 w-14" aria-hidden="true" />
              <span
                className="text-xs font-medium"
                style={{
                  color: loadError
                    ? "#fda4af"
                    : fromMe
                      ? "rgba(255,255,255,0.9)"
                      : "var(--text-secondary)",
                }}
              >
                {downloading
                  ? "Descargando video..."
                  : loadError
                    ? "Error al cargar · Reintentar"
                    : "Toca para reproducir"}
              </span>
            </div>
          )}

          <div className="u474-vid-center bg-black/20 transition-colors group-hover/vid:bg-black/30">
            <span className="u007-vid-btn" aria-hidden="true">
              {downloading ? (
                <Loader2 className="h-6 w-6 animate-spin" />
              ) : (
                <PlayPauseMorphIcon playing={false} size={28} />
              )}
            </span>
          </div>

          <div className="absolute top-2.5 left-2.5 z-10 flex items-center gap-1.5 rounded-full border border-white/25 bg-black/45 px-2.5 py-0.5 text-[11px] font-medium text-white backdrop-blur-md">
            <VideoIcon className="h-3 w-3" />
            <span>{downloading ? "Descargando..." : "Video"}</span>
          </div>

          {isThumbnail && loadError && !downloading && (
            <div className="absolute right-2.5 bottom-2.5 left-2.5 z-10 flex justify-center">
              <span className="rounded-full border border-rose-400/35 bg-black/65 px-2.5 py-0.5 text-[10.5px] font-medium text-rose-200 backdrop-blur-md">
                Error al cargar · Reintentar
              </span>
            </div>
          )}
        </button>
      </div>
    );
  }

  const progress = duration > 0 ? Math.max(0, Math.min(1, currentTime / duration)) : 0;

  return (
    <div
      className={`ux u474-vid ${isLightbox ? "w-full max-w-[82vw]" : "mb-1.5 w-full min-w-[240px]"} ${
        playing ? "is-play" : ""
      } ${scrubbing ? "is-scrubbing" : ""}`}
      onClick={(e) => e.stopPropagation()}
    >
      <video
        ref={videoRef}
        src={mediaSrc!}
        draggable={false}
        controls={false}
        playsInline
        preload="metadata"
        onClick={togglePlay}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => {
          setPlaying(false);
          setCurrentTime(0);
        }}
        onLoadedMetadata={(e) => {
          setDuration(e.currentTarget.duration || 0);
          setMuted(e.currentTarget.muted);
        }}
        onTimeUpdate={(e) => {
          if (!scrubbing) {
            setCurrentTime(e.currentTarget.currentTime);
          }
        }}
        className={`block w-full cursor-pointer bg-black/50 object-contain ${
          isLightbox ? "max-h-[80vh]" : "max-h-[420px]"
        }`}
      />

      {/* Floating center Play–Pause Morph button (#007) */}
      <div className="u474-vid-center">
        <button
          type="button"
          onClick={togglePlay}
          aria-label={playing ? "Pausar video" : "Reproducir video"}
          aria-pressed={playing}
          className="u007-vid-btn"
        >
          <PlayPauseMorphIcon playing={playing} size={28} />
        </button>
      </div>

      {/* Floating bottom Liquid Glass control bar (#474) */}
      <div
        className="u474-vid-bar"
        onClick={(e) => e.stopPropagation()}
      >
        <div
          ref={scrubRef}
          role="slider"
          tabIndex={0}
          aria-label="Posición de reproducción"
          aria-valuemin={0}
          aria-valuemax={Math.round(duration)}
          aria-valuenow={Math.round(currentTime)}
          aria-valuetext={`${formatTime(currentTime)} de ${formatTime(duration)}`}
          className={`u474-sk ${scrubbing ? "is-drag" : ""}`}
          style={{ "--u474-p": progress.toFixed(4) } as CSSProperties}
          onPointerDown={handleScrubPointerDown}
          onPointerMove={handleScrubPointerMove}
          onPointerUp={handleScrubEnd}
          onPointerCancel={handleScrubEnd}
          onLostPointerCapture={handleScrubEnd}
          onKeyDown={handleScrubKeyDown}
        >
          <div className="u474-tr">
            <i className="u474-fi" />
          </div>
          <i className="u474-th" />
        </div>

        <span className="shrink-0 text-[11px] font-semibold tabular-nums text-white/90">
          {formatTime(currentTime)} / {formatTime(duration)}
        </span>

        <button
          type="button"
          onClick={toggleMute}
          aria-label={muted ? "Activar sonido" : "Silenciar"}
          className="u474-vid-ctrl"
        >
          {muted ? <VolumeX className="h-3.5 w-3.5" /> : <Volume2 className="h-3.5 w-3.5" />}
        </button>

        {onExpand && mediaSrc && (
          <button
            type="button"
            onClick={() => {
              videoRef.current?.pause();
              onExpand(mediaSrc);
            }}
            aria-label="Pantalla completa"
            title="Expandir video"
            className="u474-vid-ctrl"
          >
            <Maximize2 className="h-3.5 w-3.5" />
          </button>
        )}
      </div>
    </div>
  );
}

/* ============================================================================
   2. LiquidAudioSticker — Borderless Sticker with Play–Pause Morph Badge (#007)
   ============================================================================ */
export interface LiquidAudioStickerProps {
  imageSrc?: string | null;
  audioSrc?: string | null;
  isAudioSticker?: boolean;
  caption?: string | null;
  downloading?: boolean;
  onDownload?: () => Promise<ChatMessage | null>;
  onSave?: () => Promise<unknown>;
}

export function LiquidAudioSticker({
  imageSrc,
  audioSrc,
  isAudioSticker = false,
  caption,
  downloading = false,
  onDownload,
  onSave,
}: LiquidAudioStickerProps) {
  const [saved, setSaved] = useState(false);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const pendingPlayRef = useRef(false);
  const [playing, setPlaying] = useState(false);

  useEffect(() => {
    if (audioSrc && pendingPlayRef.current) {
      pendingPlayRef.current = false;
      const el = audioRef.current;
      if (el) {
        el.currentTime = 0;
        void el.play().catch(() => {});
      }
    }
  }, [audioSrc]);

  const handlePlayToggle = () => {
    if (!audioSrc) {
      if (downloading) return;
      pendingPlayRef.current = true;
      void onDownload?.().then((updated) => {
        if (!updated?.audio_data_url) {
          pendingPlayRef.current = false;
        }
      });
      return;
    }

    const el = audioRef.current;
    if (!el) return;
    if (playing) {
      el.pause();
      el.currentTime = 0;
    } else {
      el.currentTime = 0;
      void el.play().catch(() => {});
    }
  };

  const handleSkeletonClick = () => {
    if (downloading) return;
    if (isAudioSticker && !audioSrc) {
      pendingPlayRef.current = true;
    }
    void onDownload?.().then((updated) => {
      if (!updated?.audio_data_url) {
        pendingPlayRef.current = false;
      }
    });
  };

  return (
    <div className={`ux u007-stk ${playing ? "is-play" : ""}`}>
      {audioSrc && (
        <audio
          ref={audioRef}
          src={audioSrc}
          controls={false}
          preload="metadata"
          onPlay={() => setPlaying(true)}
          onPause={() => setPlaying(false)}
          onEnded={() => setPlaying(false)}
        />
      )}

      <div className="relative">
        {imageSrc ? (
          <StickerImage
            src={imageSrc}
            alt={caption || "Sticker"}
            onClick={isAudioSticker ? handlePlayToggle : undefined}
            className={`h-36 w-36 object-contain transition-transform duration-300 ${
              isAudioSticker ? "cursor-pointer hover:scale-[1.04] active:scale-95" : ""
            }`}
          />
        ) : (
          <button
            type="button"
            onClick={handleSkeletonClick}
            disabled={downloading}
            title={downloading ? "Descargando sticker..." : "Descargar sticker"}
            aria-label={downloading ? "Descargando sticker" : "Descargar sticker"}
            className={`group/skel flex h-32 w-32 cursor-pointer items-center justify-center rounded-3xl border border-white/20 bg-white/10 backdrop-blur-md transition-all hover:bg-white/15 active:scale-95 disabled:cursor-wait ${
              downloading ? "animate-pulse" : ""
            }`}
          >
            <span className="flex h-9 w-9 items-center justify-center rounded-full border border-white/25 bg-black/20 text-white/80 transition-transform group-hover/skel:scale-105">
              {downloading ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Download className="h-4 w-4" />
              )}
            </span>
          </button>
        )}

        {onSave && imageSrc && (
          <button
            type="button"
            className="sticker-save"
            data-saved={saved || undefined}
            title={saved ? "Guardado en tus stickers" : "Guardar sticker"}
            aria-label={saved ? "Sticker guardado" : "Guardar sticker"}
            disabled={saved}
            onClick={() => void onSave().then(() => setSaved(true), () => {})}
          >
            {saved ? <Check className="h-4 w-4" /> : <BookmarkPlus className="h-4 w-4" />}
          </button>
        )}

        {isAudioSticker && (
          <button
            type="button"
            onClick={handlePlayToggle}
            disabled={downloading && !audioSrc}
            aria-label={
              downloading && !audioSrc
                ? "Descargando audio del sticker"
                : playing
                  ? "Pausar audio del sticker"
                  : "Reproducir audio del sticker"
            }
            aria-pressed={playing}
            title={
              downloading && !audioSrc
                ? "Descargando audio del sticker"
                : playing
                  ? "Pausar audio del sticker"
                  : "Reproducir audio del sticker"
            }
            className="u007-stk-badge disabled:cursor-wait"
          >
            <span className="u007-stk-ring" aria-hidden="true" />
            <span className="u007-pulse-sm" aria-hidden="true" />
            {downloading && !audioSrc ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <PlayPauseMorphIcon playing={playing} size={18} />
            )}
          </button>
        )}
      </div>

      {caption && (
        <span
          className="mt-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-medium"
          style={{
            background: "var(--glass-bg-regular)",
            color: "var(--text-primary)",
          }}
        >
          {caption}
        </span>
      )}
    </div>
  );
}
