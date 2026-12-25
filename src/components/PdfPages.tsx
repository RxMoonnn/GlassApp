import type { PDFDocumentProxy, TextLayer } from "pdfjs-dist";
import { type RefObject, useEffect, useImperativeHandle, useRef, useState } from "react";
import { loadPdfjs, openPdf } from "../utils/documents";

export interface PdfHandle {
  goTo: (page: number) => void;
}

interface PdfPagesProps {
  src: string;
  zoom: number;
  query: string;
  /** Which of the matches is the current one. */
  match: number;
  handle: RefObject<PdfHandle | null>;
  onPage: (page: number) => void;
  onLoaded: (pages: number) => void;
  onMatches: (total: number) => void;
  onError: (message: string) => void;
}

const fold = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

/** The pages of a PDF, one under another. Each is drawn when it gets near the screen. */
export function PdfPages({ src, zoom, query, match, handle, onPage, onLoaded, onMatches, onError }: PdfPagesProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [pdf, setPdf] = useState<PDFDocumentProxy | null>(null);
  const [sizes, setSizes] = useState<{ width: number; height: number }[]>([]);
  const [width, setWidth] = useState(0);
  const [found, setFound] = useState<{ page: number; index: number }[]>([]);
  const textsRef = useRef<Promise<string[]> | null>(null);
  const callbacks = useRef({ onPage, onLoaded, onMatches, onError });
  callbacks.current = { onPage, onLoaded, onMatches, onError };

  useEffect(() => {
    let gone = false;
    let opened: PDFDocumentProxy | null = null;
    void (async () => {
      try {
        opened = await openPdf(src);
        if (gone) return void opened.loadingTask.destroy();
        const list = [];
        for (let n = 1; n <= opened.numPages; n += 1) {
          const { width: w, height: h } = (await opened.getPage(n)).getViewport({ scale: 1 });
          list.push({ width: w, height: h });
        }
        if (gone) return;
        setSizes(list);
        setPdf(opened);
        callbacks.current.onLoaded(opened.numPages);
      } catch (err) {
        if (gone) return;
        console.error("Failed to open a PDF:", err);
        callbacks.current.onError(
          (err as Error)?.name === "PasswordException"
            ? "Este PDF pide una contraseña. Ábrelo con otra aplicación."
            : "No se pudo mostrar este PDF. Prueba a abrirlo con otra aplicación."
        );
      }
    })();
    return () => {
      gone = true;
      void opened?.loadingTask.destroy();
    };
  }, [src]);

  useEffect(() => {
    const box = scrollRef.current;
    if (!box) return;
    const watcher = new ResizeObserver(() => setWidth(box.clientWidth));
    watcher.observe(box);
    return () => watcher.disconnect();
  }, []);

  const goTo = (page: number) => {
    const target = scrollRef.current?.querySelector<HTMLElement>(`[data-page="${page}"]`);
    if (target) scrollRef.current!.scrollTop = target.offsetTop - 12;
  };
  useImperativeHandle(handle, () => ({ goTo }), []);

  // The page across the middle of the screen is the current one.
  const readPage = () => {
    const box = scrollRef.current;
    if (!box) return;
    const middle = box.scrollTop + box.clientHeight / 2;
    let current = 1;
    for (const el of box.querySelectorAll<HTMLElement>("[data-page]")) {
      if (el.offsetTop <= middle) current = Number(el.dataset.page);
    }
    callbacks.current.onPage(current);
  };

  // Keep the same spot in view when the zoom changes.
  const lastZoomRef = useRef(zoom);
  useEffect(() => {
    const box = scrollRef.current;
    if (box && lastZoomRef.current !== zoom) {
      const ratio = zoom / lastZoomRef.current;
      box.scrollTop = (box.scrollTop + box.clientHeight / 2) * ratio - box.clientHeight / 2;
      lastZoomRef.current = zoom;
    }
  }, [zoom]);

  useEffect(() => {
    const words = fold(query.trim());
    if (!pdf || !words) {
      setFound([]);
      callbacks.current.onMatches(0);
      return;
    }
    let gone = false;
    const timer = window.setTimeout(async () => {
      textsRef.current ??= (async () => {
        const texts: string[] = [];
        for (let n = 1; n <= pdf.numPages; n += 1) {
          const { items } = await (await pdf.getPage(n)).getTextContent();
          texts.push(fold(items.map((item) => ("str" in item ? item.str : "")).join("")));
        }
        return texts;
      })();
      const texts = await textsRef.current.catch(() => [] as string[]);
      if (gone) return;
      const list: { page: number; index: number }[] = [];
      texts.forEach((text, i) => {
        let index = 0;
        for (let at = text.indexOf(words); at >= 0 && list.length < 2000; at = text.indexOf(words, at + words.length)) {
          list.push({ page: i + 1, index: index++ });
        }
      });
      setFound(list);
      callbacks.current.onMatches(list.length);
    }, 250);
    return () => {
      gone = true;
      window.clearTimeout(timer);
    };
  }, [pdf, query]);

  const current = found.length ? found[match % found.length] : null;
  useEffect(() => {
    if (current) goTo(current.page);
  }, [current]);

  const widest = Math.max(1, ...sizes.map((s) => s.width));
  const scale = width ? (Math.min(width - 48, 860) / widest) * zoom : 0;

  return (
    <div ref={scrollRef} className="pdf-scroll" tabIndex={0} onScroll={readPage}>
      {pdf && scale > 0 && sizes.map((size, i) => (
        <PdfPage
          key={i}
          pdf={pdf}
          number={i + 1}
          width={size.width * scale}
          height={size.height * scale}
          scale={scale}
          query={query}
          current={current?.page === i + 1 ? current.index : -1}
        />
      ))}
    </div>
  );
}

interface PdfPageProps {
  pdf: PDFDocumentProxy;
  number: number;
  width: number;
  height: number;
  scale: number;
  query: string;
  current: number;
}

function PdfPage({ pdf, number, width, height, scale, query, current }: PdfPageProps) {
  const boxRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const textRef = useRef<HTMLDivElement | null>(null);
  const [near, setNear] = useState(false);
  const [drawn, setDrawn] = useState(0);

  useEffect(() => {
    const watcher = new IntersectionObserver(([entry]) => setNear(entry.isIntersecting), { rootMargin: "900px 0px" });
    watcher.observe(boxRef.current!);
    return () => watcher.disconnect();
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    const text = textRef.current;
    if (!near || !canvas || !text) return;
    let gone = false;
    let stopDrawing = () => {};
    let layer: TextLayer | null = null;
    // Dragging the zoom would otherwise draw every step.
    const timer = window.setTimeout(async () => {
      try {
        const [pdfjs, page] = await Promise.all([loadPdfjs(), pdf.getPage(number)]);
        if (gone) return;
        // Very large pages are drawn a little softer rather than not at all.
        const sharp = Math.min(window.devicePixelRatio || 1, Math.sqrt(16_000_000 / (width * height)));
        const viewport = page.getViewport({ scale: scale * sharp });
        const fresh = document.createElement("canvas");
        fresh.width = Math.floor(viewport.width);
        fresh.height = Math.floor(viewport.height);
        const task = page.render({ canvas: fresh, viewport, background: "#ffffff" });
        stopDrawing = () => task.cancel();
        await task.promise;
        if (gone) return;
        canvas.width = fresh.width;
        canvas.height = fresh.height;
        canvas.getContext("2d")!.drawImage(fresh, 0, 0);
        text.replaceChildren();
        layer = new pdfjs.TextLayer({
          textContentSource: await page.getTextContent(),
          container: text,
          viewport: page.getViewport({ scale }),
        });
        await layer.render();
        if (!gone) setDrawn((n) => n + 1);
      } catch (err) {
        if (!gone) console.error("Failed to draw a PDF page:", err);
      }
    }, 60);
    return () => {
      gone = true;
      window.clearTimeout(timer);
      stopDrawing();
      layer?.cancel();
    };
  }, [near, pdf, number, scale, width, height]);

  // Paint the matches over the text, without touching it.
  useEffect(() => {
    const text = textRef.current;
    const words = fold(query.trim());
    if (!text || !words || !near || !("highlights" in CSS)) return;
    const nodes: { node: Text; start: number; map: number[] }[] = [];
    let all = "";
    const walker = document.createTreeWalker(text, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode as Text;
      const map: number[] = [];
      const start = all.length;
      [...node.data].reduce((at, char) => {
        for (const letter of fold(char)) {
          all += letter;
          for (let k = 0; k < letter.length; k += 1) map.push(at);
        }
        return at + char.length;
      }, 0);
      nodes.push({ node, start, map });
    }
    const place = (at: number, end: boolean) => {
      const holder = nodes.filter((n) => n.start <= (end ? at - 1 : at) && n.map.length > 0).pop();
      if (!holder) return null;
      const offset = holder.map[(end ? at - 1 : at) - holder.start];
      return offset === undefined ? null : { node: holder.node, offset: end ? offset + 1 : offset };
    };
    const key = `pdf-${number}`;
    const ranges: Range[] = [];
    for (let at = all.indexOf(words); at >= 0; at = all.indexOf(words, at + words.length)) {
      const from = place(at, false);
      const to = place(at + words.length, true);
      if (!from || !to) continue;
      const range = document.createRange();
      range.setStart(from.node, from.offset);
      range.setEnd(to.node, Math.min(to.offset, to.node.length));
      ranges.push(range);
    }
    if (ranges.length === 0) return;
    const others = CSS.highlights.get("pdf-match") ?? new Highlight();
    CSS.highlights.set("pdf-match", others);
    const chosen = ranges[current];
    for (const range of ranges) if (range !== chosen) others.add(range);
    if (chosen) {
      CSS.highlights.set("pdf-current", new Highlight(chosen));
      const box = boxRef.current?.closest(".pdf-scroll");
      const spot = chosen.getBoundingClientRect();
      const frame = box?.getBoundingClientRect();
      if (box && frame && (spot.top < frame.top + 60 || spot.bottom > frame.bottom - 90)) {
        box.scrollTop += spot.top - frame.top - frame.height / 3;
      }
    }
    return () => {
      for (const range of ranges) others.delete(range);
      if (chosen) CSS.highlights.delete("pdf-current");
    };
  }, [query, drawn, near, current, number]);

  return (
    <div
      ref={boxRef}
      data-page={number}
      className="pdf-page"
      style={{ width, height, "--total-scale-factor": scale, "--scale-factor": scale } as React.CSSProperties}
    >
      {near && <canvas ref={canvasRef} />}
      {near && <div ref={textRef} className="textLayer" />}
    </div>
  );
}
