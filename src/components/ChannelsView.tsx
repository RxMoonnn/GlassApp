import { Radio, Search, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import {
  type ChatMessage,
  type ChatSummary,
  type GlassStyle,
  isChannel,
} from "../types";
import { formatChatListTime } from "../utils";
import { Avatar } from "./Avatar";
import { ChatView } from "./ChatView";

interface ChannelsViewProps {
  chats: ChatSummary[];
  selectedChannelJid: string | null;
  messages: ChatMessage[];
  loadingMessages: boolean;
  searchTarget?: { jid: string; id: string } | null;
  onSearchHandled?: (value: null) => void;
  onLoadOlderMessages?: () => Promise<number>;
  glassStyle: GlassStyle;
  onSelectChannel: (jid: string) => void;
  onToggleStar: (chatJid: string, messageId: string) => Promise<void>;
  onMessageUpdated?: (message: ChatMessage) => void;
  onSendReaction?: (chatJid: string, messageId: string, emoji: string) => Promise<void>;
  onOpenProfile?: (jid: string) => void;
}

export function ChannelsView({
  chats,
  selectedChannelJid,
  messages,
  loadingMessages,
  searchTarget,
  onSearchHandled,
  onLoadOlderMessages,
  glassStyle,
  onSelectChannel,
  onToggleStar,
  onMessageUpdated,
  onSendReaction,
  onOpenProfile,
}: ChannelsViewProps) {
  const [search, setSearch] = useState("");

  const followed = useMemo(() => {
    return chats
      .filter(isChannel)
      .sort((a, b) => {
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
        return b.timestamp - a.timestamp;
      });
  }, [chats]);

  // Search filters only the picker. The parent loads the feed by selectedChannelJid.
  const query = search.trim().toLowerCase();
  const channels = query
    ? followed.filter(
        (c) => c.name.toLowerCase().includes(query) || c.last_message?.toLowerCase().includes(query)
      )
    : followed;
  const activeChannel = followed.find((c) => c.jid === selectedChannelJid);
  const fallbackJid = followed[0]?.jid;
  useEffect(() => {
    if (!activeChannel && fallbackJid) onSelectChannel(fallbackJid);
  }, [activeChannel, fallbackJid, onSelectChannel]);

  return (
    <section className="animate-view-in flex min-h-0 flex-1 overflow-hidden">
      {/* Left Floating Channel List */}
      <aside
        className={"chat-list flex h-full w-80 shrink-0 flex-col overflow-hidden px-3 pb-3"}
      >
        <div className="flex h-[68px] shrink-0 items-center justify-between px-3">
          <div className="flex items-center gap-2.5">
            <div>
              <h2
                className="text-xl font-semibold tracking-tight"
                style={{ color: "var(--text-primary)" }}
              >
                Canales
              </h2>
              <p className="text-[11px]" style={{ color: "var(--text-tertiary)" }}>
                {followed.length}{" "}
                {followed.length === 1 ? "canal seguido" : "canales seguidos"}
              </p>
            </div>
          </div>
        </div>

        {/* Channel Search */}
        <div
          className="mb-3 flex items-center gap-2 rounded-full px-3.5 py-2"
          style={{
            background: "var(--input-bg)",
            border: "1px solid var(--divider-color)",
          }}
        >
          <Search className="h-3.5 w-3.5 shrink-0" style={{ color: "var(--text-tertiary)" }} />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Buscar canales..."
            className="min-w-0 flex-1 bg-transparent text-xs outline-none placeholder:text-[var(--text-tertiary)]"
            style={{ color: "var(--text-primary)" }}
          />
          {search && (
            <button
              type="button"
              onClick={() => setSearch("")}
              className="cursor-pointer"
              style={{ color: "var(--text-tertiary)" }}
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>

        {/* Channel Items */}
        <div className="glass-scroll flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto pr-0.5">
          {channels.length === 0 ? (
            <div className="flex flex-1 flex-col items-center justify-center px-4 text-center">
              <Radio className="mb-2.5 h-7 w-7 text-[var(--text-tertiary)]" />
              <p
                className="text-xs font-semibold"
                style={{ color: "var(--text-primary)" }}
              >
                {query ? "Sin resultados" : "Sin canales disponibles"}
              </p>
              <p
                className="mt-1 text-[11px] leading-relaxed"
                style={{ color: "var(--text-tertiary)" }}
              >
                {query
                  ? "Prueba con otro nombre o mensaje."
                  : "Los canales de WhatsApp que sigas aparecerán aquí para leer sus novedades."}
              </p>
            </div>
          ) : (
            channels.map((ch) => {
              const selected = activeChannel?.jid === ch.jid;
              return (
                <button
                  key={ch.jid}
                  type="button"
                  onClick={() => onSelectChannel(ch.jid)}
                  className="spring-tap flex w-full cursor-pointer items-center gap-3 rounded-xl px-3 py-2.5 text-left transition-all"
                  style={
                    selected
                      ? {
                          background: "var(--surface-active)",
                        }
                      : undefined
                  }
                >
                  <Avatar
                    name={ch.name}
                    seed={ch.jid || ch.name}
                    hue={ch.avatar_hue}
                    avatarUrl={ch.avatar_url}
                    sizeClass="h-11 w-11"
                    textClass="text-sm"
                    iconClass="h-5 w-5"
                  />

                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-2">
                      <p
                        className="truncate text-[13.5px] font-semibold"
                        style={{ color: "var(--text-primary)" }}
                      >
                        {ch.name}
                      </p>
                      <span
                        className="shrink-0 text-[10.5px]"
                        style={{ color: "var(--text-tertiary)" }}
                      >
                        {formatChatListTime(ch.timestamp)}
                      </span>
                    </div>
                    <div className="mt-0.5 flex items-center justify-between gap-2">
                      <p
                        className="truncate text-[12px]"
                        style={{ color: "var(--text-secondary)" }}
                      >
                        {ch.last_message || "Canal de difusión"}
                      </p>
                      {ch.unread > 0 && (
                        <span
                          className="flex h-4.5 min-w-4.5 shrink-0 items-center justify-center rounded-full px-1.5 text-[10px] font-bold text-[var(--on-accent)]"
                          style={{ background: "var(--accent-blue)" }}
                        >
                          {ch.unread > 99 ? "99+" : ch.unread}
                        </span>
                      )}
                    </div>
                  </div>
                </button>
              );
            })
          )}
        </div>
      </aside>

      {/* Right Reading Feed */}
      <div className="flex min-w-0 flex-1 flex-col">
        {activeChannel ? (
          <ChatView
            chat={activeChannel}
            messages={messages}
            loadingMessages={loadingMessages}
            searchTarget={searchTarget}
            onSearchHandled={onSearchHandled}
            onLoadOlderMessages={onLoadOlderMessages}
            hasMoreMessages={false}
            sending={false}
            glassStyle={glassStyle}
            readOnly
            onSendMessage={async () => {}}
            onToggleStar={onToggleStar}
            onMessageUpdated={onMessageUpdated}
            onSendReaction={onSendReaction}
            onOpenProfile={() => onOpenProfile?.(activeChannel.jid)}
          />
        ) : (
          <div className="flex flex-1 items-center justify-center">
            <div
              className={"flex max-w-sm flex-col items-center px-8 py-10 text-center"}
            >
              <Radio className="mb-4 h-7 w-7 text-[var(--text-tertiary)]" />
              <h3
                className="text-base font-semibold"
                style={{ color: "var(--text-primary)" }}
              >
                Tus canales de difusión
              </h3>
              <p
                className="mt-1.5 text-xs leading-relaxed"
                style={{ color: "var(--text-secondary)" }}
              >
                Cuando sigas canales en WhatsApp, podrás leer sus publicaciones aquí en una
                vista dedicada y sin distracciones.
              </p>
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
