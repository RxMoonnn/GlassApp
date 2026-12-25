// Lucian UX/UI Prompt #432 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#432

import { X } from "lucide-react";
import {
  type DragEvent,
  type KeyboardEvent,
  useEffect,
  useRef,
  useState,
} from "react";
import type { ChatMessage, GlassStyle } from "../types";

interface UploadModalProps {
  open: boolean;
  chatName: string;
  glassStyle: GlassStyle;
  initialFiles?: File[];
  onClose: () => void;
  onUploadFile: (
    fileName: string,
    mime: string,
    dataBase64: string,
    caption?: string
  ) => Promise<ChatMessage | null>;
}

const MAX_FILE_BYTES = 25 * 1024 * 1024; // 25 MB
const RING_CIRCUMFERENCE = 289;

const EXT_COLORS: Record<string, string> = {
  pdf: "#E5484D",
  png: "#8E4EC6",
  jpg: "#0090FF",
  jpeg: "#0090FF",
  webp: "#8E4EC6",
  gif: "#EC4899",
  mp4: "#F97316",
  mov: "#F97316",
  mp3: "#10B981",
  ogg: "#10B981",
  wav: "#10B981",
  doc: "#2B63D9",
  docx: "#2B63D9",
  xls: "#16A34A",
  xlsx: "#16A34A",
  zip: "#C27A12",
  rar: "#C27A12",
};

function formatFileSize(bytes: number): string {
  if (bytes < 1048576) {
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }
  return `${(bytes / 1048576).toFixed(1)} MB`;
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const commaIdx = result.indexOf(",");
      resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
    };
    reader.onabort = () => reject(new Error("Lectura cancelada"));
    reader.onerror = () => reject(reader.error ?? new Error("No se pudo leer el archivo"));
    reader.readAsDataURL(file);
  });
}

type Attachment = {
  file: File;
  state: "pending" | "sending" | "sent" | "failed" | "invalid";
  reason?: string;
};

function attachment(file: File): Attachment {
  if (file.size === 0) return { file, state: "invalid", reason: "Archivo vacío o carpeta" };
  if (file.size > MAX_FILE_BYTES) return { file, state: "invalid", reason: "Supera los 25 MiB" };
  return { file, state: "pending" };
}

function ImagePreview({ file }: { file: File }) {
  const [src, setSrc] = useState("");
  useEffect(() => {
    if (!URL.createObjectURL) return;
    const url = URL.createObjectURL(file);
    setSrc(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);
  return src ? <img className="mb-2 max-h-36 w-full rounded-xl object-contain" src={src} alt={file.name} /> : null;
}

export function UploadModal({
  open,
  chatName,
  glassStyle,
  initialFiles = [],
  onClose,
  onUploadFile,
}: UploadModalProps) {
  const [items, setItems] = useState(() => initialFiles.map(attachment));
  const [isDrag, setIsDrag] = useState(false);
  const [busy, setBusy] = useState(false);
  const [caption, setCaption] = useState("");
  const [finished, setFinished] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const captionInputRef = useRef<HTMLInputElement>(null);
  const dragDepthRef = useRef(0);
  const busyRef = useRef(false);
  const mountedRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => {
    if (!open) return;
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape" && !busyRef.current) onClose();
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [open, onClose]);

  useEffect(() => {
    if (items.length && !busy) captionInputRef.current?.focus();
  }, [items.length, busy]);

  function append(files: File[]) {
    if (busyRef.current || !files.length) return;
    setItems(prev => [...prev, ...files.map(attachment)]);
  }

  const ready = (item: Attachment) => item.state === "pending" || item.state === "failed";
  const pending = items.filter(ready);
  const sent = items.filter(item => item.state === "sent").length;
  const retry = pending.length > 0 && pending.every(item => item.state === "failed");

  async function sendBatch() {
    if (!pending.length || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    const batch = items.slice();
    const update = (index: number, state: Attachment["state"], reason?: string) => {
      batch[index] = { file: batch[index].file, state, reason };
      setItems(batch.slice());
    };
    // Keep a single FileReader and IPC request in flight. Each callback is bound to
    // the chat that opened this dialog, even if navigation changes during a send.
    for (const [index, item] of batch.entries()) {
      if (!mountedRef.current) return;
      if (!ready(item)) continue;
      const { file } = item;
      update(index, "sending");
      try {
        const data = await readFileAsBase64(file);
        if (!mountedRef.current) return;
        const result = await onUploadFile(file.name, file.type || "application/octet-stream",
          data, item === pending[0] ? caption.trim() || undefined : undefined);
        if (!mountedRef.current) return;
        if (!result) throw new Error("No se confirmó el envío");
        update(index, "sent");
        if (item === pending[0]) setCaption("");
      } catch (error) {
        if (!mountedRef.current) return;
        update(index, "failed", error instanceof Error ? error.message : String(error));
      }
    }
    if (batch.every(item => item.state === "sent")) {
      setFinished(true);
      window.setTimeout(() => { if (mountedRef.current) onClose(); }, 450);
    } else {
      busyRef.current = false;
      setBusy(false);
    }
  }

  if (!open) return null;
  const active = items.find(item => item.state === "sending") ?? items.at(-1);
  const fileName = active?.file.name ?? "";
  const ext = fileName.includes(".") ? fileName.split(".").pop()!.toLowerCase() : "file";
  const fileExt = ext.slice(0, 4).toUpperCase();
  const extColor = EXT_COLORS[ext] ?? "#0a84ff";
  const progress = finished ? 1 : sent / Math.max(1, sent + pending.length + 1);
  const dashOffset = (RING_CIRCUMFERENCE * (1 - progress)).toFixed(1);
  const statusLabel = finished ? "Enviado" : "Enviando…";

  const handleDzClick = () => {
    if (!busyRef.current) {
      fileInputRef.current?.click();
    }
  };

  const handleDzKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ") && !busyRef.current) {
      e.preventDefault();
      fileInputRef.current?.click();
    }
  };

  const handleDragEnter = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current += 1;
    if (!busyRef.current) setIsDrag(true);
  };

  const handleDragOver = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
  };

  const handleDragLeave = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setIsDrag(false);
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current = 0;
    setIsDrag(false);
    append(Array.from(e.dataTransfer.files));
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Adjuntar archivos"
      onClick={() => { if (!busyRef.current) onClose(); }}
      onKeyDown={event => { if (event.key !== "Escape") event.stopPropagation(); }}
      onDragEnter={event => event.stopPropagation()}
      onDragLeave={event => event.stopPropagation()}
      onDragOver={handleDragOver}
      onDrop={handleDrop}
      onPaste={(event) => {
        if (event.clipboardData.files.length) {
          event.preventDefault();
          append(Array.from(event.clipboardData.files));
        }
      }}
      className="animate-view-in fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-6"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className={`liquid-glass ${glassStyle} ux glass-scroll max-h-full w-full max-w-[460px] overflow-y-auto rounded-[20px] p-6`}
      >
        {/* Header */}
        <div className="mb-3.5 flex items-center justify-between gap-3">
          <div className="min-w-0">
            <h3
              className="truncate text-lg font-semibold tracking-tight"
              style={{ color: "var(--text-primary)" }}
            >
              Adjuntar archivos
            </h3>
            <p className="truncate text-[13px]" style={{ color: "var(--text-secondary)" }}>
              Para {chatName}
            </p>
          </div>
          <button
            type="button"
            disabled={busyRef.current}
            onClick={onClose}
            aria-label="Cerrar"
            className="icon-btn"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {items.length === 1 && items[0].state !== "invalid" && items[0].file.type.startsWith("image/") && !busy && (
          <ImagePreview file={items[0].file} />
        )}
        <div className={`u432 ${isDrag ? "is-drag" : ""} ${busy ? "is-up" : ""} ${finished ? "is-done" : ""}`}>
          <div
            className="u432-dz"
            style={items.length && !busy ? { minHeight: 92, padding: 10 } : undefined}
            tabIndex={0}
            role="button"
            aria-label="Añadir archivos"
            onClick={handleDzClick}
            onKeyDown={handleDzKeyDown}
            onDragEnter={handleDragEnter}
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
          >
            {/* Marching dashed SVG border */}
            <svg className="u432-border-svg" aria-hidden="true">
              <rect
                className="u432-border-rect"
                x="1"
                y="1"
                width="calc(100% - 2px)"
                height="calc(100% - 2px)"
                rx="22"
                ry="22"
              />
            </svg>

            {/* Idle / Drag prompt */}
            <div className="u432-idle">
              <span className="u432-ar" aria-hidden="true">
                <svg viewBox="0 0 24 24">
                  <path d="M12 16V5M7 9.5 12 4.5l5 5" />
                  <path d="M5 15v2.5A2.5 2.5 0 0 0 7.5 20h9a2.5 2.5 0 0 0 2.5-2.5V15" />
                </svg>
              </span>
              <b>{items.length ? "Añadir más archivos" : "Arrastra archivos aquí"}</b>
              <b aria-hidden="true">Suelta para adjuntar</b>
              <small>
                o{" "}
                <button
                  type="button"
                  className="u432-br"
                  tabIndex={-1}
                  onClick={(e) => {
                    e.stopPropagation();
                    handleDzClick();
                  }}
                >
                  explorar
                </button>{" "}
                · 25 MiB por archivo
              </small>
            </div>

            {/* Active Upload Ring + Dropping Document + Checkmark */}
            <div className="u432-up" aria-hidden={!busy}>
              <div className="u432-st">
                <svg className="u432-ring" viewBox="0 0 100 100">
                  <circle className="tk" cx="50" cy="50" r="46" />
                  <circle
                    className="pg"
                    cx="50"
                    cy="50"
                    r="46"
                    style={{ strokeDashoffset: dashOffset }}
                  />
                </svg>

                <svg className="u432-doc" viewBox="0 0 50 62">
                  <path
                    className="pp"
                    d="M6 1h26l15 15v39a6 6 0 0 1-6 6H6a6 6 0 0 1-6-6V7a6 6 0 0 1 6-6z"
                  />
                  <path className="fd" d="M32 1v10a5 5 0 0 0 5 5h10z" />
                  <rect className="ln" x="9" y="22" width="24" height="3" rx="1.5" />
                  <rect className="ln" x="9" y="29" width="30" height="3" rx="1.5" />
                  <rect
                    className="tg"
                    x="-4"
                    y="40"
                    width="28"
                    height="14"
                    rx="3.5"
                    style={{ ["--c" as string]: extColor }}
                  />
                  <text x="10" y="50" textAnchor="middle">
                    {fileExt}
                  </text>
                </svg>

                <span className="u432-ok">
                  <svg viewBox="0 0 24 24">
                    <path d="m5 12.5 4.5 4.5L19 7.5" />
                  </svg>
                </span>
              </div>

              <p className="u432-nm">
                {fileName} <small>· {statusLabel}</small>
              </p>
            </div>

          </div>
          <input
            ref={fileInputRef}
            className="u432-file"
            type="file"
            multiple
            disabled={busy}
            tabIndex={-1}
            aria-hidden="true"
            onChange={(event) => {
              append(Array.from(event.currentTarget.files ?? []));
              event.currentTarget.value = "";
            }}
          />
          <p className="u432-live" role="status">{sent} de {items.length} enviados</p>
        </div>

        {items.length > 0 && (
          <>
            <div className="mt-3 flex justify-between text-xs" style={{ color: "var(--text-secondary)" }}>
              <span>{items.length} {items.length === 1 ? "archivo" : "archivos"}</span>
              <span>{sent} enviados</span>
            </div>
            <ul className="row-list glass-scroll mt-2 max-h-48 overflow-y-auto">
              {items.map(({ file, state, reason }, index) => (
                <li key={index} className="flex items-center gap-3 py-2.5 text-sm"
                  style={{ color: "var(--text-primary)" }}>
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium" title={file.name}>{file.name}</div>
                    <div className="break-words text-xs" style={{ color: reason ? "var(--danger)" : "var(--text-secondary)" }}>
                      {reason || (state === "sent" ? "Enviado" : state === "sending" ? "Enviando…" : formatFileSize(file.size))}
                    </div>
                  </div>
                  {!busy && state !== "sent" && (
                    <button type="button" className="icon-btn" aria-label={`Quitar ${file.name}`}
                      onClick={() => setItems(list => list.filter((_, i) => i !== index))}>
                      <X className="h-4 w-4" />
                    </button>
                  )}
                </li>
              ))}
            </ul>
          </>
        )}
        {!busy && pending.length > 0 && (
          <div className="mt-4 flex flex-col gap-3">
            <input
              ref={captionInputRef}
              type="text"
              value={caption}
              onChange={(event) => setCaption(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  void sendBatch();
                }
              }}
              placeholder={pending.length > 1 ? "Comentario para el primero" : "Comentario opcional"}
              className="h-12 w-full shrink-0 rounded-xl px-4 text-sm outline-none placeholder:text-[var(--text-tertiary)]"
              style={{ background: "var(--input-bg)", color: "var(--text-primary)" }}
            />
            <button
              type="button"
              onClick={() => void sendBatch()}
              className="h-12 w-full shrink-0 cursor-pointer rounded-xl text-[15px] font-semibold text-[var(--on-accent)]"
              style={{ background: "var(--accent-blue)", color: "var(--on-accent)" }}
            >
              {retry ? "Reintentar" : "Enviar"} {pending.length} {pending.length === 1 ? "archivo" : "archivos"}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
