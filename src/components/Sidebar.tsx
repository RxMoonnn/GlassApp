import { keepTextMenu } from "../utils/textMenu";
import {
  Archive,
  Ban,
  Bell,
  BellOff,
  ChevronLeft,
  ChevronRight,
  CircleDashed,
  Heart,
  Loader2,
  Mail,
  MailOpen,
  MinusCircle,
  Paperclip,
  Pin,
  PinOff,
  Radio,
  Search,
  Sparkles,
  SquarePen,
  Trash2,
  User,
  UserPlus,
  Users,
  X,
} from "lucide-react";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import {
  type ChatFilter,
  type ChatSummary,
  type GlassStyle,
  isChannel,
  type PresencePayload,
} from "../types";
import { formatChatListTime } from "../utils";
import { Avatar } from "./Avatar";
import { MessageStatusTicks } from "./MessageStatusTicks";
import { ContextMenu, type ContextMenuItem } from "./ContextMenu";

export interface ChatStatusRing {
  authorJid: string;
  unseen: boolean;
}

interface SidebarProps {
  /** Chats whose person has statuses, which show a ring around the picture. */
  statusByChat?: Map<string, ChatStatusRing>;
  onOpenStatus?: (authorJid: string) => void;
  chats: ChatSummary[];
  selectedJid: string | null;
  filter: ChatFilter;
  glassStyle: GlassStyle;
  onSelectChat: (jid: string) => void;
  onFilterChange: (filter: ChatFilter) => void;
  onOpenProfile?: (jid: string) => void;
  onTogglePinChat?: (jid: string, pinned: boolean) => Promise<void>;
  onToggleArchiveChat?: (jid: string, archived: boolean) => Promise<void>;
  onToggleMuteChat?: (jid: string, muted: boolean) => Promise<void>;
  onToggleUnreadChat?: (jid: string, unread: boolean) => Promise<void>;
  onToggleFavoriteChat?: (jid: string, favorite: boolean) => Promise<void>;
  onSaveContactName?: (jid: string, name: string) => Promise<void>;
  onToggleBlockContact?: (jid: string, blocked: boolean) => Promise<void>;
  onClearChatMessages?: (jid: string) => Promise<void>;
  onDeleteChat?: (jid: string) => Promise<void>;
  onDropFilesOnChat?: (jid: string, files: File[]) => void;
  presenceByChat?: Record<string, PresencePayload>;
  showPreviews?: boolean;
  onOpenGlobalSearch?: () => void;
  onStartNewChat?: (jid: string, name?: string | null) => Promise<unknown> | void;
  /** Changes when the Chats icon is pressed, which always leads back to the main list. */
  showChatsSignal?: number;
}

export function Sidebar({
  statusByChat,
  onOpenStatus,
  chats,
  selectedJid,
  filter,
  glassStyle,
  onSelectChat,
  onFilterChange,
  onOpenProfile,
  onTogglePinChat,
  onToggleArchiveChat,
  onToggleMuteChat,
  onToggleUnreadChat,
  onToggleFavoriteChat,
  onSaveContactName,
  onToggleBlockContact,
  onClearChatMessages,
  onDeleteChat,
  onDropFilesOnChat,
  presenceByChat,
  showPreviews = true,
  onOpenGlobalSearch,
  onStartNewChat,
  showChatsSignal = 0,
}: SidebarProps) {
  const [viewMode, setViewMode] = useState<"chats" | "archived">("chats");
  useEffect(() => setViewMode("chats"), [showChatsSignal]);
  const [dragOverJid, setDragOverJid] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    chat: ChatSummary;
  } | null>(null);
  const [addContactChat, setAddContactChat] = useState<ChatSummary | null>(null);
  const [contactNameDraft, setContactNameDraft] = useState("");
  const [savingContact, setSavingContact] = useState(false);

  const [confirmDialog, setConfirmDialog] = useState<{
    kind: "clear" | "delete";
    chat: ChatSummary;
  } | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);

  const [showNewChatModal, setShowNewChatModal] = useState(false);
  const [newChatQuery, setNewChatQuery] = useState("");
  const [startingNewChat, setStartingNewChat] = useState(false);

  const nonChannelChats = chats.filter((c) => !isChannel(c));
  const archivedChats = nonChannelChats.filter((c) => c.archived === true);
  const activeChats = nonChannelChats.filter((c) => c.archived !== true);

  const showArchived = viewMode === "archived";

  useEffect(() => {
    if (archivedChats.length === 0 && showArchived) {
      setViewMode("chats");
    }
  }, [archivedChats.length, showArchived]);


  useEffect(() => {
    if (!addContactChat && !confirmDialog && !showNewChatModal) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (!savingContact) setAddContactChat(null);
        if (!confirmBusy) setConfirmDialog(null);
        if (!startingNewChat) setShowNewChatModal(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    addContactChat,
    confirmDialog,
    showNewChatModal,
    savingContact,
    confirmBusy,
    startingNewChat,
  ]);

  const unreadTotal = activeChats.reduce((acc, c) => acc + (c.unread > 0 ? 1 : 0), 0);

  const sourceList = showArchived
      ? archivedChats
      : activeChats;

  const filteredChats = sourceList
    .filter((chat) => {
      if (viewMode === "chats") {
        if (filter === "unread" && chat.unread <= 0) return false;
        if (filter === "favorites" && !chat.favorite) return false;
        if (filter === "groups" && !chat.is_group) return false;
      }
      return true;
    })
    .sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return b.timestamp - a.timestamp;
    });

  const handleConfirmAddContact = async () => {
    if (!addContactChat || !onSaveContactName || savingContact) return;
    const trimmed = contactNameDraft.trim();
    if (!trimmed) return;
    setSavingContact(true);
    try {
      await onSaveContactName(addContactChat.jid, trimmed);
      setAddContactChat(null);
      setContactNameDraft("");
    } finally {
      setSavingContact(false);
    }
  };

  const handleConfirmAction = async () => {
    if (!confirmDialog || confirmBusy) return;
    setConfirmBusy(true);
    try {
      if (confirmDialog.kind === "clear" && onClearChatMessages) {
        await onClearChatMessages(confirmDialog.chat.jid);
      } else if (confirmDialog.kind === "delete" && onDeleteChat) {
        await onDeleteChat(confirmDialog.chat.jid);
      }
      setConfirmDialog(null);
    } finally {
      setConfirmBusy(false);
    }
  };

  const contextMenuItems: ContextMenuItem[] = contextMenu
    ? (() => {
        const target = contextMenu.chat;
        const isOneToOne = !target.is_group && !isChannel(target);
        const list: ContextMenuItem[] = [];

        const ring = statusByChat?.get(target.jid);
        if (ring && onOpenStatus) {
          list.push({
            id: "status",
            label: "Ver estados",
            icon: <CircleDashed className="h-4 w-4" />,
            onClick: () => onOpenStatus(ring.authorJid),
          });
        }

        if (onOpenProfile) {
          list.push({
            id: "profile",
            label: "Ver perfil",
            icon: <User className="h-4 w-4" />,
            onClick: () => onOpenProfile(target.jid),
          });
        }

        if (isOneToOne && onSaveContactName) {
          list.push({
            id: "add-contact",
            label: "Añadir a contactos",
            icon: <UserPlus className="h-4 w-4" />,
            onClick: () => {
              setContactNameDraft(target.name || "");
              setAddContactChat(target);
            },
          });
        }

        if (onToggleArchiveChat) {
          list.push({
            id: "archive",
            label: target.archived ? "Desarchivar chat" : "Archivar chat",
            icon: <Archive className="h-4 w-4" />,
            onClick: () => void onToggleArchiveChat(target.jid, !Boolean(target.archived)),
          });
        }

        if (onToggleMuteChat) {
          list.push({
            id: "mute",
            label: target.muted
              ? "Activar notificaciones"
              : "Silenciar notificaciones",
            icon: target.muted ? (
              <Bell className="h-4 w-4" />
            ) : (
              <BellOff className="h-4 w-4" />
            ),
            onClick: () => void onToggleMuteChat(target.jid, !target.muted),
          });
        }

        if (onTogglePinChat) {
          list.push({
            id: "pin",
            label: target.pinned ? "Desfijar chat" : "Fijar chat",
            icon: target.pinned ? (
              <PinOff className="h-4 w-4" />
            ) : (
              <Pin className="h-4 w-4" />
            ),
            onClick: () => void onTogglePinChat(target.jid, !target.pinned),
          });
        }

        if (onToggleUnreadChat) {
          const isUnread = target.unread > 0;
          list.push({
            id: "unread",
            label: isUnread ? "Marcar como leído" : "Marcar como no leído",
            icon: isUnread ? (
              <MailOpen className="h-4 w-4" />
            ) : (
              <Mail className="h-4 w-4" />
            ),
            onClick: () => void onToggleUnreadChat(target.jid, !isUnread),
          });
        }

        if (onToggleFavoriteChat) {
          list.push({
            id: "favorite",
            label: target.favorite ? "Quitar de Favoritos" : "Añadir a Favoritos",
            icon: (
              <Heart
                className={`h-4 w-4 ${target.favorite ? "fill-rose-400 text-rose-400" : ""}`}
              />
            ),
            onClick: () => void onToggleFavoriteChat(target.jid, !Boolean(target.favorite)),
          });
        }

        let dangerDividerAdded = false;
        const takeDivider = () => {
          if (dangerDividerAdded || list.length === 0) return false;
          dangerDividerAdded = true;
          return true;
        };

        if (onToggleBlockContact) {
          list.push({
            id: "block",
            label: target.blocked ? "Desbloquear" : "Bloquear",
            icon: <Ban className="h-4 w-4" />,
            danger: true,
            dividerBefore: takeDivider(),
            onClick: () => void onToggleBlockContact(target.jid, !Boolean(target.blocked)),
          });
        }

        if (onClearChatMessages) {
          list.push({
            id: "clear-chat",
            label: "Vaciar chat",
            icon: <MinusCircle className="h-4 w-4" />,
            danger: true,
            dividerBefore: takeDivider(),
            onClick: () => setConfirmDialog({ kind: "clear", chat: target }),
          });
        }

        if (onDeleteChat) {
          list.push({
            id: "delete-chat",
            label: "Eliminar chat",
            icon: <Trash2 className="h-4 w-4" />,
            danger: true,
            dividerBefore: takeDivider(),
            onClick: () => setConfirmDialog({ kind: "delete", chat: target }),
          });
        }

        return list;
      })()
    : [];

  return (
    <aside
      onContextMenu={keepTextMenu}
      className="chat-list flex h-full w-80 shrink-0 flex-col overflow-hidden"
    >
      <div className="flex h-[68px] shrink-0 items-center pr-2 pl-6">
        {showArchived ? (
          <button
            type="button"
            onClick={() => setViewMode("chats")}
            className="-ml-2 flex h-11 flex-1 cursor-pointer items-center gap-1.5 text-left text-xl font-semibold tracking-tight"
            style={{ color: "var(--text-primary)" }}
            aria-label="Volver a los chats"
          >
            <ChevronLeft className="h-5 w-5" />
            Archivados
          </button>
        ) : (
          <h1
            className="flex-1 text-xl font-semibold tracking-tight"
            style={{ color: "var(--text-primary)" }}
          >
            Chats
          </h1>
        )}
        {onOpenGlobalSearch && (
          <button
            type="button"
            onClick={onOpenGlobalSearch}
            title="Buscar en todo (Ctrl+K)"
            aria-label="Búsqueda global"
            className="icon-btn"
          >
            <Search className="h-5 w-5" strokeWidth={1.75} />
          </button>
        )}
        {onStartNewChat && (
          <button
            type="button"
            onClick={() => {
              setNewChatQuery("");
              setShowNewChatModal(true);
            }}
            title="Nuevo chat"
            aria-label="Nuevo chat"
            className="icon-btn"
          >
            <SquarePen className="h-5 w-5" strokeWidth={1.75} />
          </button>
        )}
      </div>

      {!showArchived && (
        <div className="flex shrink-0 gap-[18px] px-6 pb-2.5">
          {(
            [
              { id: "all", label: "Todos" },
              { id: "unread", label: unreadTotal > 0 ? `No leídos ${unreadTotal}` : "No leídos" },
              { id: "favorites", label: "Favoritos" },
              { id: "groups", label: "Grupos" },
            ] as { id: ChatFilter; label: string }[]
          ).map((item) => {
            const active = filter === item.id;
            return (
              <button
                key={item.id}
                type="button"
                aria-pressed={active}
                onClick={() => onFilterChange(item.id)}
                className="h-8 cursor-pointer border-b-2 text-[13px] whitespace-nowrap"
                style={{
                  borderColor: active ? "var(--accent-blue)" : "transparent",
                  color: active ? "var(--text-primary)" : "var(--text-secondary)",
                  fontWeight: active ? 600 : 500,
                }}
              >
                {item.label}
              </button>
            );
          })}
        </div>
      )}

      {/* Scrollable Chat List */}
      <div
        key={`${viewMode}-list`}
        className="glass-scroll animate-view-in flex-1 overflow-y-auto px-3 pb-2"
      >
        {filteredChats.length === 0 ? (
          <div className="flex h-48 flex-col items-center justify-center px-6 text-center">
            <p className="text-sm font-medium" style={{ color: "var(--text-secondary)" }}>
              No hay conversaciones
            </p>
            <p className="mt-1 text-xs" style={{ color: "var(--text-tertiary)" }}>
              {filter === "favorites"
                  ? "Marca chats como Favoritos con clic derecho."
                  : "Tus chats de WhatsApp aparecerán aquí."}
            </p>
          </div>
        ) : (
          <div className="flex flex-col gap-0.5">
            {filteredChats.map((chat) => {
              const selected = chat.jid === selectedJid;
              const isDragTarget = dragOverJid === chat.jid;
              const ring = statusByChat?.get(chat.jid);
              // The ticks already say who wrote it, except in a group, where others write too.
              const preview =
                chat.last_status && !chat.is_group
                  ? chat.last_message.replace(/^Tú: /, "")
                  : chat.last_message;
              return (
                <button
                  key={chat.jid}
                  type="button"
                  onClick={() => onSelectChat(chat.jid)}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    setContextMenu({ x: e.clientX, y: e.clientY, chat });
                  }}
                  onDragEnter={(e) => {
                    if (!onDropFilesOnChat) return;
                    if (!Array.from(e.dataTransfer.types).includes("Files")) return;
                    e.preventDefault();
                    e.stopPropagation();
                    setDragOverJid(chat.jid);
                  }}
                  onDragOver={(e) => {
                    if (!onDropFilesOnChat) return;
                    if (!Array.from(e.dataTransfer.types).includes("Files")) return;
                    e.preventDefault();
                    e.stopPropagation();
                    e.dataTransfer.dropEffect = "copy";
                    if (dragOverJid !== chat.jid) setDragOverJid(chat.jid);
                  }}
                  onDragLeave={(e) => {
                    if (dragOverJid === chat.jid && !e.currentTarget.contains(e.relatedTarget as Node | null)) {
                      setDragOverJid(null);
                    }
                  }}
                  onDrop={(e) => {
                    if (!onDropFilesOnChat) return;
                    e.preventDefault();
                    e.stopPropagation();
                    setDragOverJid(null);
                    const files = Array.from(e.dataTransfer.files);
                    if (files.length) {
                      onDropFilesOnChat(chat.jid, files);
                    }
                  }}
                  className={`sidebar-row-spring group relative flex w-full cursor-pointer items-center gap-3 rounded-xl px-3 py-2.5 text-left transition-all duration-200 ${
                    isDragTarget
                      ? "z-10 scale-[1.03] ring-2 ring-[var(--accent-blue)]/90"
                      : ""
                  }`}
                  style={{
                    background: isDragTarget
                      ? "color-mix(in srgb, var(--accent-blue) 22%, transparent)"
                      : selected
                        ? "var(--surface-active)"
                        : undefined,
                  }}
                >
                  {isDragTarget && (
                    <span className="pointer-events-none absolute right-2.5 top-1/2 z-20 inline-flex -translate-y-1/2 items-center gap-1 rounded-full border border-[var(--accent-blue)]/60 bg-[var(--accent-blue)]/90 px-2.5 py-0.5 text-[10.5px] font-semibold text-white shadow-lg">
                      <Paperclip className="h-3 w-3" />
                      Adjuntar
                    </span>
                  )}
                  {/* Avatar */}
                  <div
                    className="relative h-10 w-10 shrink-0 rounded-full"
                    data-status={ring ? (ring.unseen ? "new" : "seen") : undefined}
                    title={ring ? `Ver estados de ${chat.name}` : undefined}
                    style={
                      ring && {
                        outline: ring.unseen
                          ? "2.5px solid #25d366"
                          : "1.5px solid color-mix(in srgb, var(--text-tertiary) 45%, transparent)",
                        outlineOffset: "2px",
                      }
                    }
                    onClick={(e) => {
                      if (!ring || !onOpenStatus) return;
                      e.stopPropagation();
                      onOpenStatus(ring.authorJid);
                    }}
                  >
                    <Avatar
                      name={chat.name}
                      seed={chat.jid || chat.name}
                      hue={chat.avatar_hue}
                      avatarUrl={chat.avatar_url}
                      sizeClass="h-10 w-10"
                      textClass="text-[13.5px]"
                      iconClass="h-5 w-5"
                    />
                  </div>

                  {/* Text info */}
                  <div className="min-w-0 flex-1">
                    <div className="flex items-baseline justify-between gap-2">
                      <span
                        className="flex min-w-0 items-center gap-1 truncate text-[15px]"
                        style={{
                          color: "var(--text-primary)",
                          fontWeight: selected || chat.unread > 0 ? 600 : 500,
                        }}
                      >
                        <span className="truncate">{chat.name}</span>
                        {chat.blocked && (
                          <Ban
                            className="h-3 w-3 shrink-0 text-rose-400"
                            aria-label="Bloqueado"
                          />
                        )}
                      </span>
                      <span
                        className="shrink-0 text-xs"
                        style={{
                          color:
                            chat.unread > 0
                              ? "var(--accent-blue)"
                              : "var(--text-secondary)",
                          fontWeight: chat.unread > 0 ? 600 : 400,
                        }}
                      >
                        {formatChatListTime(chat.timestamp)}
                      </span>
                    </div>

                    <div className="mt-0.5 flex items-center justify-between gap-2">
                      {(() => {
                        const presenceStatus = presenceByChat?.[chat.jid]?.status;
                        if (presenceStatus === "typing") {
                          return (
                            <p className="truncate text-[13px] font-medium text-[var(--accent-green)]">
                              Escribiendo...
                            </p>
                          );
                        }
                        if (presenceStatus === "recording") {
                          return (
                            <p className="truncate text-[13px] font-medium text-[var(--accent-green)]">
                              Grabando audio...
                            </p>
                          );
                        }
                        return (
                          <p
                            className="flex min-w-0 items-center gap-1 text-[13px]"
                            style={{ color: "var(--text-secondary)" }}
                          >
                            {chat.last_status && (
                              <MessageStatusTicks status={chat.last_status} fromMe />
                            )}
                            <span className="truncate">
                              {showPreviews ? preview || "Sin mensajes recientes" : ""}
                            </span>
                          </p>
                        );
                      })()}
                      <div className="flex shrink-0 items-center gap-1">
                        {chat.muted && (
                          <BellOff
                            className="h-3.5 w-3.5"
                            style={{ color: "var(--text-tertiary)" }}
                            aria-label="Chat silenciado"
                          />
                        )}
                        {chat.pinned && (
                          <Pin
                            className="h-3.5 w-3.5 rotate-45"
                            style={{ color: "var(--text-tertiary)" }}
                            aria-label="Chat fijado"
                          />
                        )}
                        {chat.unread > 0 && (
                          <span
                            className="flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full px-1.5 text-[11px] font-semibold text-[var(--on-accent)] shadow-sm"
                            style={{ background: "var(--accent-blue)" }}
                          >
                            {chat.unread > 99 ? "99+" : chat.unread}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {!showArchived && archivedChats.length > 0 && (
        <button
          type="button"
          onClick={() => setViewMode("archived")}
          className="flex h-12 shrink-0 cursor-pointer items-center gap-2.5 px-6 text-[13px] hover:bg-[var(--surface-hover)]"
          style={{ color: "var(--text-secondary)" }}
        >
          <Archive className="h-4 w-4" />
          <span className="flex-1 text-left">Archivados</span>
          <span>{archivedChats.length}</span>
        </button>
      )}

      <ContextMenu
        open={Boolean(contextMenu)}
        x={contextMenu?.x ?? 0}
        y={contextMenu?.y ?? 0}
        items={contextMenuItems}
        onClose={() => setContextMenu(null)}
      />

      {/* Floating Liquid Glass Add Contact Modal */}
      {addContactChat &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            onClick={() => {
              if (!savingContact) setAddContactChat(null);
            }}
            className="animate-view-in fixed inset-0 z-[120] flex items-center justify-center bg-black/55 p-4"
          >
            <div
              onClick={(e) => e.stopPropagation()}
              className={`liquid-glass ${glassStyle} animate-context-menu w-full max-w-[360px] rounded-[24px] border border-white/20 p-5 shadow-2xl`}
              style={{
                backdropFilter: "blur(30px) saturate(195%)",
                WebkitBackdropFilter: "blur(30px) saturate(195%)",
              }}
            >
              <div className="mb-3 flex items-center justify-between">
                <div className="flex items-center gap-2.5">
                  <span
                    className="flex h-8 w-8 items-center justify-center rounded-full"
                    style={{
                      background: "color-mix(in srgb, var(--accent-blue) 18%, transparent)",
                      color: "var(--accent-blue)",
                    }}
                  >
                    <UserPlus className="h-4 w-4" />
                  </span>
                  <h3
                    className="text-[15px] font-semibold"
                    style={{ color: "var(--text-primary)" }}
                  >
                    Añadir a contactos
                  </h3>
                </div>
                <button
                  type="button"
                  disabled={savingContact}
                  onClick={() => setAddContactChat(null)}
                  className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-full hover:bg-[var(--surface-hover)]"
                  style={{ color: "var(--text-secondary)" }}
                >
                  <X className="h-4 w-4" />
                </button>
              </div>

              <p className="mb-3 text-xs" style={{ color: "var(--text-secondary)" }}>
                Asigna un nombre para guardar este contacto en GlassApp.
              </p>

              <input
                type="text"
                autoFocus
                value={contactNameDraft}
                disabled={savingContact}
                onChange={(e) => setContactNameDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    void handleConfirmAddContact();
                  }
                }}
                placeholder="Nombre del contacto..."
                className="mb-4 w-full rounded-[14px] px-3.5 py-2.5 text-[13.5px] outline-none placeholder:text-[var(--text-tertiary)]"
                style={{
                  background: "var(--input-bg)",
                  border: "1px solid var(--divider-color)",
                  color: "var(--text-primary)",
                }}
              />

              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  disabled={savingContact}
                  onClick={() => setAddContactChat(null)}
                  className="spring-tap cursor-pointer rounded-full px-3.5 py-1.5 text-xs font-medium hover:bg-[var(--surface-hover)]"
                  style={{ color: "var(--text-secondary)" }}
                >
                  Cancelar
                </button>
                <button
                  type="button"
                  disabled={savingContact || !contactNameDraft.trim()}
                  onClick={() => void handleConfirmAddContact()}
                  className="spring-tap inline-flex cursor-pointer items-center gap-1.5 rounded-full px-4 py-1.5 text-xs font-semibold text-[var(--on-accent)] disabled:cursor-not-allowed disabled:opacity-45"
                  style={{
                    background: "var(--accent-blue)",
                  }}
                >
                  {savingContact && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  <span>Guardar</span>
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}

      {/* Floating Liquid Glass Confirm Modal (Vaciar chat / Eliminar chat) */}
      {confirmDialog &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            onClick={() => {
              if (!confirmBusy) setConfirmDialog(null);
            }}
            className="animate-view-in fixed inset-0 z-[120] flex items-center justify-center bg-black/55 p-4"
          >
            <div
              onClick={(e) => e.stopPropagation()}
              className={`liquid-glass ${glassStyle} animate-context-menu w-full max-w-[360px] rounded-[24px] border border-white/20 p-5 shadow-2xl`}
              style={{
                backdropFilter: "blur(30px) saturate(195%)",
                WebkitBackdropFilter: "blur(30px) saturate(195%)",
              }}
            >
              <div className="mb-2.5 flex items-center gap-2.5">
                <span className="flex h-8 w-8 items-center justify-center rounded-full bg-rose-500/20 text-rose-400">
                  {confirmDialog.kind === "clear" ? (
                    <MinusCircle className="h-4 w-4" />
                  ) : (
                    <Trash2 className="h-4 w-4" />
                  )}
                </span>
                <h3
                  className="text-[15px] font-semibold"
                  style={{ color: "var(--text-primary)" }}
                >
                  {confirmDialog.kind === "clear" ? "Vaciar chat" : "Eliminar chat"}
                </h3>
              </div>

              <p
                className="mb-4 text-[13px] leading-relaxed"
                style={{ color: "var(--text-secondary)" }}
              >
                {confirmDialog.kind === "clear"
                  ? `¿Seguro que deseas eliminar todos los mensajes de "${confirmDialog.chat.name}"? Esta acción no se puede deshacer.`
                  : `¿Seguro que deseas eliminar la conversación con "${confirmDialog.chat.name}" de tu lista de chats?`}
              </p>

              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  disabled={confirmBusy}
                  onClick={() => setConfirmDialog(null)}
                  className="spring-tap cursor-pointer rounded-full px-3.5 py-1.5 text-xs font-medium hover:bg-[var(--surface-hover)]"
                  style={{ color: "var(--text-secondary)" }}
                >
                  Cancelar
                </button>
                <button
                  type="button"
                  disabled={confirmBusy}
                  onClick={() => void handleConfirmAction()}
                  className="spring-tap inline-flex cursor-pointer items-center gap-1.5 rounded-full bg-rose-500 px-4 py-1.5 text-xs font-semibold text-[var(--on-accent)] transition-colors hover:bg-rose-600 disabled:opacity-50"
                >
                  {confirmBusy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  <span>{confirmDialog.kind === "clear" ? "Vaciar" : "Eliminar"}</span>
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}

      {/* Floating Liquid Glass Start New Chat Modal */}
      {showNewChatModal &&
        typeof document !== "undefined" &&
        createPortal(
          (() => {
            const trimmed = newChatQuery.trim();
            const digitsOnly = trimmed.replace(/\D/g, "");
            const canDialNumber = digitsOnly.length >= 7 && digitsOnly.length <= 15;
            const matchingContacts = nonChannelChats
              .filter((c) => !c.is_group)
              .filter((c) => {
                if (!trimmed) return true;
                const q = trimmed.toLowerCase();
                return (
                  c.name.toLowerCase().includes(q) ||
                  c.jid.toLowerCase().includes(q)
                );
              })
              .slice(0, 8);

            const handleStartWithNumber = async () => {
              if (!canDialNumber || !onStartNewChat || startingNewChat) return;
              setStartingNewChat(true);
              try {
                await onStartNewChat(`${digitsOnly}@s.whatsapp.net`, `+${digitsOnly}`);
                setShowNewChatModal(false);
                setNewChatQuery("");
              } finally {
                setStartingNewChat(false);
              }
            };

            return (
              <div
                onClick={() => {
                  if (!startingNewChat) setShowNewChatModal(false);
                }}
                className="animate-view-in fixed inset-0 z-[120] flex items-center justify-center bg-black/55 p-4"
              >
                <div
                  onClick={(e) => e.stopPropagation()}
                  className={`liquid-glass ${glassStyle} animate-context-menu flex max-h-[75vh] w-full max-w-[400px] flex-col overflow-hidden rounded-[24px] border border-white/20 p-5 shadow-2xl`}
                  style={{
                    backdropFilter: "blur(30px) saturate(195%)",
                    WebkitBackdropFilter: "blur(30px) saturate(195%)",
                  }}
                >
                  <div className="mb-3 flex items-center justify-between">
                    <div className="flex items-center gap-2.5">
                      <span
                        className="flex h-8 w-8 items-center justify-center rounded-full"
                        style={{
                          background: "color-mix(in srgb, var(--accent-blue) 18%, transparent)",
                          color: "var(--accent-blue)",
                        }}
                      >
                        <SquarePen className="h-4 w-4" />
                      </span>
                      <h3
                        className="text-[15px] font-semibold"
                        style={{ color: "var(--text-primary)" }}
                      >
                        Nuevo chat
                      </h3>
                    </div>
                    <button
                      type="button"
                      disabled={startingNewChat}
                      onClick={() => setShowNewChatModal(false)}
                      className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-full hover:bg-[var(--surface-hover)]"
                      style={{ color: "var(--text-secondary)" }}
                    >
                      <X className="h-4 w-4" />
                    </button>
                  </div>

                  <div
                    className="mb-3 flex items-center gap-2 rounded-[14px] px-3 py-2"
                    style={{
                      background: "var(--input-bg)",
                      border: "1px solid var(--divider-color)",
                    }}
                  >
                    <Search
                      className="h-4 w-4 shrink-0"
                      style={{ color: "var(--text-tertiary)" }}
                    />
                    <input
                      type="text"
                      autoFocus
                      value={newChatQuery}
                      disabled={startingNewChat}
                      onChange={(e) => setNewChatQuery(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && !e.nativeEvent.isComposing && canDialNumber) {
                          e.preventDefault();
                          void handleStartWithNumber();
                        }
                      }}
                      placeholder="Teléfono (+57 300 1234567) o contacto..."
                      className="w-full bg-transparent text-[13.5px] outline-none placeholder:text-[var(--text-tertiary)]"
                      style={{ color: "var(--text-primary)" }}
                    />
                  </div>

                  {canDialNumber && (
                    <button
                      type="button"
                      disabled={startingNewChat}
                      onClick={() => void handleStartWithNumber()}
                      className="spring-tap mb-3 flex w-full cursor-pointer items-center justify-between gap-2 rounded-[16px] px-3.5 py-2.5 text-left text-[13px] font-semibold text-[var(--on-accent)] disabled:opacity-50"
                      style={{
                        background:
                          "var(--accent-blue)",
                      }}
                    >
                      <span className="truncate">Iniciar chat con +{digitsOnly}</span>
                      {startingNewChat ? (
                        <Loader2 className="h-4 w-4 shrink-0 animate-spin" />
                      ) : (
                        <ChevronRight className="h-4 w-4 shrink-0" />
                      )}
                    </button>
                  )}

                  <div className="glass-scroll flex-1 overflow-y-auto">
                    <div
                      className="px-1.5 pb-1.5 text-[11px] font-semibold tracking-wider uppercase"
                      style={{ color: "var(--text-tertiary)" }}
                    >
                      Contactos
                    </div>
                    {matchingContacts.length === 0 ? (
                      <p
                        className="py-5 text-center text-xs"
                        style={{ color: "var(--text-tertiary)" }}
                      >
                        Escribe un número con código de país para iniciar un chat nuevo.
                      </p>
                    ) : (
                      <div className="flex flex-col gap-1">
                        {matchingContacts.map((c) => (
                          <button
                            key={c.jid}
                            type="button"
                            onClick={() => {
                              onSelectChat(c.jid);
                              setShowNewChatModal(false);
                              setNewChatQuery("");
                            }}
                            className="flex w-full cursor-pointer items-center gap-2.5 rounded-[14px] px-2.5 py-2 text-left transition-colors hover:bg-[var(--surface-hover)]"
                          >
                            <Avatar
                              name={c.name}
                              seed={c.jid || c.name}
                              hue={c.avatar_hue}
                              avatarUrl={c.avatar_url}
                              sizeClass="h-8 w-8"
                              textClass="text-xs"
                              iconClass="h-3.5 w-3.5"
                            />
                            <div className="min-w-0 flex-1">
                              <div
                                className="truncate text-[13px] font-semibold"
                                style={{ color: "var(--text-primary)" }}
                              >
                                {c.name}
                              </div>
                              <div
                                className="truncate text-[11px]"
                                style={{ color: "var(--text-tertiary)" }}
                              >
                                {c.jid.split("@")[0]}
                              </div>
                            </div>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            );
          })(),
          document.body
        )}
    </aside>
  );
}
