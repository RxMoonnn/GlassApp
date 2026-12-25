export type SessionStatus = "disconnected" | "qr" | "connecting" | "connected";

export interface SessionSnapshot {
  status: SessionStatus;
  qr_code?: string | null;
  self_jid?: string | null;
  self_name?: string | null;
  error?: string | null;
}

export interface PresencePayload {
  chat_jid: string;
  status: "online" | "offline" | "typing" | "recording" | "paused";
  last_seen?: number | null;
}

export interface ChatSummary {
  jid: string;
  name: string;
  last_message: string;
  timestamp: number;
  unread: number;
  is_group: boolean;
  is_channel?: boolean;
  pinned: boolean;
  muted: boolean;
  archived?: boolean;
  favorite?: boolean;
  blocked?: boolean;
  pinned_message_id?: string | null;
  avatar_hue: number;
  avatar_url?: string | null;
  /** How far the last message got, when it is one of mine. */
  last_status?: ReceiptStatus | null;
}

export function isChannel(c: ChatSummary): boolean {
  return Boolean(
    c.is_channel || c.jid.endsWith("@newsletter") || c.jid.endsWith("@broadcast")
  );
}

export type MessageKind =
  | "text"
  | "image"
  | "audio"
  | "video"
  | "gif"
  | "sticker"
  | "audio_sticker"
  | "document"
  | "poll"
  | "location"
  | "contact"
  | "system"
  | "unsupported"
  | "call"
  | (string & {});

export type ReceiptStatus = "sent" | "delivered" | "read";

export interface ReceiptPayload {
  chat_jid: string;
  message_ids: string[];
  status: ReceiptStatus;
  /** One-to-one chats: every message this account sent up to this time gets the status. */
  up_to_ts?: number;
}

export interface CallRecord {
  id: string;
  peer_jid: string;
  peer_name: string;
  peer_avatar_url?: string | null;
  is_video: boolean;
  is_outgoing: boolean;
  outcome: string;
  timestamp: number;
  duration_secs: number;
}

export interface IncomingCallPayload {
  call_id: string;
  peer_jid: string;
  peer_name: string;
  peer_avatar_url?: string | null;
  is_video: boolean;
}

export interface CommunityGroup {
  jid: string;
  name: string;
  kind: "announcement" | "general" | "regular";
  participant_count?: number | null;
}

export interface CommunitySummary {
  jid: string;
  name: string;
  avatar_url?: string | null;
  participant_count?: number | null;
  groups: CommunityGroup[];
}

/** The other person's video and microphone, or what the call asks of ours ("keyframe"). */
export type CallVideoState = "on" | "off" | "request" | "cancelled" | "declined" | "keyframe" | "muted" | "unmuted";

/** What a Windows notification shows. A click opens the chat. */
export interface MessageNotice {
  chat_jid: string;
  title: string;
  text: string;
  avatar_url: string | null;
}

/** The call as the small window shows it. */
export interface CallWindowState extends IncomingCallPayload {
  ongoing: boolean;
  muted: boolean;
  connected_at: number | null;
  detached: boolean;
  /** Someone else calling during this call. */
  waiting: IncomingCallPayload | null;
}

export interface CallStatePayload {
  call_id: string;
  /** "connected" once media flows, "failed" when the media path could not be set up. */
  state: "connected" | "failed";
  message?: string | null;
}

export interface MessageReaction {
  emoji: string;
  sender_jid: string;
  sender_name: string;
  from_me: boolean;
}

export interface ChatMessage {
  id: string;
  chat_jid: string;
  sender_jid: string;
  sender_name: string;
  from_me: boolean;
  timestamp: number;
  kind: MessageKind;
  text?: string | null;
  media_data_url?: string | null;
  audio_data_url?: string | null;
  mime?: string | null;
  file_name?: string | null;
  starred: boolean;
  receipt_status?: ReceiptStatus;
  buttons?: string[] | null;
  quoted_id?: string | null;
  quoted_sender?: string | null;
  quoted_text?: string | null;
  edited?: boolean;
  revoked?: boolean;
  forwarded?: boolean;
  reactions?: MessageReaction[];
  mentions?: Record<string, string> | null;
  link_title?: string | null;
  link_description?: string | null;
  link_url?: string | null;
}

export type StatusKind = "text" | "image" | "video" | (string & {});

export interface StatusItem {
  id: string;
  author_jid: string;
  /** The author's chat, which can have a different address than the status. */
  chat_jid?: string | null;
  author_name: string;
  author_avatar_url?: string | null;
  timestamp: number;
  kind: StatusKind;
  text?: string | null;
  media_data_url?: string | null;
  has_hd_media?: boolean;
  background_hex?: string | null;
  viewed: boolean;
  muted?: boolean;
}

export interface SavedSticker {
  id: string;
  media_data_url: string;
  audio_data_url?: string | null;
  /** It has sound, even when that sound is not on this PC yet. */
  has_audio?: boolean;
  is_animated: boolean;
  saved_at: number;
}

/** Messages WhatsApp hands over right after connecting. */
export interface CatchUpPayload {
  total: number;
  handled: number;
  done: boolean;
}

/** Details a message carries before its file is downloaded. */
export interface MessageExtras {
  thumbnail?: string | null;
  pages?: number | null;
  file_size?: number | null;
  seconds?: number | null;
  /** Loudness of a voice note over time, 0 to 100. */
  waveform?: number[] | null;
}

export interface LinkPreview {
  /** `ask`: the page is not a well-known one, so it only opens after a click. */
  state: "ready" | "ask" | "none";
  title?: string | null;
  description?: string | null;
  site?: string | null;
  image?: string | null;
  video: boolean;
}

/** Light, dark, or whatever Windows is using. */
export type ThemeChoice = "light" | "dark" | "system";
export type AccentId = "ink" | "plum" | "tile" | "charcoal";
export type GlassStyle = "regular" | "clear";
export type NavTab =
  | "chats"
  | "calls"
  | "statuses"
  | "channels"
  | "communities"
  | "starred"
  | "settings";
export type ChatFilter = "all" | "unread" | "favorites" | "groups";

export const ACCENTS: { id: AccentId; label: string; swatch: string }[] = [
  { id: "ink", label: "Tinta", swatch: "#3447c4" },
  { id: "plum", label: "Ciruela", swatch: "#87357a" },
  { id: "tile", label: "Teja", swatch: "#a8431f" },
  { id: "charcoal", label: "Carbón", swatch: "#33363d" },
];

