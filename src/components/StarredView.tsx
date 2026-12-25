import { ArrowUpRight, Star, Volume2 } from "lucide-react";
import type { ChatMessage, ChatSummary, GlassStyle } from "../types";
import { formatChatListTime } from "../utils";
import { Avatar } from "./Avatar";

interface StarredViewProps {
  messages: ChatMessage[];
  chats: ChatSummary[];
  glassStyle: GlassStyle;
  onJumpToChat: (chatJid: string) => void;
  onUnstar: (chatJid: string, messageId: string) => Promise<void>;
}

export function StarredView({
  messages,
  chats,
  glassStyle,
  onJumpToChat,
  onUnstar,
}: StarredViewProps) {
  const chatMap = new Map(chats.map((c) => [c.jid, c]));

  return (
    <section className="animate-view-in flex min-h-0 flex-1 flex-col">
      {/* Floating Header */}
      <header
        className={"chat-head flex h-[68px] shrink-0 items-center justify-between px-6"}
      >
        <div className="flex items-center gap-3">
          <div>
            <h2 className="text-xl font-semibold tracking-tight" style={{ color: "var(--text-primary)" }}>
              Mensajes destacados
            </h2>
            <p className="text-xs" style={{ color: "var(--text-secondary)" }}>
              {messages.length}{" "}
              {messages.length === 1 ? "mensaje guardado" : "mensajes guardados"} en tus chats
            </p>
          </div>
        </div>
      </header>

      {/* List */}
      <div className="glass-scroll min-h-0 flex-1 overflow-y-auto px-6 py-4">
        {messages.length === 0 ? (
          <div className="flex h-full items-center justify-center">
            <div
              className={"flex max-w-sm flex-col items-center px-8 py-10 text-center"}
            >
              <Star className="mb-3 h-8 w-8 text-[var(--text-tertiary)]" />
              <p className="text-sm font-semibold" style={{ color: "var(--text-primary)" }}>
                Aún no tienes mensajes destacados
              </p>
              <p className="mt-1 text-xs leading-relaxed" style={{ color: "var(--text-secondary)" }}>
                Pasa el cursor sobre cualquier mensaje en un chat y pulsa la estrella para guardarlo
                aquí.
              </p>
            </div>
          </div>
        ) : (
          <div className="row-list mx-auto flex max-w-3xl flex-col">
            {messages.map((msg) => {
              const chat = chatMap.get(msg.chat_jid);
              const chatName = chat?.name || msg.sender_name || msg.chat_jid;

              return (
                <article
                  key={`${msg.chat_jid}-${msg.id}`}
                  className={"flex flex-col gap-2 px-2 py-4"}
                >
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex min-w-0 items-center gap-2.5">
                      <Avatar
                        name={chatName}
                        seed={msg.chat_jid || chatName}
                        hue={chat?.avatar_hue}
                        avatarUrl={chat?.avatar_url}
                        sizeClass="h-8 w-8"
                        textClass="text-xs"
                        iconClass="h-4 w-4"
                      />
                      <div className="min-w-0">
                        <p
                          className="truncate text-sm font-semibold"
                          style={{ color: "var(--text-primary)" }}
                        >
                          {chatName}
                        </p>
                        <p className="text-[11px]" style={{ color: "var(--text-tertiary)" }}>
                          {msg.from_me ? "Tú" : msg.sender_name || chatName} ·{" "}
                          {formatChatListTime(msg.timestamp)}
                        </p>
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => void onUnstar(msg.chat_jid, msg.id)}
                        title="Quitar de destacados"
                        aria-label="Quitar de destacados"
                        className="icon-btn"
                        style={{ color: "var(--accent-blue)" }}
                      >
                        <Star className="h-4 w-4 fill-current" />
                      </button>

                      <button
                        type="button"
                        onClick={() => onJumpToChat(msg.chat_jid)}
                        className="btn-quiet inline-flex items-center gap-1"
                      >
                        Ir al chat
                        <ArrowUpRight className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>

                  {/* Preview bubble */}
                  <div
                    className="pl-[42px] text-sm"
                  >
                    {msg.kind === "audio_sticker" || (msg.media_data_url && msg.audio_data_url) ? (
                      <div className="flex items-center gap-3">
                        {msg.media_data_url && (
                          <img
                            src={msg.media_data_url}
                            alt="Sticker"
                            className="h-12 w-12 object-contain"
                          />
                        )}
                        <span className="inline-flex items-center gap-1.5 text-xs font-medium">
                          <Volume2 className="h-4 w-4" />
                          {msg.text || "Sticker con audio"}
                        </span>
                      </div>
                    ) : msg.kind === "image" && msg.media_data_url ? (
                      <div className="flex items-center gap-3">
                        <img
                          src={msg.media_data_url}
                          alt="Imagen"
                          className="h-12 w-12 rounded-xl object-cover"
                        />
                        <span>{msg.text || "Imagen"}</span>
                      </div>
                    ) : (
                      <p className="whitespace-pre-wrap break-words">
                        {msg.text || msg.file_name || `[${msg.kind}]`}
                      </p>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}
