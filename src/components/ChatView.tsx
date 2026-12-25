import { applyPrefill, webLink, type DraftPrefill } from "../utils/account";
// Lucian UX/UI Prompt #078 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#078

import {
  Ban,
  BarChart2,
  BookmarkPlus,
  Check,
  CheckCheck,
  Copy,
  CornerDownRight,
  CornerUpRight,
  Download,
  FileText,
  FolderOpen,
  Forward,
  Image as ImageIcon,
  Loader2,
  Lock,
  MapPin,
  MessageSquare,
  MessageSquareDashed,
  Mic,
  Paperclip,
  Pencil,
  Phone,
  Pin,
  PinOff,
  Play,
  Reply,
  RotateCw,
  Search,
  Send,
  Smartphone,
  Smile,
  Sparkles,
  Star,
  ThumbsDown,
  Trash2,
  UploadCloud,
  User,
  Video,
  X,
} from "lucide-react";
import {
  type ClipboardEvent as ReactClipboardEvent,
  type DragEvent,
  Fragment,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { downloadMessageMedia } from "../api";
import {
  forgetSavedPath,
  getSavedPath,
  openSavedFile,
  saveFileAs,
} from "../utils/savedFiles";
import { isChannel } from "../types";
import type {
  ChatMessage,
  ChatSummary,
  GlassStyle,
  PresencePayload,
  ReceiptStatus,
  SavedSticker,
} from "../types";
import { formatMessageTime, toMs } from "../utils";
import { AudioPlayer } from "./AudioPlayer";
import { Avatar } from "./Avatar";
import { DocumentCard } from "./DocumentCard";
import { DocumentViewer } from "./DocumentViewer";
import { RecordingWave } from "./RecordingWave";
import { LinkPreviewCard } from "./LinkPreviewCard";
import {
  ContextMenu,
  type ContextMenuItem,
  DEFAULT_QUICK_REACTIONS,
} from "./ContextMenu";
import { EmojiPickerPopover } from "./EmojiPickerPopover";
import { ForwardModal } from "./ForwardModal";
import { type AlbumMediaItem, LiquidImageViewer } from "./LiquidImageViewer";
import { errorText, notify } from "../utils/notice";
import {
  LiquidAudioSticker,
  LiquidVideoPlayer,
} from "./MediaPlayers";
import { createPortal } from "react-dom";
import { lensRef } from "../utils/lens";
import { UploadModal } from "./UploadModal";
import { keepTextMenu } from "../utils/textMenu";

interface ChatViewProps {
  chat: ChatSummary | null;
  messages: ChatMessage[];
  loadingMessages: boolean;
  loadingOlderMessages?: boolean;
  hasMoreMessages?: boolean;
  onLoadOlderMessages?: () => Promise<number | void>;
  fetchingPhoneHistory?: boolean;
  phoneHistoryEmpty?: boolean;
  presence?: PresencePayload | null;
  onFetchPhoneHistory?: () => Promise<void>;
  sending: boolean;
  glassStyle: GlassStyle;
  savedStickers?: SavedSticker[];
  searchFocusSignal?: number;
  searchTarget?: { jid: string; id: string } | null;
  onSearchHandled?: (value: null) => void;
  draftsByChat?: Map<string, string>;
  externalDroppedFiles?: { jid: string; files: File[] } | null;
  onClearExternalDroppedFiles?: () => void;
  onSendMessage: (text: string, quotedId?: string | null) => Promise<void>;
  onSendFile?: (
    fileName: string,
    mime: string,
    dataBase64: string,
    caption?: string
  ) => Promise<ChatMessage | null>;
  onSendVoiceNote?: (
    mime: string,
    dataBase64: string,
    durationSecs: number
  ) => Promise<ChatMessage | null>;
  onToggleStar: (chatJid: string, messageId: string) => Promise<void>;
  onMessageUpdated?: (message: ChatMessage) => void;
  onSendReaction?: (chatJid: string, messageId: string, emoji: string) => Promise<void>;
  onEditMessage?: (chatJid: string, messageId: string, newText: string) => Promise<void>;
  onRevokeMessage?: (
    chatJid: string,
    messageId: string,
    forEveryone: boolean
  ) => Promise<void>;
  onSaveSticker?: (messageId: string) => Promise<void>;
  onSendSavedSticker?: (chatJid: string, stickerId: string) => Promise<void>;
  onDeleteSavedSticker?: (id: string) => Promise<void>;
  onRefreshStickers?: () => void;
  onOpenProfile?: () => void;
  onStartCall?: (chat: ChatSummary, isVideo: boolean) => void;
  allChats?: ChatSummary[];
  draftPrefill?: DraftPrefill | null;
  onPrefillConsumed?: (value: null) => void;
  pendingReplyMessage?: { jid: string; message: ChatMessage } | null;
  onClearPendingReply?: () => void;
  onReplyPrivately?: (msg: ChatMessage) => void;
  onMessageSender?: (senderJid: string, senderName: string) => void;
  onForwardMessage?: (
    sourceChatJid: string,
    messageId: string,
    targetChatJids: string[]
  ) => Promise<void>;
  onPinMessage?: (chatJid: string, messageId: string | null) => Promise<void>;
  onAskMetaAi?: (msg: ChatMessage) => Promise<void>;
  readOnly?: boolean;
}

type GroupedBlock = {
  id: string;
  items: ChatMessage[];
  from_me: boolean;
  sender_jid: string;
  sender_name: string;
  timestamp: number;
};

type RenderBlock =
  | { type: "single"; msg: ChatMessage }
  | ({ type: "album" } & GroupedBlock)
  | ({ type: "stickers" } & GroupedBlock);

function formatLastSeen(lastSeen: number): string {
  const d = new Date(toMs(lastSeen));
  const now = new Date();
  const dStart = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const nowStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const diffDays = Math.round((nowStart.getTime() - dStart.getTime()) / 86_400_000);
  const timeStr = formatMessageTime(lastSeen);
  if (diffDays === 0) return `Últ. vez hoy a las ${timeStr}`;
  if (diffDays === 1) return `Últ. vez ayer a las ${timeStr}`;
  return `Últ. vez ${d.getDate()}/${d.getMonth() + 1} a las ${timeStr}`;
}

function isStackableSticker(m: ChatMessage): boolean {
  return (
    (m.kind === "sticker" || m.kind === "audio_sticker") &&
    !m.revoked &&
    !m.quoted_text &&
    !m.forwarded &&
    !(m.reactions && m.reactions.length > 0)
  );
}

function groupMessagesWithAlbums(list: ChatMessage[]): RenderBlock[] {
  const blocks: RenderBlock[] = [];
  let i = 0;
  while (i < list.length) {
    const cur = list[i];
    const isAlbumCandidate =
      !cur.revoked &&
      cur.kind !== "gif" &&
      (cur.kind === "image" || cur.kind === "video") &&
      !cur.quoted_text;

    if (isAlbumCandidate) {
      const group: ChatMessage[] = [cur];
      let j = i + 1;
      while (j < list.length) {
        const next = list[j];
        const prev = group[group.length - 1];
        const nextCandidate =
          !next.revoked &&
          next.kind !== "gif" &&
          (next.kind === "image" || next.kind === "video") &&
          !next.quoted_text;
        const sameSender =
          next.from_me === prev.from_me && next.sender_jid === prev.sender_jid;
        const within30s = Math.abs(toMs(next.timestamp) - toMs(prev.timestamp)) <= 30_000;
        const sameDay = getLocalDayKey(next.timestamp) === getLocalDayKey(prev.timestamp);

        if (nextCandidate && sameSender && within30s && sameDay) {
          group.push(next);
          j += 1;
        } else {
          break;
        }
      }

      if (group.length >= 2) {
        blocks.push({
          type: "album",
          id: `album-${group[0].id}`,
          items: group,
          from_me: cur.from_me,
          sender_jid: cur.sender_jid,
          sender_name: cur.sender_name,
          timestamp: group[group.length - 1].timestamp,
        });
        i = j;
        continue;
      }
    }

    // Stickers sent one after another are laid out two per row, as WhatsApp Web does.
    if (isStackableSticker(cur)) {
      const group: ChatMessage[] = [cur];
      let j = i + 1;
      while (j < list.length) {
        const next = list[j];
        const prev = group[group.length - 1];
        if (
          isStackableSticker(next) &&
          next.from_me === prev.from_me &&
          next.sender_jid === prev.sender_jid &&
          Math.abs(toMs(next.timestamp) - toMs(prev.timestamp)) <= 5 * 60_000 &&
          getLocalDayKey(next.timestamp) === getLocalDayKey(prev.timestamp)
        ) {
          group.push(next);
          j += 1;
        } else {
          break;
        }
      }
      if (group.length >= 2) {
        blocks.push({
          type: "stickers",
          id: `stickers-${group[0].id}`,
          items: group,
          from_me: cur.from_me,
          sender_jid: cur.sender_jid,
          sender_name: cur.sender_name,
          timestamp: group[group.length - 1].timestamp,
        });
        i = j;
        continue;
      }
    }

    blocks.push({ type: "single", msg: cur });
    i += 1;
  }
  return blocks;
}

const CHAT_IMAGE_THUMB_THRESHOLD = 16000;

function getMessagePreviewSnippet(msg: ChatMessage): string {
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
    case "poll":
      return "📊 Encuesta";
    default:
      return "Mensaje";
  }
}

const SPANISH_WEEKDAYS = [
  "domingo",
  "lunes",
  "martes",
  "miércoles",
  "jueves",
  "viernes",
  "sábado",
] as const;

function getLocalDayKey(timestamp: number): string {
  const d = new Date(toMs(timestamp));
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function formatDateSeparatorLabel(timestamp: number): string {
  const d = new Date(toMs(timestamp));
  const now = new Date();
  const dStart = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const nowStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const diffDays = Math.round((nowStart.getTime() - dStart.getTime()) / 86_400_000);

  if (diffDays === 0) return "Hoy";
  if (diffDays === 1) return "Ayer";
  if (diffDays >= 2 && diffDays <= 6) {
    return SPANISH_WEEKDAYS[d.getDay()];
  }
  return `${d.getDate()}/${d.getMonth() + 1}/${d.getFullYear()}`;
}

const URL_SPLIT_RE = /(https?:\/\/[^\s<>"{}|\\^`[\]]+)/g;
const FIRST_URL_RE = /https?:\/\/[^\s<>"{}|\\^`[\]]+/i;
const IS_URL_RE = /^https?:\/\//i;

const GROUP_SENDER_PALETTE = [
  "#38bdf8",
  "var(--accent-green)",
  "#fb923c",
  "#f472b6",
  "#a78bfa",
  "#facc15",
  "#2dd4bf",
  "#fb7185",
] as const;

function senderColor(senderJid: string): string {
  const key = (senderJid || "").trim();
  if (!key) return GROUP_SENDER_PALETTE[0];
  let hash = 2166136261;
  for (let i = 0; i < key.length; i += 1) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return GROUP_SENDER_PALETTE[(hash >>> 0) % GROUP_SENDER_PALETTE.length];
}

function extractFirstUrl(text?: string | null): string | null {
  if (!text) return null;
  const match = text.match(FIRST_URL_RE);
  return match ? match[0] : null;
}

function getSafeHostname(url?: string | null): string | null {
  if (!url) return null;
  try {
    return new URL(url).hostname.replace(/^www\./i, "");
  } catch {
    return null;
  }
}
const CODE_BLOCK_RE = /```([\s\S]*?)```/g;
const INLINE_TOKEN_RE =
  /`([^`\n]+)`|@(\d{5,20})|\*([^\s*](?:[^*\n]*[^\s*])?)\*|_([^\s_](?:[^_\n]*[^\s_])?)_|~([^\s~](?:[^~\n]*[^\s~])?)~/g;
const EXTENDED_PICTOGRAPHIC_RE = /\p{Extended_Pictographic}/u;
const LETTER_OR_NUMBER_RE = /[\p{L}\p{N}]/u;

function isEmojiOnlyShortMessage(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 32) return false;
  if (LETTER_OR_NUMBER_RE.test(trimmed)) return false;

  let graphemes: string[];
  if (typeof Intl !== "undefined" && "Segmenter" in Intl) {
    const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
    graphemes = Array.from(segmenter.segment(trimmed), (s) => s.segment).filter(
      (g) => g.trim().length > 0
    );
  } else {
    graphemes = Array.from(trimmed).filter((g) => g.trim().length > 0);
  }

  if (graphemes.length < 1 || graphemes.length > 3) return false;
  return graphemes.every((g) => EXTENDED_PICTOGRAPHIC_RE.test(g));
}

function resolveMentionName(
  digits: string,
  mentions?: Record<string, string> | null
): string | null {
  if (!mentions) return null;
  if (mentions[digits]) return mentions[digits];
  if (mentions[`${digits}@s.whatsapp.net`]) return mentions[`${digits}@s.whatsapp.net`];
  if (mentions[`${digits}@lid`]) return mentions[`${digits}@lid`];
  for (const [key, val] of Object.entries(mentions)) {
    if (key.split("@")[0] === digits && val) return val;
  }
  return null;
}

function renderInlineFormatted(
  segment: string,
  mentions: Record<string, string> | null | undefined,
  fromMe: boolean,
  keyPrefix: string,
  depth = 0
): ReactNode[] {
  if (!segment || depth > 3) return [segment];
  const nodes: ReactNode[] = [];
  const re = new RegExp(INLINE_TOKEN_RE.source, "g");
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let tokenIdx = 0;

  while ((match = re.exec(segment)) !== null) {
    const start = match.index;
    const full = match[0];

    // Prevent formatting markers embedded inside words (e.g. foo_bar_baz)
    const isStyleToken =
      match[3] !== undefined || match[4] !== undefined || match[5] !== undefined;
    if (isStyleToken) {
      const charBefore = start > 0 ? segment[start - 1] : "";
      const charAfter =
        start + full.length < segment.length ? segment[start + full.length] : "";
      if (
        (charBefore && /[\p{L}\p{N}]/u.test(charBefore)) ||
        (charAfter && /[\p{L}\p{N}]/u.test(charAfter))
      ) {
        continue;
      }
    }

    if (start > lastIndex) {
      nodes.push(
        <Fragment key={`${keyPrefix}-t-${tokenIdx++}`}>
          {segment.slice(lastIndex, start)}
        </Fragment>
      );
    }

    if (match[1] !== undefined) {
      nodes.push(
        <code
          key={`${keyPrefix}-c-${tokenIdx++}`}
          className="rounded-md px-1.5 py-0.5 font-mono text-[12.5px]"
          style={{
            background: fromMe ? "rgba(0, 0, 0, 0.22)" : "var(--surface-hover)",
            border: fromMe
              ? "1px solid color-mix(in srgb, var(--text-primary) 12%, transparent)"
              : "1px solid var(--divider-color)",
          }}
        >
          {match[1]}
        </code>
      );
    } else if (match[2] !== undefined) {
      const resolved = resolveMentionName(match[2], mentions);
      if (resolved) {
        nodes.push(
          <span
            key={`${keyPrefix}-m-${tokenIdx++}`}
            className="inline-flex items-baseline rounded-md px-1 font-semibold"
            style={
              fromMe
                ? {
                    background: "color-mix(in srgb, var(--text-primary) 10%, transparent)",
                    color: "var(--text-primary)",
                  }
                : {
                    background: "var(--ux-accent-soft)",
                    color: "var(--accent-blue)",
                  }
            }
          >
            @{resolved}
          </span>
        );
      } else {
        nodes.push(
          <Fragment key={`${keyPrefix}-mr-${tokenIdx++}`}>{full}</Fragment>
        );
      }
    } else if (match[3] !== undefined) {
      nodes.push(
        <strong key={`${keyPrefix}-b-${tokenIdx++}`} className="font-bold">
          {renderInlineFormatted(
            match[3],
            mentions,
            fromMe,
            `${keyPrefix}-b${tokenIdx}`,
            depth + 1
          )}
        </strong>
      );
    } else if (match[4] !== undefined) {
      nodes.push(
        <em key={`${keyPrefix}-i-${tokenIdx++}`} className="italic">
          {renderInlineFormatted(
            match[4],
            mentions,
            fromMe,
            `${keyPrefix}-i${tokenIdx}`,
            depth + 1
          )}
        </em>
      );
    } else if (match[5] !== undefined) {
      nodes.push(
        <del key={`${keyPrefix}-s-${tokenIdx++}`} className="line-through opacity-80">
          {renderInlineFormatted(
            match[5],
            mentions,
            fromMe,
            `${keyPrefix}-s${tokenIdx}`,
            depth + 1
          )}
        </del>
      );
    }

    lastIndex = start + full.length;
  }

  if (lastIndex < segment.length) {
    nodes.push(
      <Fragment key={`${keyPrefix}-tail`}>{segment.slice(lastIndex)}</Fragment>
    );
  }
  return nodes;
}

interface FormattedMessageTextProps {
  text: string;
  mentions?: Record<string, string> | null;
  fromMe?: boolean;
  onCopyLink: (url: string) => void;
}

function FormattedMessageText({
  text,
  mentions,
  fromMe = false,
  onCopyLink,
}: FormattedMessageTextProps) {
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) window.clearTimeout(timerRef.current);
    };
  }, []);

  // Split triple-backtick code blocks first so their contents stay verbatim
  const blocks: Array<{ kind: "code" | "text"; content: string }> = [];
  const codeRe = new RegExp(CODE_BLOCK_RE.source, "g");
  let lastBlockIdx = 0;
  let codeMatch: RegExpExecArray | null;
  while ((codeMatch = codeRe.exec(text)) !== null) {
    if (codeMatch.index > lastBlockIdx) {
      blocks.push({ kind: "text", content: text.slice(lastBlockIdx, codeMatch.index) });
    }
    blocks.push({ kind: "code", content: codeMatch[1].replace(/^\n|\n$/g, "") });
    lastBlockIdx = codeMatch.index + codeMatch[0].length;
  }
  if (lastBlockIdx < text.length) {
    blocks.push({ kind: "text", content: text.slice(lastBlockIdx) });
  }

  return (
    <>
      {blocks.map((blk, bIdx) => {
        if (blk.kind === "code") {
          return (
            <pre
              key={`cb-${bIdx}`}
              className="my-1.5 overflow-x-auto rounded-xl px-3 py-2 font-mono text-[12.5px] leading-relaxed whitespace-pre-wrap"
              style={{
                background: fromMe ? "rgba(0, 0, 0, 0.24)" : "var(--input-bg)",
                border: fromMe
                  ? "1px solid color-mix(in srgb, var(--text-primary) 12%, transparent)"
                  : "1px solid var(--divider-color)",
              }}
            >
              <code>{blk.content}</code>
            </pre>
          );
        }

        const normalizedText = blk.content
          .replace(/\\\$/g, "$")
          .replace(/^#{1,3}\s+(.+)$/gm, "*$1*")
          .replace(/^-\s+/gm, "• ")
          .replace(/\*\*([^*\n]+)\*\*/g, "*$1*");
        const parts = normalizedText.split(URL_SPLIT_RE);
        return (
          <Fragment key={`tb-${bIdx}`}>
            {parts.map((part, pIdx) => {
              if (!part) return null;
              if (IS_URL_RE.test(part)) {
                const linkKey = `${bIdx}-${pIdx}`;
                const isCopied = copiedKey === linkKey;
                return (
                  <span key={linkKey} className="group/link inline items-baseline">
                    <a
                      href={part}
                      target="_blank"
                      rel="noopener noreferrer"
                      onClick={(e) => e.stopPropagation()}
                      onDoubleClick={(e) => e.stopPropagation()}
                      onPointerDown={(e) => e.stopPropagation()}
                      className="break-all underline decoration-current/70 underline-offset-2 transition-opacity hover:opacity-80"
                    >
                      {part}
                    </a>
                    <button
                      type="button"
                      title="Copiar enlace"
                      aria-label="Copiar enlace"
                      onPointerDown={(e) => e.stopPropagation()}
                      onDoubleClick={(e) => e.stopPropagation()}
                      onClick={(e) => {
                        e.stopPropagation();
                        void navigator.clipboard?.writeText(part);
                        onCopyLink(part);
                        setCopiedKey(linkKey);
                        if (timerRef.current) window.clearTimeout(timerRef.current);
                        timerRef.current = window.setTimeout(
                          () => setCopiedKey(null),
                          1600
                        );
                      }}
                      className="ml-1 inline-flex h-5 w-5 translate-y-[2px] cursor-pointer items-center justify-center rounded-md border border-white/20 bg-white/12 align-baseline opacity-80 transition-all hover:bg-white/25 hover:opacity-100"
                    >
                      {isCopied ? (
                        <Check className="h-3 w-3 text-[var(--accent-green)]" />
                      ) : (
                        <Copy className="h-3 w-3" />
                      )}
                    </button>
                  </span>
                );
              }
              return (
                <Fragment key={`${bIdx}-${pIdx}`}>
                  {renderInlineFormatted(part, mentions, fromMe, `${bIdx}-${pIdx}`)}
                </Fragment>
              );
            })}
          </Fragment>
        );
      })}
    </>
  );
}

interface AutoDownloadStickerProps {
  imageSrc?: string | null;
  audioSrc?: string | null;
  isAudioSticker: boolean;
  caption?: string | null;
  downloading: boolean;
  errorInfo?: { label: string; detail: string } | null;
  onAutoDownload: () => void;
  onManualDownload: () => Promise<ChatMessage | null>;
  onSave?: () => Promise<unknown>;
}

function AutoDownloadSticker({
  imageSrc,
  audioSrc,
  isAudioSticker,
  caption,
  downloading,
  errorInfo,
  onAutoDownload,
  onManualDownload,
  onSave,
}: AutoDownloadStickerProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const autoDownloadRef = useRef(onAutoDownload);
  autoDownloadRef.current = onAutoDownload;
  const triggeredRef = useRef(false);

  const needsMedia =
    !imageSrc || (isAudioSticker && !audioSrc);

  useEffect(() => {
    if (!needsMedia || triggeredRef.current) return;
    const el = containerRef.current;
    if (!el || typeof IntersectionObserver === "undefined") {
      triggeredRef.current = true;
      autoDownloadRef.current();
      return;
    }

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          triggeredRef.current = true;
          autoDownloadRef.current();
          observer.disconnect();
        }
      },
      { threshold: 0.1 }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [needsMedia]);

  return (
    <div ref={containerRef} className="flex flex-col items-center">
      <LiquidAudioSticker
        imageSrc={imageSrc}
        audioSrc={audioSrc}
        isAudioSticker={isAudioSticker}
        caption={caption}
        downloading={downloading}
        onDownload={onManualDownload}
        onSave={onSave}
      />
      {errorInfo && !imageSrc && !downloading && (
        <div className="mt-1.5 flex items-center gap-1.5">
          <span
            title={errorInfo.detail}
            className="inline-flex items-center gap-1 rounded-full border border-rose-400/30 bg-rose-500/15 px-2.5 py-0.5 text-[10.5px] font-medium text-rose-200 backdrop-blur-md"
          >
            {errorInfo.label}
          </span>
          <button
            type="button"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              void onManualDownload();
            }}
            title="Reintentar descarga"
            className="spring-tap inline-flex cursor-pointer items-center gap-1 rounded-full border border-white/20 bg-white/12 px-2 py-0.5 text-[10.5px] font-medium backdrop-blur-md transition-colors hover:bg-white/20"
            style={{ color: "var(--text-primary)" }}
          >
            <RotateCw className="h-2.5 w-2.5" />
            Reintentar
          </button>
        </div>
      )}
    </div>
  );
}

interface AutoHdImageProps {
  src: string;
  alt: string;
  isDownloading: boolean;
  square?: boolean;
  wide?: boolean;
  overlayText?: string | null;
  onUpgradeHd: () => void;
  onOpenLightbox: () => void;
  onContextMenu?: (e: React.MouseEvent) => void;
}

function AutoHdImage({
  src,
  alt,
  isDownloading,
  square = false,
  wide = false,
  overlayText = null,
  onUpgradeHd,
  onOpenLightbox,
  onContextMenu,
}: AutoHdImageProps) {
  const containerRef = useRef<HTMLButtonElement | null>(null);
  const onUpgradeRef = useRef(onUpgradeHd);
  onUpgradeRef.current = onUpgradeHd;
  const isSmallThumb = src.length < CHAT_IMAGE_THUMB_THRESHOLD;

  useEffect(() => {
    if (!isSmallThumb) return;
    const el = containerRef.current;
    if (!el || typeof IntersectionObserver === "undefined") {
      onUpgradeRef.current();
      return;
    }

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          onUpgradeRef.current();
          observer.disconnect();
        }
      },
      { threshold: 0.15 }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [isSmallThumb]);

  const isTile = square || wide;

  return (
    <button
      ref={containerRef}
      type="button"
      onClick={onOpenLightbox}
      onContextMenu={onContextMenu}
      className={
        wide
          ? "relative col-span-2 block aspect-[16/10] w-full cursor-zoom-in overflow-hidden rounded-[10px]"
          : square
            ? "relative block aspect-square w-full cursor-zoom-in overflow-hidden rounded-[10px]"
            : "relative block w-full cursor-zoom-in overflow-hidden rounded-[11px]"
      }
    >
      <img
        src={src}
        alt={alt}
        draggable={false}
        className={
          isTile
            ? "h-full w-full object-cover transition-transform duration-300 hover:scale-[1.03]"
            : "max-h-[480px] min-h-[140px] w-full object-cover transition-transform duration-300 hover:scale-[1.015]"
        }
      />
      {overlayText && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/55 backdrop-blur-[3px]">
          <span className="text-xl font-bold tracking-tight text-white drop-shadow">
            {overlayText}
          </span>
        </div>
      )}
      {isDownloading && isSmallThumb && !overlayText && (
        <span className="pointer-events-none absolute right-2 bottom-2 inline-flex items-center gap-1 rounded-full border border-white/25 bg-black/50 px-2.5 py-0.5 text-[10.5px] font-medium text-white backdrop-blur-md">
          <Loader2 className="h-3 w-3 animate-spin text-[var(--accent-blue)]" />
          HD...
        </span>
      )}
    </button>
  );
}

function MessageStatusTicks({
  status,
  fromMe,
}: {
  status?: ReceiptStatus;
  fromMe: boolean;
}) {
  if (!fromMe) return null;
  if (status === "read") {
    return (
      <CheckCheck
        aria-label="Leído"
        className="h-3.5 w-3.5 shrink-0 text-[var(--accent-blue)]"
      />
    );
  }
  if (status === "delivered") {
    return (
      <CheckCheck
        aria-label="Entregado"
        className="h-3.5 w-3.5 shrink-0 opacity-80"
      />
    );
  }
  return <Check aria-label="Enviado" className="h-3.5 w-3.5 shrink-0 opacity-75" />;
}

interface AutoDownloadGifProps {
  mediaSrc?: string | null;
  caption?: string | null;
  mentions?: Record<string, string> | null;
  fromMe: boolean;
  timestamp: number;
  starred: boolean;
  edited?: boolean;
  receiptStatus?: ReceiptStatus;
  downloading: boolean;
  onAutoDownload: () => void;
  onManualDownload: () => Promise<ChatMessage | null>;
  onCopyLink: () => void;
}

function AutoDownloadGif({
  mediaSrc,
  caption,
  mentions,
  fromMe,
  timestamp,
  starred,
  edited = false,
  receiptStatus,
  downloading,
  onAutoDownload,
  onManualDownload,
  onCopyLink,
}: AutoDownloadGifProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const autoDownloadRef = useRef(onAutoDownload);
  autoDownloadRef.current = onAutoDownload;
  const triggeredRef = useRef(false);

  const hasPlayableVideo = Boolean(
    mediaSrc && (mediaSrc.startsWith("data:video/") || mediaSrc.startsWith("blob:"))
  );
  const hasThumb = Boolean(mediaSrc && mediaSrc.startsWith("data:image/"));

  useEffect(() => {
    if (hasPlayableVideo || triggeredRef.current) return;
    const el = containerRef.current;
    if (!el || typeof IntersectionObserver === "undefined") {
      triggeredRef.current = true;
      autoDownloadRef.current();
      return;
    }

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          triggeredRef.current = true;
          autoDownloadRef.current();
          observer.disconnect();
        }
      },
      { threshold: 0.1 }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [hasPlayableVideo]);

  return (
    <div
      ref={containerRef}
      className={`relative max-w-[320px] overflow-hidden rounded-[14px] border border-white/15 bg-black/35 shadow-lg backdrop-blur-md ${
        fromMe ? "animate-bubble-me" : "animate-bubble-in"
      }`}
    >
      <div className="relative">
        {hasPlayableVideo ? (
          <video
            src={mediaSrc!}
            autoPlay
            loop
            muted
            playsInline
            draggable={false}
            className="block max-h-[340px] w-full object-cover"
          />
        ) : (
          <button
            type="button"
            disabled={downloading}
            onClick={() => void onManualDownload()}
            className="relative flex min-h-[180px] w-[320px] max-w-full cursor-pointer items-center justify-center bg-black/40 disabled:cursor-wait"
          >
            {hasThumb ? (
              <img
                src={mediaSrc!}
                alt="GIF"
                draggable={false}
                className="max-h-[340px] w-full object-cover brightness-75"
              />
            ) : null}
            <span className="absolute inset-0 flex items-center justify-center">
              <span className="flex h-10 w-10 items-center justify-center rounded-full border border-white/25 bg-black/50 text-white backdrop-blur-md">
                {downloading ? (
                  <Loader2 className="h-4.5 w-4.5 animate-spin text-[var(--accent-blue)]" />
                ) : (
                  <Play className="h-4 w-4 translate-x-[1px] fill-current" />
                )}
              </span>
            </span>
          </button>
        )}

        {/* Translucent GIF badge top-left */}
        <span className="pointer-events-none absolute top-2 left-2 rounded-full border border-white/25 bg-black/45 px-2 py-0.5 text-[10px] font-bold tracking-wider text-white uppercase backdrop-blur-md">
          GIF
        </span>

        {/* Timestamp & ticks overlay when no caption */}
        {!caption?.trim() && (
          <div className="pointer-events-none absolute right-2 bottom-2 flex items-center gap-1 rounded-full border border-white/15 bg-black/50 px-2 py-0.5 text-[10px] text-white/95 backdrop-blur-md">
            {starred && <Star className="h-2.5 w-2.5 fill-current text-[var(--accent-blue)]" />}
            <span>{formatMessageTime(timestamp)}</span>
            <MessageStatusTicks status={receiptStatus} fromMe={fromMe} />
          </div>
        )}
      </div>

      {caption?.trim() && (
        <div
          className={`px-2.5 py-1.5 ${fromMe ? "bubble-me" : "bubble-them"}`}
          style={{ borderRadius: 0 }}
        >
          <p className="select-text cursor-text whitespace-pre-wrap break-words text-[13px] leading-[1.35]">
            <FormattedMessageText
              text={caption.trim()}
              mentions={mentions}
              fromMe={fromMe}
              onCopyLink={onCopyLink}
            />
          </p>
          <div
            className="mt-0.5 flex items-center justify-end gap-1 text-[10.5px]"
            style={{
              color: fromMe ? "var(--bubble-me-meta)" : "var(--bubble-them-meta)",
            }}
          >
            {starred && <Star className="h-2.5 w-2.5 fill-current text-[var(--accent-blue)]" />}
            {edited && <span className="italic opacity-80">Editado</span>}
            <span>{formatMessageTime(timestamp)}</span>
            <MessageStatusTicks status={receiptStatus} fromMe={fromMe} />
          </div>
        </div>
      )}
    </div>
  );
}

export function ChatView({
  chat,
  messages,
  loadingMessages,
  loadingOlderMessages = false,
  hasMoreMessages = false,
  onLoadOlderMessages,
  fetchingPhoneHistory = false,
  phoneHistoryEmpty = false,
  presence = null,
  onFetchPhoneHistory,
  sending,
  glassStyle,
  savedStickers = [],
  searchFocusSignal = 0,
  searchTarget,
  onSearchHandled,
  draftsByChat,
  externalDroppedFiles,
  onClearExternalDroppedFiles,
  onSendMessage,
  onSendFile,
  onSendVoiceNote,
  onToggleStar,
  onMessageUpdated,
  onSendReaction,
  onEditMessage,
  onRevokeMessage,
  onSaveSticker,
  onSendSavedSticker,
  onDeleteSavedSticker,
  onRefreshStickers,
  onOpenProfile,
  onStartCall,
  allChats = [],
  draftPrefill = null,
  onPrefillConsumed,
  pendingReplyMessage = null,
  onClearPendingReply,
  onReplyPrivately,
  onMessageSender,
  onForwardMessage,
  onPinMessage,
  onAskMetaAi,
  readOnly = false,
}: ChatViewProps) {
  const [draft, setDraft] = useState("");
  // Unsent text is kept per chat so switching chats never carries a draft into another one.
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const draftsByChatRef = useRef(draftsByChat ?? new Map<string, string>());
  useEffect(() => () => {
    const jid = draftChatJidRef.current;
    if (jid && draftRef.current.trim()) draftsByChatRef.current.set(jid, draftRef.current);
    else if (jid) draftsByChatRef.current.delete(jid);
    draftChatJidRef.current = null;
  }, []);
  const draftChatJidRef = useRef<string | null>(null);
  const [replyingTo, setReplyingTo] = useState<ChatMessage | null>(null);
  const [editingMsg, setEditingMsg] = useState<ChatMessage | null>(null);
  const [editDraft, setEditDraft] = useState("");
  const [savingEdit, setSavingEdit] = useState(false);
  const [showSearch, setShowSearch] = useState(false);
  const [messageSearch, setMessageSearch] = useState("");
  const [onlyStarred, setOnlyStarred] = useState(false);
  const [showEmojiPicker, setShowEmojiPicker] = useState(false);
  const [showUploadModal, setShowUploadModal] = useState(false);
  const [pendingFiles, setPendingFiles] = useState<File[]>([]);
  const [isChatDragOver, setIsChatDragOver] = useState(false);
  /** Message whose photo or video is open in the viewer. */
  const [viewerMsgId, setViewerMsgId] = useState<string | null>(null);
  const [docViewerId, setDocViewerId] = useState<string | null>(null);
  const [downloadingIds, setDownloadingIds] = useState<Record<string, boolean>>({});
  const [downloadErrors, setDownloadErrors] = useState<
    Record<string, { label: string; detail: string }>
  >({});
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    msg: ChatMessage;
  } | null>(null);
  const [menuReactionsExpanded, setMenuReactionsExpanded] = useState(false);
  const [forwardingMsg, setForwardingMsg] = useState<ChatMessage | null>(null);
  const [highlightedMsgId, setHighlightedMsgId] = useState<string | null>(null);
  const highlightTimerRef = useRef<number | null>(null);
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const [toastAction, setToastAction] = useState<{ label: string; run: () => void } | null>(null);
  // Bumped when a file is saved so document cards re-read their "already downloaded" state.
  const [savedFilesVersion, setSavedFilesVersion] = useState(0);
  const [swipeOffsets, setSwipeOffsets] = useState<Record<string, number>>({});
  const [activeSwipeMsgId, setActiveSwipeMsgId] = useState<string | null>(null);
  const swipeOffsetRef = useRef<number>(0);
  const swipeMsgRef = useRef<ChatMessage | null>(null);
  const swipeTrackRef = useRef<{
    msgId: string;
    startX: number;
    startY: number;
    dx: number;
    locked: boolean;
  } | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const downloadingRef = useRef<Set<string>>(new Set());
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const editInputRef = useRef<HTMLInputElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const emojiBtnRef = useRef<HTMLButtonElement | null>(null);
  const chatDragDepthRef = useRef(0);
  const prevChatJidRef = useRef<string | null>(null);
  const prevLoadingRef = useRef<boolean>(loadingMessages);
  const prevMsgCountRef = useRef<number>(messages.length);
  const prevLastMsgIdRef = useRef<string | null>(
    messages.length > 0 ? messages[messages.length - 1].id : null
  );
  const scrollAnchorRef = useRef<{
    scrollHeight: number;
    scrollTop: number;
    firstMsgId: string | null;
  } | null>(null);

  // Voice Note Recorder state & refs
  const [isRecordingVoice, setIsRecordingVoice] = useState(false);
  const [recordingSecs, setRecordingSecs] = useState(0);
  const [sendingVoice, setSendingVoice] = useState(false);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const voiceChunksRef = useRef<Blob[]>([]);
  const voiceTimerRef = useRef<number | null>(null);
  const voiceStartMsRef = useRef<number>(0);
  const voiceCancelFlagRef = useRef<boolean>(false);

  const showToast = useCallback(
    (msg: string, action?: { label: string; run: () => void }) => {
      setToastMessage(msg);
      setToastAction(action ?? null);
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
      toastTimerRef.current = window.setTimeout(
        () => {
          setToastMessage(null);
          setToastAction(null);
        },
        action ? 6000 : 2400
      );
    },
    []
  );

  useEffect(() => {
    const onSaved = () => setSavedFilesVersion((v) => v + 1);
    window.addEventListener("glassapp:file-saved", onSaved);
    return () => window.removeEventListener("glassapp:file-saved", onSaved);
  }, []);

  /** Asks where to save it; SavedFileToast (App) then says where it went. */
  const saveAndAnnounce = useCallback(
    async (dataUrl: string, fileName: string, key: string) => {
      try {
        await saveFileAs(dataUrl, fileName, key);
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err || "No se pudo guardar el archivo"));
      }
    },
    [showToast]
  );

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
      if (highlightTimerRef.current) window.clearTimeout(highlightTimerRef.current);
      if (voiceTimerRef.current) window.clearInterval(voiceTimerRef.current);
      if (mediaStreamRef.current) {
        for (const track of mediaStreamRef.current.getTracks()) track.stop();
        mediaStreamRef.current = null;
      }
    };
  }, []);

  const stopVoiceStreams = useCallback(() => {
    if (voiceTimerRef.current) {
      window.clearInterval(voiceTimerRef.current);
      voiceTimerRef.current = null;
    }
    if (mediaStreamRef.current) {
      for (const track of mediaStreamRef.current.getTracks()) track.stop();
      mediaStreamRef.current = null;
    }
    mediaRecorderRef.current = null;
  }, []);

  const handleStartVoiceRecording = useCallback(async () => {
    if (!onSendVoiceNote || isRecordingVoice || sendingVoice) return;
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      showToast("Grabación de audio no soportada en este dispositivo");
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const preferredMime = MediaRecorder.isTypeSupported("audio/ogg;codecs=opus")
        ? "audio/ogg;codecs=opus"
        : MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
          ? "audio/webm;codecs=opus"
          : "audio/webm";
      const recorder = new MediaRecorder(stream, { mimeType: preferredMime });
      mediaStreamRef.current = stream;
      mediaRecorderRef.current = recorder;
      voiceChunksRef.current = [];
      voiceCancelFlagRef.current = false;
      voiceStartMsRef.current = Date.now();
      setRecordingSecs(0);
      setIsRecordingVoice(true);
      setShowEmojiPicker(false);

      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) {
          voiceChunksRef.current.push(ev.data);
        }
      };

      recorder.onstop = () => {
        const wasCancelled = voiceCancelFlagRef.current;
        const durationSecs = Math.max(
          1,
          Math.round((Date.now() - voiceStartMsRef.current) / 1000)
        );
        const chunks = voiceChunksRef.current;
        const mime = recorder.mimeType || preferredMime || "audio/webm";
        stopVoiceStreams();
        setIsRecordingVoice(false);
        setRecordingSecs(0);

        if (wasCancelled || chunks.length === 0) return;

        const blob = new Blob(chunks, { type: mime });
        setSendingVoice(true);
        const reader = new FileReader();
        reader.onloadend = () => {
          const result = typeof reader.result === "string" ? reader.result : "";
          const base64 = result.includes(",") ? result.split(",")[1] : "";
          if (!base64) {
            setSendingVoice(false);
            showToast("No se pudo codificar la nota de voz");
            return;
          }
          void onSendVoiceNote(mime, base64, durationSecs)
            .catch((err) => {
              console.error("Failed to send voice note:", err);
              showToast("Error al enviar nota de voz");
            })
            .finally(() => {
              setSendingVoice(false);
            });
        };
        reader.readAsDataURL(blob);
      };

      recorder.start(200);
      voiceTimerRef.current = window.setInterval(() => {
        setRecordingSecs(Math.floor((Date.now() - voiceStartMsRef.current) / 1000));
      }, 250);
    } catch (err) {
      console.error("Microphone permission error:", err);
      showToast("Permiso de micrófono denegado");
      stopVoiceStreams();
      setIsRecordingVoice(false);
    }
  }, [onSendVoiceNote, isRecordingVoice, sendingVoice, showToast, stopVoiceStreams]);

  const handleCancelVoiceRecording = useCallback(() => {
    voiceCancelFlagRef.current = true;
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== "inactive") {
      mediaRecorderRef.current.stop();
    } else {
      stopVoiceStreams();
      setIsRecordingVoice(false);
      setRecordingSecs(0);
    }
  }, [stopVoiceStreams]);

  const handleSendVoiceRecording = useCallback(() => {
    voiceCancelFlagRef.current = false;
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== "inactive") {
      mediaRecorderRef.current.stop();
    }
  }, []);

  useEffect(() => {
    const previousJid = draftChatJidRef.current;
    const nextJid = chat?.jid ?? null;
    if (previousJid !== nextJid) {
      if (previousJid) {
        const pending = draftRef.current;
        if (pending.trim()) {
          draftsByChatRef.current.set(previousJid, pending);
        } else {
          draftsByChatRef.current.delete(previousJid);
        }
      }
      draftChatJidRef.current = nextJid;
      setDraft(nextJid ? (draftsByChatRef.current.get(nextJid) ?? "") : "");
    }
    setShowSearch(false);
    setMessageSearch("");
    setOnlyStarred(false);
    setShowEmojiPicker(false);
    setShowUploadModal(false);
    setPendingFiles([]);
    setIsChatDragOver(false);
    setReplyingTo(null);
    setEditingMsg(null);
    setEditDraft("");
    setContextMenu(null);
    setMenuReactionsExpanded(false);
    setForwardingMsg(null);
    setHighlightedMsgId(null);
    setDownloadErrors({});
    chatDragDepthRef.current = 0;
    scrollAnchorRef.current = null;
    // Stop any active voice recording when switching chats
    if (voiceTimerRef.current) {
      window.clearInterval(voiceTimerRef.current);
      voiceTimerRef.current = null;
    }
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== "inactive") {
      voiceCancelFlagRef.current = true;
      try {
        mediaRecorderRef.current.stop();
      } catch {
        // ignore
      }
    }
    if (mediaStreamRef.current) {
      for (const track of mediaStreamRef.current.getTracks()) track.stop();
      mediaStreamRef.current = null;
    }
    setIsRecordingVoice(false);
    setRecordingSecs(0);
  }, [chat?.jid]);

  // Ready to write as soon as a chat opens, and when typing with nothing else selected.
  useEffect(() => {
    if (!chat?.jid || readOnly) return;
    const raf = window.requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el || document.querySelector('[aria-modal="true"]')) return;
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    });
    const onKey = (e: KeyboardEvent) => {
      const paste = (e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "v";
      // AltGr, which writes characters such as @, counts as Ctrl and Alt together.
      const writes = e.key.length === 1 && e.ctrlKey === e.altKey && !e.metaKey;
      if (e.defaultPrevented || (!paste && !writes)) return;
      const at = document.activeElement;
      if (at?.closest("input, textarea, select, [contenteditable='true'], [role='dialog'], [role='menu']")) return;
      if (e.key === " " && at?.closest("button, a, [role='button'], video, audio")) return;
      if (document.querySelector('[aria-modal="true"]')) return;
      textareaRef.current?.focus();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener("keydown", onKey);
    };
  }, [chat?.jid, readOnly]);

  useEffect(() => {
    if (!draftPrefill) return;
    onPrefillConsumed?.(null);
    if (draftPrefill.jid !== chat?.jid) return;
    setDraft((current) => applyPrefill(draftPrefill, draftPrefill.jid, current));
    window.requestAnimationFrame(() => {
      textareaRef.current?.focus();
    });
  }, [draftPrefill, chat?.jid, onPrefillConsumed]);

  useEffect(() => {
    if (!pendingReplyMessage) return;
    onClearPendingReply?.();
    if (pendingReplyMessage.jid !== chat?.jid) return;
    setEditingMsg(null);
    setEditDraft("");
    setReplyingTo(pendingReplyMessage.message);
    window.requestAnimationFrame(() => {
      textareaRef.current?.focus();
    });
  }, [pendingReplyMessage, chat?.jid, onClearPendingReply]);

  const scrollToMessage = useCallback((messageId: string) => {
    const container = scrollContainerRef.current;
    if (!container) return;
    const el = container.querySelector<HTMLElement>(
      `[data-msg-id="${CSS.escape(messageId)}"]`
    );
    if (el) {
      el.scrollIntoView({ behavior: "smooth", block: "center" });
      setHighlightedMsgId(messageId);
      if (highlightTimerRef.current) window.clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = window.setTimeout(() => {
        setHighlightedMsgId(null);
      }, 1700);
    }
  }, []);

  // When the composer grows (reply or edit bar, multi-line text) the list gets shorter.
  // Keep the bottom edge where it was so the last messages are not hidden behind it.
  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let lastHeight = el.clientHeight;
    const observer = new ResizeObserver(() => {
      const h = el.clientHeight;
      const delta = lastHeight - h;
      lastHeight = h;
      if (delta > 0) el.scrollTop += delta;
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [chat?.jid]);

  // Previews arrive after their message and "typing" adds a bubble: whoever is reading the
  // last message stays on it.
  const listReady = !loadingMessages && messages.length > 0;
  useEffect(() => {
    const el = scrollContainerRef.current;
    const list = bottomRef.current?.parentElement;
    if (!el || !list || typeof ResizeObserver === "undefined") return;
    // A chat opens at the bottom, and only scrolling up leaves it: a list that grew by itself
    // must not count as leaving.
    let atBottom = true;
    let last = el.scrollTop;
    const onScroll = () => {
      if (el.scrollHeight - el.scrollTop - el.clientHeight < 60) atBottom = true;
      else if (el.scrollTop < last) atBottom = false;
      last = el.scrollTop;
    };
    const observer = new ResizeObserver(() => {
      if (atBottom) el.scrollTop = el.scrollHeight;
    });
    el.addEventListener("scroll", onScroll, { passive: true });
    observer.observe(list);
    return () => {
      el.removeEventListener("scroll", onScroll);
      observer.disconnect();
    };
  }, [chat?.jid, listReady]);

  // Jump to the message a reply quotes. When it is older than what is loaded, load older
  // pages (a few at most) until it shows up.
  const jumpToQuotedMessage = useCallback(
    async (messageId: string) => {
      const origin = chat?.jid;
      const find = () =>
        scrollContainerRef.current?.querySelector<HTMLElement>(
          `[data-msg-id="${CSS.escape(messageId)}"]`
        ) ?? null;
      if (find()) {
        scrollToMessage(messageId);
        return;
      }
      if (!onLoadOlderMessages) {
        showToast("No se encontró el mensaje en el historial cargado");
        return;
      }
      for (let i = 0; i < 6; i++) {
        const added = await onLoadOlderMessages();
        await new Promise((r) => window.setTimeout(r, 120));
        if (draftChatJidRef.current !== origin) return;
        if (find()) {
          scrollToMessage(messageId);
          return;
        }
        if (!added) break;
      }
      showToast("No se encontró el mensaje en el historial cargado");
    },
    [chat?.jid, onLoadOlderMessages, scrollToMessage, showToast]
  );

  const jumpRef = useRef(jumpToQuotedMessage);
  jumpRef.current = jumpToQuotedMessage;
  useEffect(() => {
    if (!searchTarget || loadingMessages) return;
    if (chat?.jid !== searchTarget.jid) {
      onSearchHandled?.(null);
      return;
    }
    setMessageSearch("");
    setOnlyStarred(false);
    // Wait for the initial scroll-to-bottom pass before revealing the search hit.
    const timer = window.setTimeout(() => {
      onSearchHandled?.(null);
      void jumpRef.current(searchTarget.id);
    }, 150);
    return () => window.clearTimeout(timer);
  }, [chat?.jid, searchTarget, loadingMessages, onSearchHandled]);

  const triggerLoadOlder = useCallback(() => {
    if (
      !onLoadOlderMessages ||
      loadingOlderMessages ||
      !hasMoreMessages ||
      loadingMessages
    ) {
      return;
    }
    const el = scrollContainerRef.current;
    if (el) {
      scrollAnchorRef.current = {
        scrollHeight: el.scrollHeight,
        scrollTop: el.scrollTop,
        firstMsgId: messages[0]?.id ?? null,
      };
    }
    void onLoadOlderMessages();
  }, [onLoadOlderMessages, loadingOlderMessages, hasMoreMessages, loadingMessages, messages]);

  const handleMessageListScroll = () => {
    const el = scrollContainerRef.current;
    if (!el) return;
    if (
      el.scrollTop < 120 &&
      hasMoreMessages &&
      !loadingOlderMessages &&
      !loadingMessages &&
      !onlyStarred &&
      !messageSearch.trim()
    ) {
      triggerLoadOlder();
    }
  };

  // Preserve exact scroll offset before paint when older messages are prepended
  useLayoutEffect(() => {
    const anchor = scrollAnchorRef.current;
    if (!anchor) return;
    const el = scrollContainerRef.current;
    if (!el) {
      scrollAnchorRef.current = null;
      return;
    }
    const currentFirstId = messages[0]?.id ?? null;
    if (currentFirstId !== anchor.firstMsgId) {
      el.scrollTop = anchor.scrollTop + (el.scrollHeight - anchor.scrollHeight);
      scrollAnchorRef.current = null;
    } else if (!loadingOlderMessages) {
      scrollAnchorRef.current = null;
    }
  }, [messages, loadingOlderMessages]);

  useEffect(() => {
    if (searchFocusSignal > 0) {
      setShowSearch(true);
      window.setTimeout(() => {
        searchInputRef.current?.focus();
      }, 40);
    }
  }, [searchFocusSignal]);

  useEffect(() => {
    if (!externalDroppedFiles || !chat) return;
    onClearExternalDroppedFiles?.();
    if (externalDroppedFiles.jid !== chat.jid) return;
    setPendingFiles(externalDroppedFiles.files);
    setShowUploadModal(true);
  }, [externalDroppedFiles, chat, onClearExternalDroppedFiles]);

  // Snap immediately to bottom when opening a chat or finishing initial message load;
  // smoothly scroll ONLY when a new message arrives at the bottom (never when prepending older messages).
  useEffect(() => {
    const jid = chat?.jid ?? null;
    const lastMsgId = messages.length > 0 ? messages[messages.length - 1].id : null;
    const chatChanged = prevChatJidRef.current !== jid;
    const finishedLoading = prevLoadingRef.current && !loadingMessages;
    const newMessageAtBottom =
      !chatChanged &&
      !loadingMessages &&
      !scrollAnchorRef.current &&
      messages.length > prevMsgCountRef.current &&
      lastMsgId !== null &&
      lastMsgId !== prevLastMsgIdRef.current;

    prevChatJidRef.current = jid;
    prevLoadingRef.current = loadingMessages;
    prevMsgCountRef.current = messages.length;
    prevLastMsgIdRef.current = lastMsgId;

    if (!jid || loadingMessages) return;

    const snapToBottom = () => {
      const el = scrollContainerRef.current;
      if (el) {
        el.scrollTop = el.scrollHeight;
      }
    };

    if (chatChanged || finishedLoading) {
      const rafId = window.requestAnimationFrame(() => {
        snapToBottom();
      });
      const timerId = window.setTimeout(() => {
        snapToBottom();
      }, 100);
      return () => {
        window.cancelAnimationFrame(rafId);
        window.clearTimeout(timerId);
      };
    }

    if (newMessageAtBottom) {
      const rafId = window.requestAnimationFrame(() => {
        const el = scrollContainerRef.current;
        if (el) {
          el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
        } else {
          bottomRef.current?.scrollIntoView({ behavior: "smooth" });
        }
      });
      return () => window.cancelAnimationFrame(rafId);
    }
  }, [chat?.jid, loadingMessages, messages]);

  const retriesRef = useRef(new Map<string, number>());
  const triggerDownloadRef = useRef<((chatJid: string, messageId: string, manual?: boolean) => Promise<ChatMessage | null>) | null>(null);
  const triggerDownload = useCallback(
    async (
      chatJid: string,
      messageId: string,
      manual = true
    ): Promise<ChatMessage | null> => {
      setDownloadingIds((prev) => ({ ...prev, [messageId]: true }));
      setDownloadErrors((prev) => {
        if (!(messageId in prev)) return prev;
        const next = { ...prev };
        delete next[messageId];
        return next;
      });
      try {
        // Only a click may ask the phone to re-upload expired media: each request shows a
        // sync notice on the phone, and scrolling would fire dozens of them.
        const updated = await downloadMessageMedia(chatJid, messageId, manual);
        onMessageUpdated?.(updated);
        return updated;
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        const isExpired = /404|410|expired|gone|not found|cdn|expiró|metadata/i.test(detail);
        // The connection may just be coming back: an automatic download tries again by itself.
        const tries = retriesRef.current.get(messageId) ?? 0;
        if (!manual && !isExpired && tries < 3 && draftChatJidRef.current === chatJid) {
          retriesRef.current.set(messageId, tries + 1);
          window.setTimeout(() => {
            if (draftChatJidRef.current === chatJid) void triggerDownloadRef.current?.(chatJid, messageId, false);
          }, 4000 * (tries + 1));
        }
        setDownloadErrors((prev) => ({
          ...prev,
          [messageId]: {
            label: isExpired ? "Expirado" : "Error al descargar",
            detail,
          },
        }));
        console.error("Failed to download message media:", err);
        return null;
      } finally {
        setDownloadingIds((prev) => {
          if (!prev[messageId]) return prev;
          const next = { ...prev };
          delete next[messageId];
          return next;
        });
      }
    },
    [onMessageUpdated]
  );
  triggerDownloadRef.current = triggerDownload;

  const visibleMessages = useMemo(
    () =>
      messages.filter((m) => {
        if (onlyStarred && !m.starred) return false;
        if (messageSearch.trim()) {
          if (m.revoked) return false;
          const q = messageSearch.trim().toLowerCase();
          const hay = `${m.text ?? ""} ${m.file_name ?? ""} ${m.sender_name ?? ""}`.toLowerCase();
          return hay.includes(q);
        }
        return true;
      }),
    [messages, onlyStarred, messageSearch]
  );

  const renderBlocks = useMemo(
    () => groupMessagesWithAlbums(visibleMessages),
    [visibleMessages]
  );

  const avatarByJid = useMemo(() => {
    const map = new Map<string, string>();
    if (!allChats) return map;
    for (const c of allChats) {
      const url = c.avatar_url?.trim();
      if (!url) continue;
      if (c.jid) {
        map.set(c.jid, url);
        const prefix = c.jid.split("@")[0];
        if (prefix && !map.has(prefix)) {
          map.set(prefix, url);
        }
      }
    }
    return map;
  }, [allChats]);

  const resolveSenderAvatar = useCallback(
    (senderJid?: string | null): string | null => {
      if (!senderJid) return null;
      const direct = avatarByJid.get(senderJid);
      if (direct) return direct;
      const prefix = senderJid.split("@")[0];
      return prefix ? (avatarByJid.get(prefix) ?? null) : null;
    },
    [avatarByJid]
  );

  // Automatically download missing media for visible images (stickers use IntersectionObserver in AutoDownloadSticker)
  useEffect(() => {
    if (!chat) return;
    for (const msg of visibleMessages) {
      const needsMedia = msg.kind === "image" && !msg.media_data_url;

      if (!needsMedia) continue;

      const key = `${chat.jid}:${msg.id}`;
      if (downloadingRef.current.has(key)) continue;

      downloadingRef.current.add(key);
      void triggerDownload(chat.jid, msg.id, false);
    }
  }, [chat, visibleMessages, triggerDownload]);

  const handleReplyToMessage = useCallback((msg: ChatMessage) => {
    if (msg.revoked) return;
    setEditingMsg(null);
    setEditDraft("");
    setReplyingTo(msg);
    window.requestAnimationFrame(() => {
      textareaRef.current?.focus();
    });
  }, []);

  const handleStartEditMessage = useCallback((msg: ChatMessage) => {
    if (!msg.from_me || msg.kind !== "text" || msg.revoked) return;
    setReplyingTo(null);
    setEditingMsg(msg);
    setEditDraft(msg.text ?? "");
    window.requestAnimationFrame(() => {
      editInputRef.current?.focus();
      editInputRef.current?.select();
    });
  }, []);

  const handleCancelEdit = useCallback(() => {
    setEditingMsg(null);
    setEditDraft("");
  }, []);

  const handleSaveEdit = useCallback(async () => {
    if (!editingMsg || !onEditMessage || savingEdit) return;
    const trimmed = editDraft.trim();
    if (!trimmed || trimmed === (editingMsg.text ?? "").trim()) {
      setEditingMsg(null);
      setEditDraft("");
      return;
    }
    setSavingEdit(true);
    try {
      await onEditMessage(editingMsg.chat_jid, editingMsg.id, trimmed);
      setEditingMsg(null);
      setEditDraft("");
      showToast("Mensaje editado");
    } catch {
      showToast("No se pudo editar el mensaje");
    } finally {
      setSavingEdit(false);
    }
  }, [editingMsg, editDraft, onEditMessage, savingEdit, showToast]);

  const handleComposerPaste = useCallback(
    (e: ReactClipboardEvent<HTMLTextAreaElement>) => {
      if (!onSendFile) return;
      const files = Array.from(e.clipboardData.files);
      if (!files.length) return;
      e.preventDefault();
      setPendingFiles(files);
      setShowEmojiPicker(false);
      setShowUploadModal(true);
    },
    [onSendFile]
  );

  const handleDownloadMedia = useCallback(
    async (msg: ChatMessage) => {
      if (!chat) return;
      const existingDataUrl =
        msg.kind === "audio" ? msg.audio_data_url : msg.media_data_url;

      const defaultExt =
        msg.kind === "image"
          ? "jpg"
          : msg.kind === "video" || msg.kind === "gif"
            ? "mp4"
            : msg.kind === "audio"
              ? "ogg"
              : "bin";
      const fileName = msg.file_name || `glassapp-${msg.id}.${defaultExt}`;

      if (existingDataUrl) {
        await saveAndAnnounce(existingDataUrl, fileName, msg.id);
        return;
      }

      const updated = await triggerDownload(chat.jid, msg.id);
      const nextUrl =
        updated && (msg.kind === "audio" ? updated.audio_data_url : updated.media_data_url);
      // The first click only brings it into GlassApp; the next one asks where to save it.
      if (!nextUrl) showToast("No se pudo descargar el archivo");
    },
    [chat, triggerDownload, showToast, saveAndAnnounce]
  );

  const resetSwipe = useCallback(() => {
    swipeTrackRef.current = null;
    swipeOffsetRef.current = 0;
    swipeMsgRef.current = null;
    setActiveSwipeMsgId(null);
    setSwipeOffsets((prev) => (Object.keys(prev).length === 0 ? prev : {}));
  }, []);

  const commitOrResetSwipe = useCallback(() => {
    if (swipeOffsetRef.current >= 46 && swipeMsgRef.current) {
      const msgToReply = swipeMsgRef.current;
      handleReplyToMessage(msgToReply);
    }
    resetSwipe();
  }, [handleReplyToMessage, resetSwipe]);

  const updateSwipeMove = useCallback(
    (clientX: number, clientY: number) => {
      const track = swipeTrackRef.current;
      if (!track) return;
      if (!track.locked && window.getSelection()?.toString()) {
        resetSwipe();
        return;
      }
      const dx = clientX - track.startX;
      const dy = Math.abs(clientY - track.startY);
      if (!track.locked && dy > 14 && dy > Math.abs(dx)) {
        resetSwipe();
        return;
      }
      if (track.locked || (dx > 10 && Math.abs(dx) > dy * 1.4)) {
        track.locked = true;
        const clamped = Math.max(0, Math.min(68, dx * 0.72));
        track.dx = clamped;
        swipeOffsetRef.current = clamped;
        setSwipeOffsets((prev) => ({ ...prev, [track.msgId]: clamped }));
      }
    },
    [resetSwipe]
  );

  useEffect(() => {
    if (!activeSwipeMsgId) return;
    const onWindowPointerMove = (e: PointerEvent) => {
      updateSwipeMove(e.clientX, e.clientY);
    };
    window.addEventListener("pointermove", onWindowPointerMove);
    window.addEventListener("pointerup", commitOrResetSwipe);
    window.addEventListener("pointercancel", resetSwipe);
    window.addEventListener("blur", resetSwipe);
    return () => {
      window.removeEventListener("pointermove", onWindowPointerMove);
      window.removeEventListener("pointerup", commitOrResetSwipe);
      window.removeEventListener("pointercancel", resetSwipe);
      window.removeEventListener("blur", resetSwipe);
    };
  }, [activeSwipeMsgId, updateSwipeMove, commitOrResetSwipe, resetSwipe]);

  const handleSwipePointerDown = (
    e: ReactPointerEvent<HTMLDivElement>,
    msg: ChatMessage
  ) => {
    if (e.button !== 0) return;
    const targetEl = e.target as HTMLElement | null;
    if (targetEl?.closest("a, button, input, textarea, [data-no-swipe]")) return;
    setActiveSwipeMsgId(msg.id);
    swipeOffsetRef.current = 0;
    swipeMsgRef.current = msg;
    swipeTrackRef.current = {
      msgId: msg.id,
      startX: e.clientX,
      startY: e.clientY,
      dx: 0,
      locked: false,
    };
  };

  const handleSwipePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    updateSwipeMove(e.clientX, e.clientY);
  };

  const handleSubmit = async () => {
    const trimmed = draft.trim();
    if (!trimmed || sending || !chat) return;
    const quoted = replyingTo;
    const quotedId = quoted?.id ?? null;
    const targetJid = chat.jid;
    setDraft("");
    draftsByChatRef.current.delete(targetJid);
    setReplyingTo(null);
    setShowEmojiPicker(false);
    try {
      await onSendMessage(trimmed, quotedId);
    } catch {
      // Give the text back so nothing the user typed is lost.
      if (draftChatJidRef.current === targetJid) {
        setDraft((current) => (current.trim() ? current : trimmed));
        if (quoted) setReplyingTo(quoted);
      } else {
        draftsByChatRef.current.set(targetJid, trimmed);
      }
      showToast("No se pudo enviar el mensaje");
    }
  };

  const handleInsertEmoji = (emoji: string) => {
    const el = textareaRef.current;
    if (el) {
      const start = el.selectionStart ?? draft.length;
      const end = el.selectionEnd ?? draft.length;
      const next = draft.slice(0, start) + emoji + draft.slice(end);
      setDraft(next);
      window.requestAnimationFrame(() => {
        el.focus();
        const pos = start + emoji.length;
        el.setSelectionRange(pos, pos);
      });
    } else {
      setDraft((prev) => prev + emoji);
    }
  };

  if (!chat) {
    return (
      <div className="animate-view-in flex flex-1 flex-col items-center justify-center">
        <div
          className={"flex max-w-sm flex-col items-center px-8 py-10 text-center"}
        >
          <MessageSquareDashed className="mb-4 h-7 w-7 text-[var(--text-tertiary)]" />
          <h2 className="text-lg font-semibold" style={{ color: "var(--text-primary)" }}>
            Selecciona una conversación
          </h2>
          <p className="mt-1.5 text-xs leading-relaxed" style={{ color: "var(--text-secondary)" }}>
            Elige un chat de la lista para ver tus mensajes.
          </p>
        </div>
      </div>
    );
  }

  const hasDraggedFiles = (dt: DataTransfer | null | undefined): boolean => {
    if (!dt) return false;
    if (dt.files && dt.files.length > 0) return true;
    const types = Array.from(dt.types ?? []);
    return types.includes("Files");
  };

  const handleChatDragEnter = (e: DragEvent<HTMLElement>) => {
    if (!hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    if (readOnly || !onSendFile || showUploadModal) return;
    chatDragDepthRef.current += 1;
    setIsChatDragOver(true);
  };

  const handleChatDragOver = (e: DragEvent<HTMLElement>) => {
    if (!hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = readOnly || !onSendFile ? "none" : "copy";
  };

  const handleChatDragLeave = (e: DragEvent<HTMLElement>) => {
    if (!hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    chatDragDepthRef.current = Math.max(0, chatDragDepthRef.current - 1);
    if (chatDragDepthRef.current === 0) {
      setIsChatDragOver(false);
    }
  };

  const handleChatDrop = (e: DragEvent<HTMLElement>) => {
    if (!hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    chatDragDepthRef.current = 0;
    setIsChatDragOver(false);
    const files = Array.from(e.dataTransfer.files);
    if (files.length && onSendFile && !readOnly) {
      setPendingFiles(files);
      setShowUploadModal(true);
    }
  };

  const keepSticker = async (messageId: string) => {
    try {
      await onSaveSticker?.(messageId);
      showToast("Sticker guardado. Lo tienes en Stickers, en Guardados");
    } catch (err) {
      notify(errorText(err, "No se pudo guardar el sticker"));
      throw err;
    }
  };

  const renderMeta = (msg: ChatMessage) => (
    <>
      {msg.starred && <Star className="h-2.5 w-2.5 fill-current text-[var(--accent-blue)]" />}
      {msg.edited && <span className="italic opacity-80">Editado</span>}
      <span>{formatMessageTime(msg.timestamp)}</span>
      <MessageStatusTicks status={msg.receipt_status} fromMe={msg.from_me} />
    </>
  );

  // Every photo and video of the loaded conversation can be browsed from the viewer.
  const viewerItems: AlbumMediaItem[] = viewerMsgId
    ? messages
        .filter((m) => (m.kind === "image" || m.kind === "video") && !m.revoked)
        .map((m) => ({
          id: m.id,
          kind: m.kind === "video" ? "video" : "image",
          src: m.media_data_url ?? "",
          title: m.text?.trim() || (m.from_me ? "Tú" : m.sender_name || chat.name),
          subtitle: `${m.from_me ? "Tú" : m.sender_name || chat.name} · ${formatMessageTime(m.timestamp)}`,
          fileName: m.file_name || undefined,
        }))
    : [];
  const openDocument = docViewerId ? messages.find((m) => m.id === docViewerId && !m.revoked) ?? null : null;
  const viewerIndex = viewerItems.findIndex((item) => item.id === viewerMsgId);

  const viewerActions = (id: string): ContextMenuItem[] => {
    const msg = messages.find((m) => m.id === id);
    if (!msg) return [];
    const leaveFor = (run: () => void) => () => {
      setViewerMsgId(null);
      run();
    };
    return [
      {
        id: "reply",
        label: "Responder",
        icon: <Reply className="h-4 w-4" />,
        onClick: leaveFor(() => handleReplyToMessage(msg)),
      },
      ...(onForwardMessage
        ? [
            {
              id: "forward",
              label: "Reenviar",
              icon: <Forward className="h-4 w-4" />,
              onClick: leaveFor(() => setForwardingMsg(msg)),
            },
          ]
        : []),
      {
        id: "star",
        label: msg.starred ? "Quitar destacado" : "Destacar",
        icon: <Star className={`h-4 w-4 ${msg.starred ? "fill-current" : ""}`} />,
        onClick: () => void onToggleStar(msg.chat_jid, msg.id),
      },
      {
        id: "go-to-message",
        label: "Ir al mensaje",
        icon: <MessageSquare className="h-4 w-4" />,
        onClick: leaveFor(() => void jumpToQuotedMessage(msg.id)),
      },
    ];
  };

  const messageContextItems: ContextMenuItem[] = contextMenu
    ? (() => {
        const target = contextMenu.msg;
        const isTargetSticker =
          target.kind === "sticker" ||
          target.kind === "audio_sticker" ||
          (Boolean(target.audio_data_url) && Boolean(target.media_data_url));
        const isDownloadableMedia =
          target.kind === "image" ||
          target.kind === "video" ||
          target.kind === "gif" ||
          target.kind === "document" ||
          target.kind === "audio";
        const isPinned = chat.pinned_message_id === target.id;
        const senderDisplay =
          target.sender_name?.trim() ||
          target.sender_jid?.split("@")[0] ||
          "contacto";

        const list: ContextMenuItem[] = [];

        if (!target.revoked) {
          // 1. Responder
          list.push({
            id: "reply",
            label: "Responder",
            icon: <Reply className="h-4 w-4" />,
            onClick: () => handleReplyToMessage(target),
          });

          // 2. Responder en privado (grupos, !from_me)
          if (chat.is_group && !target.from_me && target.sender_jid && onReplyPrivately) {
            list.push({
              id: "reply-private",
              label: "Responder en privado",
              icon: <CornerUpRight className="h-4 w-4" />,
              onClick: () => onReplyPrivately(target),
            });
          }

          // 3. Enviar mensaje a <sender> (grupos, !from_me)
          if (chat.is_group && !target.from_me && target.sender_jid && onMessageSender) {
            list.push({
              id: "message-sender",
              label: `Enviar mensaje a ${senderDisplay}`,
              icon: <MessageSquare className="h-4 w-4" />,
              onClick: () => onMessageSender(target.sender_jid, senderDisplay),
            });
          }

          // 4. Copiar
          if (target.text?.trim()) {
            list.push({
              id: "copy",
              label: "Copiar",
              icon: <Copy className="h-4 w-4" />,
              onClick: () => {
                void navigator.clipboard?.writeText(target.text!.trim());
                showToast("Texto copiado");
              },
            });
          }

          // 5. Reaccionar (toggles expanded emoji picker right on the floating pill)
          if (onSendReaction) {
            list.push({
              id: "react",
              label: "Reaccionar",
              icon: <Smile className="h-4 w-4" />,
              keepOpen: true,
              onClick: () => setMenuReactionsExpanded((v) => !v),
            });
          }

          // 6. Reenviar
          if (onForwardMessage) {
            list.push({
              id: "forward",
              label: "Reenviar",
              icon: <Forward className="h-4 w-4" />,
              onClick: () => setForwardingMsg(target),
            });
          }

          // 7. Fijar / Desfijar
          if (onPinMessage) {
            list.push({
              id: "pin-msg",
              label: isPinned ? "Desfijar para todos" : "Fijar para todos",
              icon: isPinned ? (
                <PinOff className="h-4 w-4" />
              ) : (
                <Pin className="h-4 w-4" />
              ),
              onClick: () => {
                void onPinMessage(chat.jid, isPinned ? null : target.id)
                  .then(() =>
                    showToast(isPinned ? "Mensaje desfijado" : "Mensaje fijado")
                  )
                  .catch((err) => notify(errorText(err, "No se pudo actualizar el mensaje fijado")));
              },
            });
          }

          // 8. Pregúntale a Meta AI
          if (onAskMetaAi && (target.kind === "image" || target.text?.trim())) {
            list.push({
              id: "ask-meta-ai",
              label: "Pregúntale a Meta AI",
              icon: <Sparkles className="h-4 w-4 text-[var(--accent-blue)]" />,
              onClick: () => {
                if (target.kind === "image") showToast("Preparando la imagen...");
                void onAskMetaAi(target);
              },
            });
          }

          // 9. Destacar / Quitar destacado
          list.push({
            id: "star",
            label: target.starred ? "Quitar destacado" : "Destacar",
            icon: (
              <Star
                className={`h-4 w-4 ${target.starred ? "fill-current text-[var(--accent-blue)]" : ""}`}
              />
            ),
            onClick: () => void onToggleStar(target.chat_jid, target.id),
          });

          // 10. Editar
          if (target.from_me && target.kind === "text" && onEditMessage) {
            list.push({
              id: "edit",
              label: "Editar",
              icon: <Pencil className="h-4 w-4" />,
              onClick: () => handleStartEditMessage(target),
            });
          }

          // 11. Guardar sticker
          if (isTargetSticker && onSaveSticker) {
            list.push({
              id: "save-sticker",
              label: "Guardar sticker",
              icon: <BookmarkPlus className="h-4 w-4 text-[var(--accent-blue)]" />,
              onClick: () => void keepSticker(target.id).catch(() => {}),
            });
          }

          if (target.kind === "document") {
            list.push({
              id: "view-document",
              label: "Ver documento",
              icon: <FileText className="h-4 w-4" />,
              onClick: () => setDocViewerId(target.id),
            });
          }

          // 12. Guardar en el equipo
          if (isDownloadableMedia) {
            list.push({
              id: "download",
              label: (target.kind === "audio" ? target.audio_data_url : target.media_data_url) ? "Guardar como" : "Descargar",
              icon: <Download className="h-4 w-4" />,
              onClick: () => void handleDownloadMedia(target),
            });
          }

          // 13-14. Divider + Reportar
          list.push({
            id: "report",
            label: "Reportar",
            icon: <ThumbsDown className="h-4 w-4" />,
            dividerBefore: list.length > 0,
            onClick: () => showToast("Para reportar este mensaje, abre WhatsApp en el teléfono"),
          });
        }

        // 15. Eliminar
        if (onRevokeMessage) {
          const canDeleteForEveryone = target.from_me && !target.revoked;
          if (canDeleteForEveryone) {
            list.push({
              id: "delete-everyone",
              label: "Eliminar para todos",
              icon: <Trash2 className="h-4 w-4" />,
              danger: true,
              onClick: () => {
                void onRevokeMessage(target.chat_jid, target.id, true)
                  .then(() => showToast("Mensaje eliminado para todos"))
                  .catch((err) => notify(errorText(err, "No se pudo eliminar el mensaje")));
              },
            });
            list.push({
              id: "delete-me",
              label: "Eliminar para mí",
              icon: <Trash2 className="h-4 w-4" />,
              danger: true,
              onClick: () => {
                void onRevokeMessage(target.chat_jid, target.id, false)
                  .then(() => showToast("Mensaje eliminado"))
                  .catch((err) => notify(errorText(err, "No se pudo eliminar el mensaje")));
              },
            });
          } else {
            list.push({
              id: "delete-me",
              label: "Eliminar",
              icon: <Trash2 className="h-4 w-4" />,
              danger: true,
              dividerBefore: target.revoked && list.length > 0,
              onClick: () => {
                void onRevokeMessage(target.chat_jid, target.id, false)
                  .then(() => showToast("Mensaje eliminado"))
                  .catch((err) => notify(errorText(err, "No se pudo eliminar el mensaje")));
              },
            });
          }
        }

        return list;
      })()
    : [];

  const pinnedMessage = chat.pinned_message_id
    ? messages.find((m) => m.id === chat.pinned_message_id) ?? null
    : null;

  return (
    <section
      onContextMenu={keepTextMenu}
      onDragEnter={handleChatDragEnter}
      onDragOver={handleChatDragOver}
      onDragLeave={handleChatDragLeave}
      onDrop={handleChatDrop}
      className="animate-view-in relative flex min-h-0 flex-1 flex-col"
    >
      {/* Drag & drop overlay when dragging a file directly over the chat */}
      {isChatDragOver && !showUploadModal && (
        <div className="animate-view-in pointer-events-none absolute inset-0 z-30 flex items-center justify-center border-2 border-dashed border-[var(--accent-blue)] bg-[var(--page)]/90">
          <div
            className={"flex flex-col items-center gap-2 px-7 py-5 text-center"}
          >
            <UploadCloud className="h-8 w-8 text-[var(--accent-blue)]" />
            <p className="text-sm font-semibold" style={{ color: "var(--text-primary)" }}>
              Suelta los archivos aquí para adjuntarlos
            </p>
            <p className="text-xs" style={{ color: "var(--text-secondary)" }}>
              Se enviará a {chat.name}
            </p>
          </div>
        </div>
      )}
      {/* Header plane, with the pinned message and the search field below it */}
      <div className="z-20 flex shrink-0 flex-col">
        <header
          className="chat-head flex h-[68px] items-center justify-between gap-3 pr-4 pl-7"
        >
          <button
            type="button"
            onClick={() => onOpenProfile?.()}
            title="Ver perfil del contacto"
            className="group flex min-w-0 flex-1 cursor-pointer items-center gap-3 rounded-2xl text-left transition-opacity hover:opacity-90"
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

            <div className="min-w-0">
              <h2
                className="truncate text-[15px] font-semibold tracking-tight"
                style={{ color: "var(--text-primary)" }}
              >
                {chat.name}
              </h2>
              <p
                className="flex items-center gap-1.5 truncate text-xs"
                style={{ color: "var(--text-secondary)" }}
              >
                {presence?.status === "typing" ? (
                  <span className="font-medium text-[var(--accent-green)]">Escribiendo...</span>
                ) : presence?.status === "recording" ? (
                  <span className="font-medium text-[var(--accent-green)]">Grabando audio...</span>
                ) : !chat.is_group && presence?.status === "online" ? (
                  <span className="inline-flex items-center gap-1.5 font-medium text-[var(--accent-green)]">
                    <span className="h-1.5 w-1.5 rounded-full bg-[var(--accent-green)]" />
                    En línea
                  </span>
                ) : !chat.is_group &&
                  presence?.status === "offline" &&
                  presence.last_seen ? (
                  <span>{formatLastSeen(presence.last_seen)}</span>
                ) : isChannel(chat) ? (
                  <span>Canal de difusión</span>
                ) : (
                  <>
                    <Lock className="h-3 w-3 shrink-0 opacity-80" />
                    <span>
                      {chat.is_group
                        ? "Grupo · Cifrado de extremo a extremo"
                        : "Cifrado de extremo a extremo"}
                    </span>
                  </>
                )}
              </p>
            </div>
          </button>

          <div className="flex shrink-0 items-center">
            {!readOnly && (
              <>
                <button
                  type="button"
                  onClick={() => {
                    if (onStartCall) {
                      onStartCall(chat, false);
                    } else {
                      showToast("Llamadas no disponibles");
                    }
                  }}
                  title="Llamar"
                  aria-label="Llamar"
                  className="icon-btn"
                >
                  <Phone className="h-5 w-5" strokeWidth={1.75} />
                </button>
                {onStartCall && !chat.is_group && (
                  <button
                    type="button"
                    onClick={() => onStartCall(chat, true)}
                    title="Videollamada"
                    aria-label="Videollamada"
                    className="icon-btn"
                  >
                    <Video className="h-5 w-5" strokeWidth={1.75} />
                  </button>
                )}
              </>
            )}

            <button
              type="button"
              onClick={() => setShowSearch((v) => !v)}
              title="Buscar en este chat"
              aria-label="Buscar en este chat"
              className="icon-btn"
              aria-pressed={showSearch}
            >
              <Search className="h-5 w-5" strokeWidth={1.75} />
            </button>

            <button
              type="button"
              onClick={() => setOnlyStarred((v) => !v)}
              title="Filtrar destacados en este chat"
              aria-label="Filtrar destacados en este chat"
              className="icon-btn"
              aria-pressed={onlyStarred}
            >
              <Star strokeWidth={1.75} className={`h-5 w-5 ${onlyStarred ? "fill-current" : ""}`} />
            </button>
          </div>
        </header>

        {chat.pinned_message_id && (
          <div
            className="chat-head flex items-center justify-between gap-2.5 py-2 pr-6 pl-7"
          >
            <button
              type="button"
              onClick={() => {
                if (chat.pinned_message_id) {
                  scrollToMessage(chat.pinned_message_id);
                }
              }}
              className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left transition-opacity hover:opacity-85"
              title="Ir al mensaje fijado"
            >
              <span
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full"
                style={{
                  background: "color-mix(in srgb, var(--accent-blue) 16%, transparent)",
                  color: "var(--accent-blue)",
                }}
              >
                <Pin className="h-3 w-3 rotate-45" />
              </span>
              <div className="min-w-0 flex-1">
                <span
                  className="block text-[10.5px] font-semibold leading-tight"
                  style={{ color: "var(--accent-blue)" }}
                >
                  Mensaje fijado
                </span>
                <p
                  className="truncate text-[12px] leading-snug"
                  style={{ color: "var(--text-primary)" }}
                >
                  {pinnedMessage
                    ? getMessagePreviewSnippet(pinnedMessage)
                    : "Mensaje fijado en este chat"}
                </p>
              </div>
            </button>

            {onPinMessage && (
              <button
                type="button"
                onClick={() => {
                  void onPinMessage(chat.jid, null).then(() =>
                    showToast("Mensaje desfijado")
                  );
                }}
                aria-label="Desfijar mensaje"
                title="Desfijar mensaje"
                className="spring-tap flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-full hover:bg-[var(--surface-hover)]"
                style={{ color: "var(--text-secondary)" }}
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        )}

        {showSearch && (
          <div
            className="chat-head flex items-center gap-2.5 px-7 py-3"
          >
            <Search className="h-3.5 w-3.5" style={{ color: "var(--text-tertiary)" }} />
            <input
              ref={searchInputRef}
              type="text"
              autoFocus
              value={messageSearch}
              onChange={(e) => setMessageSearch(e.target.value)}
              placeholder="Buscar en la conversación..."
              className="flex-1 bg-transparent text-[15px] outline-none placeholder:text-[var(--text-tertiary)]"
              style={{ color: "var(--text-primary)" }}
            />
            {messageSearch && (
              <button
                type="button"
                onClick={() => setMessageSearch("")}
                className="cursor-pointer"
                style={{ color: "var(--text-tertiary)" }}
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        )}
      </div>

      {/* Scrollable Message Canvas */}
      <div
        ref={scrollContainerRef}
        onScroll={handleMessageListScroll}
        className="msg-list glass-scroll min-h-0 flex-1 overflow-y-auto px-7 pt-6 pb-4"
      >
        {loadingMessages ? (
          <div className="flex h-full items-center justify-center">
            <div
              className={`liquid-glass ${glassStyle} rounded-full px-4 py-2 text-xs`}
              style={{ color: "var(--text-secondary)" }}
            >
              Cargando mensajes...
            </div>
          </div>
        ) : visibleMessages.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 px-4 text-center">
            <div
              className={`liquid-glass ${glassStyle} rounded-2xl px-5 py-3 text-xs`}
              style={{ color: "var(--text-secondary)" }}
            >
              {onlyStarred
                ? "No hay mensajes destacados en este chat."
                : messageSearch
                  ? "No se encontraron coincidencias."
                  : "Aún no hay mensajes en esta conversación."}
            </div>
            {!onlyStarred && !messageSearch.trim() && onFetchPhoneHistory && (
              <button
                type="button"
                disabled={fetchingPhoneHistory}
                onClick={() => void onFetchPhoneHistory()}
                className="history-btn inline-flex cursor-pointer items-center gap-2 px-4 py-2 text-[13px] font-medium disabled:cursor-wait disabled:opacity-80"
                style={{ color: "var(--accent-blue)" }}
              >
                {fetchingPhoneHistory ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--accent-blue)]" />
                    <span>Solicitando historial a tu teléfono...</span>
                  </>
                ) : (
                  <>
                    <Smartphone className="h-3.5 w-3.5 shrink-0 opacity-90" />
                    <span>
                      Traer mensajes anteriores del teléfono
                    </span>
                  </>
                )}
              </button>
            )}
            {!onlyStarred &&
              !messageSearch.trim() &&
              phoneHistoryEmpty &&
              !fetchingPhoneHistory && (
                <p
                  className="max-w-xs text-[11.5px] leading-relaxed"
                  style={{ color: "var(--text-tertiary)" }}
                >
                  Tu teléfono no envió mensajes antiguos para este chat (ábrelo en tu teléfono
                  para sincronizarlo)
                </p>
              )}
          </div>
        ) : (
          <div className="mx-auto flex max-w-3xl flex-col">
            {(() => {
              // Only one "older messages" control at a time: while older messages are still
              // stored locally the pagination pill below loads them; after that, this pill
              // asks the phone for more.
              const localOlderAvailable =
                (hasMoreMessages && Boolean(onLoadOlderMessages)) || loadingOlderMessages;
              if (localOlderAvailable) return null;
              const oldestMsg = messages[0];
              const reachedOriginSystemMsg =
                !hasMoreMessages &&
                oldestMsg?.kind === "system" &&
                Boolean(
                  oldestMsg.text &&
                    /(Se creó el grupo|fue añadido al grupo|se unió a través de un enlace)/i.test(
                      oldestMsg.text
                    )
                );
              const hidePhoneFetch =
                reachedOriginSystemMsg || (phoneHistoryEmpty && messages.length > 0);

              if (hidePhoneFetch && !onlyStarred && !messageSearch.trim()) {
                return (
                  <div className="flex justify-center pt-1 pb-2">
                    <span
                      className="inline-flex items-center gap-1.5 rounded-full border border-white/10 bg-white/[0.06] px-3.5 py-1 text-[11px]"
                      style={{ color: "var(--text-muted)" }}
                    >
                      <Lock className="h-3 w-3 opacity-80" />
                      Los mensajes están cifrados de extremo a extremo.
                    </span>
                  </div>
                );
              }

              if (!onlyStarred && !messageSearch.trim() && onFetchPhoneHistory) {
                return (
                  <div className="flex justify-center pt-1 pb-0.5">
                    <button
                      type="button"
                      disabled={fetchingPhoneHistory}
                      onClick={() => void onFetchPhoneHistory()}
                      className="history-btn inline-flex cursor-pointer items-center gap-2 px-4 py-2 text-[13px] font-medium disabled:cursor-wait disabled:opacity-80"
                      style={{ color: "var(--accent-blue)" }}
                    >
                      {fetchingPhoneHistory ? (
                        <>
                          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--accent-blue)]" />
                          <span>Solicitando historial a tu teléfono...</span>
                        </>
                      ) : (
                        <>
                          <Smartphone className="h-3.5 w-3.5 shrink-0 opacity-85" />
                          <span>
                            Traer mensajes anteriores del teléfono
                          </span>
                        </>
                      )}
                    </button>
                  </div>
                );
              }
              return null;
            })()}
            {/* Top Load-Older Pagination Pill */}
            {(loadingOlderMessages ||
              (hasMoreMessages &&
                Boolean(onLoadOlderMessages) &&
                !onlyStarred &&
                !messageSearch.trim())) && (
              <div className="flex justify-center pt-0.5 pb-1">
                <button
                  type="button"
                  disabled={loadingOlderMessages}
                  onClick={triggerLoadOlder}
                  className={`liquid-glass ${glassStyle} spring-tap inline-flex cursor-pointer items-center gap-2 rounded-full px-3.5 py-1.5 text-[11.5px] font-medium disabled:cursor-wait disabled:opacity-80`}
                  style={{ color: "var(--text-secondary)" }}
                >
                  {loadingOlderMessages ? (
                    <>
                      <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent-blue)]" />
                      <span>Cargando mensajes anteriores...</span>
                    </>
                  ) : (
                    <span>Cargar mensajes anteriores</span>
                  )}
                </button>
              </div>
            )}
            {renderBlocks.map((block, blockIndex) => {
              const blockTimestamp =
                block.type !== "single" ? block.items[0].timestamp : block.msg.timestamp;
              const prevBlock = blockIndex > 0 ? renderBlocks[blockIndex - 1] : null;
              const prevTimestamp = prevBlock
                ? prevBlock.type !== "single"
                  ? prevBlock.items[prevBlock.items.length - 1].timestamp
                  : prevBlock.msg.timestamp
                : null;
              const currentDayKey = getLocalDayKey(blockTimestamp);
              const prevDayKey = prevTimestamp !== null ? getLocalDayKey(prevTimestamp) : null;
              const showDateSeparator = currentDayKey !== prevDayKey;
              const curFromMe =
                block.type !== "single" ? block.from_me : block.msg.from_me;
              const curSenderJid =
                block.type !== "single" ? block.sender_jid : block.msg.sender_jid;
              const curIsSystem = block.type === "single" && block.msg.kind === "system";
              const prevIsSystem =
                prevBlock !== null &&
                prevBlock.type === "single" &&
                prevBlock.msg.kind === "system";
              const prevSameSender =
                prevBlock !== null &&
                !showDateSeparator &&
                !curIsSystem &&
                !prevIsSystem &&
                (prevBlock.type !== "single"
                  ? prevBlock.from_me === curFromMe && prevBlock.sender_jid === curSenderJid
                  : prevBlock.msg.from_me === curFromMe &&
                    prevBlock.msg.sender_jid === curSenderJid);
              const isFirstInSenderRun = !prevSameSender;
              const rowSpacingClass =
                blockIndex === 0 || showDateSeparator
                  ? ""
                  : prevSameSender
                    ? "mt-0.5"
                    : chat.is_group
                      ? "mt-3"
                      : "mt-2.5";
              const renderGroupSenderAvatar = (
                senderJid: string,
                senderName: string
              ) => {
                if (!chat.is_group || curFromMe) return null;
                if (!isFirstInSenderRun) {
                  return <div className="w-7 shrink-0" aria-hidden="true" />;
                }
                const displayName = senderName?.trim() || senderJid.split("@")[0] || "Contacto";
                return (
                  <button
                    type="button"
                    data-no-swipe
                    onPointerDown={(e) => e.stopPropagation()}
                    onDoubleClick={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (onMessageSender && senderJid) {
                        onMessageSender(senderJid, displayName);
                      } else {
                        onOpenProfile?.();
                      }
                    }}
                    title={displayName}
                    aria-label={`Ver perfil o chatear con ${displayName}`}
                    className="spring-tap mt-0.5 shrink-0 cursor-pointer self-start rounded-full transition-transform hover:scale-105"
                  >
                    <Avatar
                      name={displayName}
                      seed={senderJid || displayName}
                      avatarUrl={resolveSenderAvatar(senderJid)}
                      sizeClass="h-7 w-7"
                      textClass="text-[11px]"
                      iconClass="h-3.5 w-3.5"
                    />
                  </button>
                );
              };
              const dateSeparatorNode = showDateSeparator ? (
                <div className="my-2.5 flex justify-center">
                  <span
                    className="day-label px-3.5 py-1 text-[12px] font-medium"
                    style={{ color: "var(--text-secondary)" }}
                  >
                    {formatDateSeparatorLabel(blockTimestamp)}
                  </span>
                </div>
              ) : null;

              if (block.type === "stickers") {
                const { items, from_me: fromMe, sender_name: senderName } = block;
                return (
                  <Fragment key={block.id}>
                    {dateSeparatorNode}
                    <div
                      className={`chat-msg-row group relative flex items-end gap-2 ${rowSpacingClass} ${
                        fromMe ? "justify-end" : "justify-start"
                      }`}
                    >
                      {renderGroupSenderAvatar(block.sender_jid, senderName)}
                      <div className={`flex flex-col ${fromMe ? "items-end" : "items-start"}`}>
                        {chat.is_group && !fromMe && isFirstInSenderRun && senderName && (
                          <div
                            className="mb-1 px-1 text-[11px] font-semibold"
                            style={{ color: senderColor(block.sender_jid || senderName) }}
                          >
                            {senderName}
                          </div>
                        )}
                        <div className="grid grid-cols-2 gap-x-2 gap-y-2">
                          {items.map((item) => {
                            const itemAudio =
                              item.kind === "audio_sticker" || Boolean(item.audio_data_url);
                            return (
                              <div
                                key={item.id}
                                data-msg-id={item.id}
                                onContextMenu={(e) => {
                                  e.preventDefault();
                                  e.stopPropagation();
                                  setContextMenu({ x: e.clientX, y: e.clientY, msg: item });
                                }}
                                className={`flex flex-col ${
                                  fromMe ? "items-end animate-bubble-me" : "items-start animate-bubble-in"
                                } ${highlightedMsgId === item.id ? "rounded-2xl ring-2 ring-[var(--accent-blue)]/60" : ""}`}
                              >
                                <AutoDownloadSticker
                                  imageSrc={item.media_data_url}
                                  audioSrc={item.audio_data_url}
                                  isAudioSticker={itemAudio}
                                  caption={item.text}
                                  downloading={Boolean(downloadingIds[item.id])}
                                  errorInfo={downloadErrors[item.id] ?? null}
                                  onAutoDownload={() => {
                                    const key = `${chat.jid}:${item.id}:stk`;
                                    if (downloadingRef.current.has(key)) return;
                                    downloadingRef.current.add(key);
                                    void triggerDownload(chat.jid, item.id, false);
                                  }}
                                  onManualDownload={() => triggerDownload(chat.jid, item.id)}
                                  onSave={onSaveSticker && (() => keepSticker(item.id))}
                                />
                                <span
                                  className="mt-1 inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px]"
                                  style={{
                                    background: "var(--glass-bg-regular)",
                                    color: "var(--text-secondary)",
                                  }}
                                >
                                  <span>{formatMessageTime(item.timestamp)}</span>
                                  <MessageStatusTicks
                                    status={item.receipt_status}
                                    fromMe={item.from_me}
                                  />
                                </span>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    </div>
                  </Fragment>
                );
              }

              if (block.type === "album") {
                const { items, from_me: fromMe, sender_name: senderName, timestamp } = block;
                const displayItems = items.slice(0, 4);
                const extraCount = items.length > 4 ? items.length - 4 : 0;
                const albumCaptions = items
                  .map((it) => it.text?.trim())
                  .filter((t): t is string => Boolean(t));
                const anyStarred = items.some((it) => it.starred);

                return (
                  <Fragment key={block.id}>
                    {dateSeparatorNode}
                    <div
                      data-msg-id={items[0]?.id}
                      className={`chat-msg-row group relative flex items-end gap-2 ${rowSpacingClass} ${
                        fromMe ? "justify-end" : "justify-start"
                      }`}
                    >
                      {renderGroupSenderAvatar(block.sender_jid, senderName)}
                      <div
                        className={`w-[420px] max-w-[72%] rounded-[14px] p-1 ${
                          fromMe
                            ? "bubble-me animate-bubble-me rounded-br-[5px]"
                            : "bubble-them animate-bubble-in rounded-bl-[5px]"
                        }`}
                      >
                        {chat.is_group && !fromMe && isFirstInSenderRun && senderName && (
                          <div
                            className="px-1.5 pt-0.5 pb-1 text-[11px] font-semibold"
                            style={{ color: senderColor(block.sender_jid || senderName) }}
                          >
                            {senderName}
                          </div>
                        )}

                        <div className="grid grid-cols-2 gap-1">
                          {displayItems.map((item, idx) => {
                            const isThreeHero = items.length === 3 && idx === 0;
                            const isLastWithMore = idx === 3 && extraCount > 0;
                            const isItemDownloading = Boolean(downloadingIds[item.id]);
                            const overlayLabel = isLastWithMore ? `+${extraCount}` : null;

                            if (item.kind === "image") {
                              if (item.media_data_url) {
                                return (
                                  <AutoHdImage
                                    key={item.id}
                                    src={item.media_data_url}
                                    alt={item.text || "Imagen"}
                                    isDownloading={isItemDownloading}
                                    square={!isThreeHero}
                                    wide={isThreeHero}
                                    overlayText={overlayLabel}
                                    onUpgradeHd={() => {
                                      const key = `${chat.jid}:${item.id}:hd`;
                                      if (downloadingRef.current.has(key)) return;
                                      downloadingRef.current.add(key);
                                      void triggerDownload(chat.jid, item.id, false);
                                    }}
                                    onOpenLightbox={() => setViewerMsgId(item.id)}
                                    onContextMenu={(e) => {
                                      e.preventDefault();
                                      e.stopPropagation();
                                      setContextMenu({ x: e.clientX, y: e.clientY, msg: item });
                                    }}
                                  />
                                );
                              }
                              return (
                                <button
                                  key={item.id}
                                  type="button"
                                  disabled={isItemDownloading}
                                  onClick={() => void triggerDownload(chat.jid, item.id)}
                                  onContextMenu={(e) => {
                                    e.preventDefault();
                                    e.stopPropagation();
                                    setContextMenu({ x: e.clientX, y: e.clientY, msg: item });
                                  }}
                                  className={`relative flex ${
                                    isThreeHero ? "col-span-2 aspect-[16/10]" : "aspect-square"
                                  } w-full cursor-pointer flex-col items-center justify-center gap-1 rounded-[14px] border border-white/15 bg-black/25 text-white/80 transition-colors hover:bg-black/35 disabled:cursor-wait`}
                                >
                                  {isItemDownloading ? (
                                    <Loader2 className="h-5 w-5 animate-spin text-[var(--accent-blue)]" />
                                  ) : (
                                    <ImageIcon className="h-5 w-5 opacity-80" />
                                  )}
                                  {overlayLabel && (
                                    <div className="pointer-events-none absolute inset-0 flex items-center justify-center rounded-[14px] bg-black/55 backdrop-blur-[3px]">
                                      <span className="text-xl font-bold text-white">
                                        {overlayLabel}
                                      </span>
                                    </div>
                                  )}
                                </button>
                              );
                            }

                            // Video tile inside album
                            const hasThumb = Boolean(
                              item.media_data_url && item.media_data_url.startsWith("data:image/")
                            );
                            return (
                              <button
                                key={item.id}
                                type="button"
                                disabled={isItemDownloading}
                                onClick={() => setViewerMsgId(item.id)}
                                onContextMenu={(e) => {
                                  e.preventDefault();
                                  e.stopPropagation();
                                  setContextMenu({ x: e.clientX, y: e.clientY, msg: item });
                                }}
                                className={`relative flex ${
                                  isThreeHero ? "col-span-2 aspect-[16/10]" : "aspect-square"
                                } w-full cursor-pointer items-center justify-center overflow-hidden rounded-[14px] bg-black/45 disabled:cursor-wait`}
                              >
                                {hasThumb ? (
                                  <img
                                    src={item.media_data_url!}
                                    alt={item.text || "Video"}
                                    draggable={false}
                                    className="h-full w-full object-cover brightness-90 transition-transform duration-300 hover:scale-[1.03]"
                                  />
                                ) : (
                                  <Video className="h-6 w-6 text-white/70" />
                                )}
                                <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/25">
                                  {overlayLabel ? (
                                    <div className="flex h-full w-full items-center justify-center bg-black/55 backdrop-blur-[3px]">
                                      <span className="text-xl font-bold text-white">
                                        {overlayLabel}
                                      </span>
                                    </div>
                                  ) : (
                                    <span className="flex h-10 w-10 items-center justify-center rounded-full border border-white/30 bg-black/45 text-white backdrop-blur-md">
                                      {isItemDownloading ? (
                                        <Loader2 className="h-4 w-4 animate-spin text-[var(--accent-blue)]" />
                                      ) : (
                                        <Play className="h-4 w-4 translate-x-[1px] fill-current" />
                                      )}
                                    </span>
                                  )}
                                </div>
                              </button>
                            );
                          })}
                        </div>

                        {albumCaptions.length > 0 && (
                          <p className="mt-1 select-text cursor-text whitespace-pre-wrap break-words px-1.5 text-[13px] leading-[1.35]">
                            <FormattedMessageText
                              text={albumCaptions[0]}
                              mentions={items[0]?.mentions}
                              fromMe={fromMe}
                              onCopyLink={() => showToast("Enlace copiado")}
                            />
                          </p>
                        )}

                        <div
                          className="mt-0.5 flex items-center justify-end gap-1 px-1.5 pb-0.5 text-[10.5px]"
                          style={{
                            color: fromMe
                              ? "var(--bubble-me-meta)"
                              : "var(--bubble-them-meta)",
                          }}
                        >
                          {anyStarred && (
                            <Star className="h-2.5 w-2.5 fill-current text-[var(--accent-blue)]" />
                          )}
                          <span>{formatMessageTime(timestamp)}</span>
                          <MessageStatusTicks
                            status={items[items.length - 1]?.receipt_status}
                            fromMe={fromMe}
                          />
                        </div>
                      </div>
                    </div>
                  </Fragment>
                );
              }

              const msg = block.msg;

              if (msg.kind === "system") {
                return (
                  <Fragment key={msg.id}>
                    {dateSeparatorNode}
                    <div className="chat-msg-row my-2 flex justify-center">
                      <span
                        className="max-w-[78%] rounded-full border border-white/12 bg-white/10 px-3.5 py-1 text-center text-[11.5px] leading-snug"
                        style={{ color: "var(--text-secondary)" }}
                      >
                        {msg.text?.trim() || "Evento del grupo"}
                      </span>
                    </div>
                  </Fragment>
                );
              }

              if (msg.revoked) {
                return (
                  <Fragment key={msg.id}>
                    {dateSeparatorNode}
                    <div
                      data-msg-id={msg.id}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        setMenuReactionsExpanded(false);
                        setContextMenu({ x: e.clientX, y: e.clientY, msg });
                      }}
                      className={`chat-msg-row group relative flex items-end gap-2 ${rowSpacingClass} ${
                        msg.from_me ? "justify-end" : "justify-start"
                      }`}
                    >
                      {renderGroupSenderAvatar(msg.sender_jid, msg.sender_name)}
                      <div
                        className={`max-w-[58%] rounded-[14px] px-2.5 py-1.5 ${
                          msg.from_me
                            ? "bubble-me animate-bubble-me rounded-br-[5px]"
                            : "bubble-them animate-bubble-in rounded-bl-[5px]"
                        }`}
                      >
                        {chat.is_group && !msg.from_me && isFirstInSenderRun && msg.sender_name && (
                          <div
                            className="mb-0.5 text-[11px] font-semibold"
                            style={{ color: senderColor(msg.sender_jid || msg.sender_name) }}
                          >
                            {msg.sender_name}
                          </div>
                        )}
                        <div
                          className="inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[12px] italic"
                          style={{
                            background: msg.from_me
                              ? "color-mix(in srgb, var(--text-primary) 8%, transparent)"
                              : "var(--surface-hover)",
                            color: msg.from_me
                              ? "var(--text-primary)"
                              : "var(--text-secondary)",
                          }}
                        >
                          <Ban className="h-3 w-3 shrink-0 opacity-75" />
                          <span>Se eliminó este mensaje</span>
                        </div>
                        <div
                          className="mt-0.5 flex items-center justify-end gap-1 text-[10.5px]"
                          style={{
                            color: msg.from_me
                              ? "var(--bubble-me-meta)"
                              : "var(--bubble-them-meta)",
                          }}
                        >
                          <span>{formatMessageTime(msg.timestamp)}</span>
                          <MessageStatusTicks
                            status={msg.receipt_status}
                            fromMe={msg.from_me}
                          />
                        </div>
                      </div>
                    </div>
                  </Fragment>
                );
              }

              const isMediaKind =
                msg.kind === "image" ||
                msg.kind === "video" ||
                msg.kind === "gif" ||
                msg.kind === "audio" ||
                msg.kind === "sticker" ||
                msg.kind === "audio_sticker" ||
                msg.kind === "document";
              const isPoll = msg.kind === "poll";
              const hasButtons = Boolean(msg.buttons && msg.buttons.length > 0);
              const isUnsupportedOrEmpty =
                msg.kind === "unsupported" ||
                (!isMediaKind &&
                  !isPoll &&
                  !hasButtons &&
                  !msg.text?.trim() &&
                  !msg.media_data_url &&
                  !msg.audio_data_url &&
                  !msg.file_name);

              if (msg.kind === "call") {
                const missed = /perdida|rechazada|sin respuesta/.test(msg.text ?? "");
                const CallIcon = /^Videollamada/.test(msg.text ?? "") ? Video : Phone;
                return (
                  <Fragment key={msg.id}>
                    {dateSeparatorNode}
                    <div
                      data-msg-id={msg.id}
                      className={`chat-msg-row flex items-center ${rowSpacingClass} ${
                        msg.from_me ? "justify-end" : "justify-start"
                      }`}
                    >
                      <div
                        className="animate-bubble-in inline-flex items-center gap-2.5 rounded-2xl px-3.5 py-2 text-[13px]"
                        style={{
                          background: "var(--glass-bg-regular)",
                          border: "1px solid var(--divider-color)",
                          color: "var(--text-primary)",
                        }}
                      >
                        <span
                          className="flex h-7 w-7 items-center justify-center rounded-full"
                          style={{
                            background: "var(--surface-active)",
                            color: missed ? "var(--danger)" : "var(--accent-blue)",
                          }}
                        >
                          <CallIcon className="h-3.5 w-3.5" />
                        </span>
                        <span>{msg.text}</span>
                        <span className="text-[10.5px] opacity-60">
                          {formatMessageTime(msg.timestamp)}
                        </span>
                      </div>
                    </div>
                  </Fragment>
                );
              }

              if (isUnsupportedOrEmpty) {
                return (
                  <Fragment key={msg.id}>
                    {dateSeparatorNode}
                    <div
                      data-msg-id={msg.id}
                      className={`chat-msg-row flex items-center ${rowSpacingClass} ${
                        msg.from_me ? "justify-end" : "justify-start"
                      }`}
                    >
                      <div
                        className="animate-bubble-in inline-flex items-center gap-2 rounded-full px-3.5 py-1.5 text-[12px]"
                        style={{
                          background: "var(--glass-bg-regular)",
                          border: "1px solid var(--divider-color)",
                          color: "var(--text-secondary)",
                        }}
                      >
                        <span className="italic">Mensaje interactivo o no compatible</span>
                        <span className="text-[10.5px] opacity-65">
                          {formatMessageTime(msg.timestamp)}
                        </span>
                      </div>
                    </div>
                  </Fragment>
                );
              }

              const isSticker =
                msg.kind === "sticker" ||
                msg.kind === "audio_sticker" ||
                (Boolean(msg.audio_data_url) && Boolean(msg.media_data_url));
              const isGif = msg.kind === "gif";
              const isAudioSticker =
                msg.kind === "audio_sticker" || Boolean(msg.audio_data_url);
              const isDocument = msg.kind === "document";
              const isDownloading = Boolean(downloadingIds[msg.id]);
              const swipeDx = swipeOffsets[msg.id] ?? 0;

              const renderQuotedCard = (onAccentBg: boolean) =>
                msg.quoted_text ? (
                  <div
                    role={msg.quoted_id ? "button" : undefined}
                    title={msg.quoted_id ? "Ir al mensaje citado" : undefined}
                    onClick={(e) => {
                      if (!msg.quoted_id) return;
                      e.stopPropagation();
                      void jumpToQuotedMessage(msg.quoted_id);
                    }}
                    className={`mb-1.5 flex items-stretch gap-2 overflow-hidden rounded-[10px] px-2 py-1 text-left ${
                      msg.quoted_id ? "cursor-pointer transition-opacity hover:opacity-85" : ""
                    }`}
                    style={{
                      background: onAccentBg
                        ? "color-mix(in srgb, var(--text-primary) 10%, transparent)"
                        : "var(--surface-hover)",
                      border: onAccentBg
                        ? "1px solid color-mix(in srgb, var(--text-primary) 12%, transparent)"
                        : "1px solid var(--divider-color)",
                    }}
                  >
                    <span
                      className="w-[3px] shrink-0 rounded-full"
                      style={{
                        background: onAccentBg
                          ? "var(--text-primary)"
                          : "var(--accent-blue)",
                        boxShadow: onAccentBg
                          ? "0 0 10px var(--text-secondary)"
                          : "0 0 10px color-mix(in srgb, var(--accent-blue) 70%, transparent)",
                      }}
                    />
                    <div className="min-w-0 flex-1">
                      <div
                        className="truncate text-[11px] font-semibold"
                        style={{
                          color: onAccentBg ? "var(--text-primary)" : "var(--accent-blue)",
                        }}
                      >
                        {msg.quoted_sender || "Mensaje"}
                      </div>
                      <p
                        className="line-clamp-2 text-[12px] leading-snug"
                        style={{
                          color: onAccentBg
                            ? "var(--text-secondary)"
                            : "var(--text-secondary)",
                        }}
                      >
                        {msg.quoted_text}
                      </p>
                    </div>
                  </div>
                ) : null;

              const openMsgContextMenu = (e: React.MouseEvent) => {
                e.preventDefault();
                e.stopPropagation();
                setMenuReactionsExpanded(false);
                setContextMenu({ x: e.clientX, y: e.clientY, msg });
              };

              const renderForwardedLine = (onAccentBg: boolean) =>
                msg.forwarded ? (
                  <div
                    className="mb-1 flex items-center gap-1 text-[11px] italic"
                    style={{
                      color: onAccentBg
                        ? "var(--text-secondary)"
                        : "var(--text-tertiary)",
                    }}
                  >
                    <Forward className="h-3 w-3 shrink-0" />
                    <span>Reenviado</span>
                  </div>
                ) : null;

              const reactionGroups =
                msg.reactions && msg.reactions.length > 0
                  ? (() => {
                      const map = new Map<
                        string,
                        { emoji: string; count: number; fromMe: boolean; senders: string[] }
                      >();
                      for (const r of msg.reactions) {
                        if (!r.emoji) continue;
                        const cur = map.get(r.emoji);
                        if (cur) {
                          cur.count += 1;
                          if (r.from_me) cur.fromMe = true;
                          if (r.sender_name) cur.senders.push(r.sender_name);
                        } else {
                          map.set(r.emoji, {
                            emoji: r.emoji,
                            count: 1,
                            fromMe: r.from_me,
                            senders: r.sender_name ? [r.sender_name] : [],
                          });
                        }
                      }
                      return Array.from(map.values());
                    })()
                  : [];

              const renderReactionChips = () =>
                reactionGroups.length > 0 ? (
                  <div
                    data-no-swipe
                    className={`relative z-[2] -mt-1.5 mb-0.5 flex px-2.5 ${
                      msg.from_me ? "justify-end" : "justify-start"
                    }`}
                  >
                    {/* One compact pill under the bubble's edge, like WhatsApp; each emoji
                        inside is its own button so tapping it toggles that reaction. */}
                    <div
                      className="inline-flex h-[24px] items-center gap-0.5 rounded-full border px-1.5"
                      style={{
                        background: "var(--glass-bg-elevated)",
                        borderColor: reactionGroups.some((g) => g.fromMe)
                          ? "color-mix(in srgb, var(--accent-blue) 55%, transparent)"
                          : "var(--glass-border)",
                        boxShadow: "0 2px 6px rgba(0,0,0,0.18)",
                        color: "var(--text-primary)",
                      }}
                    >
                      {reactionGroups.slice(0, 4).map((grp) => (
                        <button
                          key={grp.emoji}
                          type="button"
                          onPointerDown={(e) => e.stopPropagation()}
                          onDoubleClick={(e) => e.stopPropagation()}
                          onClick={(e) => {
                            e.stopPropagation();
                            if (onSendReaction) {
                              void onSendReaction(msg.chat_jid, msg.id, grp.emoji);
                            }
                          }}
                          title={
                            grp.senders.length > 0
                              ? grp.senders.join(", ")
                              : grp.fromMe
                                ? "Quitar reacción"
                                : "Reaccionar"
                          }
                          className="spring-tap flex h-[20px] cursor-pointer items-center rounded-full px-0.5 text-[13px] leading-none"
                        >
                          {grp.emoji}
                        </button>
                      ))}
                      {(() => {
                        const total = reactionGroups.reduce((n, g) => n + g.count, 0);
                        return total > 1 ? (
                          <span className="pr-0.5 pl-0.5 text-[10.5px] font-semibold tabular-nums opacity-75">
                            {total}
                          </span>
                        ) : null;
                      })()}
                    </div>
                  </div>
                ) : null;

              const isBigEmojiOnly =
                !isPoll &&
                msg.kind === "text" &&
                Boolean(msg.text) &&
                isEmojiOnlyShortMessage(msg.text!);

              const canInlineMeta =
                !isPoll &&
                msg.kind === "text" &&
                Boolean(msg.text) &&
                !isBigEmojiOnly &&
                !(msg.buttons && msg.buttons.length > 0);

              const linkUrl =
                msg.kind === "text" && !msg.revoked
                  ? webLink(msg.link_url) ?? webLink(extractFirstUrl(msg.text))
                  : null;

              const isCompactMediaCard =
                msg.kind === "image" || msg.kind === "video" || msg.kind === "audio";
              // Photos and videos fill the bubble edge to edge, like WhatsApp. Without a
              // caption the time sits on the picture itself.
              const isVisualMedia = msg.kind === "image" || msg.kind === "video";
              const isMediaOnly = isVisualMedia && !msg.text?.trim();
              const isHighlighted = highlightedMsgId === msg.id;

              return (
                <Fragment key={msg.id}>
                  {dateSeparatorNode}
                  <div
                    data-msg-id={msg.id}
                    onPointerDown={(e) => handleSwipePointerDown(e, msg)}
                    onPointerMove={handleSwipePointerMove}
                    onPointerUp={commitOrResetSwipe}
                    onPointerCancel={resetSwipe}
                    onLostPointerCapture={resetSwipe}
                    onDoubleClick={(e) => {
                      const targetEl = e.target as HTMLElement | null;
                      if (targetEl?.closest("a, button, input, textarea")) return;
                      handleReplyToMessage(msg);
                    }}
                    onContextMenu={openMsgContextMenu}
                    className={`chat-msg-row group relative flex items-end gap-1.5 rounded-[16px] transition-colors duration-300 ${rowSpacingClass} ${
                      reactionGroups.length > 0 ? "mb-1.5" : ""
                    } ${isHighlighted ? "bg-[var(--accent-blue)]/15 ring-1 ring-[var(--accent-blue)]/45" : ""} ${
                      msg.from_me ? "justify-end" : "justify-start"
                    }`}
                    style={{
                      transform: swipeDx > 0 ? `translateX(${swipeDx}px)` : undefined,
                      transition:
                        swipeDx > 0
                          ? "none"
                          : "transform 340ms cubic-bezier(0.22, 1, 0.36, 1)",
                    }}
                  >
                  {/* Swipe-right reply indicator */}
                  {swipeDx > 10 && (
                    <div
                      className="pointer-events-none absolute top-1/2 -left-9 flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-full border border-white/25 bg-[var(--accent-blue)]/25 text-[var(--accent-blue)] backdrop-blur-md"
                      style={{
                        opacity: Math.min(1, swipeDx / 46),
                        transform: `translateY(-50%) scale(${Math.min(1.1, 0.65 + swipeDx / 90)})`,
                      }}
                    >
                      <Reply className="h-3.5 w-3.5" />
                    </div>
                  )}

                  {/* Star button on left for outgoing messages */}
                  {msg.from_me && (
                    <button
                      type="button"
                      onClick={() => void onToggleStar(msg.chat_jid, msg.id)}
                      title={msg.starred ? "Quitar de destacados" : "Destacar mensaje"}
                      className={`spring-tap mb-1 flex h-7 w-7 cursor-pointer items-center justify-center rounded-full transition-opacity ${
                        "opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
                      }`}
                      style={{
                        background: "var(--glass-bg-regular)",
                        color: "var(--text-secondary)",
                      }}
                    >
                      <Star className={`h-3.5 w-3.5 ${msg.starred ? "fill-current" : ""}`} />
                    </button>
                  )}

                  {renderGroupSenderAvatar(msg.sender_jid, msg.sender_name)}

                  {isGif ? (
                    <div
                      className={`flex flex-col ${
                        msg.from_me ? "items-end" : "items-start"
                      }`}
                    >
                      {chat.is_group && !msg.from_me && isFirstInSenderRun && msg.sender_name && (
                        <div
                          className="mb-1 px-1 text-[11.5px] font-semibold"
                          style={{ color: senderColor(msg.sender_jid || msg.sender_name) }}
                        >
                          {msg.sender_name}
                        </div>
                      )}
                      {renderQuotedCard(false)}
                      <AutoDownloadGif
                        mediaSrc={msg.media_data_url}
                        caption={msg.text}
                        mentions={msg.mentions}
                        fromMe={msg.from_me}
                        timestamp={msg.timestamp}
                        starred={msg.starred}
                        edited={msg.edited}
                        receiptStatus={msg.receipt_status}
                        downloading={isDownloading}
                        onAutoDownload={() => {
                          const key = `${chat.jid}:${msg.id}:gif`;
                          if (downloadingRef.current.has(key)) return;
                          downloadingRef.current.add(key);
                          void triggerDownload(chat.jid, msg.id, false);
                        }}
                        onManualDownload={() => triggerDownload(chat.jid, msg.id)}
                        onCopyLink={() => showToast("Enlace copiado")}
                      />
                      {renderReactionChips()}
                    </div>
                  ) : isSticker ? (
                    <div
                      className={`flex flex-col ${
                        msg.from_me
                          ? "items-end animate-bubble-me"
                          : "items-start animate-bubble-in"
                      }`}
                    >
                      {renderQuotedCard(false)}
                      <AutoDownloadSticker
                        imageSrc={msg.media_data_url}
                        audioSrc={msg.audio_data_url}
                        isAudioSticker={isAudioSticker}
                        caption={msg.text}
                        downloading={isDownloading}
                        errorInfo={downloadErrors[msg.id] ?? null}
                        onAutoDownload={() => {
                          const key = `${chat.jid}:${msg.id}:stk`;
                          if (downloadingRef.current.has(key)) return;
                          downloadingRef.current.add(key);
                          void triggerDownload(chat.jid, msg.id, false);
                        }}
                        onManualDownload={() => triggerDownload(chat.jid, msg.id)}
                        onSave={onSaveSticker && (() => keepSticker(msg.id))}
                      />
                      <span
                        className="mt-1 inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px]"
                        style={{
                          background: "var(--glass-bg-regular)",
                          color: "var(--text-secondary)",
                        }}
                      >
                        <span>{formatMessageTime(msg.timestamp)}</span>
                        <MessageStatusTicks
                          status={msg.receipt_status}
                          fromMe={msg.from_me}
                        />
                      </span>
                      {renderReactionChips()}
                    </div>
                  ) : isDocument ? (
                    /* Standalone Apple Liquid Glass Document Card (NEVER inside a solid text bubble) */
                    (() => {
                      // savedFilesVersion makes this re-read after a save in this view.
                      const savedDocPath = savedFilesVersion >= 0 ? getSavedPath(msg.id) : null;
                      const displayFileName = msg.file_name || msg.text || "Documento adjunto";
                      const captionText =
                        msg.text && msg.text.trim() && msg.text.trim() !== displayFileName.trim()
                          ? msg.text.trim()
                          : null;

                      return (
                        <div className="flex w-[340px] max-w-[72%] flex-col">
                        <div
                          className={`doc-bubble w-full rounded-[14px] ${
                            msg.from_me
                              ? "bubble-me animate-bubble-me rounded-br-[5px]"
                              : "bubble-them animate-bubble-in rounded-bl-[5px]"
                          }`}
                        >
                          {chat.is_group && !msg.from_me && isFirstInSenderRun && msg.sender_name && (
                            <div
                              className="mb-1 text-[11px] font-semibold"
                              style={{ color: senderColor(msg.sender_jid || msg.sender_name) }}
                            >
                              {msg.sender_name}
                            </div>
                          )}

                          {renderForwardedLine(false)}
                          {renderQuotedCard(false)}

                          <DocumentCard
                            message={msg}
                            downloading={isDownloading}
                            savedPath={savedDocPath}
                            onOpen={() => setDocViewerId(msg.id)}
                            onSave={() => void handleDownloadMedia(msg)}
                            onReveal={() =>
                              void openSavedFile(savedDocPath!, true).catch(() => {
                                forgetSavedPath(msg.id);
                                setSavedFilesVersion((v) => v + 1);
                                showToast("El archivo ya no está donde lo guardaste");
                              })
                            }
                            onNeedPreview={() => {
                              const key = `${chat.jid}:${msg.id}:doc`;
                              if (downloadingRef.current.has(key)) return;
                              downloadingRef.current.add(key);
                              void triggerDownload(chat.jid, msg.id, false);
                            }}
                          />

                          {/* Optional Caption below divider */}
                          {captionText && (
                            <div
                              className="px-1.5 pt-1.5"
                            >
                              <p
                                className="select-text cursor-text whitespace-pre-wrap break-words text-[13px] leading-[1.35]"
                                style={{ color: msg.from_me ? "var(--bubble-me-text, #fff)" : "var(--text-primary)" }}
                              >
                                <FormattedMessageText
                                  text={captionText}
                                  mentions={msg.mentions}
                                  fromMe={false}
                                  onCopyLink={() => showToast("Enlace copiado")}
                                />
                              </p>
                            </div>
                          )}
                          <div
                            className="mt-1 flex items-center justify-end gap-1 px-1.5 pb-0.5 text-[10.5px]"
                            style={{ color: msg.from_me ? "var(--bubble-me-meta)" : "var(--bubble-them-meta)" }}
                          >
                            {renderMeta(msg)}
                          </div>
                        </div>
                        {renderReactionChips()}
                        </div>
                      );
                    })()
                  ) : (
                    <div
                      className={`flex flex-col ${
                        isVisualMedia
                          ? "w-[420px] max-w-[72%]"
                          : isCompactMediaCard
                            ? "w-[380px] max-w-[72%]"
                            : linkUrl
                              ? "w-[380px] max-w-[72%]"
                              : "max-w-[58%]"
                      } ${msg.from_me ? "items-end" : "items-start"}`}
                    >
                    <div
                      className={`relative w-full rounded-[14px] ${
                        isVisualMedia ? "media-bubble p-[3px]" : "px-2.5 py-1.5"
                      } ${
                        msg.from_me
                          ? "bubble-me animate-bubble-me rounded-br-[5px]"
                          : "bubble-them animate-bubble-in rounded-bl-[5px]"
                      }`}
                    >
                      {/* Sender name in group chats */}
                      {chat.is_group && !msg.from_me && isFirstInSenderRun && msg.sender_name && (
                        <div
                          className={`mb-0.5 text-[11px] font-semibold ${
                            isVisualMedia ? "px-[7px] pt-[3px]" : ""
                          }`}
                          style={{ color: senderColor(msg.sender_jid || msg.sender_name) }}
                        >
                          {msg.sender_name}
                        </div>
                      )}

                      {/* Forwarded Badge */}
                      {renderForwardedLine(msg.from_me)}

                      {/* Quoted Message Card */}
                      {renderQuotedCard(msg.from_me)}

                      {/* Image message (with IntersectionObserver auto-HD upgrade for small thumbnails) */}
                      {msg.kind === "image" &&
                        (msg.media_data_url ? (
                          <AutoHdImage
                            src={msg.media_data_url}
                            alt={msg.text || "Imagen"}
                            isDownloading={isDownloading}
                            onUpgradeHd={() => {
                              const key = `${chat.jid}:${msg.id}:hd`;
                              if (downloadingRef.current.has(key)) return;
                              downloadingRef.current.add(key);
                              void triggerDownload(chat.jid, msg.id, false);
                            }}
                            onOpenLightbox={() =>
                              setViewerMsgId(msg.id)
                            }
                          />
                        ) : (
                          <button
                            type="button"
                            onClick={() => void triggerDownload(chat.jid, msg.id)}
                            disabled={isDownloading}
                            className={`flex aspect-[4/3] w-full cursor-pointer flex-col items-center justify-center gap-2 rounded-[11px] border transition-all disabled:cursor-wait ${
                              isDownloading ? "animate-pulse" : ""
                            }`}
                            style={{
                              background: msg.from_me
                                ? "color-mix(in srgb, var(--text-primary) 7%, transparent)"
                                : "rgba(0,0,0,0.16)",
                              borderColor: msg.from_me
                                ? "color-mix(in srgb, var(--text-primary) 13%, transparent)"
                                : "var(--divider-color)",
                            }}
                          >
                            {isDownloading ? (
                              <Loader2 className="h-5 w-5 animate-spin opacity-80" />
                            ) : (
                              <ImageIcon className="h-5 w-5 opacity-80" />
                            )}
                            <span className="px-4 text-center text-[13px]" title={downloadErrors[msg.id]?.detail}>
                              {isDownloading
                                ? "Cargando imagen..."
                                : downloadErrors[msg.id]
                                  ? "No se pudo descargar. Toca para reintentar."
                                  : "Descargar imagen"}
                            </span>
                          </button>
                        ))}

                      {/* Video message — Custom Apple Liquid Glass Video Player */}
                      {msg.kind === "video" && (
                        <LiquidVideoPlayer
                          mediaSrc={msg.media_data_url}
                          fromMe={msg.from_me}
                          downloading={isDownloading}
                          onDownload={() => triggerDownload(chat.jid, msg.id)}
                          onExpand={() => setViewerMsgId(msg.id)}
                        />
                      )}

                      {/* Audio message, in one line with its time */}
                      {msg.kind === "audio" && (
                        <AudioPlayer
                          message={msg}
                          downloading={isDownloading}
                          onDownload={() => triggerDownload(chat.jid, msg.id)}
                          meta={
                            <span
                              className="flex shrink-0 items-center gap-1 text-[10.5px]"
                              style={{ color: msg.from_me ? "var(--bubble-me-meta)" : "var(--bubble-them-meta)" }}
                            >
                              {renderMeta(msg)}
                            </span>
                          }
                        />
                      )}

                      {/* Poll Card (kind === "poll") */}
                      {isPoll && (
                        <div className="min-w-[220px]">
                          <div className="mb-2 flex items-center">
                            <span
                              className="inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-semibold tracking-wide backdrop-blur-md"
                              style={
                                msg.from_me
                                  ? {
                                      background: "color-mix(in srgb, var(--text-primary) 10%, transparent)",
                                      borderColor: "color-mix(in srgb, var(--text-primary) 14%, transparent)",
                                      color: "var(--text-primary)",
                                    }
                                  : {
                                      background: "color-mix(in srgb, var(--accent-blue) 14%, transparent)",
                                      borderColor: "color-mix(in srgb, var(--accent-blue) 28%, transparent)",
                                      color: "var(--accent-blue)",
                                    }
                              }
                            >
                              <BarChart2 className="h-3 w-3 shrink-0" />
                              <span>Encuesta</span>
                            </span>
                          </div>

                          <p className="select-text cursor-text whitespace-pre-wrap break-words text-[14.5px] font-bold leading-snug">
                            <FormattedMessageText
                              text={msg.text?.trim() || "Encuesta"}
                              mentions={msg.mentions}
                              fromMe={msg.from_me}
                              onCopyLink={() => showToast("Enlace copiado")}
                            />
                          </p>

                          {(msg.buttons ?? []).length > 0 && (
                            <div className="mt-2.5 flex flex-col gap-1.5">
                              {(msg.buttons ?? []).map((optText, idx) => (
                                <div
                                  key={`${msg.id}-poll-opt-${idx}`}
                                  className="flex items-center gap-2.5 rounded-[14px] border px-3 py-2 text-[13px] font-medium transition-colors hover:bg-white/15"
                                  style={
                                    msg.from_me
                                      ? {
                                          background: "color-mix(in srgb, var(--text-primary) 6%, transparent)",
                                          borderColor: "color-mix(in srgb, var(--text-primary) 11%, transparent)",
                                          color: "var(--text-primary)",
                                        }
                                      : {
                                          background: "var(--surface-hover)",
                                          borderColor: "var(--divider-color)",
                                          color: "var(--text-primary)",
                                        }
                                  }
                                >
                                  <span
                                    className="h-4 w-4 shrink-0 rounded-full border-2"
                                    style={{
                                      borderColor: msg.from_me
                                        ? "var(--text-secondary)"
                                        : "var(--accent-blue)",
                                    }}
                                  />
                                  <span className="select-text cursor-text break-words leading-snug">
                                    {optText}
                                  </span>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      )}

                      {/* Location Map Card (kind === "location") */}
                      {msg.kind === "location" && (() => {
                        const raw = (msg.text ?? "").trim();
                        const coordMatch = raw.match(/(-?\d{1,3}\.\d+)\s*,\s*(-?\d{1,3}\.\d+)/);
                        const mapsUrl = coordMatch
                          ? `https://www.google.com/maps?q=${coordMatch[1]},${coordMatch[2]}`
                          : `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(raw || "Ubicación")}`;
                        const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
                        const titleLine = lines[0] || "Ubicación compartida";
                        const subLine = lines.slice(1).join(" · ") || (coordMatch ? `${coordMatch[1]}, ${coordMatch[2]}` : "");
                        return (
                          <div className="w-[230px] max-w-full">
                            <div
                              className="relative mb-2 flex h-24 w-full items-center justify-center overflow-hidden rounded-[12px] border"
                              style={{
                                background: msg.from_me
                                  ? "linear-gradient(135deg, var(--surface-active) 0%, var(--surface-active) 100%)"
                                  : "linear-gradient(135deg, var(--input-bg) 0%, var(--input-bg) 100%)",
                                borderColor: msg.from_me
                                  ? "color-mix(in srgb, var(--text-primary) 13%, transparent)"
                                  : "var(--divider-color)",
                              }}
                            >
                              <div className="flex h-11 w-11 items-center justify-center rounded-full bg-rose-500/90 text-white shadow-lg ring-4 ring-rose-400/25">
                                <MapPin className="h-5 w-5" />
                              </div>
                            </div>
                            <div className="text-[13.5px] font-semibold leading-snug">
                              {titleLine}
                            </div>
                            {subLine && (
                              <div className="mt-0.5 text-[11.5px] opacity-80">
                                {subLine}
                              </div>
                            )}
                            <a
                              href={mapsUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              onClick={(e) => e.stopPropagation()}
                              className="mt-2 inline-flex w-full items-center justify-center gap-1.5 rounded-[10px] border px-3 py-1.5 text-[12px] font-semibold transition-colors hover:bg-white/15"
                              style={
                                msg.from_me
                                  ? {
                                      background: "color-mix(in srgb, var(--text-primary) 8%, transparent)",
                                      borderColor: "color-mix(in srgb, var(--text-primary) 15%, transparent)",
                                      color: "var(--text-primary)",
                                    }
                                  : {
                                      background: "var(--surface-hover)",
                                      borderColor: "var(--divider-color)",
                                      color: "var(--accent-blue)",
                                    }
                              }
                            >
                              <MapPin className="h-3.5 w-3.5" />
                              <span>Abrir en Google Maps</span>
                            </a>
                          </div>
                        );
                      })()}

                      {/* Contact vCard Card (kind === "contact") */}
                      {msg.kind === "contact" && (() => {
                        const raw = (msg.text ?? "").trim();
                        const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
                        const phoneMatch = raw.match(/(\+?\d[\d\s\-()]{6,20}\d)/);
                        const contactPhone = phoneMatch ? phoneMatch[1].trim() : "";
                        const contactDigits = contactPhone.replace(/\D/g, "");
                        const contactName =
                          lines.find((l) => !contactPhone || !l.includes(contactPhone)) ||
                          lines[0] ||
                          "Contacto";
                        return (
                          <div className="w-[230px] max-w-full">
                            <div className="flex items-center gap-3">
                              <div
                                className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full border"
                                style={{
                                  background: msg.from_me
                                    ? "color-mix(in srgb, var(--text-primary) 11%, transparent)"
                                    : "rgba(10,132,255,0.16)",
                                  borderColor: msg.from_me
                                    ? "color-mix(in srgb, var(--text-primary) 17%, transparent)"
                                    : "rgba(10,132,255,0.3)",
                                  color: msg.from_me ? "var(--text-primary)" : "var(--accent-blue)",
                                }}
                              >
                                <User className="h-5 w-5" />
                              </div>
                              <div className="min-w-0 flex-1">
                                <div className="truncate text-[13.5px] font-semibold">
                                  {contactName}
                                </div>
                                {contactPhone && (
                                  <div className="truncate text-[11.5px] opacity-80">
                                    {contactPhone}
                                  </div>
                                )}
                              </div>
                            </div>
                            {contactDigits.length >= 7 && onMessageSender && (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onMessageSender(
                                    `${contactDigits}@s.whatsapp.net`,
                                    contactName
                                  );
                                }}
                                className="spring-tap mt-2.5 flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-[10px] border px-3 py-1.5 text-[12px] font-semibold transition-colors hover:bg-white/15"
                                style={
                                  msg.from_me
                                    ? {
                                        background: "color-mix(in srgb, var(--text-primary) 8%, transparent)",
                                        borderColor: "color-mix(in srgb, var(--text-primary) 15%, transparent)",
                                        color: "var(--text-primary)",
                                      }
                                    : {
                                        background: "var(--surface-hover)",
                                        borderColor: "var(--divider-color)",
                                        color: "var(--accent-blue)",
                                      }
                                }
                              >
                                <MessageSquare className="h-3.5 w-3.5" />
                                <span>Enviar mensaje</span>
                              </button>
                            )}
                          </div>
                        );
                      })()}

                      {/* Rich Liquid Glass Link Preview Card */}
                      {linkUrl && (
                        <LinkPreviewCard message={msg} url={linkUrl} hostname={getSafeHostname(linkUrl)} />
                      )}

                      {/* Text or caption */}
                      {!isPoll &&
                        msg.kind !== "location" &&
                        msg.kind !== "contact" &&
                        msg.text &&
                        msg.kind !== "audio" && (
                        isBigEmojiOnly ? (
                          <p className="select-text cursor-text text-4xl leading-snug tracking-wide">
                            {msg.text.trim()}
                          </p>
                        ) : canInlineMeta ? (
                          <div className="flow-root">
                            <p className="select-text cursor-text whitespace-pre-wrap break-words text-[13px] leading-[1.35]">
                              <FormattedMessageText
                                text={msg.text}
                                mentions={msg.mentions}
                                fromMe={msg.from_me}
                                onCopyLink={() => showToast("Enlace copiado")}
                              />
                              <span
                                className="float-right ml-2 mt-1 inline-flex select-none items-center gap-1 text-[10.5px] leading-none"
                                style={{
                                  color: msg.from_me
                                    ? "var(--bubble-me-meta)"
                                    : "var(--bubble-them-meta)",
                                }}
                              >
                                {msg.starred && (
                                  <Star className="h-2.5 w-2.5 fill-current text-[var(--accent-blue)]" />
                                )}
                                {msg.edited && (
                                  <span className="italic opacity-80">Editado</span>
                                )}
                                <span>{formatMessageTime(msg.timestamp)}</span>
                                <MessageStatusTicks
                                  status={msg.receipt_status}
                                  fromMe={msg.from_me}
                                />
                              </span>
                            </p>
                          </div>
                        ) : (
                          <p className="select-text cursor-text whitespace-pre-wrap break-words text-[13px] leading-[1.35]">
                            <FormattedMessageText
                              text={msg.text}
                              mentions={msg.mentions}
                              fromMe={msg.from_me}
                              onCopyLink={() => showToast("Enlace copiado")}
                            />
                          </p>
                        )
                      )}

                      {/* Rich Interactive / Template Quick-Reply Buttons Stack */}
                      {!isPoll && msg.buttons && msg.buttons.length > 0 && (
                        <div
                          className="mt-2 flex flex-col gap-1 pt-2"
                          style={{
                            borderTop: msg.from_me
                              ? "1px solid color-mix(in srgb, var(--text-primary) 13%, transparent)"
                              : "1px solid var(--divider-color)",
                          }}
                        >
                          {msg.buttons.map((btnText, idx) => (
                            <button
                              key={`${msg.id}-btn-${idx}`}
                              type="button"
                              disabled={sending}
                              onClick={() =>
                                void onSendMessage(btnText).catch(() =>
                                  showToast("No se pudo enviar el mensaje")
                                )
                              }
                              className="interactive-btn-glass flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-[12px] px-3 py-1.5 text-center text-[12.5px] font-medium disabled:cursor-not-allowed disabled:opacity-50"
                              style={{
                                color: msg.from_me ? "var(--text-primary)" : "var(--accent-blue)",
                              }}
                            >
                              <CornerDownRight className="h-3.5 w-3.5 shrink-0 opacity-80" />
                              <span className="truncate">{btnText}</span>
                            </button>
                          ))}
                        </div>
                      )}

                      {/* Metadata row (omitted when rendered inline with text) */}
                      {!canInlineMeta && msg.kind !== "audio" && (
                        <div
                          className={
                            isMediaOnly
                              ? `media-meta-overlay pointer-events-none absolute right-[9px] z-20 ${
                                  msg.kind === "video" ? "top-[9px]" : "bottom-[9px]"
                                } flex items-center gap-1 rounded-full px-2 py-[3px] text-[10.5px] text-white`
                              : `mt-0.5 flex items-center justify-end gap-1 text-[10.5px] ${
                                  isVisualMedia ? "px-[7px] pb-[2px]" : ""
                                }`
                          }
                          style={
                            isMediaOnly
                              ? { background: "rgba(0, 0, 0, 0.42)" }
                              : {
                                  color: msg.from_me
                                    ? "var(--bubble-me-meta)"
                                    : "var(--bubble-them-meta)",
                                }
                          }
                        >
                          {msg.starred && (
                            <Star className="h-2.5 w-2.5 fill-current text-[var(--accent-blue)]" />
                          )}
                          {msg.edited && <span className="italic opacity-80">Editado</span>}
                          <span>{formatMessageTime(msg.timestamp)}</span>
                          <MessageStatusTicks
                            status={msg.receipt_status}
                            fromMe={msg.from_me}
                          />
                        </div>
                      )}
                    </div>
                    {renderReactionChips()}
                    </div>
                  )}

                  {/* Star button on right for incoming messages */}
                  {!msg.from_me && (
                    <button
                      type="button"
                      onClick={() => void onToggleStar(msg.chat_jid, msg.id)}
                      title={msg.starred ? "Quitar de destacados" : "Destacar mensaje"}
                      className={`spring-tap mb-1 flex h-7 w-7 cursor-pointer items-center justify-center rounded-full transition-opacity ${
                        "opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
                      }`}
                      style={{
                        background: "var(--glass-bg-regular)",
                        color: "var(--text-secondary)",
                      }}
                    >
                      <Star className={`h-3.5 w-3.5 ${msg.starred ? "fill-current" : ""}`} />
                    </button>
                  )}
                </div>
                </Fragment>
              );
            })}
            {(presence?.status === "typing" || presence?.status === "recording") && !messageSearch && !onlyStarred && (
              <div className="chat-msg-row mt-2 flex justify-start" role="status" aria-label={presence.status === "typing" ? "Escribiendo" : "Grabando audio"}>
                <div className="bubble-them typing-bubble animate-bubble-in rounded-[14px] rounded-bl-[5px]">
                  {presence.status === "recording" && <Mic className="h-4 w-4" />}
                  <i /><i /><i />
                </div>
              </div>
            )}
            <div ref={bottomRef} />
          </div>
        )}
      </div>

      {/* Floating Liquid Glass Composer Capsule — cleanly positioned above Prism Dock */}
      {readOnly ? (
        <div className="shrink-0 px-6 pt-2 pb-5">
          <div className="mx-auto flex max-w-3xl justify-center">
            <div
              className={"inline-flex items-center gap-2 px-4 py-2 text-[13px]"}
              style={{ color: "var(--text-secondary)" }}
            >
              <span>Canal de difusión · Solo lectura</span>
            </div>
          </div>
        </div>
      ) : (
      <div className="shrink-0 px-6 pt-2 pb-5">
        <div className="relative mx-auto max-w-3xl">
          <EmojiPickerPopover
            open={showEmojiPicker}
            onSelectEmoji={handleInsertEmoji}
            onClose={() => setShowEmojiPicker(false)}
            anchorRef={emojiBtnRef}
            savedStickers={savedStickers}
            onSelectSticker={(stk) => {
              if (chat && onSendSavedSticker) {
                void onSendSavedSticker(chat.jid, stk.id);
              }
            }}
            onDeleteSticker={(id) => {
              if (onDeleteSavedSticker) {
                void onDeleteSavedSticker(id);
              }
            }}
            onRefreshStickers={onRefreshStickers}
          />

          {/* Liquid Glass Inline Edit Bar */}
          {editingMsg && (
            <div className="liquid-glass-panel animate-bubble-in mb-2 flex items-center gap-2.5 rounded-[20px] px-3.5 py-2">
              <span
                className="h-8 w-[3.5px] shrink-0 rounded-full"
                style={{
                  background: "var(--accent-blue)",
                }}
              />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5 text-[11.5px] font-semibold text-[var(--accent-green)]">
                  <Pencil className="h-3 w-3 shrink-0" />
                  <span>Editando mensaje</span>
                </div>
                <input
                  ref={editInputRef}
                  type="text"
                  value={editDraft}
                  disabled={savingEdit}
                  onChange={(e) => setEditDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      void handleSaveEdit();
                    } else if (e.key === "Escape") {
                      e.preventDefault();
                      handleCancelEdit();
                    }
                  }}
                  placeholder="Escribe el nuevo texto..."
                  className="mt-0.5 w-full bg-transparent text-[13px] outline-none placeholder:text-[var(--text-tertiary)]"
                  style={{ color: "var(--text-primary)" }}
                />
              </div>
              <button
                type="button"
                disabled={savingEdit || !editDraft.trim()}
                onClick={() => void handleSaveEdit()}
                aria-label="Guardar edición"
                title="Guardar edición"
                className="spring-tap flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-full text-[var(--on-accent)] disabled:opacity-40"
                style={{
                  background: "var(--accent-blue)",
                }}
              >
                {savingEdit ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Check className="h-3.5 w-3.5" />
                )}
              </button>
              <button
                type="button"
                disabled={savingEdit}
                onClick={handleCancelEdit}
                aria-label="Cancelar edición"
                title="Cancelar edición"
                className="spring-tap flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-full hover:bg-[var(--surface-active)]"
                style={{ color: "var(--text-secondary)" }}
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          {/* Liquid Glass Reply Preview Bar */}
          {replyingTo && (
            <div
              className="liquid-glass-panel animate-bubble-in mb-2 flex items-center gap-3 rounded-[20px] px-3.5 py-2"
            >
              <span
                className="h-8 w-[3.5px] shrink-0 rounded-full"
                style={{
                  background: "var(--accent-blue)",
                }}
              />
              <div
                className="min-w-0 flex-1 cursor-pointer rounded-lg transition-opacity hover:opacity-80"
                role="button"
                title="Ir al mensaje"
                onClick={() => void jumpToQuotedMessage(replyingTo.id)}
              >
                <div className="flex items-center gap-1.5 text-[11.5px] font-semibold text-[var(--accent-blue)]">
                  <Reply className="h-3 w-3 shrink-0" />
                  <span className="truncate">
                    Respondiendo a{" "}
                    {replyingTo.from_me ? "ti mismo" : replyingTo.sender_name || chat.name}
                  </span>
                </div>
                <p
                  className="truncate text-[12.5px]"
                  style={{ color: "var(--text-secondary)" }}
                >
                  {getMessagePreviewSnippet(replyingTo)}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setReplyingTo(null)}
                aria-label="Cancelar respuesta"
                title="Cancelar respuesta"
                className="spring-tap flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-full hover:bg-[var(--surface-active)]"
                style={{ color: "var(--text-secondary)" }}
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          {isRecordingVoice ? (
            <div
              className={`liquid-glass ${glassStyle} animate-bubble-in flex items-center gap-3 rounded-[26px] px-3 py-2`}
            >
              <button
                type="button"
                onClick={handleCancelVoiceRecording}
                title="Cancelar grabación"
                aria-label="Cancelar grabación"
                className="spring-tap flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-full bg-rose-500/20 text-rose-400 transition-colors hover:bg-rose-500 hover:text-white"
              >
                <Trash2 className="h-4 w-4" />
              </button>

              <div className="flex min-w-0 flex-1 items-center gap-2.5">
                <span className="h-2.5 w-2.5 shrink-0 animate-pulse rounded-full bg-rose-500" />
                <span
                  className="font-mono text-[13.5px] font-semibold tabular-nums"
                  style={{ color: "var(--text-primary)" }}
                >
                  {Math.floor(recordingSecs / 60)}:
                  {String(recordingSecs % 60).padStart(2, "0")}
                </span>
                <RecordingWave stream={mediaStreamRef.current} />
                <span
                  className="hidden text-xs sm:inline"
                  style={{ color: "var(--text-secondary)" }}
                >
                  Grabando...
                </span>
              </div>

              <button
                type="button"
                onClick={handleSendVoiceRecording}
                title="Enviar nota de voz"
                aria-label="Enviar nota de voz"
                className="spring-tap flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-full text-[var(--on-accent)]"
                style={{
                  background: "var(--accent-blue)",
                }}
              >
                <Send className="h-4 w-4" />
              </button>
            </div>
          ) : (
            <div
              ref={lensRef}
              className="composer flex items-end gap-0.5 rounded-2xl p-1"
            >
              {onSendFile && (
                <button
                  type="button"
                  onClick={() => {
                    setPendingFiles([]);
                    setShowEmojiPicker(false);
                    setShowUploadModal(true);
                  }}
                  aria-label="Adjuntar archivo"
                  title="Adjuntar archivo"
                  className="icon-btn"
                  aria-pressed={showUploadModal}
                >
                  <Paperclip className="h-5 w-5" />
                </button>
              )}

              <button
                ref={emojiBtnRef}
                type="button"
                onClick={() => setShowEmojiPicker((v) => !v)}
                aria-label="Insertar emoji"
                aria-expanded={showEmojiPicker}
                title="Emojis"
                className="icon-btn"
                  aria-pressed={showEmojiPicker}
              >
                <Smile className="h-5 w-5" />
              </button>

              <textarea
                ref={textareaRef}
                rows={1}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onPaste={handleComposerPaste}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    void handleSubmit();
                  }
                }}
                aria-label={`Mensaje para ${chat.name}`}
                placeholder="Escribe un mensaje"
                className="max-h-28 flex-1 resize-none bg-transparent px-1.5 py-[11px] text-[15px] leading-[22px] outline-none placeholder:text-[var(--text-tertiary)]"
                style={{ color: "var(--text-primary)" }}
              />

              {draft.trim().length > 0 && (
                <button
                  type="button"
                  disabled={sending}
                  onClick={() => void handleSubmit()}
                  aria-label="Enviar"
                  title="Enviar"
                  className="icon-btn send-btn"
                >
                  <Send className="h-[18px] w-[18px]" />
                </button>
              )}
              {draft.trim().length === 0 && onSendVoiceNote && (
                <button
                  type="button"
                  disabled={sendingVoice}
                  onClick={() => void handleStartVoiceRecording()}
                  aria-label="Grabar nota de voz"
                  title="Grabar nota de voz"
                  className="icon-btn"
                >
                  {sendingVoice ? (
                    <Loader2 className="h-4 w-4 animate-spin text-[var(--accent-blue)]" />
                  ) : (
                    <Mic className="h-5 w-5" />
                  )}
                </button>
              )}
            </div>
          )}
        </div>
      </div>
      )}

      {/* Lucian #432 File Upload Modal */}
      {onSendFile && showUploadModal && createPortal(
        <UploadModal
          key={chat.jid}
          open
          chatName={chat.name}
          glassStyle={glassStyle}
          initialFiles={pendingFiles}
          onClose={() => {
            setShowUploadModal(false);
            setPendingFiles([]);
          }}
          onUploadFile={onSendFile}
        />, document.body
      )}

      {/* Floating Liquid Glass Toast */}
      {toastMessage && (
        <div className="animate-bubble-in pointer-events-none absolute right-0 bottom-20 left-0 z-40 flex justify-center px-6">
          <span className="liquid-glass-panel inline-flex max-w-full items-center gap-1.5 rounded-full px-4 py-1.5 text-xs font-semibold shadow-xl">
            <Check className="h-3.5 w-3.5 shrink-0 text-[var(--accent-green)]" />
            <span className="truncate" style={{ color: "var(--text-primary)" }}>{toastMessage}</span>
            {toastAction && (
              <button
                type="button"
                onClick={() => {
                  toastAction.run();
                  setToastMessage(null);
                  setToastAction(null);
                }}
                className="pointer-events-auto ml-1 shrink-0 cursor-pointer rounded-full px-2 py-0.5 font-semibold hover:underline"
                style={{ color: "var(--accent-green)" }}
              >
                {toastAction.label}
              </button>
            )}
          </span>
        </div>
      )}

      {/* Custom Apple Liquid Glass Message Context Menu */}
      <ContextMenu
        open={Boolean(contextMenu)}
        x={contextMenu?.x ?? 0}
        y={contextMenu?.y ?? 0}
        items={messageContextItems}
        reactions={
          onSendReaction && !contextMenu?.msg.revoked
            ? DEFAULT_QUICK_REACTIONS
            : undefined
        }
        reactionsExpanded={menuReactionsExpanded}
        onReactionsExpandedChange={setMenuReactionsExpanded}
        onSelectReaction={(emoji) => {
          if (contextMenu && onSendReaction && !contextMenu.msg.revoked) {
            void onSendReaction(contextMenu.msg.chat_jid, contextMenu.msg.id, emoji).then(
              () => showToast(`Reacción ${emoji} enviada`)
            );
          }
        }}
        onClose={() => {
          setContextMenu(null);
          setMenuReactionsExpanded(false);
        }}
      />

      {/* Forward Message Modal */}
      {onForwardMessage && (
        <ForwardModal
          open={Boolean(forwardingMsg)}
          message={forwardingMsg}
          chats={allChats}
          glassStyle={glassStyle}
          onClose={() => setForwardingMsg(null)}
          onForward={async (targetChatJids) => {
            if (!forwardingMsg) return;
            await onForwardMessage(
              forwardingMsg.chat_jid,
              forwardingMsg.id,
              targetChatJids
            );
            showToast(
              targetChatJids.length === 1
                ? "Mensaje reenviado"
                : `Mensaje reenviado a ${targetChatJids.length} chats`
            );
          }}
        />
      )}

      {openDocument && (
        <DocumentViewer
          key={openDocument.id}
          message={openDocument}
          subtitle={`${openDocument.from_me ? "Tú" : openDocument.sender_name || chat.name} · ${formatMessageTime(openDocument.timestamp)}`}
          pinned={chat.pinned_message_id === openDocument.id}
          onLoad={() => triggerDownload(chat.jid, openDocument.id)}
          onToggleStar={() => void onToggleStar(chat.jid, openDocument.id)}
          onTogglePin={onPinMessage && (() => {
            const pinned = chat.pinned_message_id === openDocument.id;
            void onPinMessage(chat.jid, pinned ? null : openDocument.id)
              .then(() => notify(pinned ? "Mensaje desfijado" : "Mensaje fijado"))
              .catch((err) => notify(errorText(err, "No se pudo actualizar el mensaje fijado")));
          })}
          onReact={onSendReaction && ((emoji) => {
            void onSendReaction(chat.jid, openDocument.id, emoji)
              .then(() => notify(`Reacción ${emoji} enviada`))
              .catch((err) => notify(errorText(err, "No se pudo enviar la reacción")));
          })}
          onForward={onForwardMessage && (() => {
            setDocViewerId(null);
            setForwardingMsg(openDocument);
          })}
          onClose={() => setDocViewerId(null)}
        />
      )}

      {viewerMsgId && viewerIndex >= 0 && (
        <LiquidImageViewer
          key={viewerMsgId}
          src=""
          album={viewerItems}
          initialIndex={viewerIndex}
          onLoadMedia={(id) => triggerDownload(chat.jid, id)}
          messageActions={viewerActions}
          onClose={() => setViewerMsgId(null)}
        />
      )}
    </section>
  );
}
