import { Check, Forward, Loader2, Search, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { type ChatMessage, type ChatSummary, type GlassStyle, isChannel } from "../types";
import { Avatar } from "./Avatar";

interface ForwardModalProps {
  open: boolean;
  message: ChatMessage | null;
  chats: ChatSummary[];
  glassStyle: GlassStyle;
  onClose: () => void;
  onForward: (targetChatJids: string[]) => Promise<void>;
}

function getPreviewLabel(msg: ChatMessage): string {
  if (msg.text?.trim()) return msg.text.trim();
  if (msg.file_name?.trim()) return `📎 ${msg.file_name.trim()}`;
  switch (msg.kind) {
    case "image":
      return "📷 Imagen";
    case "video":
      return "🎥 Video";
    case "gif":
      return "🎞️ GIF";
    case "audio":
      return "🎵 Nota de voz";
    case "sticker":
    case "audio_sticker":
      return "✨ Sticker";
    case "document":
      return "📄 Documento";
    default:
      return "Mensaje";
  }
}

export function ForwardModal({
  open,
  message,
  chats,
  glassStyle,
  onClose,
  onForward,
}: ForwardModalProps) {
  const [query, setQuery] = useState("");
  const [selectedJids, setSelectedJids] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open) {
      setQuery("");
      setSelectedJids([]);
      setSubmitting(false);
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !submitting) {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, submitting, onClose]);

  const filteredChats = useMemo(() => {
    const q = query.trim().toLowerCase();
    return chats
      .filter((c) => !isChannel(c))
      .filter((c) => {
        if (!q) return true;
        return (
          c.name.toLowerCase().includes(q) ||
          c.jid.toLowerCase().includes(q)
        );
      })
      .sort((a, b) => {
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
        return b.timestamp - a.timestamp;
      });
  }, [chats, query]);

  if (!open || !message || typeof document === "undefined") return null;

  const toggleSelect = (jid: string) => {
    setSelectedJids((prev) =>
      prev.includes(jid) ? prev.filter((id) => id !== jid) : [...prev, jid]
    );
  };

  const handleConfirm = async () => {
    if (selectedJids.length === 0 || submitting) return;
    setSubmitting(true);
    try {
      await onForward(selectedJids);
      onClose();
    } finally {
      setSubmitting(false);
    }
  };

  return createPortal(
    <div
      onClick={() => {
        if (!submitting) onClose();
      }}
      className="animate-view-in fixed inset-0 z-[120] flex items-center justify-center bg-black/55 p-4"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className={`liquid-glass ${glassStyle} animate-context-menu flex max-h-[82vh] w-full max-w-[420px] flex-col overflow-hidden rounded-[26px] border border-white/20 shadow-2xl`}
        style={{
          backdropFilter: "blur(30px) saturate(195%)",
          WebkitBackdropFilter: "blur(30px) saturate(195%)",
        }}
      >
        {/* Header */}
        <div
          className="flex items-center justify-between gap-3 px-5 py-4"
          style={{ borderBottom: "1px solid var(--divider-color)" }}
        >
          <div className="flex items-center gap-2.5">
            <span
              className="flex h-8 w-8 items-center justify-center rounded-full"
              style={{
                background: "color-mix(in srgb, var(--accent-blue) 18%, transparent)",
                color: "var(--accent-blue)",
              }}
            >
              <Forward className="h-4 w-4" />
            </span>
            <div>
              <h3
                className="text-[15px] font-semibold tracking-tight"
                style={{ color: "var(--text-primary)" }}
              >
                Reenviar mensaje
              </h3>
              <p
                className="max-w-[260px] truncate text-[11.5px]"
                style={{ color: "var(--text-secondary)" }}
              >
                {getPreviewLabel(message)}
              </p>
            </div>
          </div>

          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            aria-label="Cerrar"
            className="spring-tap flex h-8 w-8 cursor-pointer items-center justify-center rounded-full hover:bg-[var(--surface-hover)] disabled:opacity-40"
            style={{ color: "var(--text-secondary)" }}
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Search input */}
        <div className="px-4 pt-3 pb-2">
          <div
            className="flex items-center gap-2 rounded-full px-3.5 py-2"
            style={{
              background: "var(--input-bg)",
              border: "1px solid var(--divider-color)",
            }}
          >
            <Search className="h-4 w-4 shrink-0" style={{ color: "var(--text-tertiary)" }} />
            <input
              type="text"
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Buscar chats..."
              className="w-full bg-transparent text-[13px] outline-none placeholder:text-[var(--text-tertiary)]"
              style={{ color: "var(--text-primary)" }}
            />
            {query && (
              <button
                type="button"
                onClick={() => setQuery("")}
                className="cursor-pointer rounded-full p-0.5"
                style={{ color: "var(--text-tertiary)" }}
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        </div>

        {/* Multi-select chat list */}
        <div className="glass-scroll min-h-[180px] flex-1 overflow-y-auto px-3 py-1.5">
          {filteredChats.length === 0 ? (
            <div className="flex h-36 items-center justify-center text-xs" style={{ color: "var(--text-tertiary)" }}>
              No se encontraron chats.
            </div>
          ) : (
            <div className="flex flex-col gap-1">
              {filteredChats.map((c) => {
                const checked = selectedJids.includes(c.jid);
                return (
                  <button
                    key={c.jid}
                    type="button"
                    onClick={() => toggleSelect(c.jid)}
                    className="flex w-full cursor-pointer items-center gap-3 rounded-[16px] px-3 py-2 text-left transition-colors hover:bg-[var(--surface-hover)]"
                    style={{
                      background: checked ? "var(--surface-active)" : undefined,
                    }}
                  >
                    <span
                      className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full border transition-all"
                      style={
                        checked
                          ? {
                              background: "var(--accent-blue)",
                              borderColor: "var(--accent-blue)",
                              color: "#ffffff",
                              boxShadow: "0 0 10px color-mix(in srgb, var(--accent-blue) 45%, transparent)",
                            }
                          : {
                              borderColor: "var(--divider-color)",
                              background: "var(--input-bg)",
                            }
                      }
                    >
                      {checked && <Check className="h-3 w-3 stroke-[3]" />}
                    </span>

                    <Avatar
                      name={c.name}
                      seed={c.jid || c.name}
                      hue={c.avatar_hue}
                      avatarUrl={c.avatar_url}
                      sizeClass="h-9 w-9"
                      textClass="text-xs"
                      iconClass="h-4 w-4"
                    />

                    <div className="min-w-0 flex-1">
                      <p
                        className="truncate text-[13.5px] font-semibold"
                        style={{ color: "var(--text-primary)" }}
                      >
                        {c.name}
                      </p>
                      <p
                        className="truncate text-[11.5px]"
                        style={{ color: "var(--text-secondary)" }}
                      >
                        {c.is_group ? "Grupo" : "Chat privado"}
                      </p>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* Footer */}
        <div
          className="flex items-center justify-between gap-3 px-5 py-3.5"
          style={{ borderTop: "1px solid var(--divider-color)" }}
        >
          <span className="text-xs font-medium" style={{ color: "var(--text-secondary)" }}>
            {selectedJids.length === 0
              ? "Selecciona uno o más chats"
              : `${selectedJids.length} ${selectedJids.length === 1 ? "chat seleccionado" : "chats seleccionados"}`}
          </span>

          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={submitting}
              onClick={onClose}
              className="spring-tap cursor-pointer rounded-full px-3.5 py-1.5 text-xs font-medium hover:bg-[var(--surface-hover)] disabled:opacity-40"
              style={{ color: "var(--text-secondary)" }}
            >
              Cancelar
            </button>
            <button
              type="button"
              disabled={selectedJids.length === 0 || submitting}
              onClick={() => void handleConfirm()}
              className="spring-tap inline-flex cursor-pointer items-center gap-1.5 rounded-full px-4 py-1.5 text-xs font-semibold text-[var(--on-accent)] disabled:cursor-not-allowed disabled:opacity-45"
              style={{
                background: "var(--accent-blue)",
              }}
            >
              {submitting ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  <span>Reenviando...</span>
                </>
              ) : (
                <>
                  <Forward className="h-3.5 w-3.5" />
                  <span>
                    {selectedJids.length > 0
                      ? `Reenviar (${selectedJids.length})`
                      : "Reenviar"}
                  </span>
                </>
              )}
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
}
