import {
  ArrowUpRight,
  BellOff,
  Megaphone,
  MessagesSquare,
  RefreshCw,
  Search,
  Users,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { listCommunities } from "../api";
import {
  type ChatSummary,
  type CommunityGroup,
  type CommunitySummary,
  type GlassStyle,
  isChannel,
} from "../types";
import { formatChatListTime } from "../utils";
import { Avatar } from "./Avatar";

interface CommunitiesViewProps {
  chats: ChatSummary[];
  glassStyle: GlassStyle;
  onOpenGroup: (chatJid: string) => void;
}

function memberLabel(count?: number | null): string | null {
  if (!count || count <= 0) return null;
  return `${count} ${count === 1 ? "miembro" : "miembros"}`;
}

export function CommunitiesView({ chats, glassStyle, onOpenGroup }: CommunitiesViewProps) {
  const [communities, setCommunities] = useState<CommunitySummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedJid, setSelectedJid] = useState<string | null>(null);
  const [search, setSearch] = useState("");

  const chatsByJid = useMemo(() => {
    const map = new Map<string, ChatSummary>();
    for (const c of chats) map.set(c.jid, c);
    return map;
  }, [chats]);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const list = await listCommunities();
      setCommunities(list);
      setSelectedJid((prev) =>
        prev && list.some((c) => c.jid === prev) ? prev : (list[0]?.jid ?? null)
      );
    } catch (err) {
      console.error("Failed to load communities:", err);
      setError("No se pudieron cargar las comunidades");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const unreadIn = useCallback(
    (community: CommunitySummary) =>
      community.groups.reduce((acc, g) => acc + (chatsByJid.get(g.jid)?.unread ?? 0), 0),
    [chatsByJid]
  );

  const filteredCommunities = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return communities;
    return communities.filter(
      (c) =>
        c.name.toLowerCase().includes(q) ||
        c.groups.some((g) => g.name.toLowerCase().includes(q))
    );
  }, [communities, search]);

  // Groups that do not belong to any community, shown when the account has no communities.
  const standaloneGroups = useMemo(() => {
    const inCommunity = new Set(communities.flatMap((c) => c.groups.map((g) => g.jid)));
    const q = search.trim().toLowerCase();
    return chats
      .filter((c) => c.is_group && !isChannel(c) && !inCommunity.has(c.jid))
      .filter((c) => !q || c.name.toLowerCase().includes(q))
      .sort((a, b) => b.timestamp - a.timestamp);
  }, [chats, communities, search]);

  const selected = communities.find((c) => c.jid === selectedJid) ?? null;

  const renderGroupRow = (group: CommunityGroup) => {
    const chat = chatsByJid.get(group.jid);
    const isAnnouncement = group.kind === "announcement";
    const title = isAnnouncement ? "Avisos" : group.name;
    return (
      <button
        key={group.jid}
        type="button"
        onClick={() => onOpenGroup(group.jid)}
        className="spring-tap group flex w-full cursor-pointer items-center gap-3 rounded-xl px-3 py-2.5 text-left transition-colors hover:bg-[var(--surface-hover)]"
      >
        {isAnnouncement ? (
          <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-[var(--accent-green)]/18 text-[var(--accent-green)]">
            <Megaphone className="h-5 w-5" />
          </div>
        ) : (
          <Avatar
            name={group.name}
            seed={group.jid}
            hue={chat?.avatar_hue}
            avatarUrl={chat?.avatar_url}
            sizeClass="h-11 w-11"
            textClass="text-sm"
            iconClass="h-5 w-5"
          />
        )}
        <div className="min-w-0 flex-1">
          <div className="flex items-center justify-between gap-2">
            <span
              className="truncate text-[14px] font-semibold"
              style={{ color: "var(--text-primary)" }}
            >
              {title}
            </span>
            {chat && chat.timestamp > 0 && (
              <span className="shrink-0 text-[11px]" style={{ color: "var(--text-tertiary)" }}>
                {formatChatListTime(chat.timestamp)}
              </span>
            )}
          </div>
          <div className="mt-0.5 flex items-center gap-2">
            <span className="truncate text-xs" style={{ color: "var(--text-secondary)" }}>
              {chat?.last_message ||
                (group.kind === "general"
                  ? "Chat general de la comunidad"
                  : memberLabel(group.participant_count) || "Abre el grupo para ver los mensajes")}
            </span>
            <span className="ml-auto flex shrink-0 items-center gap-1.5">
              {chat?.muted && (
                <BellOff className="h-3 w-3" style={{ color: "var(--text-tertiary)" }} />
              )}
              {chat && chat.unread > 0 && (
                <span
                  className="flex h-5 min-w-5 items-center justify-center rounded-full px-1.5 text-[10.5px] font-bold text-[var(--on-accent)]"
                  style={{ background: "var(--accent-blue)" }}
                >
                  {chat.unread > 99 ? "99+" : chat.unread}
                </span>
              )}
            </span>
          </div>
        </div>
      </button>
    );
  };

  return (
    <section className="animate-view-in flex min-h-0 flex-1">
      {/* Communities list */}
      <aside
        className={"chat-list flex w-80 shrink-0 flex-col overflow-hidden"}
      >
        <div className="flex h-[68px] shrink-0 items-center justify-between gap-2 pr-2 pl-6">
          <div className="flex items-center gap-2.5">
            <h2
              className="text-xl font-semibold tracking-tight"
              style={{ color: "var(--text-primary)" }}
            >
              Comunidades
            </h2>
          </div>
          <button
            type="button"
            onClick={() => void load()}
            disabled={loading}
            title="Actualizar"
            aria-label="Actualizar comunidades"
            className="icon-btn"
          >
            <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
          </button>
        </div>

        <div className="px-4 pb-3">
          <div
            className="flex items-center gap-2 rounded-full px-3.5 py-1.5"
            style={{
              background: "var(--input-bg)",
              border: "1px solid var(--divider-color)",
            }}
          >
            <Search className="h-3.5 w-3.5" style={{ color: "var(--text-tertiary)" }} />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Buscar comunidades o grupos"
              className="min-w-0 flex-1 bg-transparent text-xs outline-none placeholder:text-[var(--text-tertiary)]"
              style={{ color: "var(--text-primary)" }}
            />
            {search && (
              <button
                type="button"
                onClick={() => setSearch("")}
                className="cursor-pointer"
                aria-label="Limpiar búsqueda"
                style={{ color: "var(--text-tertiary)" }}
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        </div>

        <div className="glass-scroll min-h-0 flex-1 overflow-y-auto px-2 pb-3">
          {filteredCommunities.map((community) => {
            const unread = unreadIn(community);
            const active = community.jid === selectedJid;
            return (
              <button
                key={community.jid}
                type="button"
                onClick={() => setSelectedJid(community.jid)}
                className={`spring-tap flex w-full cursor-pointer items-center gap-3 rounded-xl px-3 py-2.5 text-left transition-colors ${
                  active ? "bg-[var(--surface-active)]" : "hover:bg-[var(--surface-hover)]"
                }`}
              >
                <Avatar
                  name={community.name}
                  seed={community.jid}
                  avatarUrl={community.avatar_url}
                  sizeClass="h-11 w-11"
                  textClass="text-sm"
                  iconClass="h-5 w-5"
                />
                <div className="min-w-0 flex-1">
                  <div
                    className="truncate text-[14px] font-semibold"
                    style={{ color: "var(--text-primary)" }}
                  >
                    {community.name}
                  </div>
                  <div className="truncate text-xs" style={{ color: "var(--text-secondary)" }}>
                    {community.groups.length}{" "}
                    {community.groups.length === 1 ? "grupo" : "grupos"}
                  </div>
                </div>
                {unread > 0 && (
                  <span
                    className="flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full px-1.5 text-[10.5px] font-bold text-[var(--on-accent)]"
                    style={{ background: "var(--accent-blue)" }}
                  >
                    {unread > 99 ? "99+" : unread}
                  </span>
                )}
              </button>
            );
          })}

          {!loading && filteredCommunities.length === 0 && (
            <p
              className="px-3 py-6 text-center text-xs leading-relaxed"
              style={{ color: "var(--text-secondary)" }}
            >
              {error ??
                (search
                  ? "No hay comunidades que coincidan con la búsqueda."
                  : "No perteneces a ninguna comunidad.")}
            </p>
          )}
        </div>
      </aside>

      {/* Detail */}
      <div
        className={"flex min-w-0 flex-1 flex-col overflow-hidden"}
      >
        {selected ? (
          <>
            <header
              className="flex items-center gap-4 px-6 py-5"
              style={{ borderBottom: "1px solid var(--divider-color)" }}
            >
              <Avatar
                name={selected.name}
                seed={selected.jid}
                avatarUrl={selected.avatar_url}
                sizeClass="h-14 w-14"
                textClass="text-base"
                iconClass="h-6 w-6"
              />
              <div className="min-w-0">
                <h3
                  className="truncate text-[18px] font-semibold tracking-tight"
                  style={{ color: "var(--text-primary)" }}
                >
                  {selected.name}
                </h3>
                <p className="text-xs" style={{ color: "var(--text-secondary)" }}>
                  Comunidad
                  {memberLabel(selected.participant_count)
                    ? ` · ${memberLabel(selected.participant_count)}`
                    : ""}
                </p>
              </div>
            </header>
            <div className="glass-scroll min-h-0 flex-1 overflow-y-auto px-3 py-3">
              {selected.groups.length === 0 ? (
                <p
                  className="px-3 py-8 text-center text-xs"
                  style={{ color: "var(--text-secondary)" }}
                >
                  No eres miembro de ningún grupo de esta comunidad.
                </p>
              ) : (
                <>
                  <p
                    className="px-3 pt-1 pb-2 text-[11px] font-semibold"
                    style={{ color: "var(--text-tertiary)" }}
                  >
                    Grupos en los que estás
                  </p>
                  {selected.groups.map(renderGroupRow)}
                </>
              )}
            </div>
          </>
        ) : (
          <div className="glass-scroll min-h-0 flex-1 overflow-y-auto px-3 py-4">
            {standaloneGroups.length === 0 ? (
              <div className="flex h-full flex-col items-center justify-center px-8 text-center">
                <div className="mb-3 text-[var(--text-tertiary)]">
                  <MessagesSquare className="h-6 w-6" />
                </div>
                <p className="text-sm font-semibold" style={{ color: "var(--text-primary)" }}>
                  {loading ? "Cargando comunidades..." : "Sin comunidades"}
                </p>
                <p className="mt-1.5 text-xs" style={{ color: "var(--text-secondary)" }}>
                  Cuando te unas a una comunidad de WhatsApp aparecerá aquí con sus grupos.
                </p>
              </div>
            ) : (
              <>
                <p
                  className="px-3 pt-1 pb-2 text-[11px] font-semibold"
                  style={{ color: "var(--text-tertiary)" }}
                >
                  Tus grupos
                </p>
                {standaloneGroups.map((group) => (
                  <button
                    key={group.jid}
                    type="button"
                    onClick={() => onOpenGroup(group.jid)}
                    className="spring-tap group flex w-full cursor-pointer items-center gap-3 rounded-xl px-3 py-2.5 text-left transition-colors hover:bg-[var(--surface-hover)]"
                  >
                    <Avatar
                      name={group.name}
                      seed={group.jid}
                      hue={group.avatar_hue}
                      avatarUrl={group.avatar_url}
                      sizeClass="h-11 w-11"
                      textClass="text-sm"
                      iconClass="h-5 w-5"
                    />
                    <div className="min-w-0 flex-1">
                      <div
                        className="truncate text-[14px] font-semibold"
                        style={{ color: "var(--text-primary)" }}
                      >
                        {group.name}
                      </div>
                      <div
                        className="truncate text-xs"
                        style={{ color: "var(--text-secondary)" }}
                      >
                        {group.last_message || "Abre el grupo para ver los mensajes"}
                      </div>
                    </div>
                    <ArrowUpRight
                      className="h-4 w-4 shrink-0 opacity-0 transition-opacity group-hover:opacity-70"
                      style={{ color: "var(--text-secondary)" }}
                    />
                  </button>
                ))}
              </>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
