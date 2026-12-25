import { Loader2, MessageSquare, Search, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { searchMessages } from "../api";
import type { ChatMessage, ChatSummary, GlassStyle } from "../types";
import { formatChatListTime } from "../utils";
import { Avatar } from "./Avatar";

interface GlobalSearchModalProps {
  open: boolean;
  chats: ChatSummary[];
  glassStyle: GlassStyle;
  onClose: () => void;
  onSelectChat: (jid: string, messageId?: string) => void;
}

export function GlobalSearchModal({
  open,
  chats,
  glassStyle,
  onClose,
  onSelectChat,
}: GlobalSearchModalProps) {
  const [query, setQuery] = useState("");
  const [messageResults, setMessageResults] = useState<ChatMessage[]>([]);
  const [searching, setSearching] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setMessageResults([]);
    setSearching(false);
    const id = window.setTimeout(() => inputRef.current?.focus(), 20);
    return () => window.clearTimeout(id);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  useEffect(() => {
    if (!open) return;
    const trimmed = query.trim();
    if (!trimmed) {
      setMessageResults([]);
      setSearching(false);
      return;
    }

    let cancelled = false;
    setSearching(true);
    const timer = window.setTimeout(() => {
      void searchMessages(trimmed, 40)
        .then((rows) => {
          if (!cancelled) setMessageResults(rows);
        })
        .catch((err) => {
          console.error("Failed to search messages:", err);
          if (!cancelled) setMessageResults([]);
        })
        .finally(() => {
          if (!cancelled) setSearching(false);
        });
    }, 200);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [open, query]);

  const chatMap = useMemo(() => {
    const map = new Map<string, ChatSummary>();
    for (const c of chats) map.set(c.jid, c);
    return map;
  }, [chats]);

  const matchingChats = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return chats.slice(0, 8);
    return chats
      .filter(
        (c) =>
          c.name.toLowerCase().includes(q) ||
          c.jid.toLowerCase().includes(q) ||
          (c.last_message ?? "").toLowerCase().includes(q)
      )
      .slice(0, 10);
  }, [chats, query]);

  if (!open || typeof document === "undefined") return null;

  return createPortal(
    <div
      onClick={onClose}
      className="animate-view-in fixed inset-0 z-[130] flex items-start justify-center bg-black/55 px-4 pt-[11vh]"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className={`liquid-glass ${glassStyle} animate-context-menu flex max-h-[72vh] w-full max-w-[580px] flex-col overflow-hidden rounded-[20px]`}
      >
        {/* Spotlight Search Bar */}
        <div
          className="flex items-center gap-3 px-4 py-3.5"
          style={{ borderBottom: "1px solid var(--divider-color)" }}
        >
          <Search className="h-5 w-5 shrink-0" style={{ color: "var(--accent-blue)" }} />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Buscar chats o mensajes en toda la app"
            className="w-full bg-transparent text-[15px] outline-none placeholder:text-[var(--text-tertiary)]"
            style={{ color: "var(--text-primary)" }}
          />
          {searching && (
            <Loader2 className="h-4 w-4 shrink-0 animate-spin text-[var(--accent-blue)]" />
          )}
          <kbd
            className="hidden rounded-md px-1.5 py-0.5 text-[10px] font-semibold sm:inline-block"
            style={{
              background: "var(--surface-hover)",
              border: "1px solid var(--divider-color)",
              color: "var(--text-tertiary)",
            }}
          >
            ESC
          </kbd>
          <button
            type="button"
            onClick={onClose}
            aria-label="Cerrar búsqueda global"
            className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-full hover:bg-[var(--surface-hover)]"
            style={{ color: "var(--text-secondary)" }}
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Results */}
        <div className="glass-scroll flex-1 overflow-y-auto p-3">
          {/* Chats Section */}
          {matchingChats.length > 0 && (
            <div className="mb-3">
              <div
                className="px-2.5 pb-1.5 text-[11px] font-semibold tracking-wider"
                style={{ color: "var(--text-tertiary)" }}
              >
                {query.trim() ? `Chats (${matchingChats.length})` : "Chats recientes"}
              </div>
              <div className="flex flex-col gap-1">
                {matchingChats.map((chat) => (
                  <button
                    key={chat.jid}
                    type="button"
                    onClick={() => {
                      onSelectChat(chat.jid);
                      onClose();
                    }}
                    className="flex w-full cursor-pointer items-center gap-3 rounded-[16px] px-2.5 py-2 text-left transition-colors hover:bg-[var(--surface-hover)]"
                  >
                    <Avatar
                      name={chat.name}
                      seed={chat.jid || chat.name}
                      hue={chat.avatar_hue}
                      avatarUrl={chat.avatar_url}
                      sizeClass="h-9 w-9"
                      textClass="text-xs"
                      iconClass="h-4 w-4"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-baseline justify-between gap-2">
                        <span
                          className="truncate text-[13.5px] font-semibold"
                          style={{ color: "var(--text-primary)" }}
                        >
                          {chat.name}
                        </span>
                        <span
                          className="shrink-0 text-[11px]"
                          style={{ color: "var(--text-tertiary)" }}
                        >
                          {formatChatListTime(chat.timestamp)}
                        </span>
                      </div>
                      <p
                        className="truncate text-[12px]"
                        style={{ color: "var(--text-secondary)" }}
                      >
                        {chat.last_message || "Sin mensajes recientes"}
                      </p>
                    </div>
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Messages Section */}
          {query.trim() && (
            <div>
              <div
                className="flex items-center justify-between px-2.5 pb-1.5 text-[11px] font-semibold tracking-wider"
                style={{ color: "var(--text-tertiary)" }}
              >
                <span>Mensajes ({messageResults.length})</span>
              </div>

              {!searching && messageResults.length === 0 ? (
                <div
                  className="flex flex-col items-center justify-center gap-1.5 py-6 text-center"
                  style={{ color: "var(--text-tertiary)" }}
                >
                  <MessageSquare className="h-5 w-5 opacity-60" />
                  <p className="text-xs">No se encontraron mensajes para &ldquo;{query.trim()}&rdquo;</p>
                </div>
              ) : (
                <div className="flex flex-col gap-1">
                  {messageResults.map((msg) => {
                    const chat = chatMap.get(msg.chat_jid);
                    const chatName =
                      chat?.name || msg.sender_name || msg.chat_jid.split("@")[0];
                    return (
                      <button
                        key={`${msg.chat_jid}-${msg.id}`}
                        type="button"
                        onClick={() => {
                          onSelectChat(msg.chat_jid, msg.id);
                          onClose();
                        }}
                        className="flex w-full cursor-pointer items-start gap-3 rounded-[16px] px-2.5 py-2 text-left transition-colors hover:bg-[var(--surface-hover)]"
                      >
                        <Avatar
                          name={chatName}
                          seed={msg.chat_jid}
                          hue={chat?.avatar_hue ?? 205}
                          avatarUrl={chat?.avatar_url}
                          sizeClass="h-8 w-8 mt-0.5"
                          textClass="text-[11px]"
                          iconClass="h-3.5 w-3.5"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex items-baseline justify-between gap-2">
                            <span
                              className="truncate text-[13px] font-semibold"
                              style={{ color: "var(--text-primary)" }}
                            >
                              {chatName}
                            </span>
                            <span
                              className="shrink-0 text-[10.5px]"
                              style={{ color: "var(--text-tertiary)" }}
                            >
                              {formatChatListTime(msg.timestamp)}
                            </span>
                          </div>
                          <p
                            className="line-clamp-2 text-[12px] leading-snug"
                            style={{ color: "var(--text-secondary)" }}
                          >
                            {msg.from_me ? "Tú: " : ""}
                            {[msg.file_name, msg.text !== msg.file_name && msg.text].filter(Boolean).join(" · ") || "Mensaje"}
                          </p>
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {!query.trim() && matchingChats.length === 0 && (
            <div
              className="py-10 text-center text-xs"
              style={{ color: "var(--text-tertiary)" }}
            >
              Escribe para buscar en tus chats y mensajes.
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
}
