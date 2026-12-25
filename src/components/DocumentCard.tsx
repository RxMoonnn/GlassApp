import { Download, FolderOpen, Loader2 } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import type { ChatMessage } from "../types";
import { dataUrlSize, documentType, type FirstPage, formatSize, pdfFirstPage } from "../utils/documents";
import { useMessageExtras } from "../utils/messageExtras";

const AUTO_DOWNLOAD_LIMIT = 5 * 1024 * 1024;

interface DocumentCardProps {
  message: ChatMessage;
  downloading: boolean;
  savedPath: string | null;
  onOpen: () => void;
  onSave: () => void;
  onReveal: () => void;
  /** Fetches a small PDF that came without a picture of its first page. */
  onNeedPreview: () => void;
}

/** A document in the chat: its first page, name, pages and size. A click opens the viewer. */
export function DocumentCard({ message, downloading, savedPath, onOpen, onSave, onReveal, onNeedPreview }: DocumentCardProps) {
  const extras = useMessageExtras(message.chat_jid, message.id);
  const boxRef = useRef<HTMLDivElement | null>(null);
  const [firstPage, setFirstPage] = useState<FirstPage | null>(null);
  const [visible, setVisible] = useState(false);

  const type = documentType(message.file_name, message.mime);
  const file = message.media_data_url?.startsWith("data:image/") && type.kind !== "image" ? null : message.media_data_url;
  const size = extras.file_size ?? dataUrlSize(file);
  const thumbnail = extras.thumbnail ?? (message.media_data_url?.startsWith("data:image/") ? message.media_data_url : null);
  const picture = firstPage?.image ?? thumbnail;
  const pages = firstPage?.pages ?? extras.pages;
  const name = message.file_name || message.text || "Documento";

  useEffect(() => {
    if (visible || !boxRef.current) return;
    const watcher = new IntersectionObserver(([entry]) => entry.isIntersecting && setVisible(true));
    watcher.observe(boxRef.current);
    return () => watcher.disconnect();
  }, [visible]);

  useEffect(() => {
    if (!visible || type.kind !== "pdf") return;
    if (!file) {
      if (!thumbnail && extras.file_size && extras.file_size < AUTO_DOWNLOAD_LIMIT) onNeedPreview();
      return;
    }
    let gone = false;
    void pdfFirstPage(message.id, file).then((page) => !gone && setFirstPage(page));
    return () => {
      gone = true;
    };
    // onNeedPreview changes on every render and is safe to repeat.
  }, [visible, type.kind, file, thumbnail, extras.file_size, message.id]);

  const details = [
    type.ext,
    pages ? `${pages} ${pages === 1 ? "página" : "páginas"}` : null,
    formatSize(size),
    savedPath ? "Guardado" : null,
  ].filter(Boolean);

  const button = (label: string, icon: ReactNode, run: () => void, disabled = false) => (
    <button type="button" className="doc-action" title={label} aria-label={label} disabled={disabled} onClick={run}>
      {icon}
    </button>
  );

  return (
    <div ref={boxRef} className="doc-card">
      {picture && (
        <button type="button" className="doc-page" onClick={onOpen} title="Ver documento" aria-label={`Ver ${name}`}>
          <img src={picture} alt="" draggable={false} />
        </button>
      )}
      <div className="doc-info">
        <button type="button" className="doc-name" onClick={onOpen} title={name}>
          <span className="doc-type" style={{ background: type.color }}>{type.ext}</span>
          <span className="min-w-0">
            <strong>{name}</strong>
            <small>{details.join(" · ")}</small>
          </span>
        </button>
        {savedPath && button("Mostrar en carpeta", <FolderOpen className="h-4 w-4" />, onReveal)}
        {button(
          downloading ? "Descargando" : file ? "Guardar como" : "Descargar",
          downloading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />,
          onSave,
          downloading
        )}
      </div>
    </div>
  );
}
