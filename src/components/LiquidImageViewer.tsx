import {
  ChevronLeft,
  ChevronRight,
  Camera,
  Copy,
  Download,
  ExternalLink,
  FlipHorizontal2,
  Gauge,
  Loader2,
  Maximize,
  Minimize,
  Minus,
  MoreHorizontal,
  Pause,
  PictureInPicture2,
  Play,
  Plus,
  Repeat,
  RotateCcw,
  RotateCw,
  Scan,
  SkipBack,
  SkipForward,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import {
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { errorText, notify } from "../utils/notice";
import { openSavedFile, saveFileAs } from "../utils/savedFiles";
import { ContextMenu, type ContextMenuItem } from "./ContextMenu";

export interface AlbumMediaItem {
  /** Message id. Keeps the same photo open when the list around it changes. */
  id?: string;
  kind?: "image" | "video";
  src: string;
  title?: string;
  subtitle?: string;
  fileName?: string;
}

export interface LiquidImageViewerProps extends AlbumMediaItem {
  alt?: string;
  loadingHd?: boolean;
  album?: AlbumMediaItem[];
  initialIndex?: number;
  /** Fetches the full photo or video when only its preview is here. */
  onLoadMedia?: (id: string) => Promise<unknown>;
  /** Actions about the message itself, added to the right-click menu. */
  messageActions?: (id: string) => ContextMenuItem[];
  onClose: () => void;
}

const MIN_SCALE = 1;
const MAX_SCALE = 8;
const DOUBLE_CLICK_SCALE = 2.25;
const THUMBNAIL_LENGTH = 24_000;
const SPEEDS = [0.5, 1, 1.25, 1.5, 2];
const DEFAULT_VIEW = { scale: 1, x: 0, y: 0, rotation: 0, flipped: false };

function clampScale(value: number): number {
  return Math.max(MIN_SCALE, Math.min(MAX_SCALE, Number(value.toFixed(2))));
}

function isPlayable(src: string): boolean {
  return src.startsWith("data:video/") || src.startsWith("blob:");
}

function mediaFileName(src: string, isVideo: boolean, given?: string): string {
  if (given?.trim()) return given.trim();
  const ext = src
    .match(/^data:(?:image|video)\/([a-zA-Z0-9+.-]+)/)?.[1]
    ?.replace("jpeg", "jpg")
    .replace("svg+xml", "svg")
    .replace("quicktime", "mov")
    .replace("3gpp", "3gp");
  return `glassapp-${isVideo ? "video" : "imagen"}.${ext || (isVideo ? "mp4" : "jpg")}`;
}

function formatClock(seconds: number): string {
  const total = Number.isFinite(seconds) ? Math.floor(seconds) : 0;
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

/** Draws a photo, or the frame a video is showing, on a canvas. */
function toCanvas(media: HTMLImageElement | HTMLVideoElement): HTMLCanvasElement {
  const isVideo = media instanceof HTMLVideoElement;
  const canvas = document.createElement("canvas");
  canvas.width = isVideo ? media.videoWidth : media.naturalWidth;
  canvas.height = isVideo ? media.videoHeight : media.naturalHeight;
  const ctx = canvas.getContext("2d");
  if (!ctx || !canvas.width) throw new Error("La imagen todavía no está lista.");
  ctx.drawImage(media, 0, 0);
  return canvas;
}

function BarButton({
  label,
  onClick,
  disabled,
  pressed,
  children,
}: {
  label: string;
  onClick: (e: ReactMouseEvent<HTMLButtonElement>) => void;
  disabled?: boolean;
  pressed?: boolean;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      aria-pressed={pressed}
      title={label}
      className={`spring-tap flex h-9 min-w-9 shrink-0 cursor-pointer items-center justify-center rounded-full px-2 text-[11.5px] font-bold text-white/90 transition-colors hover:bg-white/15 disabled:cursor-not-allowed disabled:opacity-35 ${
        pressed ? "bg-white/20" : ""
      }`}
    >
      {children}
    </button>
  );
}

const separator = <span className="mx-1 h-5 w-px shrink-0 bg-white/18" aria-hidden="true" />;

/** Full-window viewer for photos and videos, with its own right-click menu. */
export function LiquidImageViewer({
  id,
  kind = "image",
  src,
  alt = "Vista ampliada",
  title,
  subtitle,
  fileName,
  loadingHd = false,
  album,
  initialIndex = 0,
  onLoadMedia,
  messageActions,
  onClose,
}: LiquidImageViewerProps) {
  const items = album?.length ? album : [{ id, kind, src, title, subtitle, fileName }];
  const [position, setPosition] = useState(() => ({ index: initialIndex, id: items[initialIndex]?.id }));
  const byId = position.id ? items.findIndex((item) => item.id === position.id) : -1;
  const index = byId >= 0 ? byId : Math.max(0, Math.min(position.index, items.length - 1));
  const active = items[index];
  const hasAlbum = items.length > 1;
  const isVideo = active.kind === "video";
  const ready = !isVideo || isPlayable(active.src);

  const [view, setView] = useState(DEFAULT_VIEW);
  const [dragging, setDragging] = useState(false);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [loadingIds, setLoadingIds] = useState<Record<string, boolean>>({});
  const [failedId, setFailedId] = useState<string | null>(null);
  const [fullscreen, setFullscreen] = useState(false);

  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [muted, setMuted] = useState(false);
  const [volume, setVolume] = useState(1);
  const [speed, setSpeed] = useState(1);
  const [loop, setLoop] = useState(false);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const imageRef = useRef<HTMLImageElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const requestedRef = useRef(new Set<string>());
  const dragRef = useRef<{ pointerId: number; startX: number; startY: number; x: number; y: number } | null>(null);
  const ignoreClickRef = useRef(false);

  const go = useCallback(
    (step: number) => {
      const next = items[index + step];
      if (next) setPosition({ index: index + step, id: next.id });
    },
    [items, index]
  );

  // Every photo or video starts from a clean view.
  const activeKey = active.id ?? String(index);
  useEffect(() => {
    setView(DEFAULT_VIEW);
    setMenu(null);
    setPlaying(false);
    setTime(0);
    setDuration(0);
  }, [activeKey]);

  const loadMedia = useCallback(
    (mediaId: string) => {
      if (!onLoadMedia) return;
      requestedRef.current.add(mediaId);
      setFailedId(null);
      setLoadingIds((prev) => ({ ...prev, [mediaId]: true }));
      void onLoadMedia(mediaId)
        .catch(() => null)
        .then((result) => {
          setLoadingIds((prev) => ({ ...prev, [mediaId]: false }));
          if (!result) setFailedId(mediaId);
        });
    },
    [onLoadMedia]
  );

  const needsFull = isVideo ? !ready : active.src.length < THUMBNAIL_LENGTH;
  useEffect(() => {
    if (active.id && needsFull && !requestedRef.current.has(active.id)) loadMedia(active.id);
  }, [active.id, needsFull, loadMedia]);

  /** Zooms keeping the given point of the window (by default the center) in place. */
  const zoomTo = useCallback((change: (scale: number) => number, at?: { x: number; y: number }) => {
    const box = stageRef.current?.getBoundingClientRect();
    const cx = at && box ? at.x - (box.left + box.width / 2) : 0;
    const cy = at && box ? at.y - (box.top + box.height / 2) : 0;
    setView((prev) => {
      const scale = clampScale(change(prev.scale));
      if (scale <= 1) return { ...prev, scale, x: 0, y: 0 };
      const ratio = scale / prev.scale;
      return { ...prev, scale, x: cx - (cx - prev.x) * ratio, y: cy - (cy - prev.y) * ratio };
    });
  }, []);

  const rotate = useCallback(
    (degrees: number) => setView((prev) => ({ ...prev, rotation: prev.rotation + degrees })),
    []
  );
  const flip = useCallback(() => setView((prev) => ({ ...prev, flipped: !prev.flipped })), []);
  const showActualSize = () => {
    const media = isVideo ? videoRef.current : imageRef.current;
    if (!media?.offsetWidth) return;
    const natural = media instanceof HTMLVideoElement ? media.videoWidth : media.naturalWidth;
    zoomTo(() => natural / media.offsetWidth);
  };

  const toggleFullscreen = useCallback(() => {
    const change = document.fullscreenElement
      ? document.exitFullscreen()
      : document.documentElement.requestFullscreen();
    void change.catch(() => notify("No se pudo cambiar a pantalla completa."));
  }, []);
  useEffect(() => {
    const onChange = () => setFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener("fullscreenchange", onChange);
    return () => {
      document.removeEventListener("fullscreenchange", onChange);
      if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
    };
  }, []);

  const togglePlay = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    if (video.paused) void video.play().catch(() => {});
    else video.pause();
  }, []);
  const seekTo = useCallback((seconds: number) => {
    const video = videoRef.current;
    if (!video) return;
    video.currentTime = Math.max(0, Math.min(video.duration || 0, seconds));
    setTime(video.currentTime);
  }, []);
  const skip = useCallback(
    (seconds: number) => seekTo((videoRef.current?.currentTime ?? 0) + seconds),
    [seekTo]
  );
  const nextSpeed = () => setSpeed((prev) => SPEEDS[(SPEEDS.indexOf(prev) + 1) % SPEEDS.length]);
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    video.playbackRate = speed;
    video.volume = volume;
    video.muted = muted;
  }, [speed, volume, muted, ready, activeKey]);

  const togglePictureInPicture = () => {
    const change = document.pictureInPictureElement
      ? document.exitPictureInPicture()
      : videoRef.current?.requestPictureInPicture();
    void change?.catch(() => notify("No se pudo abrir la ventana flotante."));
  };

  const name = mediaFileName(active.src, isVideo, active.fileName);

  const save = useCallback(() => {
    void saveFileAs(active.src, name, active.id).catch((err) =>
      notify(errorText(err, "No se pudo guardar el archivo."))
    );
  }, [active.src, active.id, name]);

  const openOutside = async () => {
    try {
      const path = await saveFileAs(active.src, name, active.id);
      if (path) await openSavedFile(path);
    } catch (err) {
      notify(errorText(err, "No se pudo abrir el archivo."));
    }
  };

  /** Copies the photo, or the frame the video is showing. */
  const copy = useCallback(async () => {
    try {
      const media = isVideo ? videoRef.current : imageRef.current;
      if (!media) return;
      const canvas = toCanvas(media);
      const png = new Promise<Blob>((resolve, reject) =>
        canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("No se pudo copiar."))), "image/png")
      );
      await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
      notify(isVideo ? "Fotograma copiado." : "Imagen copiada.");
    } catch (err) {
      console.error("Failed to copy media:", err);
      notify("No se pudo copiar la imagen.");
    }
  }, [isVideo]);

  const saveFrame = () => {
    try {
      const frame = toCanvas(videoRef.current!).toDataURL("image/png");
      const stem = name.replace(/\.[^.]+$/, "");
      void saveFileAs(frame, `${stem}-${formatClock(time).replace(":", "m")}s.png`).catch(
        (err) => notify(errorText(err, "No se pudo guardar el fotograma."))
      );
    } catch {
      notify("El video todavía no está listo.");
    }
  };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      // While the menu is open the keyboard belongs to it.
      if (menu) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "c") {
        e.preventDefault();
        void copy();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        if (ready) save();
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const actions: Record<string, () => void> = {
        Escape: () => (document.fullscreenElement ? toggleFullscreen() : onClose()),
        ArrowLeft: () => go(-1),
        ArrowRight: () => go(1),
        "+": () => zoomTo((s) => s + 0.35),
        "=": () => zoomTo((s) => s + 0.35),
        "-": () => zoomTo((s) => s - 0.35),
        "0": () => setView(DEFAULT_VIEW),
        r: () => rotate(e.shiftKey ? -90 : 90),
        h: flip,
        f: toggleFullscreen,
        ...(isVideo && {
          " ": togglePlay,
          k: togglePlay,
          j: () => skip(-10),
          l: () => skip(10),
          m: () => setMuted((prev) => !prev),
        }),
      };
      const action = actions[e.key.length === 1 ? e.key.toLowerCase() : e.key];
      if (!action) return;
      e.preventDefault();
      e.stopPropagation();
      action();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [menu, ready, isVideo, copy, save, go, zoomTo, rotate, flip, toggleFullscreen, togglePlay, skip, onClose]);

  const handlePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || view.scale <= 1) return;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore if capture is unavailable
    }
    setDragging(true);
    dragRef.current = { pointerId: e.pointerId, startX: e.clientX, startY: e.clientY, x: view.x, y: view.y };
  };
  const handlePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;
    if (Math.abs(dx) > 4 || Math.abs(dy) > 4) ignoreClickRef.current = true;
    setView((prev) => ({ ...prev, x: drag.x + dx, y: drag.y + dy }));
  };
  const handlePointerEnd = () => {
    dragRef.current = null;
    setDragging(false);
    // The click that ends a drag comes right after this.
    window.setTimeout(() => {
      ignoreClickRef.current = false;
    }, 60);
  };

  const openMenuAt = (x: number, y: number) => setMenu({ x, y });
  const icon = "h-4 w-4";
  const menuItems: ContextMenuItem[] = !menu
    ? []
    : [
        ...(isVideo && ready
          ? [
              {
                id: "play",
                label: playing ? "Pausar" : "Reproducir",
                icon: playing ? <Pause className={icon} /> : <Play className={icon} />,
                onClick: togglePlay,
              },
              {
                id: "speed",
                label: `Velocidad: ${speed}x`,
                icon: <Gauge className={icon} />,
                keepOpen: true,
                onClick: nextSpeed,
              },
              {
                id: "loop",
                label: loop ? "Dejar de repetir" : "Repetir",
                icon: <Repeat className={icon} />,
                onClick: () => setLoop(!loop),
              },
              {
                id: "mute",
                label: muted ? "Activar sonido" : "Silenciar",
                icon: muted ? <Volume2 className={icon} /> : <VolumeX className={icon} />,
                onClick: () => setMuted(!muted),
              },
              {
                id: "pip",
                label: "Ventana flotante",
                icon: <PictureInPicture2 className={icon} />,
                onClick: togglePictureInPicture,
              },
              {
                id: "save-frame",
                label: "Guardar fotograma",
                icon: <Camera className={icon} />,
                onClick: saveFrame,
              },
            ]
          : []),
        {
          id: "copy",
          label: isVideo ? "Copiar fotograma" : "Copiar imagen",
          icon: <Copy className={icon} />,
          disabled: !ready,
          dividerBefore: isVideo && ready,
          onClick: () => void copy(),
        },
        {
          id: "save",
          label: "Guardar como",
          icon: <Download className={icon} />,
          disabled: !ready,
          onClick: save,
        },
        {
          id: "open",
          label: "Guardar y abrir con otra aplicación",
          icon: <ExternalLink className={icon} />,
          disabled: !ready,
          onClick: () => void openOutside(),
        },
        ...((active.id && messageActions?.(active.id)) || []).map((item, i) => ({
          ...item,
          dividerBefore: i === 0,
        })),
        {
          id: "actual-size",
          label: "Tamaño real",
          icon: <Scan className={icon} />,
          dividerBefore: true,
          disabled: !ready,
          onClick: showActualSize,
        },
        {
          id: "rotate-left",
          label: "Girar a la izquierda",
          icon: <RotateCcw className={icon} />,
          onClick: () => rotate(-90),
        },
        {
          id: "rotate-right",
          label: "Girar a la derecha",
          icon: <RotateCw className={icon} />,
          onClick: () => rotate(90),
        },
        {
          id: "flip",
          label: "Voltear",
          icon: <FlipHorizontal2 className={icon} />,
          onClick: flip,
        },
        {
          id: "fullscreen",
          label: fullscreen ? "Salir de pantalla completa" : "Pantalla completa",
          icon: fullscreen ? <Minimize className={icon} /> : <Maximize className={icon} />,
          onClick: toggleFullscreen,
        },
      ];

  if (typeof document === "undefined") return null;

  const untouched = view.scale === 1 && view.rotation % 360 === 0 && !view.flipped;
  const loading = loadingHd || Boolean(active.id && loadingIds[active.id]);
  const mediaClass = "max-h-[78vh] max-w-[88vw] rounded-[16px] object-contain ring-1 ring-white/15";
  // The pill style sets its own position, so a wrapper places the arrows.
  const arrowClass =
    "liquid-glass-pill spring-tap flex h-11 w-11 cursor-pointer items-center justify-center rounded-full text-white transition-all hover:bg-white/20 disabled:pointer-events-none disabled:opacity-25";

  return createPortal(
    <>
      <div
        role="dialog"
        aria-modal="true"
        aria-label={active.title || alt}
        // The press that closes the menu must not close the viewer too.
        onPointerDownCapture={() => {
          if (menu) ignoreClickRef.current = true;
        }}
        onPointerUpCapture={handlePointerEnd}
        onClick={(e) => {
          e.stopPropagation();
          if (!ignoreClickRef.current) onClose();
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          e.stopPropagation();
          openMenuAt(e.clientX, e.clientY);
        }}
        onWheel={(e) => zoomTo((s) => s * Math.exp(-e.deltaY * 0.0016), { x: e.clientX, y: e.clientY })}
        className="media-viewer animate-fade-in fixed inset-0 z-[120] flex flex-col bg-black/85 text-white select-none"
      >
        <div className="pointer-events-none fixed top-11 right-5 left-5 z-20 flex items-center justify-between gap-3">
          <div
            onClick={(e) => e.stopPropagation()}
            className="pointer-events-auto flex min-w-0 items-center gap-2.5"
          >
            {(active.title || active.subtitle) && (
              <div className="liquid-glass-pill flex max-w-[min(60vw,420px)] flex-col rounded-full px-4 py-2 text-white">
                <span className="truncate text-[13px] leading-tight font-semibold">{active.title}</span>
                <span className="truncate text-[11px] leading-tight text-white/70">{active.subtitle}</span>
              </div>
            )}
            {hasAlbum && (
              <div className="liquid-glass-pill rounded-full px-3.5 py-1.5 text-[12px] font-semibold text-white/95 tabular-nums">
                {index + 1} / {items.length}
              </div>
            )}
            {loading && (
              <div className="liquid-glass-pill inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-[11px] font-medium text-white/90">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                {isVideo ? "Cargando video..." : "Cargando HD..."}
              </div>
            )}
          </div>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onClose();
            }}
            aria-label="Cerrar visor"
            title="Cerrar (Esc)"
            className="liquid-glass-pill spring-tap pointer-events-auto flex h-10 w-10 shrink-0 cursor-pointer items-center justify-center rounded-full text-white transition-colors hover:bg-white/20"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div
          ref={stageRef}
          className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden px-6 pt-24 pb-24"
        >
          {hasAlbum && (
            <div className="absolute top-1/2 left-5 z-20 -translate-y-1/2">
              <button
                type="button"
                disabled={index === 0}
                onClick={(e) => {
                  e.stopPropagation();
                  go(-1);
                }}
                aria-label="Anterior"
                title="Anterior (←)"
                className={arrowClass}
              >
                <ChevronLeft className="h-5 w-5" />
              </button>
            </div>
          )}

          <div
            onClick={(e) => {
              e.stopPropagation();
              if (isVideo && ready && !ignoreClickRef.current) togglePlay();
            }}
            onDoubleClick={(e) => {
              if (isVideo) toggleFullscreen();
              else zoomTo((s) => (s > 1.05 ? 1 : DOUBLE_CLICK_SCALE), { x: e.clientX, y: e.clientY });
            }}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerCancel={handlePointerEnd}
            className={
              view.scale > 1 ? (dragging ? "cursor-grabbing" : "cursor-grab") : isVideo ? "" : "cursor-zoom-in"
            }
            style={{
              transform: `translate3d(${view.x}px, ${view.y}px, 0) scale(${view.scale}) rotate(${view.rotation}deg) scaleX(${view.flipped ? -1 : 1})`,
              transition: dragging ? "none" : "transform 160ms ease-out",
              touchAction: "none",
            }}
          >
            {isVideo && ready ? (
              <video
                key={activeKey}
                ref={videoRef}
                src={active.src}
                autoPlay
                playsInline
                loop={loop}
                onPlay={() => setPlaying(true)}
                onPause={() => setPlaying(false)}
                onLoadedMetadata={(e) => setDuration(e.currentTarget.duration || 0)}
                onTimeUpdate={(e) => setTime(e.currentTarget.currentTime)}
                className={mediaClass}
              />
            ) : active.src ? (
              <img
                ref={imageRef}
                src={active.src}
                alt={active.title || alt}
                draggable={false}
                className={`${mediaClass} ${isVideo ? "min-h-[40vh] opacity-60" : ""}`}
              />
            ) : (
              <Loader2 className={`h-8 w-8 ${loading ? "animate-spin" : "opacity-0"}`} />
            )}
          </div>

          {failedId !== null && failedId === active.id && !ready && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                loadMedia(failedId);
              }}
              className="liquid-glass-pill absolute cursor-pointer rounded-full px-4 py-2 text-[13px] font-semibold text-white"
            >
              No se pudo cargar. Reintentar
            </button>
          )}

          {hasAlbum && (
            <div className="absolute top-1/2 right-5 z-20 -translate-y-1/2">
              <button
                type="button"
                disabled={index === items.length - 1}
                onClick={(e) => {
                  e.stopPropagation();
                  go(1);
                }}
                aria-label="Siguiente"
                title="Siguiente (→)"
                className={arrowClass}
              >
                <ChevronRight className="h-5 w-5" />
              </button>
            </div>
          )}
        </div>

        <div className="pointer-events-none fixed right-0 bottom-5 left-0 z-20 flex justify-center px-4">
          <div
            onClick={(e) => e.stopPropagation()}
            onWheel={(e) => e.stopPropagation()}
            className="liquid-glass-pill pointer-events-auto flex max-w-full flex-col gap-1 rounded-[22px] px-2.5 py-1.5 text-white"
          >
            {isVideo && ready && (
              <div className="flex items-center gap-1">
                <BarButton label="Retroceder 10 s (J)" onClick={() => skip(-10)}>
                  <SkipBack className={icon} />
                </BarButton>
                <BarButton label={playing ? "Pausar (Espacio)" : "Reproducir (Espacio)"} onClick={togglePlay}>
                  {playing ? <Pause className={icon} /> : <Play className={icon} />}
                </BarButton>
                <BarButton label="Avanzar 10 s (L)" onClick={() => skip(10)}>
                  <SkipForward className={icon} />
                </BarButton>
                <input
                  type="range"
                  min={0}
                  max={duration || 0}
                  step="any"
                  value={Math.min(time, duration || 0)}
                  onChange={(e) => seekTo(Number(e.target.value))}
                  aria-label="Posición del video"
                  aria-valuetext={`${formatClock(time)} de ${formatClock(duration)}`}
                  className="mx-1 min-w-24 flex-1 cursor-pointer accent-white"
                />
                <span className="px-1 text-[11.5px] font-semibold tabular-nums">
                  {formatClock(time)} / {formatClock(duration)}
                </span>
                <BarButton label={muted ? "Activar sonido (M)" : "Silenciar (M)"} onClick={() => setMuted(!muted)}>
                  {muted || volume === 0 ? <VolumeX className={icon} /> : <Volume2 className={icon} />}
                </BarButton>
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.05}
                  value={muted ? 0 : volume}
                  onChange={(e) => {
                    setVolume(Number(e.target.value));
                    setMuted(false);
                  }}
                  aria-label="Volumen"
                  className="w-16 cursor-pointer accent-white"
                />
                <BarButton label="Velocidad" onClick={nextSpeed}>
                  {speed}x
                </BarButton>
                <BarButton label="Repetir" pressed={loop} onClick={() => setLoop(!loop)}>
                  <Repeat className={icon} />
                </BarButton>
              </div>
            )}
            <div className="flex items-center justify-center gap-1">
              <BarButton label="Alejar (-)" disabled={view.scale <= MIN_SCALE} onClick={() => zoomTo((s) => s - 0.35)}>
                <Minus className={icon} />
              </BarButton>
              <span className="min-w-[48px] text-center text-[12px] font-semibold tabular-nums">
                {Math.round(view.scale * 100)}%
              </span>
              <BarButton label="Acercar (+)" disabled={view.scale >= MAX_SCALE} onClick={() => zoomTo((s) => s + 0.35)}>
                <Plus className={icon} />
              </BarButton>
              <BarButton label="Ajustar a la ventana (0)" disabled={untouched} onClick={() => setView(DEFAULT_VIEW)}>
                Ajustar
              </BarButton>
              {separator}
              <BarButton label="Girar (R)" onClick={() => rotate(90)}>
                <RotateCw className={icon} />
              </BarButton>
              <BarButton label="Voltear (H)" onClick={flip}>
                <FlipHorizontal2 className={icon} />
              </BarButton>
              <BarButton label="Pantalla completa (F)" pressed={fullscreen} onClick={toggleFullscreen}>
                {fullscreen ? <Minimize className={icon} /> : <Maximize className={icon} />}
              </BarButton>
              {separator}
              <BarButton
                label={isVideo ? "Copiar fotograma (Ctrl+C)" : "Copiar imagen (Ctrl+C)"}
                disabled={!ready}
                onClick={() => void copy()}
              >
                <Copy className={icon} />
              </BarButton>
              <BarButton label="Guardar como (Ctrl+S)" disabled={!ready} onClick={save}>
                <Download className={icon} />
              </BarButton>
              <BarButton label="Más opciones" onClick={(e) => openMenuAt(e.clientX, e.clientY)}>
                <MoreHorizontal className={icon} />
              </BarButton>
            </div>
          </div>
        </div>
      </div>
      <ContextMenu
        open={Boolean(menu)}
        x={menu?.x ?? 0}
        y={menu?.y ?? 0}
        items={menuItems}
        onClose={() => setMenu(null)}
      />
    </>,
    document.body
  );
}
