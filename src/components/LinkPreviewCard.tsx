import { Globe, Loader2, Play } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { getLinkPreview } from "../api";
import type { ChatMessage, LinkPreview } from "../types";

// A picture lighter than this is the tiny one that travels inside the message.
const TINY_IMAGE = 24_000;
const known = new Map<string, Promise<LinkPreview>>();

function load(url: string, ask: boolean): Promise<LinkPreview> {
  let request = ask ? undefined : known.get(url);
  if (!request) {
    if (known.size > 200) known.clear();
    request = getLinkPreview(url, ask);
    known.set(url, request);
    request.catch(() => known.delete(url));
  }
  return request;
}

interface LinkPreviewCardProps {
  message: ChatMessage;
  url: string;
  hostname: string | null;
}

/** Title and picture of a shared page. What the sender's phone attached is completed from the page. */
export function LinkPreviewCard({ message, url, hostname }: LinkPreviewCardProps) {
  const boxRef = useRef<HTMLDivElement | null>(null);
  const [page, setPage] = useState<LinkPreview | null>(null);
  const [loading, setLoading] = useState(false);
  const attached = message.media_data_url;
  const complete = Boolean(message.link_title && attached && attached.length > TINY_IMAGE);

  useEffect(() => {
    setPage(null);
    if (!boxRef.current) return;
    let gone = false;
    const watcher = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return;
      watcher.disconnect();
      load(url, false).then((value) => !gone && setPage(value), () => {});
    }, { rootMargin: "200px" });
    if (!complete) watcher.observe(boxRef.current);
    return () => {
      gone = true;
      watcher.disconnect();
    };
  }, [url, complete]);

  const askNow = () => {
    setLoading(true);
    load(url, true)
      .then(setPage, () => setPage({ state: "none", video: false }))
      .finally(() => setLoading(false));
  };

  const title = message.link_title || page?.title;
  const description = message.link_description || page?.description;
  const image = page?.image ?? attached;
  const open = () => window.open(url, "_blank", "noopener,noreferrer");
  const canAsk = page?.state === "ask" && !image;

  // An empty box still marks the place, so the page is only asked for when it comes into view.
  if (!title && !description && !image && !canAsk) return <div ref={boxRef} className="h-px" />;

  return (
    <div ref={boxRef} data-no-swipe className="link-card" onPointerDown={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
      {(title || description || image) && (
        <button type="button" onClick={open} title={url}>
          {image && (
            <span className="link-image">
              <img src={image} alt="" draggable={false} />
              {page?.video && <span className="link-play"><Play className="h-5 w-5 translate-x-px fill-current" strokeWidth={0} /></span>}
            </span>
          )}
          <span className="link-text">
            {title && <strong>{title}</strong>}
            {description && <span>{description}</span>}
            {hostname && <small>{page?.site && page.site !== hostname ? `${page.site} · ${hostname}` : hostname}</small>}
          </span>
        </button>
      )}
      {canAsk && (
        <button type="button" className="link-ask" onClick={askNow} disabled={loading} title={`Se abrirá ${hostname ?? "la página"} desde este equipo para leer su título y su imagen`}>
          {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Globe className="h-4 w-4" />}
          {loading ? "Cargando" : title ? "Cargar imagen" : "Cargar vista previa"}
        </button>
      )}
    </div>
  );
}
