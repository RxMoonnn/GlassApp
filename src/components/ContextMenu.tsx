import { Plus, X } from "lucide-react";
import {
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

export interface ContextMenuItem {
  id: string;
  label: string;
  icon: ReactNode;
  onClick: () => void;
  danger?: boolean;
  disabled?: boolean;
  dividerBefore?: boolean;
  keepOpen?: boolean;
}

export const DEFAULT_QUICK_REACTIONS = ["👍", "❤️", "😂", "😮", "😢", "🙏"] as const;

export const EXTENDED_REACTION_EMOJIS = [
  "👍",
  "❤️",
  "😂",
  "😮",
  "😢",
  "🙏",
  "🔥",
  "🎉",
  "👏",
  "😍",
  "🤩",
  "😎",
  "🤔",
  "🤯",
  "🥳",
  "💯",
  "✨",
  "🙌",
  "👌",
  "💪",
  "😅",
  "😭",
  "😡",
  "🤝",
] as const;

interface ContextMenuProps {
  open: boolean;
  x: number;
  y: number;
  items: ContextMenuItem[];
  reactions?: readonly string[];
  onSelectReaction?: (emoji: string) => void;
  reactionsExpanded?: boolean;
  onReactionsExpandedChange?: (expanded: boolean) => void;
  onClose: () => void;
}

const VIEWPORT_MARGIN = 12;

export function ContextMenu({
  open,
  x,
  y,
  items,
  reactions,
  onSelectReaction,
  reactionsExpanded,
  onReactionsExpandedChange,
  onClose,
}: ContextMenuProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [coords, setCoords] = useState<{ left: number; top: number }>({ left: x, top: y });
  const [burstingEmoji, setBurstingEmoji] = useState<string | null>(null);
  const [internalExpanded, setInternalExpanded] = useState(false);

  const isExpanded =
    reactionsExpanded !== undefined ? reactionsExpanded : internalExpanded;

  const setExpanded = (next: boolean) => {
    if (onReactionsExpandedChange) {
      onReactionsExpandedChange(next);
    } else {
      setInternalExpanded(next);
    }
  };

  const hasReactions = Boolean(reactions && reactions.length > 0 && onSelectReaction);

  useEffect(() => {
    if (!open) {
      setBurstingEmoji(null);
      setInternalExpanded(false);
    }
  }, [open]);

  // Smart viewport clamping: flips upward when opened near the bottom edge
  useLayoutEffect(() => {
    if (!open) return;
    const el = containerRef.current;
    if (!el) return;

    const rect = el.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    let left = x;
    if (left + rect.width > vw - VIEWPORT_MARGIN) {
      left = Math.max(VIEWPORT_MARGIN, x - rect.width);
    }
    if (left + rect.width > vw - VIEWPORT_MARGIN) {
      left = Math.max(VIEWPORT_MARGIN, vw - rect.width - VIEWPORT_MARGIN);
    }
    if (left < VIEWPORT_MARGIN) {
      left = VIEWPORT_MARGIN;
    }

    // Default: open downward (offset slightly up if detached reaction pill is present).
    // If that would overflow the bottom of the window, flip UPWARD above the cursor!
    let top = hasReactions ? y - 54 : y;
    if (top + rect.height > vh - VIEWPORT_MARGIN) {
      top = y - rect.height;
    }
    if (top + rect.height > vh - VIEWPORT_MARGIN) {
      top = vh - rect.height - VIEWPORT_MARGIN;
    }
    if (top < VIEWPORT_MARGIN) {
      top = VIEWPORT_MARGIN;
    }

    setCoords({ left, top });
  }, [open, x, y, items.length, reactions?.length, hasReactions, isExpanded]);

  useEffect(() => {
    if (!open) return;

    const handlePointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (target && containerRef.current?.contains(target)) return;
      onClose();
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };

    const handleDismiss = () => onClose();

    window.addEventListener("mousedown", handlePointerDown, true);
    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("resize", handleDismiss);
    window.addEventListener("blur", handleDismiss);
    return () => {
      window.removeEventListener("mousedown", handlePointerDown, true);
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("resize", handleDismiss);
      window.removeEventListener("blur", handleDismiss);
    };
  }, [open, onClose]);

  if (!open || typeof document === "undefined") return null;

  const handleReactionClick = (emoji: string) => {
    setBurstingEmoji(emoji);
    onSelectReaction?.(emoji);
    window.setTimeout(() => {
      onClose();
    }, 180);
  };

  return createPortal(
    <div
      ref={containerRef}
      onContextMenu={(e) => e.preventDefault()}
      className="fixed z-[140] flex flex-col items-start gap-2"
      style={{
        left: coords.left,
        top: coords.top,
      }}
    >
      {/* Detached Floating Liquid Glass Quick Reaction Pill (8px above main menu) */}
      {hasReactions && reactions && (
        <div
          className={`animate-context-menu liquid-glass-panel transition-all duration-200 ${
            isExpanded
              ? "w-[272px] rounded-[22px] p-2.5"
              : "flex items-center gap-0.5 rounded-full px-2.5 py-1.5"
          }`}
          style={{
            backdropFilter: "blur(28px) saturate(195%)",
            WebkitBackdropFilter: "blur(28px) saturate(195%)",
          }}
        >
          {isExpanded ? (
            <div>
              <div className="mb-1.5 flex items-center justify-between px-1">
                <span
                  className="text-[11px] font-semibold tracking-wide"
                  style={{ color: "var(--text-secondary)" }}
                >
                  Reaccionar
                </span>
                <button
                  type="button"
                  onClick={() => setExpanded(false)}
                  aria-label="Cerrar selector de reacciones"
                  className="flex h-5 w-5 cursor-pointer items-center justify-center rounded-full transition-colors hover:bg-white/15"
                  style={{ color: "var(--text-secondary)" }}
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
              <div className="grid grid-cols-6 gap-1">
                {EXTENDED_REACTION_EMOJIS.map((emoji) => {
                  const isBursting = burstingEmoji === emoji;
                  return (
                    <button
                      key={emoji}
                      type="button"
                      onClick={() => handleReactionClick(emoji)}
                      title={`Reaccionar con ${emoji}`}
                      className={`flex h-9 w-9 cursor-pointer items-center justify-center rounded-full text-[19px] leading-none transition-transform duration-150 hover:scale-125 hover:bg-white/15 active:scale-95 ${
                        isBursting ? "animate-reaction-burst" : ""
                      }`}
                    >
                      <span aria-hidden="true">{emoji}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          ) : (
            <>
              {reactions.map((emoji) => {
                const isBursting = burstingEmoji === emoji;
                return (
                  <button
                    key={emoji}
                    type="button"
                    onClick={() => handleReactionClick(emoji)}
                    title={`Reaccionar con ${emoji}`}
                    className={`flex h-8 w-8 cursor-pointer items-center justify-center rounded-full text-[19px] leading-none transition-transform duration-200 hover:scale-125 hover:bg-white/15 active:scale-95 ${
                      isBursting ? "animate-reaction-burst" : ""
                    }`}
                  >
                    <span aria-hidden="true">{emoji}</span>
                  </button>
                );
              })}
              <button
                type="button"
                onClick={() => setExpanded(true)}
                title="Más reacciones"
                aria-label="Más reacciones"
                className="ml-0.5 flex h-8 w-8 cursor-pointer items-center justify-center rounded-full transition-all duration-150 hover:scale-110 hover:bg-white/20 active:scale-95"
                style={{
                  background: "var(--surface-hover)",
                  color: "var(--text-secondary)",
                }}
              >
                <Plus className="h-4 w-4" />
              </button>
            </>
          )}
        </div>
      )}

      {/* Main Liquid Glass Menu */}
      <div
        role="menu"
        className="animate-context-menu liquid-glass-panel min-w-[232px] max-w-[280px] overflow-hidden rounded-[20px] p-1.5"
        style={{
          backdropFilter: "blur(28px) saturate(190%)",
          WebkitBackdropFilter: "blur(28px) saturate(190%)",
        }}
      >
        <div className="flex flex-col gap-0.5">
          {items.map((item) => (
            <div key={item.id}>
              {item.dividerBefore && (
                <div
                  className="mx-2 my-1 h-px"
                  style={{ background: "var(--divider-color)" }}
                />
              )}
              <button
                type="button"
                role="menuitem"
                disabled={item.disabled}
                onClick={() => {
                  if (item.disabled) return;
                  if (!item.keepOpen) {
                    onClose();
                  }
                  item.onClick();
                }}
                className={`group flex w-full cursor-pointer items-center gap-2.5 rounded-[12px] px-3 py-1.5 text-left text-[13px] font-medium transition-all duration-150 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-45 ${
                  item.danger
                    ? "text-rose-400 hover:bg-rose-500/18 hover:text-rose-300"
                    : "hover:bg-[var(--surface-active)]"
                }`}
                style={item.danger ? undefined : { color: "var(--text-primary)" }}
              >
                <span
                  className={`flex h-4 w-4 shrink-0 items-center justify-center transition-transform duration-150 group-hover:scale-110 ${
                    item.danger ? "text-rose-400" : "opacity-80 group-hover:opacity-100"
                  }`}
                >
                  {item.icon}
                </span>
                <span className="truncate">{item.label}</span>
              </button>
            </div>
          ))}
        </div>
      </div>
    </div>,
    document.body
  );
}
