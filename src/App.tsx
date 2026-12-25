import { isOwnChat, metaJid, selectWorkspace, type DraftPrefill } from "./utils/account";
import { Loader2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  acceptIncomingCall,
  clearChatMessages,
  deleteChat,
  deleteSavedSticker,
  downloadMessageMedia,
  downloadStatusMedia,
  editMessage,
  endActiveCall,
  forwardMessage,
  getMessages,
  getSessionState,
  isTauriEnv,
  listCalls,
  listChats,
  listSavedStickers,
  listStarredMessages,
  listStatuses,
  logOutgoingCall,
  logoutWhatsApp,
  markChatRead,
  markStatusViewed,
  openOrCreateDirectChat,
  pinMessageInChat,
  refreshPhoneState,
  rejectIncomingCall,
  resyncChatHistory,
  revokeMessage,
  saveContactName,
  saveSticker,
  sendFileMessage,
  sendReaction,
  sendSavedSticker,
  sendTextMessage,
  notifyMessage,
  sendVoiceNote,
  setCallWindow,
  startOutgoingCall,
  startWhatsApp,
  subscribeChatPresence,
  subscribeWhatsAppEvents,
  toggleArchiveChat,
  toggleBlockContact,
  toggleFavoriteChat,
  toggleMuteChat,
  toggleMuteStatusAuthor,
  togglePinChat,
  toggleStarMessage,
  toggleUnreadChat,
} from "./api";
import { type ActiveCallSession, CallOverlay, callPayload } from "./components/CallOverlay";
import { CallsView } from "./components/CallsView";
import { ChannelsView } from "./components/ChannelsView";
import { ChatView } from "./components/ChatView";
import { CommunitiesView } from "./components/CommunitiesView";
import { ContactProfileModal } from "./components/ContactProfileModal";
import { GlobalSearchModal } from "./components/GlobalSearchModal";
import { LoadingScreen } from "./components/LoadingScreen";
import { NoticeToast } from "./components/NoticeToast";
import { UpdateNotice } from "./components/UpdateNotice";
import { isLocked } from "./utils/lock";
import { foundUpdate, onUpdateFound } from "./utils/updates";
import { PrismDock } from "./components/PrismDock";
import { SavedFileToast } from "./components/SavedFileToast";
import { applyPresence, type ChatPresence, endActivity } from "./utils/presence";
import { panelAlpha, readCristal, readCristalImage, saveCristal } from "./utils/cristal";
import { QrLogin } from "./components/QrLogin";
import { SettingsView } from "./components/SettingsView";
import { type ChatStatusRing, Sidebar } from "./components/Sidebar";
import { StarredView } from "./components/StarredView";
import { StatusView } from "./components/StatusView";
import { TitleBar } from "./components/TitleBar";
import {
  ACCENTS,
  type AccentId,
  type ThemeChoice,
  type CallRecord,
  type CatchUpPayload,
  type ChatFilter,
  type ChatMessage,
  type ChatSummary,
  type GlassStyle,
  isChannel,
  type NavTab,
  type PresencePayload,
  type ReceiptStatus,
  type SavedSticker,
  type SessionSnapshot,
  type StatusItem,
} from "./types";
import { toMs } from "./utils";
import { saveLook } from "./utils/look";
import { errorText, notify } from "./utils/notice";
import { areNotificationsEnabled } from "./utils/notifications";
import { keepTextMenu } from "./utils/textMenu";
import { playMessageChime } from "./utils/sound";

const STORAGE_BACKDROP = "glassapp.backdrop";
/** Messages loaded per page from the local database. */
const PAGE_SIZE = 80;
/** Chats with fewer stored messages than this ask the phone for more when opened. */
const SPARSE_CHAT_THRESHOLD = 20;
const STORAGE_REDUCE_MOTION = "glassapp.reduceMotion";

const STORAGE_THEME = "glassapp.theme";
const STORAGE_ACCENT = "glassapp.accent";
const STORAGE_LARGE_TEXT = "glassapp.largeText";
const STORAGE_PREVIEWS = "glassapp.previews";
/** Backdrops from before 0.2 that were light. Every other one maps to the dark theme. */
const OLD_LIGHT_BACKDROPS = ["frost", "whatsapp_light", "paper", "mist"];

function readInitialTheme(): ThemeChoice {
  try {
    const raw = localStorage.getItem(STORAGE_THEME);
    if (raw === "light" || raw === "dark" || raw === "system") return raw;
    const old = localStorage.getItem(STORAGE_BACKDROP);
    if (old) return OLD_LIGHT_BACKDROPS.includes(old) ? "light" : "dark";
  } catch {
    // ignore storage errors
  }
  return "system";
}

function readInitialAccent(): AccentId {
  try {
    const raw = localStorage.getItem(STORAGE_ACCENT);
    const known = ACCENTS.find((a) => a.id === raw);
    if (known) return known.id;
  } catch {
    // ignore storage errors
  }
  return "ink";
}

function readFlag(key: string, fallback: boolean): boolean {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? fallback : raw === "1";
  } catch {
    return fallback;
  }
}

function systemPrefersDark(): boolean {
  return typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-color-scheme: dark)").matches;
}

const STATUS_LIFETIME_MS = 24 * 60 * 60 * 1000;
/** Status videos kept in memory at once; the rest are read again from disk. */
const MAX_LOADED_STATUS_VIDEOS = 6;

const isVideoData = (src?: string | null) => Boolean(src?.startsWith("data:video/"));

/** The status list comes without stored videos: keep the ones already opened. */
function keepLoadedStatusMedia(prev: StatusItem[], list: StatusItem[]): StatusItem[] {
  const loaded = new Map(prev.map((s) => [s.id, s.media_data_url]));
  return list.map((s) => {
    const before = loaded.get(s.id);
    const keep = isVideoData(before)
      ? !isVideoData(s.media_data_url)
      : (before?.length ?? 0) > (s.media_data_url?.length ?? 0);
    return keep ? { ...s, media_data_url: before } : s;
  });
}

function withoutExpired(list: StatusItem[]): StatusItem[] {
  const oldest = Date.now() - STATUS_LIFETIME_MS;
  return list.some((s) => toMs(s.timestamp) <= oldest)
    ? list.filter((s) => toMs(s.timestamp) > oldest)
    : list;
}

function withSelfPreview(text: string): string {
  return text.startsWith("Tú: ") ? text : `Tú: ${text}`;
}

/** The list entry of a chat after sending a message there. */
function afterSending(chat: ChatSummary, preview: string, sent: ChatMessage): ChatSummary {
  return {
    ...chat,
    last_message: withSelfPreview(preview),
    timestamp: sent.timestamp,
    last_status: sent.receipt_status ?? "sent",
  };
}

/** A shorter picture is only the preview that travels with the message. */
const PREVIEW_LENGTH = 16_000;

/** The full picture of a message as a file, downloaded when the chat only has its preview. */
async function pictureOf(msg: ChatMessage): Promise<File> {
  const small = (msg.media_data_url?.length ?? 0) < PREVIEW_LENGTH;
  const full = !small ? msg : await downloadMessageMedia(msg.chat_jid, msg.id).catch((err) => {
    if (msg.media_data_url) return msg;
    throw err;
  });
  const [head, data] = (full.media_data_url ?? "").split(",");
  if (!data) throw new Error("No se pudo descargar la imagen.");
  const mime = /^data:([^;]+)/.exec(head)?.[1] ?? "image/jpeg";
  const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
  return new File([bytes], `imagen.${mime.split("/")[1].replace("jpeg", "jpg")}`, { type: mime });
}

export function App() {
  const [theme, setTheme] = useState<ThemeChoice>(readInitialTheme);
  const [accent, setAccent] = useState<AccentId>(readInitialAccent);
  const [cristal, setCristal] = useState(readCristal);
  const [cristalImage, setCristalImage] = useState(readCristalImage);
  const [largeText, setLargeText] = useState(() => readFlag(STORAGE_LARGE_TEXT, false));
  const [showPreviews, setShowPreviews] = useState(() => readFlag(STORAGE_PREVIEWS, true));
  const [systemDark, setSystemDark] = useState(systemPrefersDark);
  const glassStyle: GlassStyle = "regular";
  const [reduceMotion, setReduceMotion] = useState<boolean>(() => {
    try {
      return localStorage.getItem(STORAGE_REDUCE_MOTION) === "1";
    } catch {
      return false;
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_REDUCE_MOTION, reduceMotion ? "1" : "0");
    } catch {
      // ignore
    }
  }, [reduceMotion]);
  const [activeTab, setActiveTab] = useState<NavTab>("chats");
  const [updateAvailable, setUpdateAvailable] = useState(() => foundUpdate() !== null);
  useEffect(() => onUpdateFound(() => setUpdateAvailable(foundUpdate() !== null)), []);

  const [session, setSession] = useState<SessionSnapshot>({
    status: "connecting",
    qr_code: null,
  });
  const [retrying, setRetrying] = useState(false);
  const [catchUp, setCatchUp] = useState<CatchUpPayload | null>(null);
  // Once inside, a brief loss of connection does not take the chats away.
  const [entered, setEntered] = useState(false);
  const [showChatsSignal, setShowChatsSignal] = useState(0);

  const [chats, setChats] = useState<ChatSummary[]>([]);
  const [selectedJid, setSelectedJid] = useState<string | null>(null);
  const [chatFilter, setChatFilter] = useState<ChatFilter>("all");

  const [messagesByChat, setMessagesByChat] = useState<Record<string, ChatMessage[]>>({});
  const [loadingMessages, setLoadingMessages] = useState(false);
  const [loadingOlderMessages, setLoadingOlderMessages] = useState(false);
  const [fetchingPhoneHistory, setFetchingPhoneHistory] = useState(false);
  const [emptyHistoryNoteByChat, setEmptyHistoryNoteByChat] = useState<Record<string, boolean>>({});
  const [hasMoreLocalByChat, setHasMoreLocalByChat] = useState<Record<string, boolean>>({});
  const [presenceByChat, setPresenceByChat] = useState<Record<string, ChatPresence>>({});
  const [sending, setSending] = useState(false);

  const chatsRef = useRef(chats);
  chatsRef.current = chats;
  const messagesByChatRef = useRef(messagesByChat);
  const autoHistoryRequestedRef = useRef<Set<string>>(new Set());
  const fetchPhoneHistoryRef = useRef<((chatJid: string) => Promise<void>) | null>(null);
  messagesByChatRef.current = messagesByChat;
  const selectedJidRef = useRef(selectedJid);
  selectedJidRef.current = selectedJid;
  const activeTabRef = useRef(activeTab);
  activeTabRef.current = activeTab;
  const chimedMsgIdsRef = useRef<Set<string>>(new Set());
  const loadingOlderRef = useRef(false);
  const typingTimersRef = useRef<Map<string, number>>(new Map());
  const [showGlobalSearch, setShowGlobalSearch] = useState(false);

  const [statuses, setStatuses] = useState<StatusItem[]>([]);
  const [calls, setCalls] = useState<CallRecord[]>([]);
  const [selectedChannelJid, setSelectedChannelJid] = useState<string | null>(null);
  const [loadingChannelMessages, setLoadingChannelMessages] = useState(false);
  const [activeCall, setActiveCall] = useState<ActiveCallSession | null>(null);
  const activeCallRef = useRef(activeCall);
  activeCallRef.current = activeCall;
  // Someone else calling during a call.
  const [waitingCall, setWaitingCall] = useState<ActiveCallSession | null>(null);
  const waitingCallRef = useRef(waitingCall);
  waitingCallRef.current = waitingCall;
  const settleWaiting = useRef<(accept: boolean) => Promise<void>>(async () => {});
  const answerFromPopup = useRef<(callId: string, accept: boolean) => void>(() => {});
  const [starredMessages, setStarredMessages] = useState<ChatMessage[]>([]);
  const [savedStickers, setSavedStickers] = useState<SavedSticker[]>([]);
  /** Whose statuses were opened from the picture of their chat. */
  const [statusAuthorJid, setStatusAuthorJid] = useState<string | null>(null);
  const [profileChatJid, setProfileChatJid] = useState<string | null>(null);
  const [searchTarget, setSearchTarget] = useState<{ jid: string; id: string } | null>(null);
  const [searchFocusSignal, setSearchFocusSignal] = useState(0);
  const [draftPrefill, setDraftPrefill] = useState<DraftPrefill | null>(null);
  const draftsByChat = useRef(new Map<string, string>());
  const [pendingPrivateReply, setPendingPrivateReply] = useState<{ jid: string; message: ChatMessage } | null>(null);
  const [externalDroppedFiles, setExternalDroppedFiles] = useState<{
    jid: string;
    files: File[];
  } | null>(null);

  // Persist appearance preferences
  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_THEME, theme);
      localStorage.setItem(STORAGE_ACCENT, accent);
      localStorage.setItem(STORAGE_LARGE_TEXT, largeText ? "1" : "0");
      localStorage.setItem(STORAGE_PREVIEWS, showPreviews ? "1" : "0");
    } catch {
      // ignore storage errors
    }
  }, [theme, accent, largeText, showPreviews]);
  useEffect(() => saveCristal(cristal), [cristal]);
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const query = window.matchMedia("(prefers-color-scheme: dark)");
    const update = () => setSystemDark(query.matches);
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);

  // Pause decorative animations whenever the window/tab is hidden to save GPU/CPU
  useEffect(() => {
    const syncVisibility = () => {
      document.documentElement.classList.toggle("window-hidden", document.hidden);
    };
    syncVisibility();
    document.addEventListener("visibilitychange", syncVisibility);
    return () => {
      document.removeEventListener("visibilitychange", syncVisibility);
      document.documentElement.classList.remove("window-hidden");
    };
  }, []);

  // When the window comes back to the foreground, mark the open chat as read: messages that
  // arrived while it was hidden were intentionally left unread until the user could see them.
  useEffect(() => {
    const markVisibleChatRead = () => {
      if (document.hidden || isLocked() || activeTabRef.current !== "chats") return;
      const jid = selectedJidRef.current;
      if (!jid) return;
      const chat = chatsRef.current.find((c) => c.jid === jid);
      if (!chat || chat.unread <= 0) return;
      void markChatRead(jid)
        .then(() => {
          setChats((prev) => prev.map((c) => (c.jid === jid ? { ...c, unread: 0 } : c)));
        })
        .catch(() => {});
    };
    document.addEventListener("visibilitychange", markVisibleChatRead);
    window.addEventListener("focus", markVisibleChatRead);
    return () => {
      document.removeEventListener("visibilitychange", markVisibleChatRead);
      window.removeEventListener("focus", markVisibleChatRead);
    };
  }, []);

  useEffect(() => {
    const update = () => {
      document.documentElement.toggleAttribute("data-private",
        localStorage.getItem("glassapp.privacy") === "1" && (!document.hasFocus() || document.hidden));
    };
    update();
    window.addEventListener("blur", update);
    window.addEventListener("focus", update);
    document.addEventListener("visibilitychange", update);
    return () => {
      window.removeEventListener("blur", update);
      window.removeEventListener("focus", update);
      document.removeEventListener("visibilitychange", update);
    };
  }, []);

  // Global Ctrl+K / Cmd+K shortcut for Spotlight Search
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setShowGlobalSearch((prev) => !prev);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const loadWorkspaceData = useCallback(async () => {
    try {
      const chatList = await listChats();
      setChats(chatList);
      setSelectedJid(
        (prev) =>
          prev ??
          chatList.find((c) => !c.archived && !isChannel(c))?.jid ??
          chatList.find((c) => !isChannel(c))?.jid ??
          null
      );
      setSelectedChannelJid(
        (prev) => prev ?? chatList.find((c) => isChannel(c))?.jid ?? null
      );
    } catch (err) {
      console.error("Failed to load chats:", err);
    } finally {
    }

    // Load secondary workspace collections concurrently in the background
    void Promise.all([
      listStatuses()
        .then((statusList) => setStatuses((prev) => keepLoadedStatusMedia(prev, statusList)))
        .catch((err) => console.error("Failed to load statuses:", err)),
      listStarredMessages()
        .then((starredList) => setStarredMessages(starredList))
        .catch((err) => console.error("Failed to load starred messages:", err)),
      listSavedStickers()
        .then((stickerList) => setSavedStickers(stickerList))
        .catch(() => setSavedStickers([])),
      listCalls()
        .then((callList) => setCalls(callList))
        .catch(() => setCalls([])),
    ]);
  }, []);

  // Boot session + subscribe to live Tauri events
  useEffect(() => {
    let active = true;
    let cleanup: (() => void) | null = null;

    const init = async () => {
      try {
        cleanup = await subscribeWhatsAppEvents({
          onStatus: (snapshot) => {
            if (!active) return;
            if (snapshot.status === "connected") selectWorkspace(localStorage, snapshot.self_jid);
            setSession((prev) => ({
              ...prev,
              ...snapshot,
              qr_code: snapshot.qr_code ?? (snapshot.status === "qr" ? prev.qr_code : null),
            }));
          },
          onQr: ({ qr }) => {
            if (!active) return;
            setSession((prev) => ({
              ...prev,
              status: "qr",
              qr_code: qr,
              error: null,
            }));
          },
          onCatchUp: (payload) => {
            if (active) setCatchUp(payload);
          },
          onChatUpdated: (updated) => {
            if (!active) return;
            // While the first sync runs, the open chat can be shown before its messages
            // arrive: reload it once its history lands.
            if (
              updated.jid === selectedJidRef.current &&
              (messagesByChatRef.current[updated.jid] ?? []).length === 0
            ) {
              void getMessages(updated.jid, PAGE_SIZE)
                .then((list) => {
                  if (!active || list.length === 0) return;
                  setMessagesByChat((prev) =>
                    (prev[updated.jid] ?? []).length > 0 ? prev : { ...prev, [updated.jid]: list }
                  );
                  setHasMoreLocalByChat((prev) => ({
                    ...prev,
                    [updated.jid]: list.length >= PAGE_SIZE,
                  }));
                })
                .catch(() => {});
            }
            setChats((prev) => {
              const idx = prev.findIndex((c) => c.jid === updated.jid);
              if (idx === -1) return [updated, ...prev];
              const next = [...prev];
              next[idx] = { ...next[idx], ...updated };
              return next;
            });
          },
          onMessage: (msg) => {
            if (!active) return;

            // Incoming message immediately ends typing/recording indicator for that chat
            if (!msg.from_me) {
              const existingTimer = typingTimersRef.current.get(msg.chat_jid);
              if (existingTimer !== undefined) {
                window.clearTimeout(existingTimer);
                typingTimersRef.current.delete(msg.chat_jid);
              }
              setPresenceByChat((prev) => endActivity(prev, msg.chat_jid));
            }

            const existingList = messagesByChatRef.current[msg.chat_jid] ?? [];
            const isNew =
              !existingList.some((m) => m.id === msg.id) &&
              !chimedMsgIdsRef.current.has(msg.id);
            const isRecent = Math.abs(Date.now() - toMs(msg.timestamp)) <= 90_000;
            const targetChat = chatsRef.current.find((c) => c.jid === msg.chat_jid);
            const isSilenced =
              Boolean(targetChat?.archived) ||
              Boolean(targetChat?.muted) ||
              Boolean(targetChat && isChannel(targetChat)) ||
              msg.chat_jid.endsWith("@newsletter") ||
              msg.chat_jid.endsWith("@broadcast");

            if (!msg.from_me && isNew && isRecent && !isSilenced) {
              chimedMsgIdsRef.current.add(msg.id);
              playMessageChime();

              // A Windows notification, unless the person is looking at this chat
              const isViewingThisChat =
                document.hasFocus() &&
                !isLocked() &&
                msg.chat_jid === selectedJidRef.current &&
                activeTabRef.current === "chats";

              if (!isViewingThisChat && areNotificationsEnabled()) {
                const chatName =
                  targetChat?.name ||
                  msg.sender_name ||
                  msg.chat_jid.split("@")[0] ||
                  "GlassApp";
                const previewText =
                  msg.text?.trim() ||
                  msg.file_name ||
                  (msg.kind === "image"
                    ? "📷 Imagen"
                    : msg.kind === "video"
                      ? "🎥 Video"
                      : msg.kind === "audio"
                        ? "🎤 Nota de voz"
                        : msg.kind === "sticker" || msg.kind === "audio_sticker"
                          ? "✨ Sticker"
                          : msg.kind === "location"
                            ? "📍 Ubicación"
                            : msg.kind === "contact"
                              ? "👤 Contacto"
                              : "Nuevo mensaje");
                const privateMode = isLocked() || localStorage.getItem("glassapp.privacy") === "1";
                const title = privateMode ? "GlassApp" : chatName;
                const body = privateMode ? "Nuevo mensaje" : previewText;
                const icon = privateMode ? null : targetChat?.avatar_url ?? null;
                void notifyMessage({ chat_jid: msg.chat_jid, title, text: body, avatar_url: icon })
                  .catch((err) => console.error("Failed to show a notification:", err));
              }
            }

            // Auto-read incoming messages when the user is actively viewing this chat
            if (
              !msg.from_me &&
              msg.chat_jid === selectedJidRef.current &&
              activeTabRef.current === "chats" &&
              !document.hidden &&
              !isLocked()
            ) {
              void markChatRead(msg.chat_jid).catch(() => {});
              setChats((prev) =>
                prev.map((c) => (c.jid === msg.chat_jid ? { ...c, unread: 0 } : c))
              );
            }

            setEmptyHistoryNoteByChat((prev) => {
              if (!prev[msg.chat_jid]) return prev;
              const next = { ...prev };
              delete next[msg.chat_jid];
              return next;
            });

            setMessagesByChat((prev) => {
              const list = prev[msg.chat_jid] ?? [];
              const idx = list.findIndex((m) => m.id === msg.id);
              let next: ChatMessage[];
              if (idx !== -1) {
                next = [...list];
                next[idx] = { ...next[idx], ...msg };
              } else {
                next = [...list, msg];
              }
              next.sort((a, b) => a.timestamp - b.timestamp);
              return { ...prev, [msg.chat_jid]: next };
            });
          },
          onPresence: (payload) => {
            if (!active) return;
            const chatJid = payload.chat_jid;
            const prevTimer = typingTimersRef.current.get(chatJid);
            if (prevTimer !== undefined && payload.status !== "online") {
              window.clearTimeout(prevTimer);
              typingTimersRef.current.delete(chatJid);
            }

            setPresenceByChat((prev) => applyPresence(prev, payload));
            if (payload.status === "typing" || payload.status === "recording") {
              // WhatsApp repeats this while the person keeps typing.
              const timerId = window.setTimeout(() => {
                typingTimersRef.current.delete(chatJid);
                setPresenceByChat((prev) => endActivity(prev, chatJid));
              }, 25_000);
              typingTimersRef.current.set(chatJid, timerId);
            }
          },
          onStatusStory: (story) => {
            if (!active) return;
            setStatuses((prev) => {
              const idx = prev.findIndex((s) => s.id === story.id);
              if (idx === -1) return [story, ...prev];
              const next = [...prev];
              next[idx] = keepLoadedStatusMedia([prev[idx]], [story])[0];
              return next;
            });
          },
          onStatusDeleted: (id) => {
            if (active) setStatuses((prev) => prev.filter((s) => s.id !== id));
          },
          onStatusViewed: (ids) => {
            if (!active) return;
            const seen = new Set(ids);
            setStatuses((prev) =>
              prev.map((s) => (seen.has(s.id) && !s.viewed ? { ...s, viewed: true } : s))
            );
          },
          onMessageRemoved: ({ chat_jid, message_id }) => {
            if (!active) return;
            setMessagesByChat((prev) => {
              const list = prev[chat_jid];
              if (!list?.some((m) => m.id === message_id)) return prev;
              return { ...prev, [chat_jid]: list.filter((m) => m.id !== message_id) };
            });
          },
          onChatCleared: (chatJid) => {
            if (!active) return;
            // Messages newer than the clearing stay, so the chat is read again.
            void getMessages(chatJid, PAGE_SIZE)
              .then((list) => {
                if (active) setMessagesByChat((prev) => ({ ...prev, [chatJid]: list }));
              })
              .catch((err) => console.error("Failed to reload a cleared chat:", err));
          },
          onStarredUpdated: () => {
            if (!active) return;
            void listStarredMessages()
              .then((list) => {
                if (active) setStarredMessages(list);
              })
              .catch((err) => console.error("Failed to refresh starred messages:", err));
          },
          onStickersUpdated: () => {
            if (!active) return;
            void listSavedStickers()
              .then((list) => {
                if (active) setSavedStickers(list);
              })
              .catch((err) => console.error("Failed to refresh saved stickers:", err));
          },
          onStatusesUpdated: () => {
            if (!active) return;
            void listStatuses()
              .then((list) => {
                if (active) setStatuses((prev) => keepLoadedStatusMedia(prev, list));
              })
              .catch((err) => {
                console.error("Failed to refresh statuses:", err);
              });
          },
          onReceipt: (payload) => {
            if (!active || !payload?.chat_jid || !payload.message_ids?.length) return;
            const rank: Record<ReceiptStatus, number> = {
              sent: 1,
              delivered: 2,
              read: 3,
            };
            const idSet = new Set(payload.message_ids);
            const upTo = payload.up_to_ts;
            const nextRank = rank[payload.status] ?? 0;
            setMessagesByChat((prev) => {
              let out = prev;
              for (const [jid, list] of Object.entries(prev)) {
                if (!list || list.length === 0) continue;
                const sameChat = jid === payload.chat_jid;
                let changed = false;
                const next = list.map((m) => {
                  const hit =
                    idSet.has(m.id) ||
                    (sameChat && upTo != null && m.from_me && m.timestamp <= upTo);
                  if (!hit || !m.from_me) return m;
                  const curRank = m.receipt_status ? rank[m.receipt_status] : 0;
                  if (nextRank <= curRank) return m;
                  changed = true;
                  return { ...m, receipt_status: payload.status };
                });
                if (changed) out = { ...out, [jid]: next };
              }
              return out;
            });
          },
          onChatsReloaded: () => {
            if (!active) return;
            void listChats()
              .then((list) => {
                if (!active) return;
                setChats(list);
                setSelectedChannelJid(
                  (prev) => prev ?? list.find((c) => isChannel(c))?.jid ?? null
                );
              })
              .catch((err) => {
                console.error("Failed to reload chats:", err);
              });
          },
          onCallsUpdated: () => {
            if (!active) return;
            void listCalls()
              .then((list) => {
                if (active) setCalls(list);
              })
              .catch((err) => {
                console.error("Failed to refresh calls:", err);
              });
          },
          onCallState: (payload) => {
            if (!active || !payload?.call_id) return;
            setActiveCall((prev) => {
              if (!prev || prev.callId !== payload.call_id) return prev;
              if (payload.state === "connected") {
                return { ...prev, mode: "active", connectedAt: prev.connectedAt ?? Date.now(), failure: null };
              }
              return {
                ...prev,
                failure: payload.message || "No se pudo conectar el audio de la llamada",
              };
            });
          },
          onCallIncoming: (payload) => {
            if (!active || !payload?.peer_jid) return;
            const existing = chatsRef.current.find((c) => c.jid === payload.peer_jid);
            const next: ActiveCallSession = {
              callId: payload.call_id,
              mode: "incoming",
              peerJid: payload.peer_jid,
              peerName:
                payload.peer_name ||
                existing?.name ||
                payload.peer_jid.split("@")[0] ||
                "Contacto",
              peerAvatarUrl: payload.peer_avatar_url ?? existing?.avatar_url ?? null,
              avatarHue: existing?.avatar_hue,
              isVideo: Boolean(payload.is_video),
            };
            const busy = activeCallRef.current;
            if (!busy || busy.failure || busy.callId === next.callId) {
              if (busy?.mode !== "active" || busy.failure) setActiveCall(next);
              return;
            }
            const waiting = waitingCallRef.current;
            if (waiting && waiting.callId !== next.callId) {
              notify(`${next.peerName} también te está llamando. Contesta en el teléfono.`);
              return;
            }
            setWaitingCall(next);
          },
          onCallAnswer: (payload) => {
            if (!active || !payload?.call_id) return;
            answerFromPopup.current(payload.call_id, payload.accept);
          },
          onCallVideo: (payload) => {
            if (active) window.dispatchEvent(new CustomEvent("glassapp:call-video", { detail: payload }));
          },
          onNoticeOpen: (chatJid) => {
            if (active) handleSelectChat(chatJid);
          },
          onCallAction: (action) => {
            if (!active) return;
            if (action === "swap" || action === "decline") void settleWaiting.current(action === "swap");
            else window.dispatchEvent(new CustomEvent("glassapp:call-action", { detail: action }));
          },
          onCallEnded: (payload) => {
            if (!active) return;
            const endedId = payload?.call_id ?? null;
            if (endedId) setWaitingCall((prev) => (prev?.callId === endedId ? null : prev));
            setActiveCall((prev) => {
              if (!prev) return null;
              // Only close the overlay for the call that actually ended.
              if (endedId && prev.callId) {
                return endedId === prev.callId ? null : prev;
              }
              // Without an id we can only safely dismiss a ringing incoming call.
              return prev.mode === "incoming" && !endedId ? null : prev;
            });
            void listCalls()
              .then((list) => {
                if (active) setCalls(list);
              })
              .catch(() => {});
          },
        });

        if (!active) {
          cleanup();
          return;
        }
        const initial = await getSessionState();
        if (!active) return;
        if (initial.status === "connected") selectWorkspace(localStorage, initial.self_jid);
        setSession(initial);

        if (initial.status !== "connected") {
          await startWhatsApp();
        }
      } catch (err) {
        if (!active) return;
        setSession((prev) => ({
          ...prev,
          status: "disconnected",
          error: err instanceof Error ? err.message : String(err),
        }));
      }
    };

    void init();

    return () => {
      active = false;
      cleanup?.();
      for (const timerId of typingTimersRef.current.values()) {
        window.clearTimeout(timerId);
      }
      typingTimersRef.current.clear();
    };
  }, []);

  const linked = Boolean(session.self_jid) && !session.error;
  useEffect(() => {
    if (!linked) {
      setEntered(false);
      setCatchUp(null);
      return;
    }
    if (entered || session.status !== "connected") return;
    // WhatsApp says right after connecting whether something is waiting.
    const wait = !isTauriEnv() ? 0 : !catchUp ? 1500 : catchUp.done ? 350 : 45_000;
    const timer = window.setTimeout(() => setEntered(true), wait);
    return () => window.clearTimeout(timer);
  }, [linked, entered, session.status, catchUp === null, catchUp?.done]);

  // Load chats, statuses & starred messages whenever connected
  useEffect(() => {
    if (session.status === "connected") {
      void loadWorkspaceData();
    }
  }, [session.status, loadWorkspaceData]);

  // WhatsApp does not announce contacts blocked on the phone: look when coming back to the
  // window and every few minutes.
  useEffect(() => {
    if (session.status !== "connected") return;
    let last = 0;
    const refresh = () => {
      if (Date.now() - last < 30_000) return;
      last = Date.now();
      void refreshPhoneState().catch((err) => console.error("Failed to refresh phone state:", err));
    };
    const timer = window.setInterval(refresh, 3 * 60_000);
    window.addEventListener("focus", refresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
    };
  }, [session.status]);

  // Statuses disappear 24 hours after they were posted, also while the app stays open.
  useEffect(() => {
    const timer = window.setInterval(() => setStatuses(withoutExpired), 60_000);
    return () => window.clearInterval(timer);
  }, []);

  // Load messages when selected chat changes
  useEffect(() => {
    if (session.status !== "connected" || !selectedJid) return;

    let cancelled = false;
    const fetchChatMessages = async () => {
      setLoadingMessages(true);
      try {
        const list = await getMessages(selectedJid, PAGE_SIZE);
        if (cancelled) return;
        setMessagesByChat((prev) => ({ ...prev, [selectedJid]: list }));
        // A short first page means there is nothing older stored locally.
        setHasMoreLocalByChat((prev) => ({
          ...prev,
          [selectedJid]: list.length >= PAGE_SIZE,
        }));

        // History is only asked from the phone on an explicit click: each request shows a
        // sync notice on the phone.

        const chat = chats.find((c) => c.jid === selectedJid);
        if (chat && chat.unread > 0) {
          await markChatRead(selectedJid);
          if (!cancelled) {
            setChats((prev) =>
              prev.map((c) => (c.jid === selectedJid ? { ...c, unread: 0 } : c))
            );
          }
        }
      } catch (err) {
        console.error("Failed to fetch messages:", err);
      } finally {
        if (!cancelled) setLoadingMessages(false);
      }
    };

    void fetchChatMessages();
    return () => {
      cancelled = true;
    };
  }, [selectedJid, session.status]);

  // Load messages when active channel changes in Channels view
  useEffect(() => {
    if (session.status !== "connected" || activeTab !== "channels" || !selectedChannelJid) {
      return;
    }
    let cancelled = false;
    const fetchChannelMessages = async () => {
      setLoadingChannelMessages(true);
      try {
        const list = await getMessages(selectedChannelJid, 80);
        if (cancelled) return;
        setMessagesByChat((prev) => ({ ...prev, [selectedChannelJid]: list }));

        const ch = chatsRef.current.find((c) => c.jid === selectedChannelJid);
        if (ch && ch.unread > 0) {
          await markChatRead(selectedChannelJid);
          if (!cancelled) {
            setChats((prev) =>
              prev.map((c) => (c.jid === selectedChannelJid ? { ...c, unread: 0 } : c))
            );
          }
        }
      } catch (err) {
        console.error("Failed to fetch channel messages:", err);
      } finally {
        if (!cancelled) setLoadingChannelMessages(false);
      }
    };
    void fetchChannelMessages();
    return () => {
      cancelled = true;
    };
  }, [activeTab, selectedChannelJid, session.status]);

  // Subscribe to real-time WhatsApp presence for non-group, non-channel chats
  useEffect(() => {
    if (session.status !== "connected" || !selectedJid) return;
    const chat = chatsRef.current.find((c) => c.jid === selectedJid);
    const isGrp = Boolean(chat?.is_group || selectedJid.endsWith("@g.us"));
    const isCh = Boolean(
      (chat && isChannel(chat)) ||
        selectedJid.endsWith("@newsletter") ||
        selectedJid.endsWith("@broadcast")
    );
    if (isGrp || isCh) return;
    void subscribeChatPresence(selectedJid).catch((err) => {
      console.error("Failed to subscribe chat presence:", err);
    });
  }, [selectedJid, session.status]);

  const handleLoadOlderMessages = useCallback(async (chatJid: string): Promise<number> => {
    if (loadingOlderRef.current) return 0;
    const current = messagesByChatRef.current[chatJid] ?? [];
    if (current.length === 0) return 0;

    let oldestTimestamp = current[0].timestamp;
    for (const m of current) {
      if (m.timestamp < oldestTimestamp) oldestTimestamp = m.timestamp;
    }

    loadingOlderRef.current = true;
    setLoadingOlderMessages(true);
    try {
      const older = await getMessages(chatJid, PAGE_SIZE, oldestTimestamp, current.find(m => m.timestamp === oldestTimestamp)?.id);
      if (older.length > 0) {
        setMessagesByChat((prev) => {
          const existing = prev[chatJid] ?? [];
          const existingIds = new Set(existing.map((m) => m.id));
          const uniqueOlder = older.filter((m) => !existingIds.has(m.id));
          if (uniqueOlder.length === 0) return prev;
          const merged = [...uniqueOlder, ...existing].sort(
            (a, b) => a.timestamp - b.timestamp
          );
          return { ...prev, [chatJid]: merged };
        });
        setHasMoreLocalByChat((prev) => ({
          ...prev,
          [chatJid]: older.length >= PAGE_SIZE,
        }));
        return older.length;
      }

      // Nothing older is stored locally: from here on the single "load older" control asks
      // the phone for history instead.
      setHasMoreLocalByChat((prev) => ({ ...prev, [chatJid]: false }));
      return 0;
    } catch (err) {
      console.error("Failed to load older messages:", err);
      return 0;
    } finally {
      loadingOlderRef.current = false;
      setLoadingOlderMessages(false);
    }
  }, []);

  const handleFetchPhoneHistory = useCallback(async (chatJid: string): Promise<void> => {
    setFetchingPhoneHistory(true);
    setEmptyHistoryNoteByChat((prev) => {
      if (!prev[chatJid]) return prev;
      const next = { ...prev };
      delete next[chatJid];
      return next;
    });
    try {
      const existing = messagesByChatRef.current[chatJid] ?? [];
      const beforeCount = existing.length;
      const oldestBefore = existing.reduce<number | null>(
        (min, m) => (min === null || m.timestamp < min ? m.timestamp : min),
        null
      );
      try {
        await resyncChatHistory(chatJid);
      } catch (err) {
        console.error("Failed to request phone chat history:", err);
      }

      const mergeFetched = (fetched: ChatMessage[]) => {
        if (fetched.length === 0) return;
        setMessagesByChat((prev) => {
          const existing = prev[chatJid] ?? [];
          const byId = new Map<string, ChatMessage>();
          for (const m of existing) byId.set(m.id, m);
          for (const m of fetched) {
            const cur = byId.get(m.id);
            byId.set(m.id, cur ? { ...cur, ...m } : m);
          }
          const merged = Array.from(byId.values()).sort(
            (a, b) => a.timestamp - b.timestamp
          );
          return { ...prev, [chatJid]: merged };
        });
        setHasMoreLocalByChat((prev) => ({ ...prev, [chatJid]: fetched.length >= PAGE_SIZE }));
      };

      // The phone answers asynchronously: poll for up to ~12s. When the chat already has
      // messages, look for ones older than what is on screen (the newest page would not
      // show them).
      let receivedHistory = false;
      for (const delayMs of [1500, 2000, 2500, 3000, 3000]) {
        await new Promise((r) => window.setTimeout(r, delayMs));
        try {
          // Older messages land before what is on screen; a chat that only held notices
          // is asked from "now", so its answer shows up in the newest page instead.
          const older =
            oldestBefore === null ? [] : await getMessages(chatJid, PAGE_SIZE, oldestBefore, existing.find(m => m.timestamp === oldestBefore)?.id);
          const newest = await getMessages(chatJid, PAGE_SIZE);
          const known = new Set(existing.map((m) => m.id));
          const newestAdded = newest.filter((m) => !known.has(m.id));
          if (older.length > 0) mergeFetched(older);
          if (newestAdded.length > 0) mergeFetched(newest);
          const gotHistory = older.length > 0 || newestAdded.length > 0;
          if (gotHistory) {
            receivedHistory = true;
            break;
          }
        } catch (err) {
          console.error("Failed to refresh messages after phone history resync:", err);
        }
      }

      if (!receivedHistory) {
        setEmptyHistoryNoteByChat((prev) => ({ ...prev, [chatJid]: true }));
      }
    } finally {
      setFetchingPhoneHistory(false);
    }
  }, []);
  fetchPhoneHistoryRef.current = handleFetchPhoneHistory;

  const isChannelTarget = (jid: string) =>
    jid.endsWith("@newsletter") || jid.endsWith("@broadcast") ||
    chatsRef.current.some(c => c.jid === jid && isChannel(c));

  const handleSelectChat = (jid: string, messageId?: string) => {
    setSearchTarget(messageId ? { jid, id: messageId } : null);
    if (isChannelTarget(jid)) {
      setSelectedChannelJid(jid);
      setActiveTab("channels");
      return;
    }
    setSelectedJid(jid);
    setActiveTab("chats");
  };

  const handleSendMessage = async (text: string, quotedId?: string | null) => {
    if (!selectedJid) return;
    setSending(true);
    try {
      const sent = await sendTextMessage(selectedJid, text, quotedId ?? null);
      setMessagesByChat((prev) => {
        const list = prev[selectedJid] ?? [];
        if (list.some((m) => m.id === sent.id)) return prev;
        return { ...prev, [selectedJid]: [...list, sent] };
      });
      setChats((prev) =>
        prev.map((c) =>
          c.jid === selectedJid
            ? afterSending(c, text, sent)
            : c
        )
      );
    } catch (err) {
      console.error("Failed to send message:", err);
      throw err;
    } finally {
      setSending(false);
    }
  };

  const handleSendFileMessage = async (
    fileName: string,
    mime: string,
    dataBase64: string,
    caption?: string
  ): Promise<ChatMessage | null> => {
    if (!selectedJid || isChannelTarget(selectedJid)) return null;
    const sent = await sendFileMessage(selectedJid, fileName, mime, dataBase64, caption);
    setMessagesByChat((prev) => {
      const list = prev[selectedJid] ?? [];
      if (list.some((m) => m.id === sent.id)) return prev;
      return { ...prev, [selectedJid]: [...list, sent] };
    });
    const previewLabel =
      caption?.trim() ||
      (mime.startsWith("image/")
        ? "📷 Imagen"
        : mime.startsWith("video/")
          ? "🎥 Video"
          : mime.startsWith("audio/")
            ? "🎵 Audio"
            : `📎 ${fileName}`);
    setChats((prev) =>
      prev.map((c) =>
        c.jid === selectedJid
          ? afterSending(c, previewLabel, sent)
          : c
      )
    );
    return sent;
  };

  const handleSendVoiceNote = async (
    mime: string,
    dataBase64: string,
    durationSecs: number
  ): Promise<ChatMessage | null> => {
    if (!selectedJid) return null;
    const sent = await sendVoiceNote(selectedJid, mime, dataBase64, durationSecs);
    setMessagesByChat((prev) => {
      const list = prev[selectedJid] ?? [];
      if (list.some((m) => m.id === sent.id)) return prev;
      return { ...prev, [selectedJid]: [...list, sent] };
    });
    setChats((prev) =>
      prev.map((c) =>
        c.jid === selectedJid
          ? afterSending(c, "🎤 Nota de voz", sent)
          : c
      )
    );
    return sent;
  };

  const handleMessageUpdated = useCallback((updated: ChatMessage) => {
    setMessagesByChat((prev) => {
      const list = prev[updated.chat_jid];
      if (!list) return prev;
      const idx = list.findIndex((m) => m.id === updated.id);
      if (idx === -1) return prev;
      const next = [...list];
      next[idx] = { ...next[idx], ...updated };
      return { ...prev, [updated.chat_jid]: next };
    });
  }, []);

  const handleToggleStar = async (chatJid: string, messageId: string) => {
    try {
      const nextStarred = await toggleStarMessage(chatJid, messageId);
      setMessagesByChat((prev) => {
        const list = prev[chatJid];
        if (!list) return prev;
        return {
          ...prev,
          [chatJid]: list.map((m) =>
            m.id === messageId ? { ...m, starred: nextStarred } : m
          ),
        };
      });
      const updatedStarred = await listStarredMessages();
      setStarredMessages(updatedStarred);
    } catch (err) {
      console.error("Failed to toggle star:", err);
      notify(errorText(err, "No se pudo destacar el mensaje."));
    }
  };

  const handleMarkStatusViewed = useCallback(async (id: string) => {
    try {
      await markStatusViewed(id);
      setStatuses((prev) => prev.map((s) => (s.id === id ? { ...s, viewed: true } : s)));
    } catch (err) {
      console.error("Failed to mark status viewed:", err);
    }
  }, []);

  const loadedStatusVideosRef = useRef<string[]>([]);
  const handleDownloadStatusMedia = useCallback(
    async (statusId: string): Promise<StatusItem | null> => {
      try {
        const updated = await downloadStatusMedia(statusId);
        if (isVideoData(updated.media_data_url)) {
          loadedStatusVideosRef.current = [
            ...loadedStatusVideosRef.current.filter((id) => id !== updated.id),
            updated.id,
          ].slice(-MAX_LOADED_STATUS_VIDEOS);
        }
        const keep = new Set(loadedStatusVideosRef.current);
        setStatuses((prev) =>
          prev.map((s) => {
            if (s.id === updated.id) return { ...s, ...updated };
            return isVideoData(s.media_data_url) && !keep.has(s.id)
              ? { ...s, media_data_url: null }
              : s;
          })
        );
        return updated;
      } catch (err) {
        console.error("Failed to download status media:", err);
        return null;
      }
    },
    []
  );

  const handleReplyToStatus = useCallback(async (authorJid: string, text: string) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    const sent = await sendTextMessage(authorJid, trimmed);
    setMessagesByChat((prev) => {
      const list = prev[sent.chat_jid] ?? [];
      if (list.some((m) => m.id === sent.id)) return prev;
      return { ...prev, [sent.chat_jid]: [...list, sent] };
    });
    setChats((prev) =>
      prev.map((c) =>
        c.jid === sent.chat_jid
          ? afterSending(c, trimmed, sent)
          : c
      )
    );
  }, []);

  const handleRefreshStatuses = useCallback(async () => {
    try {
      const list = await listStatuses();
      setStatuses((prev) => keepLoadedStatusMedia(prev, list));
    } catch (err) {
      console.error("Failed to refresh statuses:", err);
    }
  }, []);

  const handleToggleMuteStatusAuthor = useCallback(
    async (authorJid: string, muted: boolean) => {
      try {
        await toggleMuteStatusAuthor(authorJid, muted);
        setStatuses((prev) =>
          prev.map((s) => (s.author_jid === authorJid ? { ...s, muted } : s))
        );
      } catch (err) {
        console.error("Failed to toggle mute status author:", err);
        notify(errorText(err, "No se pudo silenciar a este contacto."));
      }
    },
    []
  );

  const handleSendReaction = useCallback(
    async (chatJid: string, messageId: string, emoji: string) => {
      const currentList = messagesByChatRef.current[chatJid] ?? [];
      const targetMsg = currentList.find((m) => m.id === messageId);
      const alreadySameMine = Boolean(
        emoji &&
          targetMsg?.reactions?.some((r) => r.from_me && r.emoji === emoji)
      );
      const effectiveEmoji = alreadySameMine ? "" : emoji;

      // Optimistic local update for immediate reaction chip feedback
      setMessagesByChat((prev) => {
        const list = prev[chatJid];
        if (!list) return prev;
        return {
          ...prev,
          [chatJid]: list.map((m) => {
            if (m.id !== messageId) return m;
            const others = (m.reactions ?? []).filter((r) => !r.from_me);
            if (!effectiveEmoji) {
              return { ...m, reactions: others };
            }
            return {
              ...m,
              reactions: [
                ...others,
                {
                  emoji: effectiveEmoji,
                  sender_jid: session.self_jid || "me",
                  sender_name: session.self_name || "Tú",
                  from_me: true,
                },
              ],
            };
          }),
        };
      });

      try {
        await sendReaction(chatJid, messageId, effectiveEmoji);
      } catch (err) {
        console.error("Failed to send reaction:", err);
      }
    },
    [session.self_jid, session.self_name]
  );

  const handleEditMessage = useCallback(
    async (chatJid: string, messageId: string, newText: string) => {
      const trimmed = newText.trim();
      if (!trimmed) return;
      try {
        const updated = await editMessage(chatJid, messageId, trimmed);
        setMessagesByChat((prev) => {
          const list = prev[chatJid];
          if (!list) return prev;
          return {
            ...prev,
            [chatJid]: list.map((m) =>
              m.id === messageId
                ? { ...m, ...updated, text: updated.text ?? trimmed, edited: true }
                : m
            ),
          };
        });
      } catch (err) {
        console.error("Failed to edit message:", err);
        throw err;
      }
    },
    []
  );

  const handleRevokeMessage = useCallback(
    async (chatJid: string, messageId: string, forEveryone: boolean) => {
      try {
        await revokeMessage(chatJid, messageId, forEveryone);
        setMessagesByChat((prev) => {
          const list = prev[chatJid];
          if (!list) return prev;
          if (forEveryone) {
            return {
              ...prev,
              [chatJid]: list.map((m) =>
                m.id === messageId
                  ? {
                      ...m,
                      revoked: true,
                      text: null,
                      media_data_url: null,
                      audio_data_url: null,
                      reactions: [],
                    }
                  : m
              ),
            };
          }
          return {
            ...prev,
            [chatJid]: list.filter((m) => m.id !== messageId),
          };
        });
      } catch (err) {
        console.error("Failed to revoke message:", err);
        throw err;
      }
    },
    []
  );

  const handleRefreshStickers = useCallback(() => {
    void listSavedStickers()
      .then((list) => setSavedStickers(list))
      .catch((err) => console.error("Failed to refresh saved stickers:", err));
  }, []);

  const handleSaveSticker = useCallback(async (messageId: string) => {
    const saved = await saveSticker(messageId);
    setSavedStickers((prev) => {
      if (prev.some((s) => s.id === saved.id)) return prev;
      return [saved, ...prev];
    });
  }, []);

  const handleSendSavedSticker = useCallback(
    async (chatJid: string, stickerId: string) => {
      const sent = await sendSavedSticker(chatJid, stickerId);
      setMessagesByChat((prev) => {
        const list = prev[chatJid] ?? [];
        if (list.some((m) => m.id === sent.id)) return prev;
        return { ...prev, [chatJid]: [...list, sent] };
      });
      setChats((prev) =>
        prev.map((c) =>
          c.jid === chatJid
            ? afterSending(c, "Sticker", sent)
            : c
        )
      );
    },
    []
  );

  const handleDeleteSavedSticker = useCallback(async (id: string) => {
    try {
      await deleteSavedSticker(id);
      setSavedStickers((prev) => prev.filter((s) => s.id !== id));
    } catch (err) {
      console.error("Failed to delete sticker:", err);
      notify(errorText(err, "No se pudo quitar el sticker."));
    }
  }, []);

  /**
   * Apply a chat change locally right away and undo it if the backend call fails, so the
   * sidebar never shows a state (pinned, muted, archived…) that was not actually saved.
   */
  const optimisticChatUpdate = useCallback(
    async (
      chatJid: string,
      patch: Partial<ChatSummary>,
      persist: () => Promise<unknown>,
      label: string
    ) => {
      const before = chatsRef.current.find((c) => c.jid === chatJid);
      const previous: Partial<ChatSummary> = {};
      if (before) {
        for (const key of Object.keys(patch) as (keyof ChatSummary)[]) {
          (previous as Record<string, unknown>)[key] = before[key];
        }
      }
      setChats((prev) => prev.map((c) => (c.jid === chatJid ? { ...c, ...patch } : c)));
      try {
        await persist();
      } catch (err) {
        console.error(`Failed to ${label}:`, err);
        notify(errorText(err, "WhatsApp no aceptó el cambio."));
        if (before) {
          setChats((prev) =>
            prev.map((c) => (c.jid === chatJid ? { ...c, ...previous } : c))
          );
        }
      }
    },
    []
  );

  const handleTogglePinChat = useCallback(
    (chatJid: string, pinned: boolean) =>
      optimisticChatUpdate(chatJid, { pinned }, () => togglePinChat(chatJid, pinned), "toggle pin chat"),
    [optimisticChatUpdate]
  );

  const handleToggleArchiveChat = useCallback(
    (chatJid: string, archived: boolean) =>
      optimisticChatUpdate(
        chatJid,
        { archived },
        () => toggleArchiveChat(chatJid, archived),
        "toggle archive chat"
      ),
    [optimisticChatUpdate]
  );

  const handleToggleMuteChat = useCallback(
    (chatJid: string, muted: boolean) =>
      optimisticChatUpdate(chatJid, { muted }, () => toggleMuteChat(chatJid, muted), "toggle mute chat"),
    [optimisticChatUpdate]
  );

  const handleToggleUnreadChat = useCallback(
    (chatJid: string, unread: boolean) => {
      const current = chatsRef.current.find((c) => c.jid === chatJid);
      const nextUnread = unread ? Math.max(1, current?.unread ?? 0) : 0;
      return optimisticChatUpdate(
        chatJid,
        { unread: nextUnread },
        () => toggleUnreadChat(chatJid, unread),
        "toggle unread chat"
      );
    },
    [optimisticChatUpdate]
  );

  const handleToggleFavoriteChat = useCallback(
    (chatJid: string, favorite: boolean) =>
      optimisticChatUpdate(
        chatJid,
        { favorite },
        () => toggleFavoriteChat(chatJid, favorite),
        "toggle favorite chat"
      ),
    [optimisticChatUpdate]
  );

  const handleSaveContactName = useCallback(
    async (chatJid: string, name: string) => {
      const trimmed = name.trim();
      if (!trimmed) return;
      await optimisticChatUpdate(
        chatJid,
        { name: trimmed },
        () => saveContactName(chatJid, trimmed),
        "save contact name"
      );
    },
    [optimisticChatUpdate]
  );

  const handleToggleBlockContact = useCallback(
    (chatJid: string, blocked: boolean) =>
      optimisticChatUpdate(
        chatJid,
        { blocked },
        () => toggleBlockContact(chatJid, blocked),
        "toggle block contact"
      ),
    [optimisticChatUpdate]
  );

  const handleClearChatMessages = useCallback(async (chatJid: string) => {
    try {
      await clearChatMessages(chatJid);
      setMessagesByChat((prev) => ({ ...prev, [chatJid]: [] }));
      setChats((prev) =>
        prev.map((c) =>
          c.jid === chatJid ? { ...c, last_message: "", pinned_message_id: null } : c
        )
      );
    } catch (err) {
      console.error("Failed to clear chat messages:", err);
      notify(errorText(err, "No se pudo vaciar el chat."));
    }
  }, []);

  const handleDeleteChat = useCallback(async (chatJid: string) => {
    try {
      await deleteChat(chatJid);
      setChats((prev) => prev.filter((c) => c.jid !== chatJid));
      setMessagesByChat((prev) => {
        if (!(chatJid in prev)) return prev;
        const next = { ...prev };
        delete next[chatJid];
        return next;
      });
      draftsByChat.current.delete(chatJid);
      setSelectedJid((prev) => (prev === chatJid ? null : prev));
    } catch (err) {
      console.error("Failed to delete chat:", err);
      notify(errorText(err, "No se pudo eliminar el chat."));
    }
  }, []);

  const handleForwardMessage = useCallback(
    async (sourceChatJid: string, messageId: string, targetChatJids: string[]) => {
      const forwarded = await forwardMessage(sourceChatJid, messageId, targetChatJids);
      if (forwarded.length > 0) {
        setMessagesByChat((prev) => {
          const next = { ...prev };
          for (const msg of forwarded) {
            const list = next[msg.chat_jid] ?? [];
            if (!list.some((m) => m.id === msg.id)) {
              next[msg.chat_jid] = [...list, msg].sort(
                (a, b) => a.timestamp - b.timestamp
              );
            }
          }
          return next;
        });
        setChats((prev) =>
          prev.map((c) => {
            const latest = forwarded.find((m) => m.chat_jid === c.jid);
            if (!latest) return c;
            const preview =
              latest.text?.trim() ||
              latest.file_name ||
              (latest.kind === "image"
                ? "📷 Imagen"
                : latest.kind === "video"
                  ? "🎥 Video"
                  : latest.kind === "audio"
                    ? "🎵 Nota de voz"
                    : "Mensaje reenviado");
            return afterSending(c, preview, latest);
          })
        );
      }
    },
    []
  );

  const handlePinMessage = useCallback(
    async (chatJid: string, messageId: string | null) => {
      const before = chatsRef.current.find((c) => c.jid === chatJid)?.pinned_message_id ?? null;
      setChats((prev) =>
        prev.map((c) =>
          c.jid === chatJid ? { ...c, pinned_message_id: messageId } : c
        )
      );
      try {
        await pinMessageInChat(chatJid, messageId);
      } catch (err) {
        console.error("Failed to pin message in chat:", err);
        setChats((prev) =>
          prev.map((c) => (c.jid === chatJid ? { ...c, pinned_message_id: before } : c))
        );
        throw err;
      }
    },
    []
  );

  const ensureDirectChatAndOpen = useCallback(
    async (jid: string, name?: string | null) => {
      const existing = chatsRef.current.find((c) => c.jid === jid);
      if (existing) {
        setSelectedJid(existing.jid);
        setActiveTab("chats");
        return existing;
      }
      const created = await openOrCreateDirectChat(jid, name ?? null);
      setChats((prev) => {
        if (prev.some((c) => c.jid === created.jid)) return prev;
        return [created, ...prev];
      });
      setSelectedJid(created.jid);
      setActiveTab("chats");
      return created;
    },
    []
  );

  const handleMessageSender = useCallback(
    (senderJid: string, senderName: string) => {
      void ensureDirectChatAndOpen(senderJid, senderName).catch((err) => {
        console.error("Failed to open direct chat:", err);
      });
    },
    [ensureDirectChatAndOpen]
  );

  const handleReplyPrivately = useCallback(
    (msg: ChatMessage) => {
      if (!msg.sender_jid) return;
      void ensureDirectChatAndOpen(msg.sender_jid, msg.sender_name).then((target) => {
        setPendingPrivateReply({ jid: target.jid, message: msg });
      }).catch((err) => {
        console.error("Failed to open private reply chat:", err);
        setPendingPrivateReply(null);
      });
    },
    [ensureDirectChatAndOpen]
  );

  const handleAskMetaAi = useCallback(
    async (msg: ChatMessage) => {
      try {
        const files = msg.kind === "image" ? [await pictureOf(msg)] : [];
        const target = await ensureDirectChatAndOpen(metaJid, "Meta AI");
        if (target.jid !== metaJid) return;
        // With a picture, the question is written under it before sending both.
        if (files.length) setExternalDroppedFiles({ jid: target.jid, files });
        else setDraftPrefill({ jid: target.jid, text: msg.text?.trim() ?? "" });
      } catch (err) {
        console.error("Failed to ask Meta AI:", err);
        notify(errorText(err, "No se pudo abrir el chat de Meta AI."));
      }
    },
    [ensureDirectChatAndOpen]
  );

  const handleOpenProfile = useCallback(
    (jid: string) => {
      setProfileChatJid(jid);
      if (!messagesByChat[jid]) {
        void getMessages(jid, 120)
          .then((list) => {
            setMessagesByChat((prev) => ({ ...prev, [jid]: list }));
          })
          .catch((err) => console.error("Failed to load profile chat messages:", err));
      }
    },
    [messagesByChat]
  );

  const handleDownloadChatMedia = useCallback(
    async (chatJid: string, messageId: string): Promise<ChatMessage | null> => {
      try {
        const updated = await downloadMessageMedia(chatJid, messageId);
        handleMessageUpdated(updated);
        return updated;
      } catch (err) {
        console.error("Failed to download media:", err);
        return null;
      }
    },
    [handleMessageUpdated]
  );

  const handleRetryConnect = async () => {
    setRetrying(true);
    try {
      setSession((prev) => ({ ...prev, status: "connecting", error: null }));
      await startWhatsApp();
      const snap = await getSessionState();
      if (snap.status === 'connected') selectWorkspace(localStorage, snap.self_jid);
      setSession(snap);
    } catch (err) {
      setSession((prev) => ({
        ...prev,
        status: "disconnected",
        error: err instanceof Error ? err.message : String(err),
      }));
    } finally {
      setRetrying(false);
    }
  };

  const callAttempt = useRef(0);
  const handleStartCall = useCallback((chat: ChatSummary, isVideo: boolean) => {
    const current = activeCallRef.current;
    if (current && !current.failure) {
      notify("Ya hay una llamada en curso.");
      return;
    }
    const attempt = ++callAttempt.current;
    setActiveCall({
      mode: "outgoing",
      peerJid: chat.jid,
      peerName: chat.name,
      peerAvatarUrl: chat.avatar_url ?? null,
      avatarHue: chat.avatar_hue,
      isVideo,
    });
    void startOutgoingCall(chat.jid, isVideo)
      .then((callId) => {
        if (!callId) return;
        if (attempt !== callAttempt.current) {
          void endActiveCall(callId, chat.jid).catch(console.error);
          return;
        }
        setActiveCall((prev) =>
          prev && prev.peerJid === chat.jid && prev.mode === "outgoing"
            ? { ...prev, callId }
            : prev
        );
      })
      .catch((err) => {
        if (attempt !== callAttempt.current) return;
        console.error("Failed to start outgoing call:", err);
        setActiveCall((prev) =>
          prev && prev.peerJid === chat.jid && prev.mode === "outgoing" && !prev.callId
            ? { ...prev, failure: String(err).includes("audio") ? "Revisa el micrófono y el altavoz en Ajustes" : "No se pudo iniciar la llamada" }
            : prev
        );
      });
  }, []);

  const handleDetachCall = useCallback((detached: boolean) => {
    setActiveCall((prev) => (prev ? { ...prev, detached } : prev));
  }, []);

  const connectIncoming = async (callId: string) => {
    try {
      await acceptIncomingCall(callId);
    } catch (err) {
      setActiveCall(prev => prev && prev.callId === callId
        ? {
            ...prev,
            failure: String(err).includes("dispositivos de audio")
              ? "No se pudo contestar. Revisa el micrófono y el altavoz en Ajustes."
              : "No se pudo conectar la llamada.",
          }
        : prev);
      console.error("Failed to accept incoming call:", err);
    }
  };

  const handleAcceptIncomingCall = useCallback(async () => {
    const current = activeCall;
    setActiveCall((prev) => (prev ? { ...prev, mode: "active" } : null));
    if (current?.callId) await connectIncoming(current.callId);
  }, [activeCall]);

  const handleRejectIncomingCall = useCallback(async () => {
    const current = activeCall;
    setActiveCall(null);
    if (!current) return;
    try {
      await rejectIncomingCall(current.callId || "", current.peerJid);
      const updated = await listCalls();
      setCalls(updated);
    } catch (err) {
      console.error("Failed to reject incoming call:", err);
    }
  }, [activeCall]);

  settleWaiting.current = async (accept) => {
    const next = waitingCallRef.current;
    if (!next?.callId) return;
    waitingCallRef.current = null;
    setWaitingCall(null);
    if (!accept) {
      await rejectIncomingCall(next.callId, next.peerJid).catch(console.error);
      await listCalls().then(setCalls).catch(console.error);
      return;
    }
    const current = activeCallRef.current;
    ++callAttempt.current;
    // The new call goes on where the other was, unless it needs room for the video.
    setActiveCall({ ...next, mode: "active", detached: Boolean(current?.detached) && !next.isVideo });
    // The first call has to let go of the microphone before the second takes it.
    if (current) await closeCall(current, current.connectedAt ? Math.round((Date.now() - current.connectedAt) / 1000) : 0);
    await connectIncoming(next.callId);
  };
  const handleSwapCall = useCallback(() => settleWaiting.current(true), []);
  const handleDeclineWaiting = useCallback(() => settleWaiting.current(false), []);

  // The other call ended first: this one rings as any other.
  useEffect(() => {
    if (!waitingCall || (activeCall && !activeCall.failure)) return;
    setWaitingCall(null);
    setActiveCall(waitingCall);
    void setCallWindow({
      ...callPayload(waitingCall), ongoing: false, muted: false, connected_at: null, detached: false, waiting: null,
    }).catch(() => {});
  }, [activeCall, waitingCall]);

  answerFromPopup.current = (callId, accept) => {
    if (waitingCall?.callId === callId) return void settleWaiting.current(accept);
    if (activeCall?.callId !== callId || activeCall.mode !== "incoming") return;
    // A voice call answered in the small window goes on there.
    if (accept && !activeCall.isVideo) handleDetachCall(true);
    void (accept ? handleAcceptIncomingCall() : handleRejectIncomingCall());
  };

  /** Ends a call that is no longer on screen, whatever point it had reached. */
  const closeCall = async (call: ActiveCallSession, durationSecs: number) => {
    if (call.mode === "incoming") {
      await rejectIncomingCall(call.callId || "", call.peerJid).catch(console.error);
      await listCalls().then(setCalls).catch(console.error);
      return;
    }
    if (call.callId) {
      try {
        await endActiveCall(call.callId, call.peerJid);
      } catch (err) {
        console.error("Failed to end active call:", err);
      }
    }
    // Outgoing calls are already recorded by the backend when they start; here we only
    // store the final duration on that same record (or log one if the call never started).
    if (call.mode === "outgoing" || (call.callId && !call.failure)) {
      try {
        await logOutgoingCall(call.peerJid, call.isVideo, durationSecs, call.callId ?? null);
        const updated = await listCalls();
        setCalls(updated);
      } catch (err) {
        console.error("Failed to log outgoing call:", err);
      }
    }
  };

  const handleEndCall = useCallback(
    async (durationSecs: number) => {
      ++callAttempt.current;
      const current = activeCall;
      setActiveCall(null);
      if (current) await closeCall(current, durationSecs);
    },
    [activeCall]
  );

  const handleLogout = async (erase: boolean) => {
    if (erase) selectWorkspace(localStorage, null);
    await logoutWhatsApp(erase);
    draftsByChat.current.clear();
    setPendingPrivateReply(null);
    setSearchTarget(null);
    setExternalDroppedFiles(null);
    setDraftPrefill(null);
    setChats([]);
    setCalls([]);
    setActiveCall(null);
    setWaitingCall(null);
    setMessagesByChat({});
    setHasMoreLocalByChat({});
    setEmptyHistoryNoteByChat({});
    setPresenceByChat({});
    chimedMsgIdsRef.current.clear();
    for (const timerId of typingTimersRef.current.values()) {
      window.clearTimeout(timerId);
    }
    typingTimersRef.current.clear();
    setStatuses([]);
    setStarredMessages([]);
    setSavedStickers([]);
    setSelectedJid(null);
    setSelectedChannelJid(null);
    const snap = await getSessionState();
    setSession(snap);
  };

  const selectedChat = chats.find((c) => c.jid === selectedJid) ?? null;
  const storedMessages = selectedJid ? messagesByChat[selectedJid] : undefined;
  const ownChat = isOwnChat(selectedJid, session.self_jid);
  const activeMessages = useMemo(() => {
    const list = storedMessages ?? [];
    if (!ownChat) return list;
    // Nobody else reads the notes to oneself, so WhatsApp shows them as read.
    return list.map((m) => (m.from_me && m.receipt_status !== "read" ? { ...m, receipt_status: "read" as const } : m));
  }, [storedMessages, ownChat]);
  const activeChannelMessages = selectedChannelJid
    ? messagesByChat[selectedChannelJid] ?? []
    : [];
  const profileChat = profileChatJid
    ? chats.find((c) => c.jid === profileChatJid) ?? null
    : null;
  const profileMessages = profileChatJid ? messagesByChat[profileChatJid] ?? [] : [];
  const unreadChatsCount = chats.reduce(
    (acc, c) => acc + (!c.archived && !isChannel(c) && c.unread > 0 ? 1 : 0),
    0
  );
  const unreadChannelsCount = chats.reduce(
    (acc, c) => acc + (isChannel(c) && c.unread > 0 ? 1 : 0),
    0
  );
  const unviewedStatusesCount = statuses.filter((s) => !s.viewed && !s.muted).length;
  const statusByChat = useMemo(() => {
    const map = new Map<string, ChatStatusRing>();
    for (const s of statuses) {
      if (s.muted) continue;
      const jid = s.chat_jid || s.author_jid;
      const unseen = !s.viewed || Boolean(map.get(jid)?.unseen);
      map.set(jid, { authorJid: s.author_jid, unseen });
    }
    return map;
  }, [statuses]);
  const hideChatsSidebar =
    activeTab === "settings" ||
    activeTab === "starred" ||
    activeTab === "statuses" ||
    activeTab === "calls" ||
    activeTab === "channels" ||
    activeTab === "communities";
  const themeMode = theme === "system" ? (systemDark ? "dark" : "light") : theme;
  const look = cristal.on ? "cristal" : "renglones";
  // Mirror the look on <html> so portals and popovers outside the root follow it too.
  useEffect(() => {
    const el = document.documentElement;
    el.dataset.theme = themeMode;
    el.dataset.ui = "flat";
    el.dataset.accent = accent;
    el.dataset.motion = reduceMotion ? "reduce" : "full";
    el.dataset.look = look;
    el.dataset.lens = cristal.on && cristal.lens ? "on" : "off";
    el.style.setProperty("--panel-alpha", String(panelAlpha(cristal.clarity)));
    saveLook();
  }, [themeMode, accent, reduceMotion, look, cristal]);

  const prismDock = (
    <PrismDock
      activeTab={activeTab}
      unreadChatsCount={unreadChatsCount}
      unviewedStatusesCount={unviewedStatusesCount}
      unreadChannelsCount={unreadChannelsCount}
      updateAvailable={updateAvailable}
      onChangeTab={(tab) => {
        setStatusAuthorJid(null);
        setActiveTab(tab);
        if (tab === "chats") setShowChatsSignal((n) => n + 1);
      }}
    />
  );

  return (
    <div
      data-theme={themeMode}
      data-ui="flat"
      data-look={look}
      data-lens={cristal.on && cristal.lens ? "on" : "off"}
      data-text={largeText ? "large" : "normal"}
      data-accent={accent}
      data-motion={reduceMotion ? "reduce" : "full"}
      onContextMenu={keepTextMenu}
      className="relative flex h-screen w-screen flex-col overflow-hidden"
    >
      {cristal.on && (
        <div
          aria-hidden="true"
          className="cristal-wall"
          data-wall={cristal.wall === "custom" && !cristalImage ? "flower" : cristal.wall}
          style={cristal.wall === "custom" && cristalImage ? { backgroundImage: `url("${cristalImage}")` } : undefined}
        />
      )}
      <TitleBar />
      {entered && session.status !== "connected" && (
        <div role="status" className="reconnecting">
          <Loader2 className="h-3 w-3 animate-spin" /> Reconectando
        </div>
      )}
      {!entered && !session.error && (session.status === "connecting" || session.status === "connected") ? (
        <LoadingScreen
          connected={session.status === "connected"}
          catchUp={catchUp}
          onEnter={() => setEntered(true)}
        />
      ) : !entered ? (
        <QrLogin
          session={session}
          onRetry={() => void handleRetryConnect()}
          retrying={retrying}
        />
      ) : (
        <div className="relative z-10 flex min-h-0 w-full flex-1 flex-col overflow-hidden">
        <div className="app-frame flex min-h-0 w-full flex-1">
          {/* Navigation rail: fixed on the left, never moves between tabs. */}
          {prismDock}
          <SavedFileToast />
          <NoticeToast />
          <UpdateNotice />
          {/* Fixed Floating Liquid Glass Sidebar on the LEFT (hidden in full-width views: Estados, Llamadas, Canales, Comunidades) */}
          {!hideChatsSidebar && (
            <Sidebar
              chats={chats}
              selectedJid={selectedJid}
              filter={chatFilter}
              glassStyle={glassStyle}
              statusByChat={statusByChat}
              onOpenStatus={(authorJid) => {
                setStatusAuthorJid(authorJid);
                setActiveTab("statuses");
              }}
              onSelectChat={handleSelectChat}
              onFilterChange={setChatFilter}
              onOpenProfile={handleOpenProfile}
              onTogglePinChat={handleTogglePinChat}
              onToggleArchiveChat={handleToggleArchiveChat}
              onToggleMuteChat={handleToggleMuteChat}
              onToggleUnreadChat={handleToggleUnreadChat}
              onToggleFavoriteChat={handleToggleFavoriteChat}
              onSaveContactName={handleSaveContactName}
              onToggleBlockContact={handleToggleBlockContact}
              onClearChatMessages={handleClearChatMessages}
              onDeleteChat={handleDeleteChat}
              onDropFilesOnChat={(jid, files) => {
                if (isChannelTarget(jid)) return;
                setSelectedJid(jid);
                setActiveTab("chats");
                setExternalDroppedFiles({ jid, files });
              }}
              presenceByChat={presenceByChat}
              showPreviews={showPreviews}
              onOpenGlobalSearch={() => setShowGlobalSearch(true)}
              onStartNewChat={ensureDirectChatAndOpen}
              showChatsSignal={showChatsSignal}
            />
          )}

          {/* Dedicated Main Workspace on the RIGHT (NEVER overlapped by sidebar) */}
          <main data-tab={activeTab} className="workspace flex min-w-0 flex-1 flex-col">
            <div className="flex min-h-0 flex-1 flex-col">
              {activeTab === "chats" && (
                <ChatView
                  chat={selectedChat}
                  messages={activeMessages}
                  loadingMessages={loadingMessages}
                  loadingOlderMessages={loadingOlderMessages}
                  hasMoreMessages={
                    selectedJid ? (hasMoreLocalByChat[selectedJid] ?? true) : false
                  }
                  onLoadOlderMessages={
                    selectedJid ? () => handleLoadOlderMessages(selectedJid) : undefined
                  }
                  fetchingPhoneHistory={fetchingPhoneHistory}
                  phoneHistoryEmpty={
                    selectedJid ? Boolean(emptyHistoryNoteByChat[selectedJid]) : false
                  }
                  presence={selectedJid ? presenceByChat[selectedJid] ?? null : null}
                  onFetchPhoneHistory={
                    selectedJid ? () => handleFetchPhoneHistory(selectedJid) : undefined
                  }
                  sending={sending}
                  glassStyle={glassStyle}
                  savedStickers={savedStickers}
                  searchFocusSignal={searchFocusSignal}
                  searchTarget={searchTarget}
                  onSearchHandled={setSearchTarget}
                  draftsByChat={draftsByChat.current}
                  externalDroppedFiles={externalDroppedFiles}
                  onClearExternalDroppedFiles={() => setExternalDroppedFiles(null)}
                  onSendMessage={handleSendMessage}
                  onSendFile={handleSendFileMessage}
                  onSendVoiceNote={handleSendVoiceNote}
                  onToggleStar={handleToggleStar}
                  onMessageUpdated={handleMessageUpdated}
                  onSendReaction={handleSendReaction}
                  onEditMessage={handleEditMessage}
                  onRevokeMessage={handleRevokeMessage}
                  onSaveSticker={handleSaveSticker}
                  onSendSavedSticker={handleSendSavedSticker}
                  onDeleteSavedSticker={handleDeleteSavedSticker}
                  onRefreshStickers={handleRefreshStickers}
                  onOpenProfile={() => {
                    if (selectedJid) handleOpenProfile(selectedJid);
                  }}
                  onStartCall={handleStartCall}
                  allChats={chats}
                  draftPrefill={draftPrefill}
                  onPrefillConsumed={setDraftPrefill}
                  pendingReplyMessage={pendingPrivateReply}
                  onClearPendingReply={() => setPendingPrivateReply(null)}
                  onReplyPrivately={handleReplyPrivately}
                  onMessageSender={handleMessageSender}
                  onForwardMessage={handleForwardMessage}
                  onPinMessage={handlePinMessage}
                  onAskMetaAi={handleAskMetaAi}
                />
              )}

              {activeTab === "calls" && (
                <CallsView
                  calls={calls}
                  chats={chats}
                  glassStyle={glassStyle}
                  onStartCall={handleStartCall}
                />
              )}

              {activeTab === "statuses" && (
                <StatusView
                  statuses={statuses}
                  chats={chats}
                  glassStyle={glassStyle}
                  openAuthorJid={statusAuthorJid}
                  onMarkViewed={handleMarkStatusViewed}
                  onDownloadStatusMedia={handleDownloadStatusMedia}
                  onReplyToStatus={handleReplyToStatus}
                  onToggleMuteAuthor={handleToggleMuteStatusAuthor}
                  onRefresh={handleRefreshStatuses}
                />
              )}

              {activeTab === "channels" && (
                <ChannelsView
                  chats={chats}
                  selectedChannelJid={selectedChannelJid}
                  messages={activeChannelMessages}
                  loadingMessages={loadingChannelMessages}
                  searchTarget={searchTarget}
                  onSearchHandled={setSearchTarget}
                  onLoadOlderMessages={selectedChannelJid ? () => handleLoadOlderMessages(selectedChannelJid) : undefined}
                  glassStyle={glassStyle}
                  onSelectChannel={(jid) => setSelectedChannelJid(jid)}
                  onToggleStar={handleToggleStar}
                  onMessageUpdated={handleMessageUpdated}
                  onSendReaction={handleSendReaction}
                  onOpenProfile={handleOpenProfile}
                />
              )}

              {activeTab === "communities" && (
                <CommunitiesView
                  chats={chats}
                  glassStyle={glassStyle}
                  onOpenGroup={handleSelectChat}
                />
              )}

              {activeTab === "starred" && (
                <StarredView
                  messages={starredMessages}
                  chats={chats}
                  glassStyle={glassStyle}
                  onJumpToChat={handleSelectChat}
                  onUnstar={handleToggleStar}
                />
              )}

              {activeTab === "settings" && (
                <SettingsView
                  session={session}
                  theme={theme}
                  accent={accent}
                  onChangeTheme={setTheme}
                  cristal={cristal}
                  onChangeCristal={setCristal}
                  cristalImage={cristalImage}
                  onChangeCristalImage={setCristalImage}
                  onChangeAccent={setAccent}
                  largeText={largeText}
                  onChangeLargeText={setLargeText}
                  showPreviews={showPreviews}
                  onChangeShowPreviews={setShowPreviews}
                  reduceMotion={reduceMotion}
                  onChangeReduceMotion={setReduceMotion}
                  onLogout={handleLogout}
                />
              )}
            </div>

          </main>

          {/* Centered Floating Liquid Glass Contact Profile Modal */}
          <ContactProfileModal
            open={Boolean(profileChat)}
            chat={profileChat}
            messages={profileMessages}
            glassStyle={glassStyle}
            onClose={() => setProfileChatJid(null)}
            onSearchInChat={(jid) => {
              setProfileChatJid(null);
              handleSelectChat(jid);
              setSearchFocusSignal((n) => n + 1);
            }}
            onToggleMute={handleToggleMuteChat}
            onTogglePin={handleTogglePinChat}
            onToggleArchive={handleToggleArchiveChat}
            onDownloadMedia={handleDownloadChatMedia}
            onStartCall={handleStartCall}
          />

          {/* Floating Apple Liquid Glass Voice & Video Call Overlay */}
          <CallOverlay
            session={activeCall}
            onAcceptIncoming={handleAcceptIncomingCall}
            onRejectIncoming={handleRejectIncomingCall}
            onEndCall={handleEndCall}
            waiting={waitingCall}
            onSwap={handleSwapCall}
            onDecline={handleDeclineWaiting}
            onDetach={handleDetachCall}
          />

          {/* Centered Floating Liquid Glass Global Search Spotlight (Ctrl+K) */}
          <GlobalSearchModal
            open={showGlobalSearch}
            chats={chats}
            glassStyle={glassStyle}
            onClose={() => setShowGlobalSearch(false)}
            onSelectChat={handleSelectChat}
          />
        </div>
        </div>
      )}
    </div>
  );
}

export default App;
