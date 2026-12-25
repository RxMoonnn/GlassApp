import type { PresencePayload } from "../types";

type Known = Pick<PresencePayload, "status" | "last_seen">;

/** Presence of a chat. While someone types, `known` keeps what WhatsApp last said about being online. */
export type ChatPresence = PresencePayload & { known?: Known | null };

type PresenceMap = Record<string, ChatPresence>;

const isActivity = (status?: string) => status === "typing" || status === "recording";

/**
 * Applies what WhatsApp sent. Typing never counts as being online: people who hide their
 * presence can still be seen typing.
 */
export function applyPresence(prev: PresenceMap, payload: PresencePayload): PresenceMap {
  const jid = payload.chat_jid;
  const current = prev[jid];
  if (isActivity(payload.status)) {
    const known = isActivity(current?.status) ? current?.known : current;
    return {
      ...prev,
      [jid]: { ...payload, known: known ? { status: known.status, last_seen: known.last_seen } : null },
    };
  }
  if (payload.status === "paused") return endActivity(prev, jid);
  if (payload.status === "online" && isActivity(current?.status)) {
    return { ...prev, [jid]: { ...current, known: { status: "online", last_seen: payload.last_seen } } };
  }
  return { ...prev, [jid]: payload };
}

/** The person stopped typing or recording: back to what was known before. */
export function endActivity(prev: PresenceMap, jid: string): PresenceMap {
  const current = prev[jid];
  if (!isActivity(current?.status)) return prev;
  const next = { ...prev };
  if (current.known) next[jid] = { chat_jid: jid, ...current.known };
  else delete next[jid];
  return next;
}
