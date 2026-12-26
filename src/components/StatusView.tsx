import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleDashed,
  Eye,
  EyeOff,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  Send,
  Volume2,
  VolumeX,
} from "lucide-react";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ChatSummary, StatusItem } from "../types";
import { formatRelativeTime } from "../utils";
import { Avatar } from "./Avatar";

interface StatusViewProps {
  statuses: StatusItem[];
  chats?: ChatSummary[];
  dock?: ReactNode;
  /** Whose statuses to play first. Without it, playback starts with the first person listed. */
  openAuthorJid?: string | null;
  onMarkViewed: (id: string) => Promise<void>;
  onDownloadStatusMedia: (statusId: string) => Promise<StatusItem | null>;
  onReplyToStatus: (authorJid: string, text: string) => Promise<void>;
  onToggleMuteAuthor?: (authorJid: string, muted: boolean) => Promise<void>;
  onRefresh?: () => Promise<void>;
}

interface SenderStatusGroup {
  author_jid: string;
  author_name: string;
  avatarUrl?: string | null;
  hue?: number | null;
  items: StatusItem[];
  hasUnviewed: boolean;
  unviewedCount: number;
  isMuted: boolean;
  latestTimestamp: number;
}

const IMAGE_STORY_DURATION_MS = 6000;
const IMAGE_THUMB_THRESHOLD = 24000;
/** Every story stays still this long before it plays, which also gives its file time to arrive. */
const START_DELAY_MS = 1000;
/** A press shorter than this is a click; a longer one only holds the story while it lasts. */
const CLICK_MS = 250;
/** Stories after the current one that are made ready in advance. */
const PRELOAD_AHEAD = 3;

/** Where to continue with someone: their first unseen story, or the beginning. */
function resumeIndex(group: SenderStatusGroup): number {
  return Math.max(0, group.items.findIndex((item) => !item.viewed));
}

function needsHdUpgrade(story: StatusItem): boolean {
  if (!story.has_hd_media) return false;
  if (story.kind === "video") {
    return !story.media_data_url || !story.media_data_url.startsWith("data:video/");
  }
  if (story.kind === "image") {
    return !story.media_data_url || story.media_data_url.length < IMAGE_THUMB_THRESHOLD;
  }
  return false;
}

function getTextCanvasBackground(hex?: string | null): string {
  const clean = hex?.trim();
  if (clean && /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(clean)) {
    return `radial-gradient(circle at 22% 18%, rgba(255,255,255,0.22) 0%, transparent 48%), linear-gradient(150deg, ${clean} 0%, rgba(10, 12, 24, 0.88) 100%)`;
  }
  return "radial-gradient(circle at 22% 18%, rgba(255,255,255,0.22) 0%, transparent 48%), linear-gradient(150deg, #1d4ed8 0%, #3b0764 100%)";
}

interface PreviewCardProps {
  group: SenderStatusGroup;
  side: "left" | "right";
  onClick: () => void;
}

function AdjacentPreviewCard({ group, side, onClick }: PreviewCardProps) {
  const previewStory = group.items[resumeIndex(group)];
  const isImageLike =
    previewStory &&
    (previewStory.kind === "image" || previewStory.kind === "video") &&
    previewStory.media_data_url &&
    !previewStory.media_data_url.startsWith("data:video/");

  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={`Ver estados de ${group.author_name}`}
      className={`group relative hidden w-[190px] aspect-[9/16] max-h-[82%] shrink-0 cursor-pointer overflow-hidden rounded-[28px] border border-white/20 bg-black/50 shadow-2xl transition-all duration-300 hover:scale-[0.94] hover:opacity-85 active:scale-[0.88] xl:flex ${
        side === "left" ? "origin-right scale-[0.90] opacity-55" : "origin-left scale-[0.90] opacity-55"
      }`}
    >
      {/* Blurred preview media or text gradient */}
      <div className="pointer-events-none absolute inset-0 scale-105 blur-[2px]">
        {isImageLike ? (
          <img
            src={previewStory.media_data_url!}
            alt=""
            className="h-full w-full object-cover"
          />
        ) : (
          <div
            className="flex h-full w-full items-center justify-center p-6 text-center"
            style={{ background: getTextCanvasBackground(previewStory?.background_hex) }}
          >
            {previewStory?.text && (
              <p className="line-clamp-4 text-sm font-semibold text-white/90">
                {previewStory.text}
              </p>
            )}
          </div>
        )}
      </div>

      {/* Frosted dark scrim */}
      <div className="pointer-events-none absolute inset-0 bg-gradient-to-b from-black/30 via-black/25 to-black/75 transition-opacity group-hover:opacity-75" />

      {/* Center / bottom author pill */}
      <div className="relative z-10 flex h-full w-full flex-col items-center justify-center gap-3 p-4">
        <div
          className={`rounded-full p-[2.5px] ${
            group.hasUnviewed ? "status-ring-unviewed" : "bg-white/25"
          }`}
        >
          <Avatar
            name={group.author_name}
            seed={group.author_jid || group.author_name}
            hue={group.hue}
            avatarUrl={group.avatarUrl}
            sizeClass="h-14 w-14"
            textClass="text-base"
            iconClass="h-6 w-6"
            className="border-2 border-black/40"
          />
        </div>
        <div className="max-w-full rounded-full border border-white/20 bg-black/45 px-3.5 py-1.5 backdrop-blur-md">
          <div className="truncate text-xs font-semibold text-white">{group.author_name}</div>
          <div className="text-[10px] text-white/75">
            {group.items.length} {group.items.length === 1 ? "estado" : "estados"}
          </div>
        </div>
      </div>
    </button>
  );
}

export function StatusView({
  statuses,
  chats = [],
  dock,
  openAuthorJid = null,
  onMarkViewed,
  onDownloadStatusMedia,
  onReplyToStatus,
  onToggleMuteAuthor,
  onRefresh,
}: StatusViewProps) {
  const [showMutedSection, setShowMutedSection] = useState(false);
  const [viewingMutedMode, setViewingMutedMode] = useState(false);

  const chatMetaByJid = useMemo(() => {
    const map = new Map<string, { avatar_url?: string | null; avatar_hue?: number }>();
    for (const c of chats) {
      map.set(c.jid, { avatar_url: c.avatar_url, avatar_hue: c.avatar_hue });
    }
    return map;
  }, [chats]);

  const { recentGroups, viewedGroups, activeGroups, mutedGroups, totalUnviewedCount } = useMemo(() => {
    const map = new Map<string, SenderStatusGroup>();
    let unviewedTotal = 0;

    for (const item of statuses) {
      if (!item.viewed && !item.muted) unviewedTotal += 1;
      const chatMeta = chatMetaByJid.get(item.chat_jid || item.author_jid);
      const existing = map.get(item.author_jid);
      if (existing) {
        existing.items.push(item);
        if (!item.viewed) {
          existing.hasUnviewed = true;
          existing.unviewedCount += 1;
        }
        if (item.muted) {
          existing.isMuted = true;
        }
        if (item.timestamp > existing.latestTimestamp) {
          existing.latestTimestamp = item.timestamp;
        }
        if (!existing.avatarUrl && item.author_avatar_url) {
          existing.avatarUrl = item.author_avatar_url;
        }
      } else {
        map.set(item.author_jid, {
          author_jid: item.author_jid,
          author_name: item.author_name,
          avatarUrl: item.author_avatar_url || chatMeta?.avatar_url || null,
          hue: chatMeta?.avatar_hue ?? null,
          items: [item],
          hasUnviewed: !item.viewed,
          unviewedCount: item.viewed ? 0 : 1,
          isMuted: Boolean(item.muted),
          latestTimestamp: item.timestamp,
        });
      }
    }

    const normalized = Array.from(map.values()).map((g) => ({
      ...g,
      items: [...g.items].sort((a, b) => a.timestamp - b.timestamp),
    }));

    const active = normalized.filter((g) => !g.isMuted);
    const muted = normalized
      .filter((g) => g.isMuted)
      .sort((a, b) => b.latestTimestamp - a.latestTimestamp);

    const recent = active
      .filter((g) => g.hasUnviewed)
      .sort((a, b) => b.latestTimestamp - a.latestTimestamp);
    const viewed = active
      .filter((g) => !g.hasUnviewed)
      .sort((a, b) => b.latestTimestamp - a.latestTimestamp);

    return {
      recentGroups: recent,
      viewedGroups: viewed,
      activeGroups: [...recent, ...viewed],
      mutedGroups: muted,
      totalUnviewedCount: unviewedTotal,
    };
  }, [statuses, chatMetaByJid]);

  // Keep the reader's queue stable while the sidebar moves authors from Recientes to Vistos.
  // Retain live story data and append new authors without replaying the current one.
  const [playbackOrder, setPlaybackOrder] = useState<string[]>([]);
  const playbackGroups = useMemo(() => {
    const remaining = new Map(activeGroups.map(group => [group.author_jid, group]));
    const ordered: SenderStatusGroup[] = [];
    for (const jid of playbackOrder) {
      const group = remaining.get(jid);
      if (group) {
        ordered.push(group);
        remaining.delete(jid);
      }
    }
    return [...ordered, ...remaining.values()];
  }, [activeGroups, playbackOrder]);
  useEffect(() => {
    if (playbackGroups.length !== playbackOrder.length ||
        playbackGroups.some((group, index) => playbackOrder[index] !== group.author_jid)) {
      setPlaybackOrder(playbackGroups.map(group => group.author_jid));
    }
  }, [playbackGroups, playbackOrder]);
  const sliderGroups = viewingMutedMode ? mutedGroups : playbackGroups;

  const openGroup = openAuthorJid
    ? sliderGroups.find((g) => g.author_jid === openAuthorJid) ?? null
    : null;
  const [selectedAuthorJid, setSelectedAuthorJid] = useState<string | null>(
    openGroup?.author_jid ?? null
  );
  const [storyIndex, setStoryIndex] = useState(openGroup ? resumeIndex(openGroup) : 0);
  const [pausedByUser, setIsPaused] = useState(false);
  // Pressing on the story holds it still until it is released.
  const [held, setHeld] = useState(false);
  const pressedAtRef = useRef(0);
  // Nothing plays, or counts as seen, while the window is not in front.
  const [away, setAway] = useState(document.hidden);
  const isPaused = pausedByUser || held || away;
  const [isReplyFocused, setIsReplyFocused] = useState(false);
  const [muted, setMuted] = useState(true);
  const [progress, setProgress] = useState(0); // 0..1 for current segment
  const [downloadingHdIds, setDownloadingHdIds] = useState<Record<string, boolean>>({});
  const [refreshingList, setRefreshingList] = useState(false);

  const [replyText, setReplyText] = useState("");
  const [sendingReply, setSendingReply] = useState(false);
  const [replyToast, setReplyToast] = useState<string | null>(null);

  const [failedIds, setFailedIds] = useState<Record<string, boolean>>({});
  const [startedId, setStartedId] = useState<string | null>(null);
  const hdRequestedRef = useRef<Set<string>>(new Set());
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  // Auto-select first available sender group within the active slider (activeGroups OR mutedGroups)
  useEffect(() => {
    if (viewingMutedMode && mutedGroups.length === 0 && activeGroups.length > 0) {
      setViewingMutedMode(false);
      return;
    }
    if (sliderGroups.length === 0) {
      setSelectedAuthorJid(null);
      return;
    }
    if (!selectedAuthorJid || !sliderGroups.some((g) => g.author_jid === selectedAuthorJid)) {
      setSelectedAuthorJid(sliderGroups[0].author_jid);
      setStoryIndex(resumeIndex(sliderGroups[0]));
      setIsPaused(false);
      setProgress(0);
    }
  }, [sliderGroups, selectedAuthorJid, viewingMutedMode, mutedGroups.length, activeGroups.length]);

  const activeGroupIndex = sliderGroups.findIndex((g) => g.author_jid === selectedAuthorJid);
  const activeGroup = activeGroupIndex >= 0 ? sliderGroups[activeGroupIndex] : null;
  const prevGroup = activeGroupIndex > 0 ? sliderGroups[activeGroupIndex - 1] : null;
  const nextGroup =
    activeGroupIndex >= 0 && activeGroupIndex < sliderGroups.length - 1
      ? sliderGroups[activeGroupIndex + 1]
      : null;

  const safeIndex = activeGroup
    ? Math.min(storyIndex, Math.max(0, activeGroup.items.length - 1))
    : 0;
  const currentStory = activeGroup?.items[safeIndex] ?? null;

  const isVideoReady =
    currentStory?.kind === "video" &&
    Boolean(currentStory.media_data_url?.startsWith("data:video/"));
  const isDownloadingCurrentHd = Boolean(currentStory && downloadingHdIds[currentStory.id]);

  // Clear reply input when switching author
  useEffect(() => {
    setReplyText("");
  }, [selectedAuthorJid]);

  // Cleanup toast timer
  useEffect(() => {
    return () => {
      if (toastTimerRef.current) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  const requestMedia = useCallback(
    (storyId: string) => {
      if (hdRequestedRef.current.has(storyId)) return;
      hdRequestedRef.current.add(storyId);
      setDownloadingHdIds((prev) => ({ ...prev, [storyId]: true }));
      void onDownloadStatusMedia(storyId).then((item) => {
        // Videos leave memory after a while, so they may be asked for again. A failure or a
        // photo that is just small is not asked for again on its own.
        if (item && !needsHdUpgrade(item) && item.kind === "video") hdRequestedRef.current.delete(storyId);
        setFailedIds((prev) => ({ ...prev, [storyId]: !item }));
        setDownloadingHdIds((prev) => ({ ...prev, [storyId]: false }));
      });
    },
    [onDownloadStatusMedia]
  );

  // Get the current story, and the next ones in advance so they start without waiting.
  useEffect(() => {
    if (!activeGroup || !currentStory) return;
    [...activeGroup.items.slice(safeIndex), ...(nextGroup?.items ?? [])]
      .slice(0, PRELOAD_AHEAD + 1)
      .filter(needsHdUpgrade)
      .forEach((story) => requestMedia(story.id));
  }, [activeGroup, currentStory, safeIndex, nextGroup, requestMedia]);

  useEffect(() => {
    const id = currentStory?.id;
    if (!id || away) return;
    const timer = window.setTimeout(() => setStartedId(id), START_DELAY_MS);
    return () => {
      window.clearTimeout(timer);
      setStartedId(null);
    };
  }, [currentStory?.id, away]);
  const hasStarted = Boolean(currentStory && startedId === currentStory.id);

  const markCurrentViewed = useCallback(() => {
    if (currentStory && !currentStory.viewed) void onMarkViewed(currentStory.id);
  }, [currentStory, onMarkViewed]);

  // A story counts as seen once it starts, or when the person moves past it before that.
  useEffect(() => {
    if (hasStarted) markCurrentViewed();
  }, [hasStarted, markCurrentViewed]);

  const togglePaused = useCallback(() => {
    setIsPaused((p) => !p);
    // Playing again after the last story shows it from its beginning.
    setProgress((p) => (p >= 1 ? 0 : p));
  }, []);

  useEffect(() => {
    if (!held) return;
    const release = (event: Event) => {
      setHeld(false);
      if (event.type === "pointerup" && performance.now() - pressedAtRef.current < CLICK_MS) togglePaused();
    };
    const events = ["pointerup", "pointercancel", "blur"];
    events.forEach((name) => window.addEventListener(name, release));
    return () => events.forEach((name) => window.removeEventListener(name, release));
  }, [held, togglePaused]);

  const selectGroup = useCallback((group: SenderStatusGroup) => {
    markCurrentViewed();
    setSelectedAuthorJid(group.author_jid);
    setStoryIndex(resumeIndex(group));
    setProgress(0);
    setIsPaused(false);
  }, [markCurrentViewed]);

  const goPrev = useCallback(() => {
    if (!activeGroup) return;
    markCurrentViewed();
    setIsPaused(false);
    if (safeIndex > 0) {
      setStoryIndex(safeIndex - 1);
      setProgress(0);
      return;
    }
    if (prevGroup) {
      setSelectedAuthorJid(prevGroup.author_jid);
      setStoryIndex(prevGroup.items.length - 1);
      setProgress(0);
    }
  }, [activeGroup, safeIndex, prevGroup, markCurrentViewed]);

  const goNext = useCallback(() => {
    if (!activeGroup) return;
    markCurrentViewed();
    if (safeIndex < activeGroup.items.length - 1) {
      setStoryIndex(safeIndex + 1);
      setProgress(0);
      return;
    }
    if (nextGroup) {
      setSelectedAuthorJid(nextGroup.author_jid);
      setStoryIndex(resumeIndex(nextGroup));
      setProgress(0);
    } else {
      // Reached the very end — complete bar and pause
      setProgress(1);
      setIsPaused(true);
    }
  }, [activeGroup, safeIndex, nextGroup, markCurrentViewed]);

  // Asking for the next story plays it. One that follows on its own respects a pause.
  const skipToNext = useCallback(() => {
    setIsPaused(false);
    goNext();
  }, [goNext]);

  // Reset progress when active story changes
  useEffect(() => {
    setProgress(0);
  }, [currentStory?.id]);

  // Sync video playback with pause/mute state
  useEffect(() => {
    const vid = videoRef.current;
    if (!vid || !isVideoReady) return;
    vid.muted = muted;
    if (isPaused || isReplyFocused || !hasStarted) {
      vid.pause();
    } else {
      void vid.play().catch(() => {
        // Autoplay may be blocked until user interaction
      });
    }
  }, [isPaused, isReplyFocused, hasStarted, muted, isVideoReady, currentStory?.id]);

  // Smooth rAF progress bar for non-video stories (images & text)
  useEffect(() => {
    if (!currentStory) return;
    if (currentStory.kind === "video") return; // Video drives its own progress
    if (isPaused || isReplyFocused || !hasStarted) return;

    let rafId = 0;
    let lastTime = performance.now();

    const tick = (now: number) => {
      const dt = now - lastTime;
      lastTime = now;
      setProgress((prev) => {
        const next = prev + dt / IMAGE_STORY_DURATION_MS;
        if (next >= 1) {
          window.requestAnimationFrame(() => goNext());
          return 1;
        }
        return next;
      });
      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, [currentStory?.id, currentStory?.kind, isPaused, isReplyFocused, hasStarted, goNext]);

  // Keyboard navigation: ArrowLeft, ArrowRight, Space
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const isTyping =
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable);
      if (isTyping) return;

      if (e.key === "ArrowLeft") {
        e.preventDefault();
        goPrev();
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        skipToNext();
      } else if (e.code === "Space" || e.key === " ") {
        e.preventDefault();
        togglePaused();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [goPrev, skipToNext, togglePaused]);

  // Playback waits while the window is not in front, and goes on when the person comes back.
  useEffect(() => {
    const leave = () => setAway(true);
    const comeBack = () => setAway(document.hidden);
    window.addEventListener("blur", leave);
    window.addEventListener("focus", comeBack);
    document.addEventListener("visibilitychange", comeBack);
    return () => {
      window.removeEventListener("blur", leave);
      window.removeEventListener("focus", comeBack);
      document.removeEventListener("visibilitychange", comeBack);
    };
  }, []);

  const handleRefresh = async () => {
    if (!onRefresh || refreshingList) return;
    setRefreshingList(true);
    try {
      await onRefresh();
    } finally {
      setRefreshingList(false);
    }
  };

  const handleSendReply = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeGroup || !replyText.trim() || sendingReply) return;
    const textToSend = replyText.trim();
    setSendingReply(true);
    try {
      await onReplyToStatus(activeGroup.author_jid, textToSend);
      setReplyText("");
      setReplyToast("Respuesta enviada ✓");
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
      toastTimerRef.current = window.setTimeout(() => {
        setReplyToast(null);
      }, 2600);
    } catch (err) {
      console.error("Failed to reply to status:", err);
    } finally {
      setSendingReply(false);
    }
  };

  if (activeGroups.length === 0 && mutedGroups.length === 0) {
    return (
      <section className="animate-view-in flex min-h-0 flex-1 flex-col items-center justify-between gap-3">
        <div className="flex min-h-0 flex-1 items-center justify-center">
          <div
            className={"flex max-w-sm flex-col items-center px-8 py-10 text-center"}
          >
            <CircleDashed className="mb-4 h-7 w-7 text-[var(--text-tertiary)]" />
            <h2 className="text-lg font-semibold" style={{ color: "var(--text-primary)" }}>
              Sin estados recientes
            </h2>
            <p className="mt-1.5 text-xs leading-relaxed" style={{ color: "var(--text-secondary)" }}>
              Cuando tus contactos publiquen estados de texto, fotos o videos en WhatsApp, aparecerán
              aquí.
            </p>
            {onRefresh && (
              <button
                type="button"
                onClick={() => void handleRefresh()}
                className="btn-quiet mt-5 inline-flex items-center gap-2"
                style={{ color: "var(--text-primary)" }}
              >
                <RefreshCw className={`h-3.5 w-3.5 ${refreshingList ? "animate-spin" : ""}`} />
                Actualizar estados
              </button>
            )}
          </div>
        </div>
        {dock}
      </section>
    );
  }

  const renderAuthorRow = (group: SenderStatusGroup, isMutedRow = false) => {
    const isSelected = group.author_jid === selectedAuthorJid;
    return (
      <button
        key={group.author_jid}
        type="button"
        onClick={() => {
          setViewingMutedMode(isMutedRow);
          selectGroup(group);
        }}
        className="sidebar-row-spring flex w-full cursor-pointer items-center gap-3 rounded-[20px] px-2.5 py-2 text-left"
        style={
          isSelected
            ? {
                background: "var(--surface-active)",
                border: "1px solid var(--glass-border-strong)",
                boxShadow: "inset 0 1px 0 var(--glass-specular-top)",
              }
            : {
                border: "1px solid transparent",
              }
        }
      >
        {/* A plain ring with a small gap, like WhatsApp: no glow that the list would clip. */}
        <div
          className="flex h-[58px] w-[58px] shrink-0 items-center justify-center rounded-full"
          style={{
            border: group.hasUnviewed ? "2.5px solid #25d366" : "2px solid var(--glass-border)",
          }}
        >
          <Avatar
            name={group.author_name}
            seed={group.author_jid || group.author_name}
            hue={group.hue}
            avatarUrl={group.avatarUrl}
            sizeClass="h-[48px] w-[48px]"
            textClass="text-sm"
            iconClass="h-5 w-5"
          />
        </div>

        <div className="min-w-0 flex-1">
          <div className="flex items-center justify-between gap-2">
            <span
              className="truncate text-[13.5px] font-semibold tracking-tight"
              style={{ color: "var(--text-primary)" }}
            >
              {group.author_name}
            </span>
            <span
              className="flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full px-1.5 text-[10.5px] font-semibold"
              style={
                group.hasUnviewed
                  ? {
                      background: "var(--accent-blue)",
                      color: "var(--on-accent)",
                      border: "1px solid transparent",
                    }
                  : {
                      background: "var(--surface-hover)",
                      color: "var(--text-secondary)",
                    }
              }
            >
              {group.items.length}
            </span>
          </div>
          <div
            className="mt-0.5 truncate text-[11.5px]"
            style={{ color: "var(--text-secondary)" }}
          >
            {formatRelativeTime(group.latestTimestamp)}
          </div>
        </div>
      </button>
    );
  };

  const canGoPrev = Boolean(safeIndex > 0 || prevGroup);
  const canGoNext = Boolean(
    (activeGroup && safeIndex < activeGroup.items.length - 1) || nextGroup
  );

  return (
    <section className="animate-view-in flex min-h-0 flex-1 overflow-hidden">
      {/* 1. Left Floating Liquid Glass Sidebar */}
      <aside
        className={"chat-list flex w-80 shrink-0 flex-col overflow-hidden"}
      >
        {/* Header */}
        <div
          className="flex h-[68px] shrink-0 items-center justify-between px-6"
        >
          <div className="flex items-center gap-2.5">
            <h2
              className="text-xl font-semibold tracking-tight"
              style={{ color: "var(--text-primary)" }}
            >
              Estados
            </h2>
            {totalUnviewedCount > 0 && (
              <span
                className="inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-semibold"
                style={{
                  background: "var(--accent-blue)",
                  color: "var(--on-accent)",
                }}
              >
                {totalUnviewedCount}
              </span>
            )}
          </div>
        </div>

        {/* Grouped Author List */}
        <div className="glass-scroll flex-1 space-y-4 overflow-y-auto px-2.5 py-3">
          {recentGroups.length > 0 && (
            <div className="space-y-1">
              <div
                className="px-2.5 pb-1 text-[10.5px] font-semibold"
                style={{ color: "var(--text-tertiary)" }}
              >
                Recientes
              </div>
              {recentGroups.map((g) => renderAuthorRow(g, false))}
            </div>
          )}

          {viewedGroups.length > 0 && (
            <div className="space-y-1">
              <div
                className="px-2.5 pb-1 text-[10.5px] font-semibold"
                style={{ color: "var(--text-tertiary)" }}
              >
                Vistos
              </div>
              {viewedGroups.map((g) => renderAuthorRow(g, false))}
            </div>
          )}

          {mutedGroups.length > 0 && (
            <div
              className="space-y-1 pt-2"
              style={{ borderTop: "1px solid var(--divider-color)" }}
            >
              <button
                type="button"
                onClick={() => setShowMutedSection((v) => !v)}
                className="flex w-full cursor-pointer items-center justify-between rounded-xl px-2.5 py-1.5 text-left transition-colors hover:bg-[var(--surface-hover)]"
                style={{ color: "var(--text-tertiary)" }}
              >
                <span className="inline-flex items-center gap-1.5 text-[10.5px] font-semibold">
                  <EyeOff className="h-3.5 w-3.5" />
                  Silenciados / Ocultos ({mutedGroups.length})
                </span>
                <ChevronDown
                  className={`h-3.5 w-3.5 transition-transform duration-200 ${
                    showMutedSection ? "rotate-180" : ""
                  }`}
                />
              </button>

              {showMutedSection && (
                <div className="space-y-1 opacity-75">
                  {mutedGroups.map((g) => renderAuthorRow(g, true))}
                </div>
              )}
            </div>
          )}
        </div>
      </aside>

      {/* 2. Right Column: Dead-Centered Spatial Story Stage + Bottom PrismDock */}
      <div className="flex min-w-0 flex-1 flex-col items-center justify-between gap-3 overflow-hidden">
      {activeGroup && currentStory ? (
        <div className="relative flex min-h-0 w-full flex-1 items-center justify-center gap-3 overflow-hidden px-2 py-4">
          {/* Left Adjacent Blurred Preview Card or Symmetric Placeholder (keeps active card dead-center) */}
          {prevGroup ? (
            <AdjacentPreviewCard
              group={prevGroup}
              side="left"
              onClick={() => selectGroup(prevGroup)}
            />
          ) : (
            <div className="hidden xl:block w-[190px] shrink-0" aria-hidden="true" />
          )}

          {/* Previous Floating Glass Chevron */}
          <button
            type="button"
            onClick={goPrev}
            disabled={!canGoPrev}
            aria-label="Estado anterior"
            className={"icon-btn disabled:pointer-events-none disabled:opacity-30"}
            style={{ color: "var(--text-primary)" }}
          >
            <ChevronLeft className="h-5 w-5" />
          </button>

          {/* Main Story Card */}
          <div
            data-story
            onPointerDown={(e) => {
              const target = e.target as Element;
              if (e.button !== 0 || target.closest("button, input, textarea, form")) return;
              // Keeps the release even when it happens outside the window.
              e.currentTarget.setPointerCapture?.(e.pointerId);
              // Clicking away from the reply box only leaves it.
              pressedAtRef.current = isReplyFocused ? -Infinity : performance.now();
              setHeld(true);
            }}
            onDragStart={(e) => e.preventDefault()}
            className="relative h-full max-h-[min(94vh,1000px)] aspect-[9/16] max-w-[min(620px,100%)] shrink-0 select-none overflow-hidden rounded-[20px] bg-black/70"
          >
            {/* FULL-BLEED MEDIA / TEXT LAYER */}
            {currentStory.kind === "text" && (
              <div
                className="absolute inset-0 flex items-center justify-center px-8 py-24"
                style={{ background: getTextCanvasBackground(currentStory.background_hex) }}
              >
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-0"
                  style={{
                    background:
                      "linear-gradient(135deg, rgba(255,255,255,0.16) 0%, rgba(255,255,255,0.02) 45%, rgba(0,0,0,0.12) 100%)",
                  }}
                />
                <p className="relative z-10 text-center text-2xl font-semibold leading-relaxed text-white drop-shadow-md">
                  {currentStory.text || ""}
                </p>
              </div>
            )}

            {currentStory.kind === "image" && (
              <div className="absolute inset-0 flex items-center justify-center bg-black">
                {currentStory.media_data_url ? (
                  <>
                    {/* Ambient Blurred Fill */}
                    <img
                      src={currentStory.media_data_url}
                      alt=""
                      aria-hidden="true"
                      className="pointer-events-none absolute inset-0 h-full w-full scale-110 object-cover opacity-60 blur-2xl"
                    />
                    {/* Crisp Main Image */}
                    <img
                      src={currentStory.media_data_url}
                      alt={currentStory.text || "Estado"}
                      className="relative z-10 h-full w-full object-contain"
                    />
                  </>
                ) : (
                  <div className="flex flex-col items-center gap-2.5 text-white/75">
                    <Loader2 className="h-7 w-7 animate-spin" />
                    <span className="text-xs font-medium">Cargando imagen...</span>
                  </div>
                )}
              </div>
            )}

            {currentStory.kind === "video" && (
              <div className="absolute inset-0 flex items-center justify-center bg-black">
                {isVideoReady ? (
                  <video
                    key={currentStory.id}
                    ref={videoRef}
                    src={currentStory.media_data_url!}
                    playsInline
                    muted={muted}
                    onTimeUpdate={(e) => {
                      const v = e.currentTarget;
                      if (v.duration && Number.isFinite(v.duration) && v.duration > 0) {
                        setProgress(Math.min(1, v.currentTime / v.duration));
                      }
                    }}
                    onEnded={() => goNext()}
                    className="relative z-10 h-full w-full object-contain"
                  />
                ) : currentStory.media_data_url ? (
                  <>
                    {/* Ambient Blurred Thumbnail while HD Video Downloads */}
                    <img
                      src={currentStory.media_data_url}
                      alt=""
                      aria-hidden="true"
                      className="pointer-events-none absolute inset-0 h-full w-full scale-110 object-cover opacity-60 blur-2xl"
                    />
                    <img
                      src={currentStory.media_data_url}
                      alt={currentStory.text || "Video"}
                      className="relative z-10 h-full w-full object-contain opacity-90"
                    />
                  </>
                ) : (
                  <div className="flex flex-col items-center gap-2.5 text-white/75">
                    <Loader2 className="h-7 w-7 animate-spin" />
                    <span className="text-xs font-medium">Cargando video...</span>
                  </div>
                )}
              </div>
            )}

            {pausedByUser && (
              <span className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center">
                <span className="flex h-16 w-16 items-center justify-center rounded-full bg-black/60 text-white">
                  <Play className="h-7 w-7 translate-x-[2px] fill-current" />
                </span>
              </span>
            )}

            {currentStory.kind !== "text" && failedIds[currentStory.id] && (
              <button
                type="button"
                onClick={() => {
                  hdRequestedRef.current.delete(currentStory.id);
                  requestMedia(currentStory.id);
                }}
                className="absolute top-1/2 left-1/2 z-30 -translate-x-1/2 -translate-y-1/2 cursor-pointer rounded-full bg-black/60 px-4 py-2 text-xs font-semibold whitespace-nowrap text-white"
              >
                No se pudo cargar. Reintentar
              </button>
            )}

            {/* TOP GLASS HEADER OVERLAY */}
            <div className="pointer-events-none absolute inset-x-0 top-0 z-20 bg-gradient-to-b from-black/70 via-black/35 to-transparent px-4 pt-3.5 pb-10">
              {/* Segmented Progress Bars */}
              <div className="pointer-events-auto mb-3 flex gap-1.5">
                {activeGroup.items.map((st, idx) => {
                  const fillPercent =
                    idx < safeIndex ? 100 : idx === safeIndex ? Math.min(100, progress * 100) : 0;
                  return (
                    <button
                      key={st.id}
                      type="button"
                      onClick={() => {
                        markCurrentViewed();
                        setIsPaused(false);
                        setStoryIndex(idx);
                        setProgress(0);
                      }}
                      aria-label={`Estado ${idx + 1} de ${activeGroup.items.length}`}
                      className="h-[3.5px] flex-1 cursor-pointer overflow-hidden rounded-full bg-white/30 backdrop-blur-sm"
                    >
                      <div
                        className="h-full rounded-full bg-white shadow-[0_0_8px_rgba(255,255,255,0.75)]"
                        style={{
                          width: `${fillPercent}%`,
                          transition: idx === safeIndex ? "none" : "width 200ms ease",
                        }}
                      />
                    </button>
                  );
                })}
              </div>

              {/* Author Info + Compact Liquid Glass Controls */}
              <div className="pointer-events-auto flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2.5">
                  <Avatar
                    name={activeGroup.author_name}
                    seed={activeGroup.author_jid || activeGroup.author_name}
                    hue={activeGroup.hue}
                    avatarUrl={activeGroup.avatarUrl}
                    sizeClass="h-9 w-9"
                    textClass="text-xs"
                    iconClass="h-4 w-4"
                    className="border border-white/30 shadow-md"
                  />
                  <div className="min-w-0">
                    <div className="truncate text-[13.5px] font-semibold text-white drop-shadow-sm">
                      {activeGroup.author_name}
                    </div>
                    <div className="text-[11px] text-white/80 drop-shadow-sm">
                      {formatRelativeTime(currentStory.timestamp)}
                    </div>
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-1.5">
                  <button
                    type="button"
                    onClick={togglePaused}
                    title={isPaused ? "Reanudar (Espacio)" : "Pausar (Espacio)"}
                    aria-label={isPaused ? "Reanudar estado" : "Pausar estado"}
                    className="spring-tap flex h-8 w-8 cursor-pointer items-center justify-center rounded-full border border-white/20 bg-black/35 text-white backdrop-blur-md hover:bg-black/50"
                  >
                    {isPaused ? (
                      <Play className="h-3.5 w-3.5 translate-x-[0.5px] fill-current" />
                    ) : (
                      <Pause className="h-3.5 w-3.5 fill-current" />
                    )}
                  </button>

                  {currentStory.kind === "video" && (
                    <button
                      type="button"
                      onClick={() => setMuted((m) => !m)}
                      title={muted ? "Activar sonido" : "Silenciar"}
                      aria-label={muted ? "Activar sonido" : "Silenciar"}
                      className="spring-tap flex h-8 w-8 cursor-pointer items-center justify-center rounded-full border border-white/20 bg-black/35 text-white backdrop-blur-md hover:bg-black/50"
                    >
                      {muted ? (
                        <VolumeX className="h-3.5 w-3.5" />
                      ) : (
                        <Volume2 className="h-3.5 w-3.5" />
                      )}
                    </button>
                  )}

                  {onToggleMuteAuthor && (
                    <button
                      type="button"
                      onClick={() =>
                        void onToggleMuteAuthor(activeGroup.author_jid, !activeGroup.isMuted)
                      }
                      title={
                        activeGroup.isMuted
                          ? "Mostrar estados de este contacto"
                          : "Silenciar estados de este contacto"
                      }
                      aria-label={
                        activeGroup.isMuted ? "Mostrar estados" : "Silenciar estados"
                      }
                      className="spring-tap flex h-8 w-8 cursor-pointer items-center justify-center rounded-full border border-white/20 bg-black/35 text-white backdrop-blur-md hover:bg-black/50"
                    >
                      {activeGroup.isMuted ? (
                        <Eye className="h-3.5 w-3.5 text-[var(--accent-blue)]" />
                      ) : (
                        <EyeOff className="h-3.5 w-3.5" />
                      )}
                    </button>
                  )}
                </div>
              </div>

              {/* HD Shimmer Pill while downloading */}
              {isDownloadingCurrentHd && (
                <div className="mt-2.5 flex justify-center">
                  <span className="inline-flex animate-pulse items-center gap-1.5 rounded-full border border-white/25 bg-black/45 px-3 py-1 text-[11px] font-medium text-white/95 shadow-lg backdrop-blur-md">
                    <Loader2 className="h-3 w-3 animate-spin text-[var(--accent-blue)]" />
                    Cargando HD...
                  </span>
                </div>
              )}
            </div>

            {/* REPLY SENT TOAST */}
            {replyToast && (
              <div className="animate-bubble-in pointer-events-none absolute inset-x-0 bottom-20 z-30 flex justify-center">
                <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-400/40 bg-emerald-500/25 px-3.5 py-1.5 text-xs font-semibold text-white shadow-lg backdrop-blur-xl">
                  <Check className="h-3.5 w-3.5 text-emerald-300" />
                  {replyToast}
                </span>
              </div>
            )}

            {/* BOTTOM CAPTION OVERLAY + FLOATING LIQUID GLASS REPLY BAR */}
            <div className="absolute inset-x-0 bottom-0 z-20 bg-gradient-to-t from-black/82 via-black/45 to-transparent px-3.5 pt-10 pb-3.5">
              {currentStory.kind !== "text" && currentStory.text && (
                <p className="mb-2.5 max-h-24 overflow-y-auto px-1 text-center text-[13px] leading-snug text-white drop-shadow-sm">
                  {currentStory.text}
                </p>
              )}

              <form
                onSubmit={(e) => void handleSendReply(e)}
                className="flex items-center gap-2 rounded-full border border-white/25 bg-white/14 px-3 py-1.5 shadow-[inset_0_1px_0_rgba(255,255,255,0.3)] backdrop-blur-xl transition-all focus-within:border-white/45 focus-within:bg-white/20"
              >
                <input
                  type="text"
                  value={replyText}
                  onChange={(e) => setReplyText(e.target.value)}
                  onFocus={() => setIsReplyFocused(true)}
                  onBlur={() => setIsReplyFocused(false)}
                  placeholder={`Responder a ${activeGroup.author_name}...`}
                  className="min-w-0 flex-1 bg-transparent px-1.5 py-1 text-[13px] text-white outline-none placeholder:text-white/65"
                />
                <button
                  type="submit"
                  disabled={!replyText.trim() || sendingReply}
                  aria-label="Enviar respuesta"
                  className="spring-tap flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full text-white transition-opacity disabled:cursor-not-allowed disabled:opacity-40"
                  style={{
                    background: "var(--accent-blue)",
                    color: "var(--on-accent)",
                  }}
                >
                  {sendingReply ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Send className="h-3.5 w-3.5" />
                  )}
                </button>
              </form>
            </div>
          </div>

          {/* Next Floating Glass Chevron */}
          <button
            type="button"
            onClick={skipToNext}
            disabled={!canGoNext}
            aria-label="Siguiente estado"
            className={"icon-btn disabled:pointer-events-none disabled:opacity-30"}
            style={{ color: "var(--text-primary)" }}
          >
            <ChevronRight className="h-5 w-5" />
          </button>

          {/* Right Adjacent Blurred Preview Card or Symmetric Placeholder (keeps active card dead-center) */}
          {nextGroup ? (
            <AdjacentPreviewCard
              group={nextGroup}
              side="right"
              onClick={() => selectGroup(nextGroup)}
            />
          ) : (
            <div className="hidden xl:block w-[190px] shrink-0" aria-hidden="true" />
          )}
        </div>
      ) : (
        <div className="flex min-h-0 w-full flex-1 items-center justify-center p-6">
          <div
            className={"flex max-w-sm flex-col items-center px-7 py-8 text-center"}
          >
            <EyeOff className="mb-3 h-7 w-7 opacity-65" style={{ color: "var(--text-secondary)" }} />
            <h3 className="text-sm font-semibold" style={{ color: "var(--text-primary)" }}>
              No hay estados activos visibles
            </h3>
            <p className="mt-1.5 text-xs leading-relaxed" style={{ color: "var(--text-secondary)" }}>
              Tienes {mutedGroups.length}{" "}
              {mutedGroups.length === 1 ? "contacto silenciado" : "contactos silenciados"} en la
              barra lateral.
            </p>
            {mutedGroups.length > 0 && (
              <button
                type="button"
                onClick={() => {
                  setShowMutedSection(true);
                  setViewingMutedMode(true);
                  selectGroup(mutedGroups[0]);
                }}
                className="btn-quiet mt-4 inline-flex items-center gap-1.5"
                style={{ color: "var(--text-primary)" }}
              >
                <Eye className="h-3.5 w-3.5" />
                Ver estados silenciados
              </button>
            )}
          </div>
        </div>
      )}
      {dock}
      </div>
    </section>
  );
}
