import {
  Phone,
  PhoneIncoming,
  PhoneMissed,
  PhoneOutgoing,
  Plus,
  Search,
  Video,
  X,
} from "lucide-react";
import { useMemo, useState } from "react";
import {
  type CallRecord,
  type ChatSummary,
  type GlassStyle,
  isChannel,
} from "../types";
import { formatRelativeTime } from "../utils";
import { isAssistant } from "../utils/account";
import { Avatar } from "./Avatar";

interface CallsViewProps {
  calls: CallRecord[];
  chats: ChatSummary[];
  glassStyle: GlassStyle;
  onStartCall: (chat: ChatSummary, isVideo: boolean) => void;
}

type CallFilter = "all" | "missed";

function formatCallDuration(secs: number): string {
  if (!secs || secs <= 0) return "";
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  if (mins === 0) return `${rem} s`;
  return `${mins} min ${rem.toString().padStart(2, "0")} s`;
}

function isMissedOutcome(call: CallRecord): boolean {
  const norm = (call.outcome || "").toLowerCase();
  return (
    norm === "missed" ||
    norm === "rejected" ||
    norm === "declined" ||
    norm === "unanswered" ||
    (!call.is_outgoing && call.duration_secs === 0 && norm !== "answered")
  );
}

function getCallOutcomeLabel(call: CallRecord): string {
  const norm = (call.outcome || "").toLowerCase();
  if (norm === "missed" || norm === "unanswered") return "Perdida";
  if (norm === "rejected" || norm === "declined") return "Rechazada";
  if (norm === "cancelled") return "Cancelada";
  if (call.is_outgoing) return "Saliente";
  return "Entrante";
}

export function CallsView({
  calls,
  chats,
  glassStyle,
  onStartCall,
}: CallsViewProps) {
  const [filter, setFilter] = useState<CallFilter>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [pickerOpen, setPickerOpen] = useState(false);
  const [contactSearch, setContactSearch] = useState("");

  const chatByJid = useMemo(() => {
    const map = new Map<string, ChatSummary>();
    for (const c of chats) map.set(c.jid, c);
    return map;
  }, [chats]);

  const callableContacts = useMemo(() => {
    const q = contactSearch.trim().toLowerCase();
    return chats
      .filter((c) => !isChannel(c) && !isAssistant(c.jid))
      .filter((c) => !q || c.name.toLowerCase().includes(q) || c.jid.toLowerCase().includes(q))
      .sort((a, b) => b.timestamp - a.timestamp);
  }, [chats, contactSearch]);

  const filteredCalls = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return calls
      .filter((call) => {
        if (filter === "missed" && !isMissedOutcome(call)) return false;
        if (q) {
          return (
            call.peer_name.toLowerCase().includes(q) ||
            call.peer_jid.toLowerCase().includes(q)
          );
        }
        return true;
      })
      .sort((a, b) => b.timestamp - a.timestamp);
  }, [calls, filter, searchQuery]);

  const missedCount = useMemo(
    () => calls.filter(isMissedOutcome).length,
    [calls]
  );

  const resolvePeerChat = (call: CallRecord): ChatSummary => {
    const existing = chatByJid.get(call.peer_jid);
    if (existing) return existing;
    return {
      jid: call.peer_jid,
      name: call.peer_name || call.peer_jid.split("@")[0] || "Contacto",
      last_message: "",
      timestamp: call.timestamp,
      unread: 0,
      is_group: call.peer_jid.endsWith("@g.us"),
      pinned: false,
      muted: false,
      avatar_hue: 205,
      avatar_url: call.peer_avatar_url ?? null,
    };
  };

  return (
    <section className="animate-view-in flex min-h-0 flex-1 flex-col">
      {/* Floating Header */}
      <header
        className={"chat-head flex h-[68px] shrink-0 items-center justify-between gap-4 px-6"}
      >
        <div className="flex items-center gap-3">
          <div>
            <h2
              className="text-xl font-semibold tracking-tight"
              style={{ color: "var(--text-primary)" }}
            >
              Llamadas
            </h2>
            <p className="text-xs" style={{ color: "var(--text-secondary)" }}>
              {calls.length} {calls.length === 1 ? "llamada registrada" : "llamadas registradas"}
              {missedCount > 0 ? ` · ${missedCount} perdidas` : ""}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {/* Filter Pills: Todas | Perdidas */}
          <div
            className="flex items-center gap-1 rounded-full p-1"
            style={{
              background: "var(--input-bg)",
              border: "1px solid var(--divider-color)",
            }}
          >
            {(
              [
                { id: "all", label: "Todas" },
                { id: "missed", label: "Perdidas" },
              ] as const
            ).map((tab) => {
              const active = filter === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setFilter(tab.id)}
                  className="spring-tap cursor-pointer rounded-full px-3.5 py-1 text-xs font-semibold transition-all"
                  style={
                    active
                      ? {
                          background: "var(--page)",
                          color: "var(--text-primary)",
                        }
                      : { color: "var(--text-secondary)" }
                  }
                >
                  {tab.label}
                </button>
              );
            })}
          </div>

          {/* Search input */}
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
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Buscar llamadas..."
              className="w-36 bg-transparent text-xs outline-none placeholder:text-[var(--text-tertiary)] sm:w-44"
              style={{ color: "var(--text-primary)" }}
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery("")}
                className="cursor-pointer"
                style={{ color: "var(--text-tertiary)" }}
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>

          {/* Nueva llamada button */}
          <button
            type="button"
            onClick={() => setPickerOpen((v) => !v)}
            className="spring-tap inline-flex cursor-pointer items-center gap-1.5 rounded-full px-4 py-1.5 text-xs font-semibold text-[var(--on-accent)] transition-opacity hover:opacity-95"
            style={{
              background: pickerOpen
                ? "var(--input-bg)"
                : "var(--accent-blue)",
              color: pickerOpen ? "var(--text-primary)" : "var(--on-accent)",
            }}
          >
            {pickerOpen ? <X className="h-3.5 w-3.5" /> : <Plus className="h-3.5 w-3.5" />}
            <span>{pickerOpen ? "Cerrar" : "Nueva llamada"}</span>
          </button>
        </div>
      </header>

      {/* Main Split / Centered Body */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* Call History Column */}
        <div className="glass-scroll min-h-0 flex-1 overflow-y-auto px-6 py-4">
          {filteredCalls.length === 0 ? (
            <div className="flex h-full items-center justify-center">
              <div
                className={"flex max-w-sm flex-col items-center px-8 py-10 text-center"}
              >
                <div className="mb-3 text-[var(--text-tertiary)]">
                  <Phone className="h-6 w-6" />
                </div>
                <p
                  className="text-sm font-semibold"
                  style={{ color: "var(--text-primary)" }}
                >
                  {filter === "missed"
                    ? "No tienes llamadas perdidas"
                    : searchQuery
                      ? "No se encontraron llamadas"
                      : "Aún no hay historial de llamadas"}
                </p>
                <p
                  className="mt-1.5 text-xs leading-relaxed"
                  style={{ color: "var(--text-secondary)" }}
                >
                  Usa el botón «Nueva llamada» para iniciar una llamada de voz
                  con cualquiera de tus contactos.
                </p>
              </div>
            </div>
          ) : (
            <div className="row-list mx-auto flex max-w-3xl flex-col">
              {filteredCalls.map((call) => {
                const peerChat = resolvePeerChat(call);
                const missed = isMissedOutcome(call);
                const durationLabel = formatCallDuration(call.duration_secs);
                const outcomeLabel = getCallOutcomeLabel(call);

                return (
                  <article
                    key={call.id}
                    className={"flex items-center justify-between gap-3 px-2 py-3"}
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-3.5">
                      <Avatar
                        name={peerChat.name}
                        seed={call.peer_jid || peerChat.name}
                        hue={peerChat.avatar_hue}
                        avatarUrl={call.peer_avatar_url || peerChat.avatar_url}
                        sizeClass="h-11 w-11"
                        textClass="text-sm"
                        iconClass="h-5 w-5"
                      />

                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <p
                            className="truncate text-[14.5px] font-semibold"
                            style={{
                              color: missed ? "var(--danger)" : "var(--text-primary)",
                            }}
                          >
                            {peerChat.name}
                          </p>
                          <span
                            className="inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium"
                            style={{
                              background: "var(--surface-hover)",
                              color: "var(--text-secondary)",
                            }}
                          >
                            {call.is_video ? (
                              <>
                                <Video className="h-2.5 w-2.5 text-[var(--accent-blue)]" />
                                Video
                              </>
                            ) : (
                              <>
                                <Phone className="h-2.5 w-2.5 text-[var(--accent-green)]" />
                                Voz
                              </>
                            )}
                          </span>
                        </div>

                        <div
                          className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs"
                          style={{ color: "var(--text-secondary)" }}
                        >
                          {missed ? (
                            <PhoneMissed className="h-3.5 w-3.5 shrink-0 text-[var(--danger)]" />
                          ) : call.is_outgoing ? (
                            <PhoneOutgoing className="h-3.5 w-3.5 shrink-0 text-[var(--accent-green)]" />
                          ) : (
                            <PhoneIncoming className="h-3.5 w-3.5 shrink-0 text-[var(--accent-blue)]" />
                          )}
                          <span className={missed ? "font-medium text-[var(--danger)]" : undefined}>
                            {outcomeLabel}
                          </span>
                          <span className="opacity-45">·</span>
                          <span>{formatRelativeTime(call.timestamp)}</span>
                          {durationLabel && (
                            <>
                              <span className="opacity-45">·</span>
                              <span className="tabular-nums">{durationLabel}</span>
                            </>
                          )}
                        </div>
                      </div>
                    </div>

                    {/* 1-click Llamar & Videollamada circular orbs */}
                    <div className="flex shrink-0 items-center gap-2">
                      <button
                        type="button"
                        onClick={() => onStartCall(peerChat, false)}
                        title={`Llamar a ${peerChat.name}`}
                        aria-label={`Llamar a ${peerChat.name}`}
                        className="icon-btn"
                      >
                        <Phone className="h-4 w-4" />
                      </button>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </div>

        {/* Floating "Nueva llamada" Contact Picker Drawer */}
        {pickerOpen && (
          <aside
            className={"side-panel animate-view-in flex w-[320px] shrink-0 flex-col overflow-hidden p-4"}
          >
            <div className="mb-3 flex items-center justify-between">
              <h3
                className="text-sm font-semibold"
                style={{ color: "var(--text-primary)" }}
              >
                Nueva llamada
              </h3>
              <button
                type="button"
                onClick={() => setPickerOpen(false)}
                aria-label="Cerrar selector"
                className="spring-tap flex h-7 w-7 cursor-pointer items-center justify-center rounded-full"
                style={{
                  background: "var(--surface-hover)",
                  color: "var(--text-secondary)",
                }}
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>

            <div
              className="mb-3 flex items-center gap-2 rounded-full px-3 py-1.5"
              style={{
                background: "var(--input-bg)",
                border: "1px solid var(--divider-color)",
              }}
            >
              <Search className="h-3.5 w-3.5" style={{ color: "var(--text-tertiary)" }} />
              <input
                type="text"
                autoFocus
                value={contactSearch}
                onChange={(e) => setContactSearch(e.target.value)}
                placeholder="Buscar contacto..."
                className="min-w-0 flex-1 bg-transparent text-xs outline-none placeholder:text-[var(--text-tertiary)]"
                style={{ color: "var(--text-primary)" }}
              />
            </div>

            <div className="glass-scroll flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto pr-0.5">
              {callableContacts.length === 0 ? (
                <p
                  className="py-8 text-center text-xs"
                  style={{ color: "var(--text-tertiary)" }}
                >
                  No hay contactos que coincidan.
                </p>
              ) : (
                callableContacts.map((contact) => (
                  <div
                    key={contact.jid}
                    className="flex items-center justify-between gap-2.5 rounded-[18px] px-2.5 py-2 transition-colors hover:bg-[var(--surface-hover)]"
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <Avatar
                        name={contact.name}
                        seed={contact.jid || contact.name}
                        hue={contact.avatar_hue}
                        avatarUrl={contact.avatar_url}
                        sizeClass="h-9 w-9"
                        textClass="text-xs"
                        iconClass="h-4 w-4"
                      />
                      <div className="min-w-0">
                        <p
                          className="truncate text-[13px] font-semibold"
                          style={{ color: "var(--text-primary)" }}
                        >
                          {contact.name}
                        </p>
                        <p
                          className="truncate text-[10.5px]"
                          style={{ color: "var(--text-tertiary)" }}
                        >
                          {contact.is_group ? "Grupo" : "Contacto"}
                        </p>
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => {
                          setPickerOpen(false);
                          onStartCall(contact, false);
                        }}
                        title={`Llamar a ${contact.name}`}
                        className="spring-tap flex h-8 w-8 cursor-pointer items-center justify-center rounded-full bg-[var(--accent-green)]/18 text-[var(--accent-green)] hover:bg-[var(--accent-green)]/30"
                      >
                        <Phone className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        disabled={contact.is_group}
                        onClick={() => {
                          setPickerOpen(false);
                          onStartCall(contact, true);
                        }}
                        title={`Videollamada con ${contact.name}`}
                        aria-label={`Videollamada con ${contact.name}`}
                        className="spring-tap flex h-8 w-8 cursor-pointer items-center justify-center rounded-full bg-[var(--accent-blue)]/18 text-[var(--accent-blue)] hover:bg-[var(--accent-blue)]/30 disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        <Video className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>
          </aside>
        )}
      </div>
    </section>
  );
}
