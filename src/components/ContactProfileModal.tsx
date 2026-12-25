import { keepTextMenu } from "../utils/textMenu";
import {
  Archive,
  Bell,
  BellOff,
  Download,
  ExternalLink,
  FileText,
  Image as ImageIcon,
  Info,
  Link2,
  Loader2,
  Lock,
  Phone,
  Pin,
  Play,
  Search,
  Star,
  Users,
  Video,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { getChatMediaIndex, getFullProfilePicture } from "../api";
import { saveFileAs } from "../utils/savedFiles";
import type { ChatMessage, ChatSummary, GlassStyle } from "../types";
import { formatChatListTime } from "../utils";
import { isAssistant } from "../utils/account";
import { Avatar } from "./Avatar";
import { LiquidImageViewer } from "./LiquidImageViewer";
import { LiquidVideoPlayer } from "./MediaPlayers";

interface ContactProfileModalProps {
  open: boolean;
  chat: ChatSummary | null;
  messages: ChatMessage[];
  glassStyle: GlassStyle;
  onClose: () => void;
  onSearchInChat: (chatJid: string) => void;
  onToggleMute: (chatJid: string, muted: boolean) => Promise<void>;
  onTogglePin: (chatJid: string, pinned: boolean) => Promise<void>;
  onToggleArchive: (chatJid: string, archived: boolean) => Promise<void>;
  onDownloadMedia?: (chatJid: string, messageId: string) => Promise<ChatMessage | null>;
  onStartCall?: (chat: ChatSummary, isVideo: boolean) => void;
}

type MediaTab = "media" | "docs" | "links";

const URL_REGEX = /https?:\/\/[^\s<>"{}|\\^`[\]]+/gi;

const MONTH_YEAR_FORMATTER = new Intl.DateTimeFormat("es-ES", {
  month: "long",
  year: "numeric",
});

function formatMonthYearHeader(timestampSec: number): string {
  if (!timestampSec || !Number.isFinite(timestampSec)) return "RECIENTES";
  const date = new Date(timestampSec * 1000);
  if (Number.isNaN(date.getTime())) return "RECIENTES";
  return MONTH_YEAR_FORMATTER.format(date).replace(" de ", " ").toUpperCase();
}

function formatJidSubtitle(jid: string, isGroup: boolean): string {
  if (isGroup) return "Grupo de WhatsApp";
  const raw = jid.split("@")[0] ?? jid;
  const digits = raw.replace(/\D/g, "");
  if (digits.length >= 10) {
    return `+${digits.slice(0, 2)} ${digits.slice(2, 5)} ${digits.slice(5, 8)} ${digits.slice(8)}`.trim();
  }
  return raw;
}

function getFileExtension(fileName?: string | null, mime?: string | null): string {
  if (fileName && fileName.includes(".")) {
    const ext = fileName.split(".").pop()?.trim().toUpperCase();
    if (ext && ext.length <= 5) return ext;
  }
  if (mime) {
    const sub = mime.split("/")[1]?.split(";")[0]?.toUpperCase();
    if (sub === "PDF") return "PDF";
    if (sub?.includes("WORD")) return "DOCX";
    if (sub?.includes("SHEET") || sub?.includes("EXCEL")) return "XLSX";
    if (sub?.includes("PRESENTATION") || sub?.includes("POWERPOINT")) return "PPTX";
    if (sub?.includes("ZIP") || sub?.includes("RAR")) return "ZIP";
  }
  return "DOC";
}

function getDocBadgeStyle(ext: string): { bg: string; label: string } {
  switch (ext) {
    case "PDF":
      return { bg: "linear-gradient(135deg, #ef4444 0%, #be123c 100%)", label: "Documento PDF" };
    case "DOC":
    case "DOCX":
      return { bg: "linear-gradient(135deg, #3b82f6 0%, #1d4ed8 100%)", label: "Documento Word" };
    case "XLS":
    case "XLSX":
    case "CSV":
      return { bg: "linear-gradient(135deg, #10b981 0%, #047857 100%)", label: "Hoja de cálculo" };
    case "ZIP":
    case "RAR":
    case "7Z":
      return { bg: "linear-gradient(135deg, #f59e0b 0%, #b45309 100%)", label: "Archivo comprimido" };
    case "PPT":
    case "PPTX":
      return { bg: "linear-gradient(135deg, #f97316 0%, #c2410c 100%)", label: "Presentación" };
    default:
      return { bg: "linear-gradient(135deg, #64748b 0%, #334155 100%)", label: `Archivo ${ext}` };
  }
}

function triggerDataUrlDownload(dataUrl: string, fileName: string, key?: string) {
  void saveFileAs(dataUrl, fileName, key).catch(() => {});
}

export function ContactProfileModal({
  open,
  chat,
  messages,
  onClose,
  onSearchInChat,
  onToggleMute,
  onTogglePin,
  onToggleArchive,
  onDownloadMedia,
  onStartCall,
}: ContactProfileModalProps) {
  const [activeTab, setActiveTab] = useState<MediaTab>("media");
  const [indexedMessages, setIndexedMessages] = useState<ChatMessage[]>([]);
  const [loadingIndex, setLoadingIndex] = useState(false);

  const [avatarViewerOpen, setAvatarViewerOpen] = useState(false);
  const [hdAvatarUrl, setHdAvatarUrl] = useState<string | null>(null);
  const [loadingHdAvatar, setLoadingHdAvatar] = useState(false);
  const fetchedAvatarJidRef = useRef<string | null>(null);

  const [imageViewer, setImageViewer] = useState<{
    id: string;
    kind: "image" | "video";
    src: string;
    title?: string;
    subtitle?: string;
    fileName?: string;
  } | null>(null);

  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [downloadingIds, setDownloadingIds] = useState<Record<string, boolean>>({});
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  const showToast = useCallback((msg: string) => {
    setToastMessage(msg);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => {
      setToastMessage(null);
    }, 2600);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    };
  }, []);

  // Reset modal transient state & load full media/docs/links index for chat.jid
  useEffect(() => {
    if (!open || !chat?.jid) {
      setAvatarViewerOpen(false);
      setImageViewer(null);
      setHdAvatarUrl(null);
      setLoadingHdAvatar(false);
      fetchedAvatarJidRef.current = null;
      return;
    }

    setActiveTab("media");
    setHdAvatarUrl(null);
    setLoadingHdAvatar(false);
    fetchedAvatarJidRef.current = null;

    let cancelled = false;
    setLoadingIndex(true);
    void getChatMediaIndex(chat.jid)
      .then((list) => {
        if (!cancelled) {
          setIndexedMessages(list);
        }
      })
      .catch((err) => {
        console.error("Failed to fetch chat media index:", err);
        if (!cancelled) setIndexedMessages([]);
      })
      .finally(() => {
        if (!cancelled) setLoadingIndex(false);
      });

    return () => {
      cancelled = true;
    };
  }, [open, chat?.jid]);

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        // LiquidImageViewer handles its own Escape in capture phase
        if (avatarViewerOpen || imageViewer) return;
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [open, avatarViewerOpen, imageViewer, onClose]);

  // Merge full index with live chat messages (preserving downloaded media_data_url)
  const mergedMessages = useMemo(() => {
    const byId = new Map<string, ChatMessage>();
    for (const m of indexedMessages) {
      byId.set(m.id, m);
    }
    for (const m of messages) {
      const existing = byId.get(m.id);
      if (existing) {
        byId.set(m.id, {
          ...existing,
          ...m,
          media_data_url: m.media_data_url || existing.media_data_url,
          audio_data_url: m.audio_data_url || existing.audio_data_url,
        });
      } else {
        byId.set(m.id, m);
      }
    }
    return Array.from(byId.values()).sort((a, b) => b.timestamp - a.timestamp);
  }, [indexedMessages, messages]);

  const { mediaGroups, mediaCount, docItems, linkItems, starredCount } = useMemo(() => {
    const media: ChatMessage[] = [];
    const docs: ChatMessage[] = [];
    const links: Array<{ id: string; url: string; host: string; timestamp: number; text: string }> =
      [];
    const seenLinks = new Set<string>();
    let starred = 0;

    for (const m of mergedMessages) {
      if (m.starred) starred += 1;

      if (m.kind === "image" || m.kind === "video") {
        media.push(m);
      } else if (m.kind === "document") {
        docs.push(m);
      }

      if (m.text) {
        const matches = m.text.match(URL_REGEX);
        if (matches) {
          for (const rawUrl of matches) {
            const cleanUrl = rawUrl.replace(/[.,);!?]+$/, "");
            const dedupeKey = `${m.id}::${cleanUrl}`;
            if (seenLinks.has(dedupeKey)) continue;
            seenLinks.add(dedupeKey);

            let host = cleanUrl;
            try {
              host = new URL(cleanUrl).hostname.replace(/^www\./, "");
            } catch {
              // keep raw
            }
            links.push({
              id: dedupeKey,
              url: cleanUrl,
              host,
              timestamp: m.timestamp,
              text: m.text,
            });
          }
        }
      }
    }

    // Group media by Month & Year (e.g. "DICIEMBRE 2026")
    const groupMap = new Map<string, ChatMessage[]>();
    for (const item of media) {
      const label = formatMonthYearHeader(item.timestamp);
      const bucket = groupMap.get(label);
      if (bucket) {
        bucket.push(item);
      } else {
        groupMap.set(label, [item]);
      }
    }

    const grouped = Array.from(groupMap.entries()).map(([label, items]) => ({
      label,
      items,
    }));

    return {
      mediaGroups: grouped,
      mediaCount: media.length,
      docItems: docs,
      linkItems: links,
      starredCount: starred,
    };
  }, [mergedMessages]);

  if (!open || !chat || typeof document === "undefined") return null;

  const hue = Number.isFinite(chat.avatar_hue) ? chat.avatar_hue : 210;

  const runAction = async (key: string, fn: () => Promise<void>) => {
    if (busyAction) return;
    setBusyAction(key);
    try {
      await fn();
    } finally {
      setBusyAction(null);
    }
  };

  const handleOpenAvatarViewer = () => {
    if (!chat.avatar_url && !hdAvatarUrl) return;
    setAvatarViewerOpen(true);

    if (fetchedAvatarJidRef.current !== chat.jid) {
      fetchedAvatarJidRef.current = chat.jid;
      setLoadingHdAvatar(true);
      const targetJid = chat.jid;
      void getFullProfilePicture(targetJid)
        .then((fullUrl) => {
          if (fullUrl && fetchedAvatarJidRef.current === targetJid) {
            setHdAvatarUrl(fullUrl);
          }
        })
        .catch((err) => {
          console.error("Failed to fetch full profile picture:", err);
        })
        .finally(() => {
          if (fetchedAvatarJidRef.current === targetJid) {
            setLoadingHdAvatar(false);
          }
        });
    }
  };

  const downloadTileMedia = async (msg: ChatMessage): Promise<ChatMessage | null> => {
    if (!onDownloadMedia) return null;
    setDownloadingIds((prev) => ({ ...prev, [msg.id]: true }));
    try {
      const updated = await onDownloadMedia(chat.jid, msg.id);
      if (updated) {
        setIndexedMessages((prev) => {
          const exists = prev.some((item) => item.id === updated.id);
          if (!exists) return [updated, ...prev];
          return prev.map((item) =>
            item.id === updated.id ? { ...item, ...updated } : item
          );
        });
      }
      return updated;
    } finally {
      setDownloadingIds((prev) => {
        if (!prev[msg.id]) return prev;
        const next = { ...prev };
        delete next[msg.id];
        return next;
      });
    }
  };

  const handleOpenMediaItem = async (msg: ChatMessage) => {
    const isVideo = msg.kind === "video";
    let src = msg.media_data_url;

    if (!src || (isVideo && !src.startsWith("data:video/"))) {
      const updated = await downloadTileMedia(msg);
      if (updated?.media_data_url) {
        src = updated.media_data_url;
      }
    }

    if (!src) return;

    setImageViewer({
      id: msg.id,
      kind: isVideo ? "video" : "image",
      src,
      title: msg.text?.trim() || chat.name,
      subtitle: formatChatListTime(msg.timestamp),
      fileName: msg.file_name || undefined,
    });
  };

  const handleDownloadDoc = async (msg: ChatMessage) => {
    const fileName = msg.file_name || "documento";
    if (msg.media_data_url) {
      triggerDataUrlDownload(msg.media_data_url, fileName, msg.id);
      return;
    }
    const updated = await downloadTileMedia(msg);
    if (updated?.media_data_url) {
      triggerDataUrlDownload(updated.media_data_url, updated.file_name || fileName, msg.id);
    }
  };

  return createPortal(
    <div
      onClick={onClose}
      onContextMenu={keepTextMenu}
      className="animate-fade-in fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4"
    >
      {/* Centered Floating Liquid Glass Window */}
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`Perfil de ${chat.name}`}
        onClick={(e) => e.stopPropagation()}
        className="animate-modal-pop liquid-glass-panel relative flex max-h-[86vh] w-[min(92vw,500px)] flex-col overflow-hidden rounded-[20px] "
      >
        {/* Clean Top Header Row — title on left, close orb neatly inside top-right */}
        <div
          className="relative z-20 flex shrink-0 items-center justify-between px-5 pt-4 pb-2"
        >
          <span
            className="text-[13px] font-semibold tracking-tight"
            style={{ color: "var(--text-secondary)" }}
          >
            Info. del contacto
          </span>
          <button
            type="button"
            onClick={onClose}
            aria-label="Cerrar perfil"
            className="icon-btn"
            style={{ color: "var(--text-primary)" }}
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Scrollable Content Body */}
        <div className="glass-scroll relative z-10 min-h-0 flex-1 overflow-y-auto">
          {/* HERO SECTION */}
          <div className="flex flex-col items-center px-6 pt-2 pb-5 text-center">
            {/* 104px Glowing Circular Profile Photo */}
            <button
              type="button"
              onClick={handleOpenAvatarViewer}
              className={`group relative rounded-full p-[3px] transition-transform duration-300 ${
                chat.avatar_url ? "cursor-zoom-in hover:scale-[1.03]" : "cursor-default"
              }`}
              title={chat.avatar_url ? "Ampliar foto de perfil en HD" : chat.name}
            >
              <Avatar
                name={chat.name}
                seed={chat.jid || chat.name}
                hue={chat.avatar_hue}
                avatarUrl={hdAvatarUrl || chat.avatar_url}
                sizeClass="h-[104px] w-[104px]"
                textClass="text-3xl"
                iconClass="h-11 w-11"
                className=""
              />
              {chat.is_group && (
                <span className="absolute right-1 bottom-1 flex h-7 w-7 items-center justify-center rounded-full border border-white/35 bg-slate-900/85 text-white shadow-lg">
                  <Users className="h-3.5 w-3.5" />
                </span>
              )}
            </button>

            <h2
              className="mt-3.5 max-w-full truncate text-[22px] font-bold tracking-tight"
              style={{ color: "var(--text-primary)" }}
            >
              {chat.name}
            </h2>

            <p
              className="mt-0.5 text-[13px] font-medium"
              style={{ color: "var(--text-secondary)" }}
            >
              {formatJidSubtitle(chat.jid, chat.is_group)}
            </p>

            <span
              className="mt-2.5 inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-[11px] font-medium"
              style={{
                background: "var(--surface-hover)",
                borderColor: "var(--divider-color)",
                color: "var(--text-secondary)",
              }}
            >
              {isAssistant(chat.jid) ? (
                "Asistente de IA de Meta"
              ) : (
                <>
                  <Lock className="h-3 w-3 text-[var(--accent-green)]" />
                  Cifrado de extremo a extremo
                </>
              )}
            </span>

            {/* 6 Floating Liquid Glass Quick-Action Orbs (2 clean rows of 3) */}
            <div className="mt-5 grid w-full grid-cols-3 gap-2.5">
              {!isAssistant(chat.jid) && (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      if (onStartCall) {
                        onClose();
                        onStartCall(chat, false);
                      } else {
                        showToast("Llamadas no disponibles");
                      }
                    }}
                    className="spring-tap flex cursor-pointer flex-col items-center gap-1.5 rounded-xl px-2 py-3 transition-colors hover:bg-[var(--surface-active)]"
                    style={{
                      background: "var(--surface-hover)",
                      borderColor: "var(--divider-color)",
                      color: "var(--text-primary)",
                    }}
                  >
                    <Phone className="h-4.5 w-4.5 text-[var(--text-secondary)]" />
                    <span className="text-[11px] font-medium">Llamar</span>
                  </button>

                  <button
                    type="button"
                    disabled={!onStartCall || chat.is_group}
                    onClick={() => {
                      onClose();
                      onStartCall?.(chat, true);
                    }}
                    className="spring-tap flex cursor-pointer flex-col items-center gap-1.5 rounded-xl px-2 py-3 transition-colors hover:bg-[var(--surface-active)] disabled:cursor-not-allowed disabled:opacity-50"
                    style={{
                      background: "var(--surface-hover)",
                      borderColor: "var(--divider-color)",
                      color: "var(--text-primary)",
                    }}
                  >
                    <Video className="h-4.5 w-4.5 text-[var(--text-secondary)]" />
                    <span className="text-[11px] font-medium">Video</span>
                  </button>
                </>
              )}

              <button
                type="button"
                onClick={() => {
                  onClose();
                  onSearchInChat(chat.jid);
                }}
                className="spring-tap flex cursor-pointer flex-col items-center gap-1.5 rounded-xl px-2 py-3 transition-colors hover:bg-[var(--surface-active)]"
                style={{
                  background: "var(--surface-hover)",
                  borderColor: "var(--divider-color)",
                  color: "var(--text-primary)",
                }}
              >
                <Search className="h-4.5 w-4.5 text-[var(--text-secondary)]" />
                <span className="text-[11px] font-medium">Buscar</span>
              </button>

              <button
                type="button"
                disabled={busyAction === "mute"}
                onClick={() =>
                  void runAction("mute", () => onToggleMute(chat.jid, !chat.muted))
                }
                className="spring-tap flex cursor-pointer flex-col items-center gap-1.5 rounded-xl px-2 py-3 transition-colors hover:bg-[var(--surface-active)] disabled:opacity-50"
                style={
                  chat.muted
                    ? {
                        background: "var(--surface-active)",
                        borderColor: "var(--accent-blue)",
                        color: "var(--accent-blue)",
                      }
                    : {
                        background: "var(--surface-hover)",
                        borderColor: "var(--divider-color)",
                        color: "var(--text-primary)",
                      }
                }
              >
                {chat.muted ? (
                  <BellOff className="h-4.5 w-4.5" />
                ) : (
                  <Bell className="h-4.5 w-4.5 text-[var(--text-secondary)]" />
                )}
                <span className="text-[11px] font-medium">
                  {chat.muted ? "Silenciado" : "Silenciar"}
                </span>
              </button>

              <button
                type="button"
                disabled={busyAction === "pin"}
                onClick={() =>
                  void runAction("pin", () => onTogglePin(chat.jid, !chat.pinned))
                }
                className="spring-tap flex cursor-pointer flex-col items-center gap-1.5 rounded-xl px-2 py-3 transition-colors hover:bg-[var(--surface-active)] disabled:opacity-50"
                style={
                  chat.pinned
                    ? {
                        background: "color-mix(in srgb, var(--accent-blue) 20%, transparent)",
                        borderColor: "color-mix(in srgb, var(--accent-blue) 45%, transparent)",
                        color: "var(--accent-blue)",
                      }
                    : {
                        background: "var(--surface-hover)",
                        borderColor: "var(--divider-color)",
                        color: "var(--text-primary)",
                      }
                }
              >
                <Pin className={`h-4.5 w-4.5 rotate-45 ${chat.pinned ? "fill-current" : "text-[var(--text-secondary)]"}`} />
                <span className="text-[11px] font-medium">
                  {chat.pinned ? "Anclado" : "Anclar"}
                </span>
              </button>

              <button
                type="button"
                disabled={busyAction === "archive"}
                onClick={() =>
                  void runAction("archive", () =>
                    onToggleArchive(chat.jid, !Boolean(chat.archived))
                  )
                }
                className="spring-tap flex cursor-pointer flex-col items-center gap-1.5 rounded-xl px-2 py-3 transition-colors hover:bg-[var(--surface-active)] disabled:opacity-50"
                style={
                  chat.archived
                    ? {
                        background: "var(--surface-active)",
                        borderColor: "var(--accent-blue)",
                        color: "var(--accent-blue)",
                      }
                    : {
                        background: "var(--surface-hover)",
                        borderColor: "var(--divider-color)",
                        color: "var(--text-primary)",
                      }
                }
              >
                <Archive className="h-4.5 w-4.5 text-[var(--text-secondary)]" />
                <span className="text-[11px] font-medium">
                  {chat.archived ? "Archivado" : "Archivar"}
                </span>
              </button>
            </div>
          </div>

          {/* INTERACTIVE "ARCHIVOS, ENLACES Y DOCUMENTOS" SECTION */}
          <div className="px-5 pb-4">
            <div
              className="rounded-xl p-3.5"
              style={{
                background: "var(--surface-hover)",
                borderColor: "var(--divider-color)",
              }}
            >
              <div className="mb-3 flex items-center justify-between px-1">
                <div className="flex items-center gap-2">
                  <h3
                    className="text-[12.5px] font-semibold tracking-tight"
                    style={{ color: "var(--text-primary)" }}
                  >
                    Archivos, enlaces y documentos
                  </h3>
                  {loadingIndex && (
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent-blue)]" />
                  )}
                </div>
                <span className="text-[11px]" style={{ color: "var(--text-tertiary)" }}>
                  {mediaCount + docItems.length + linkItems.length} elementos
                </span>
              </div>

              {/* Segmented Glass Tabs */}
              <div
                className="mb-3 grid grid-cols-3 gap-1 rounded-[14px] p-1"
                style={{
                  background: "var(--input-bg)",
                  border: "1px solid var(--divider-color)",
                }}
              >
                {(
                  [
                    { id: "media", label: `Multimedia (${mediaCount})` },
                    { id: "docs", label: `Documentos (${docItems.length})` },
                    { id: "links", label: `Enlaces (${linkItems.length})` },
                  ] as const
                ).map((tab) => {
                  const active = activeTab === tab.id;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      onClick={() => setActiveTab(tab.id)}
                      className="cursor-pointer rounded-[10px] px-2 py-1.5 text-[11px] font-semibold transition-all duration-200"
                      style={
                        active
                          ? {
                              background: "var(--accent-blue)",
                              color: "var(--on-accent)",
                            }
                          : {
                              color: "var(--text-secondary)",
                            }
                      }
                    >
                      {tab.label}
                    </button>
                  );
                })}
              </div>

              {/* Tab Content: Multimedia grouped by Month & Year */}
              {activeTab === "media" && (
                <div>
                  {mediaCount === 0 ? (
                    <div
                      className="flex flex-col items-center justify-center gap-1.5 py-6 text-center text-xs"
                      style={{ color: "var(--text-tertiary)" }}
                    >
                      <ImageIcon className="h-5 w-5 opacity-60" />
                      <span>
                        {loadingIndex
                          ? "Cargando galería del chat..."
                          : "No hay fotos ni videos en este chat todavía."}
                      </span>
                    </div>
                  ) : (
                    <div className="glass-scroll max-h-64 space-y-3.5 overflow-y-auto pr-0.5">
                      {mediaGroups.map((group) => (
                        <div key={group.label}>
                          <div
                            className="mb-1.5 px-0.5 text-[10px] font-semibold tracking-wider uppercase"
                            style={{ color: "var(--text-tertiary)" }}
                          >
                            {group.label}
                          </div>
                          <div className="grid grid-cols-4 gap-2">
                            {group.items.map((m) => {
                              const isVideo = m.kind === "video";
                              const isVideoStream = m.media_data_url?.startsWith("data:video/");
                              const isDownloading = Boolean(downloadingIds[m.id]);

                              if (!m.media_data_url) {
                                return (
                                  <button
                                    key={m.id}
                                    type="button"
                                    disabled={isDownloading}
                                    onClick={() => void downloadTileMedia(m)}
                                    title={isVideo ? "Descargar video" : "Descargar imagen"}
                                    className="group relative flex aspect-square cursor-pointer flex-col items-center justify-center gap-1 overflow-hidden rounded-[14px] border border-white/15 bg-black/45 backdrop-blur-md transition-colors hover:bg-black/60 disabled:cursor-wait"
                                  >
                                    <span className="flex h-8 w-8 items-center justify-center rounded-full border border-white/25 bg-white/12 text-[var(--on-accent)] transition-transform group-hover:scale-105">
                                      {isDownloading ? (
                                        <Loader2 className="h-4 w-4 animate-spin text-[var(--accent-blue)]" />
                                      ) : (
                                        <Download className="h-4 w-4" />
                                      )}
                                    </span>
                                    <span className="text-[9.5px] font-medium text-white/65">
                                      {isVideo ? "Video" : "Foto"}
                                    </span>
                                  </button>
                                );
                              }

                              return (
                                <button
                                  key={m.id}
                                  type="button"
                                  disabled={isDownloading}
                                  onClick={() => void handleOpenMediaItem(m)}
                                  className="group relative aspect-square cursor-pointer overflow-hidden rounded-[14px] border border-white/15 bg-black/40"
                                >
                                  {isVideo && isVideoStream ? (
                                    <video
                                      src={m.media_data_url}
                                      muted
                                      playsInline
                                      className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-105"
                                    />
                                  ) : (
                                    <img
                                      src={m.media_data_url}
                                      alt={m.text || "Multimedia"}
                                      className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-105"
                                    />
                                  )}
                                  {isDownloading && (
                                    <span className="absolute inset-0 flex items-center justify-center bg-black/45 backdrop-blur-xs">
                                      <Loader2 className="h-4.5 w-4.5 animate-spin text-[var(--accent-blue)]" />
                                    </span>
                                  )}
                                  {isVideo && !isDownloading && (
                                    <span className="absolute right-1.5 bottom-1.5 flex h-6 w-6 items-center justify-center rounded-full bg-black/60 text-white backdrop-blur-md">
                                      <Play className="h-3 w-3 translate-x-[0.5px] fill-current" />
                                    </span>
                                  )}
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* Tab Content: Documentos */}
              {activeTab === "docs" && (
                <div>
                  {docItems.length === 0 ? (
                    <div
                      className="flex flex-col items-center justify-center gap-1.5 py-6 text-center text-xs"
                      style={{ color: "var(--text-tertiary)" }}
                    >
                      <FileText className="h-5 w-5 opacity-60" />
                      <span>
                        {loadingIndex
                          ? "Buscando documentos..."
                          : "No hay documentos compartidos en este chat."}
                      </span>
                    </div>
                  ) : (
                    <div className="glass-scroll flex max-h-64 flex-col gap-2 overflow-y-auto pr-0.5">
                      {docItems.map((m) => {
                        const ext = getFileExtension(m.file_name, m.mime);
                        const style = getDocBadgeStyle(ext);
                        const isLoading = Boolean(downloadingIds[m.id]);
                        return (
                          <div
                            key={m.id}
                            className="flex items-center gap-3 rounded-[16px] border px-3 py-2.5"
                            style={{
                              background: "var(--input-bg)",
                              borderColor: "var(--divider-color)",
                            }}
                          >
                            <div
                              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[11px] text-[10px] font-extrabold text-[var(--on-accent)]"
                              style={{ background: style.bg }}
                            >
                              {ext}
                            </div>
                            <div className="min-w-0 flex-1">
                              <p
                                className="truncate text-[12.5px] font-semibold"
                                style={{ color: "var(--text-primary)" }}
                              >
                                {m.file_name || m.text || "Documento"}
                              </p>
                              <p
                                className="truncate text-[11px]"
                                style={{ color: "var(--text-tertiary)" }}
                              >
                                {style.label} · {formatChatListTime(m.timestamp)}
                              </p>
                            </div>
                            <button
                              type="button"
                              disabled={isLoading}
                              onClick={() => void handleDownloadDoc(m)}
                              title="Descargar documento"
                              className="spring-tap flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full border border-white/15 bg-white/10 hover:bg-white/20"
                              style={{ color: "var(--text-primary)" }}
                            >
                              {isLoading ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <Download className="h-3.5 w-3.5" />
                              )}
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {/* Tab Content: Enlaces */}
              {activeTab === "links" && (
                <div>
                  {linkItems.length === 0 ? (
                    <div
                      className="flex flex-col items-center justify-center gap-1.5 py-6 text-center text-xs"
                      style={{ color: "var(--text-tertiary)" }}
                    >
                      <Link2 className="h-5 w-5 opacity-60" />
                      <span>
                        {loadingIndex
                          ? "Buscando enlaces..."
                          : "No se encontraron enlaces en esta conversación."}
                      </span>
                    </div>
                  ) : (
                    <div className="glass-scroll flex max-h-64 flex-col gap-2 overflow-y-auto pr-0.5">
                      {linkItems.map((link) => (
                        <a
                          key={link.id}
                          href={link.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="group flex items-center gap-3 rounded-[16px] border px-3 py-2.5 transition-colors hover:bg-[var(--surface-active)]"
                          style={{
                            background: "var(--input-bg)",
                            borderColor: "var(--divider-color)",
                          }}
                        >
                          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[11px] bg-[var(--accent-blue)]/20 text-[var(--accent-blue)]">
                            <Link2 className="h-4 w-4" />
                          </div>
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center justify-between gap-2">
                              <p
                                className="truncate text-[12.5px] font-semibold"
                                style={{ color: "var(--text-primary)" }}
                              >
                                {link.host}
                              </p>
                              <span
                                className="shrink-0 text-[10px]"
                                style={{ color: "var(--text-tertiary)" }}
                              >
                                {formatChatListTime(link.timestamp)}
                              </span>
                            </div>
                            <p
                              className="truncate text-[11px]"
                              style={{ color: "var(--accent-blue)" }}
                            >
                              {link.url}
                            </p>
                          </div>
                          <ExternalLink
                            className="h-3.5 w-3.5 shrink-0 opacity-60 transition-transform group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:opacity-100"
                            style={{ color: "var(--text-secondary)" }}
                          />
                        </a>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* INFO & SETTINGS GLASS ROWS */}
          <div className="px-5 pb-6">
            <div
              className="divide-y overflow-hidden rounded-[22px] border"
              style={{
                background: "var(--surface-hover)",
                borderColor: "var(--divider-color)",
              }}
            >
              {/* Mensajes destacados */}
              <div className="flex items-center justify-between px-4 py-3.5">
                <div className="flex items-center gap-3">
                  <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-amber-500/20 text-[var(--text-secondary)]">
                    <Star className="h-4 w-4 fill-current" />
                  </span>
                  <span
                    className="text-[13px] font-medium"
                    style={{ color: "var(--text-primary)" }}
                  >
                    Mensajes destacados
                  </span>
                </div>
                <span
                  className="rounded-full px-2.5 py-0.5 text-[12px] font-semibold"
                  style={{
                    background: "var(--input-bg)",
                    color: "var(--text-secondary)",
                  }}
                >
                  {starredCount}
                </span>
              </div>

              {/* Silenciar notificaciones (interactive Liquid Glass toggle switch) */}
              <div
                className="flex items-center justify-between px-4 py-3.5"
                style={{ borderColor: "var(--divider-color)" }}
              >
                <div className="flex items-center gap-3">
                  <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-indigo-500/20 text-indigo-400">
                    {chat.muted ? <BellOff className="h-4 w-4" /> : <Bell className="h-4 w-4" />}
                  </span>
                  <span
                    className="text-[13px] font-medium"
                    style={{ color: "var(--text-primary)" }}
                  >
                    Silenciar notificaciones
                  </span>
                </div>

                <button
                  type="button"
                  role="switch"
                  aria-checked={chat.muted}
                  disabled={busyAction === "mute"}
                  onClick={() =>
                    void runAction("mute", () => onToggleMute(chat.jid, !chat.muted))
                  }
                  className="relative inline-flex h-7 w-12 shrink-0 cursor-pointer items-center rounded-full p-0.5 transition-colors duration-250 disabled:opacity-50"
                  style={{
                    background: chat.muted ? "var(--accent-blue)" : "var(--input-bg)",
                    border: "1px solid var(--divider-color)",
                  }}
                >
                  <span
                    className="inline-block h-5.5 w-5.5 rounded-full bg-white shadow-md transition-transform duration-250"
                    style={{
                      transform: chat.muted ? "translateX(20px)" : "translateX(0px)",
                    }}
                  />
                </button>
              </div>

              {!isAssistant(chat.jid) && (
                <div
                  className="flex items-center gap-3 px-4 py-3.5"
                  style={{ borderColor: "var(--divider-color)" }}
                >
                  <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[var(--accent-green)]/20 text-[var(--accent-green)]">
                    <Lock className="h-4 w-4" />
                  </span>
                  <div className="min-w-0">
                    <p
                      className="text-[13px] font-medium"
                      style={{ color: "var(--text-primary)" }}
                    >
                      Cifrado de extremo a extremo
                    </p>
                    <p className="text-[11px]" style={{ color: "var(--text-tertiary)" }}>
                      Los mensajes y archivos multimedia están protegidos en este dispositivo.
                    </p>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Sleek Frosted Glass Toast inside Modal */}
        {toastMessage && (
          <div className="animate-bubble-in pointer-events-none !absolute right-4 bottom-5 left-4 z-30 flex justify-center">
            <span className="liquid-glass-pill inline-flex items-center gap-2 rounded-full px-4 py-2 text-xs font-semibold text-white shadow-xl">
              <Info className="h-3.5 w-3.5 shrink-0 text-[var(--accent-blue)]" />
              <span>{toastMessage}</span>
            </span>
          </div>
        )}
      </div>

      {/* Museum-grade LiquidImageViewer for Profile Photo (with HD auto-upgrade) */}
      {avatarViewerOpen && (hdAvatarUrl || chat.avatar_url) && (
        <LiquidImageViewer
          src={(hdAvatarUrl || chat.avatar_url)!}
          alt={chat.name}
          title={chat.name}
          subtitle={formatJidSubtitle(chat.jid, chat.is_group)}
          fileName={`${chat.name.replace(/[^\w\s-]/g, "").trim() || "contacto"}-perfil.jpg`}
          loadingHd={loadingHdAvatar}
          onClose={() => setAvatarViewerOpen(false)}
        />
      )}

      {/* Museum-grade LiquidImageViewer for Shared Gallery Images */}
      {imageViewer && (
        <LiquidImageViewer
          id={imageViewer.id}
          kind={imageViewer.kind}
          src={imageViewer.src}
          alt={imageViewer.title || "Vista ampliada"}
          title={imageViewer.title}
          subtitle={imageViewer.subtitle}
          fileName={imageViewer.fileName}
          onClose={() => setImageViewer(null)}
        />
      )}
    </div>,
    document.body
  );
}
