import { useEffect, useRef, useState } from "react";

interface StickerImageProps {
  src: string;
  alt: string;
  className?: string;
  onClick?: () => void;
}

/** WhatsApp's newest animated stickers are not pictures but drawings (Lottie) inside a small zip. */
const isDrawing = (src: string) => src.startsWith("data:application/");

export function StickerImage({ src, alt, className, onClick }: StickerImageProps) {
  if (isDrawing(src)) return <DrawnSticker src={src} alt={alt} className={className} onClick={onClick} />;
  return <img src={src} alt={alt} draggable={false} className={className} onClick={onClick} />;
}

async function readDrawing(src: string): Promise<unknown> {
  const { strFromU8, unzipSync } = await import("fflate");
  const packed = Uint8Array.from(atob(src.slice(src.indexOf(",") + 1)), (c) => c.charCodeAt(0));
  const files = unzipSync(packed, {
    filter: (f) => /(^|\/)animation\.json$/.test(f.name) && f.originalSize < 12_000_000,
  });
  const data = Object.values(files)[0];
  if (!data) throw new Error("The sticker has no animation");
  return JSON.parse(strFromU8(data));
}

function DrawnSticker({ src, alt, className, onClick }: StickerImageProps) {
  const boxRef = useRef<HTMLSpanElement | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    let gone = false;
    let stop = () => {};
    setFailed(false);
    void Promise.all([import("lottie-web/build/player/lottie_light"), readDrawing(src)])
      .then(([{ default: lottie }, animationData]) => {
        if (gone) return;
        const still = document.documentElement.dataset.motion === "reduce";
        const player = lottie.loadAnimation({ container: box, renderer: "svg", loop: true, autoplay: !still, animationData });
        // Off screen it would keep using the processor for nothing.
        const watcher = new IntersectionObserver(([entry]) => {
          if (still) return;
          if (entry.isIntersecting) player.play();
          else player.pause();
        });
        watcher.observe(box);
        stop = () => {
          watcher.disconnect();
          player.destroy();
        };
      })
      .catch((err) => {
        console.error("Failed to draw a sticker:", err);
        if (!gone) setFailed(true);
      });
    return () => {
      gone = true;
      stop();
    };
  }, [src]);

  return (
    <span role="img" aria-label={alt} onClick={onClick} className={`relative block ${className ?? ""}`}>
      <span ref={boxRef} className="block h-full w-full" />
      {failed && (
        <span className="absolute inset-0 flex items-center justify-center text-center text-[11px]" style={{ color: "var(--text-secondary)" }}>
          No se pudo mostrar este sticker
        </span>
      )}
    </span>
  );
}
