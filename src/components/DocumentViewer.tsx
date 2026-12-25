import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Download,
  ExternalLink,
  FileText,
  Forward,
  Loader2,
  Pin,
  PinOff,
  Search,
  Smile,
  Star,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ChatMessage } from "../types";
import { dataUrlSize, documentType, formatSize, readTable, readText } from "../utils/documents";
import { errorText, notify } from "../utils/notice";
import { openSavedFile, saveFileAs } from "../utils/savedFiles";
import { DEFAULT_QUICK_REACTIONS } from "./ContextMenu";
import { type PdfHandle, PdfPages } from "./PdfPages";

const MAX_ROWS = 1000;
const MAX_TEXT = 500_000;
const clampZoom = (value: number) => Math.max(0.5, Math.min(4, value));

interface DocumentViewerProps {
  message: ChatMessage;
  /** Who sent it and when. */
  subtitle: string;
  pinned: boolean;
  onLoad: () => Promise<ChatMessage | null>;
  onToggleStar: () => void;
  onTogglePin?: () => void;
  onReact?: (emoji: string) => void;
  onForward?: () => void;
  onClose: () => void;
}

export function DocumentViewer({
  message, subtitle, pinned, onLoad, onToggleStar, onTogglePin, onReact, onForward, onClose,
}: DocumentViewerProps) {
  const type = documentType(message.file_name, message.mime);
  const name = message.file_name || "Documento";
  // Until the file arrives the message only holds its small picture.
  const isFile = (src?: string | null) => Boolean(src?.startsWith("data:") && (type.kind === "image" || !src.startsWith("data:image/")));
  const file = isFile(message.media_data_url) ? message.media_data_url! : null;

  const [problem, setProblem] = useState<string | null>(null);
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState("");
  const [match, setMatch] = useState(0);
  const [matches, setMatches] = useState(0);
  const [reacting, setReacting] = useState(false);
  const [page, setPage] = useState(1);
  const [pages, setPages] = useState(0);
  const [zoom, setZoom] = useState(1);
  const pdfRef = useRef<PdfHandle | null>(null);
  const boxRef = useRef<HTMLDivElement | null>(null);

  const load = async () => {
    setProblem(null);
    const updated = await onLoad();
    if (!isFile(updated?.media_data_url)) {
      setProblem("No se pudo descargar el documento. Puede que ya no esté en WhatsApp.");
    }
  };
  const askedRef = useRef(false);
  useEffect(() => {
    if (file || askedRef.current) return;
    askedRef.current = true;
    void load();
  }, []);

  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    boxRef.current?.focus();
    return () => before?.focus?.();
  }, []);

  const closeSearch = () => {
    setSearching(false);
    setQuery("");
  };

  const goTo = (target: number) => pdfRef.current?.goTo(Math.max(1, Math.min(pages, target)));

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const typing = e.target instanceof HTMLInputElement;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (reacting) setReacting(false);
        else if (searching) closeSearch();
        else onClose();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f" && type.kind === "pdf") {
        e.preventDefault();
        setSearching(true);
      } else if (!typing && e.key === "+") setZoom((z) => clampZoom(z * 1.2));
      else if (!typing && e.key === "-") setZoom((z) => clampZoom(z / 1.2));
      else if (!typing && e.key === "0") setZoom(1);
      else if (!typing && e.key === "PageDown") {
        e.preventDefault();
        goTo(page + 1);
      } else if (!typing && e.key === "PageUp") {
        e.preventDefault();
        goTo(page - 1);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  });

  const save = async (open: boolean) => {
    if (!file) return;
    try {
      const path = await saveFileAs(file, name, message.id);
      if (path && open) await openSavedFile(path);
    } catch (err) {
      notify(errorText(err, open ? "No se pudo abrir el documento." : "No se pudo guardar el documento."));
    }
  };

  const text = useMemo(() => {
    if (!file || (type.kind !== "text" && type.kind !== "table")) return "";
    return readText(file).slice(0, MAX_TEXT);
  }, [file, type.kind]);
  const rows = useMemo(() => (type.kind === "table" ? readTable(text, MAX_ROWS) : []), [text, type.kind]);

  const action = (label: string, icon: ReactNode, run: () => void, extra?: { active?: boolean; disabled?: boolean }) => (
    <button type="button" className="viewer-btn" title={label} aria-label={label} aria-pressed={extra?.active} disabled={extra?.disabled} onClick={run}>
      {icon}
    </button>
  );

  const notShown = (title: string, detail: string) => (
    <div className="viewer-empty">
      <span className="doc-type" style={{ background: type.color }}><FileText className="h-6 w-6" /></span>
      <h2>{title}</h2>
      <p>{detail}</p>
      {file ? (
        <button type="button" className="viewer-main-btn" onClick={() => void save(true)}>Guardar y abrir</button>
      ) : (
        <button type="button" className="viewer-main-btn" onClick={() => void load()}>Reintentar</button>
      )}
    </div>
  );

  const zoomable = type.kind === "pdf" || type.kind === "image";
  let body: ReactNode;
  if (problem) body = notShown(name, problem);
  else if (!file) {
    body = (
      <div className="viewer-empty" role="status">
        <Loader2 className="h-7 w-7 animate-spin" />
        <p>Abriendo {name}</p>
      </div>
    );
  } else if (type.kind === "pdf") {
    body = (
      <PdfPages
        src={file}
        zoom={zoom}
        query={query}
        match={match}
        handle={pdfRef}
        onPage={setPage}
        onLoaded={setPages}
        onMatches={(total) => {
          setMatches(total);
          setMatch(0);
        }}
        onError={setProblem}
      />
    );
  } else if (type.kind === "image") {
    body = (
      <div className="pdf-scroll">
        <img src={file} alt={name} draggable={false} className="viewer-picture" style={{ width: `${zoom * 100}%`, maxHeight: zoom === 1 ? "100%" : undefined }} />
      </div>
    );
  } else if (type.kind === "video") {
    body = <div className="viewer-empty"><video src={file} controls className="max-h-full max-w-full rounded-2xl" /></div>;
  } else if (type.kind === "audio") {
    body = <div className="viewer-empty"><audio src={file} controls /></div>;
  } else if (type.kind === "table" && rows.length > 0) {
    body = (
      <div className="pdf-scroll">
        <div className="viewer-paper">
          <table>
            <tbody>
              {rows.map((row, i) => (
                <tr key={i}>{row.map((cell, j) => (i === 0 ? <th key={j}>{cell}</th> : <td key={j}>{cell}</td>))}</tr>
              ))}
            </tbody>
          </table>
          {rows.length === MAX_ROWS && <p className="mt-4 text-[13px]">Se muestran las primeras {MAX_ROWS} filas.</p>}
        </div>
      </div>
    );
  } else if (type.kind === "text" || type.kind === "table") {
    body = (
      <div className="pdf-scroll">
        <pre className="viewer-paper">{text || "El archivo está vacío."}</pre>
      </div>
    );
  } else {
    body = notShown(name, `${[type.label, formatSize(dataUrlSize(file))].filter(Boolean).join(" · ")}. GlassApp no puede mostrar este formato; se abre con el programa que uses para él.`);
  }

  return createPortal(
    <div ref={boxRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label={name} className="media-viewer doc-viewer animate-fade-in fixed inset-0 z-[120]">
      <header>
        <div className="min-w-0 flex-1">
          <h1 title={name}>{name}</h1>
          <p>{subtitle}</p>
        </div>
        {type.kind === "pdf" && action("Buscar en el documento", <Search className="h-5 w-5" />, () => (searching ? closeSearch() : setSearching(true)), { active: searching, disabled: !pages })}
        {action(message.starred ? "Quitar destacado" : "Destacar", <Star className={`h-5 w-5 ${message.starred ? "fill-current" : ""}`} />, onToggleStar)}
        {onTogglePin && action(pinned ? "Desfijar para todos" : "Fijar para todos", pinned ? <PinOff className="h-5 w-5" /> : <Pin className="h-5 w-5" />, onTogglePin)}
        {onReact && (
          <div className="relative">
            {action("Reaccionar", <Smile className="h-5 w-5" />, () => setReacting((v) => !v), { active: reacting })}
            {reacting && (
              <div className="liquid-glass-pill viewer-reactions">
                {DEFAULT_QUICK_REACTIONS.map((emoji) => (
                  <button key={emoji} type="button" aria-label={`Reaccionar con ${emoji}`} onClick={() => {
                    setReacting(false);
                    onReact(emoji);
                  }}>{emoji}</button>
                ))}
              </div>
            )}
          </div>
        )}
        {onForward && action("Reenviar", <Forward className="h-5 w-5" />, onForward)}
        {action("Guardar como", <Download className="h-5 w-5" />, () => void save(false), { disabled: !file })}
        {action("Guardar y abrir con otra aplicación", <ExternalLink className="h-5 w-5" />, () => void save(true), { disabled: !file })}
        {action("Cerrar (Esc)", <X className="h-5 w-5" />, onClose)}
      </header>

      {searching && (
        <div className="liquid-glass-pill viewer-search">
          <Search className="h-4 w-4 shrink-0" />
          <input
            autoFocus
            value={query}
            placeholder="Buscar en el documento"
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && matches) setMatch((m) => (m + (e.shiftKey ? matches - 1 : 1)) % matches);
            }}
          />
          <span role="status">{query.trim() ? (matches ? `${(match % matches) + 1} de ${matches}` : "Sin resultados") : ""}</span>
          {action("Anterior", <ChevronUp className="h-4 w-4" />, () => setMatch((m) => (m + matches - 1) % matches), { disabled: !matches })}
          {action("Siguiente", <ChevronDown className="h-4 w-4" />, () => setMatch((m) => (m + 1) % matches), { disabled: !matches })}
        </div>
      )}

      <div
        className="viewer-body"
        onWheel={(e) => {
          if (zoomable && e.ctrlKey) setZoom((z) => clampZoom(z * Math.exp(-e.deltaY * 0.0015)));
        }}
      >
        {body}
      </div>

      {file && zoomable && !problem && (
        <footer className="liquid-glass-pill">
          {pages > 0 && (
            <>
              {action("Página anterior", <ChevronLeft className="h-4 w-4" />, () => goTo(page - 1), { disabled: page <= 1 })}
              <span>{page} de {pages}</span>
              {action("Página siguiente", <ChevronRight className="h-4 w-4" />, () => goTo(page + 1), { disabled: page >= pages })}
              <i />
            </>
          )}
          {action("Alejar", <ZoomOut className="h-4 w-4" />, () => setZoom((z) => clampZoom(z / 1.2)), { disabled: zoom <= 0.5 })}
          <button type="button" className="viewer-zoom" title="Ajustar a la ventana" onClick={() => setZoom(1)}>{Math.round(zoom * 100)} %</button>
          {action("Acercar", <ZoomIn className="h-4 w-4" />, () => setZoom((z) => clampZoom(z * 1.2)), { disabled: zoom >= 4 })}
        </footer>
      )}
    </div>,
    document.body
  );
}
