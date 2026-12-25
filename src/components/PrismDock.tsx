import {
  CircleDashed,
  MessageCircle,
  Phone,
  Radio,
  Settings,
  Star,
  Users,
} from "lucide-react";
import type { NavTab } from "../types";

interface PrismDockProps {
  activeTab: NavTab;
  unreadChatsCount?: number;
  unviewedStatusesCount: number;
  unreadChannelsCount?: number;
  updateAvailable?: boolean;
  onChangeTab: (tab: NavTab) => void;
}

const PRIMARY_NAV_ITEMS: { id: NavTab; label: string; icon: typeof MessageCircle }[] = [
  { id: "chats", label: "Chats", icon: MessageCircle },
  { id: "calls", label: "Llamadas", icon: Phone },
  { id: "statuses", label: "Estados", icon: CircleDashed },
  { id: "channels", label: "Canales", icon: Radio },
  { id: "communities", label: "Comunidades", icon: Users },
];

const UTILITY_NAV_ITEMS: { id: NavTab; label: string; icon: typeof Star }[] = [
  { id: "starred", label: "Destacados", icon: Star },
  { id: "settings", label: "Ajustes", icon: Settings },
];

/**
 * Vertical navigation rail on the window's left edge, like WhatsApp for PC. It never moves
 * between tabs and leaves the bottom of the chat to the message bar.
 */
export function PrismDock({
  activeTab,
  unreadChatsCount = 0,
  unviewedStatusesCount,
  unreadChannelsCount = 0,
  updateAvailable = false,
  onChangeTab,
}: PrismDockProps) {
  const renderItem = (id: NavTab, label: string, Icon: typeof MessageCircle) => {
    const active = activeTab === id;
    const badge = id === "chats" && unreadChatsCount > 0 ? unreadChatsCount : 0;
    const dot =
      (id === "statuses" && unviewedStatusesCount > 0) ||
      (id === "channels" && unreadChannelsCount > 0 && !active) ||
      (id === "settings" && updateAvailable);
    return (
      <button
        key={id}
        type="button"
        onClick={() => onChangeTab(id)}
        title={id === "settings" && updateAvailable ? "Ajustes: hay una versión nueva" : label}
        aria-label={label}
        aria-current={active ? "page" : undefined}
        className="nav-rail-item relative flex h-11 w-11 cursor-pointer items-center justify-center rounded-xl"
        style={{
          background: active ? "var(--surface-active)" : undefined,
          color: active ? "var(--text-primary)" : "var(--text-secondary)",
        }}
      >
        <Icon className="h-[19px] w-[19px]" strokeWidth={active ? 2.3 : 1.9} />
        {badge > 0 && (
          <span
            className="absolute top-0.5 right-0 flex h-[17px] min-w-[17px] items-center justify-center rounded-full px-1 text-[10px] font-semibold text-[var(--on-accent)]"
            style={{ background: "var(--accent-blue)" }}
          >
            {badge > 99 ? "99+" : badge}
          </span>
        )}
        {dot && (
          <span
            className="absolute top-2 right-2 h-2 w-2 rounded-full"
            style={{ background: "var(--accent-blue)" }}
          />
        )}
      </button>
    );
  };

  return (
    <nav
      aria-label="Navegación"
      className="nav-rail flex w-16 shrink-0 flex-col items-center gap-1.5 py-3.5"
    >
      {PRIMARY_NAV_ITEMS.map(({ id, label, icon }) => renderItem(id, label, icon))}
      <div className="flex-1" />
      {UTILITY_NAV_ITEMS.map(({ id, label, icon }) => renderItem(id, label, icon))}
    </nav>
  );
}
