use serde::{Deserialize, Serialize};

/// Deterministic avatar hue (0..360) derived from a JID string.
pub fn hue_from_jid(jid: &str) -> u16 {
    let mut hash: u32 = 2166136261;
    for byte in jid.as_bytes() {
        hash ^= *byte as u32;
        hash = hash.wrapping_mul(16777619);
    }
    (hash % 360) as u16
}

/// The chat with Meta AI, and the address the same bot uses in newer places.
pub const META_AI_JID: &str = "13135550002@s.whatsapp.net";
pub const META_AI_BOT_JID: &str = "867051314767696@bot";

/// Whether this is one of WhatsApp's AI bots, which do not take calls.
pub fn is_bot_jid(jid: &str) -> bool {
    let (user, server) = jid.split_once('@').unwrap_or((jid, ""));
    server == "bot"
        || (server == "s.whatsapp.net"
            && (user.starts_with("1313555") && user.len() == 11
                || user.starts_with("131655500") && user.len() == 11))
}

/// Format a phone number from a WhatsApp JID into a readable international format
/// (e.g. `573001234567@s.whatsapp.net` -> `+57 300 1234567`).
pub fn format_phone_from_jid(jid: &str) -> String {
    if jid.ends_with("@g.us") {
        return "Grupo".to_string();
    }
    if jid.ends_with("@bot") || jid == META_AI_JID {
        return "Meta AI".to_string();
    }
    let user = jid.split('@').next().unwrap_or(jid);
    let clean = user.split(':').next().unwrap_or(user).trim();
    if clean.is_empty() {
        return jid.to_string();
    }
    if jid.ends_with("@s.whatsapp.net")
        && (7..=15).contains(&clean.len())
        && clean.chars().all(|c| c.is_ascii_digit())
    {
        return format_international_phone(clean);
    }
    clean.to_string()
}

fn format_international_phone(digits: &str) -> String {
    let len = digits.len();
    // US / Canada: +1 XXX XXX-XXXX
    if digits.starts_with('1') && len == 11 {
        return format!("+1 {} {}-{}", &digits[1..4], &digits[4..7], &digits[7..11]);
    }
    // Colombia: +57 300 1234567
    if digits.starts_with("57") && len == 12 {
        return format!("+57 {} {}", &digits[2..5], &digits[5..12]);
    }
    // Spain: +34 XXX XXX XXX
    if digits.starts_with("34") && len == 11 {
        return format!("+34 {} {} {}", &digits[2..5], &digits[5..8], &digits[8..11]);
    }
    // Mexico mobile (521 + 10 digits) or standard (52 + 10 digits)
    if digits.starts_with("521") && len == 13 {
        return format!("+52 1 {} {}", &digits[3..6], &digits[6..13]);
    }
    if digits.starts_with("52") && len == 12 {
        return format!("+52 {} {}", &digits[2..5], &digits[5..12]);
    }
    // Common 3-digit Latin American country codes (EC, BO, PY, UY, PA, CR, GT, SV, HN, NI)
    const THREE_DIGIT_CC: [&str; 10] = [
        "593", "591", "595", "598", "507", "506", "502", "503", "504", "505",
    ];
    if len >= 10 && THREE_DIGIT_CC.iter().any(|cc| digits.starts_with(cc)) {
        return format!("+{} {} {}", &digits[0..3], &digits[3..6], &digits[6..]);
    }
    // Common 2-digit country codes (AR, BR, CL, PE, VE, UK, FR, DE, IT)
    const TWO_DIGIT_CC: [&str; 9] = ["54", "55", "56", "51", "58", "44", "33", "49", "39"];
    if len >= 10 && TWO_DIGIT_CC.iter().any(|cc| digits.starts_with(cc)) {
        return format!("+{} {} {}", &digits[0..2], &digits[2..5], &digits[5..]);
    }
    format!("+{digits}")
}

/// Fallback human-readable name derived from a JID when no display/push name is known.
pub fn fallback_name_from_jid(jid: &str) -> String {
    format_phone_from_jid(jid)
}

/// Returns `true` if `name` looks like an unresolved fallback (empty, JID, `"Grupo"`, or raw/formatted phone/LID).
pub fn is_fallback_name(name: &str, jid: &str) -> bool {
    let trimmed = name.trim();
    if trimmed.is_empty() || trimmed == jid || trimmed == "Grupo" {
        return true;
    }
    if trimmed == fallback_name_from_jid(jid) {
        return true;
    }
    let stripped = trimmed.strip_prefix('+').unwrap_or(trimmed);
    if !stripped.is_empty()
        && stripped
            .chars()
            .all(|c| c.is_ascii_digit() || c == '-' || c == ' ')
    {
        return true;
    }
    false
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionSnapshot {
    /// One of: "disconnected" | "qr" | "connecting" | "connected"
    pub status: String,
    pub qr_code: Option<String>,
    pub self_jid: Option<String>,
    pub self_name: Option<String>,
    pub error: Option<String>,
}

impl Default for SessionSnapshot {
    fn default() -> Self {
        Self {
            status: "disconnected".to_string(),
            qr_code: None,
            self_jid: None,
            self_name: None,
            error: None,
        }
    }
}

/// Returns `true` if `jid` represents a WhatsApp Channel (`@newsletter`) or Broadcast (`@broadcast`).
pub fn is_channel_jid(jid: &str) -> bool {
    jid.ends_with("@newsletter") || jid.ends_with("@broadcast")
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct ChatSummary {
    pub jid: String,
    pub name: String,
    pub last_message: String,
    pub timestamp: i64,
    pub unread: u32,
    pub is_group: bool,
    pub is_channel: bool,
    pub pinned: bool,
    pub muted: bool,
    pub archived: bool,
    pub avatar_hue: u16,
    pub avatar_url: Option<String>,
    pub favorite: bool,
    pub blocked: bool,
    pub pinned_message_id: Option<String>,
    /// How far the last message got, when this account sent it.
    #[serde(default)]
    pub last_status: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MessageReaction {
    pub emoji: String,
    pub sender_jid: String,
    pub sender_name: String,
    pub from_me: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct ChatMessage {
    pub id: String,
    pub chat_jid: String,
    pub sender_jid: String,
    pub sender_name: String,
    pub from_me: bool,
    pub timestamp: i64,
    /// One of: "text" | "image" | "video" | "gif" | "audio" | "sticker" | "audio_sticker" | "document" | "poll" | "system" | "unsupported"
    pub kind: String,
    pub text: Option<String>,
    pub media_data_url: Option<String>,
    pub audio_data_url: Option<String>,
    pub mime: Option<String>,
    pub file_name: Option<String>,
    pub starred: bool,
    pub buttons: Option<Vec<String>>,
    pub quoted_id: Option<String>,
    pub quoted_sender: Option<String>,
    pub quoted_text: Option<String>,
    /// One of: "sent" | "delivered" | "read"
    pub receipt_status: String,
    pub edited: bool,
    pub revoked: bool,
    pub forwarded: bool,
    pub reactions: Vec<MessageReaction>,
    pub mentions: Option<std::collections::HashMap<String, String>>,
    pub link_title: Option<String>,
    pub link_description: Option<String>,
    pub link_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SavedSticker {
    pub id: String,
    pub media_data_url: String,
    pub audio_data_url: Option<String>,
    /// The sticker plays a sound, even if its file is not here yet.
    #[serde(default)]
    pub has_audio: bool,
    pub is_animated: bool,
    pub saved_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StatusItem {
    pub id: String,
    pub author_jid: String,
    /// The author's chat, which can be stored under their number instead of their LID.
    #[serde(default)]
    pub chat_jid: Option<String>,
    pub author_name: String,
    pub author_avatar_url: Option<String>,
    pub timestamp: i64,
    pub kind: String,
    pub text: Option<String>,
    pub media_data_url: Option<String>,
    pub background_hex: Option<String>,
    pub viewed: bool,
    pub has_hd_media: bool,
    pub muted: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QrPayload {
    pub qr: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PresencePayload {
    pub chat_jid: String,
    /// One of: "online" | "offline" | "typing" | "recording" | "paused"
    pub status: String,
    pub last_seen: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReceiptPayload {
    pub chat_jid: String,
    pub message_ids: Vec<String>,
    /// One of: "sent" | "delivered" | "read"
    pub status: String,
    /// In a one-to-one chat a receipt also covers every earlier message this account sent.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub up_to_ts: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CallRecord {
    pub id: String,
    pub peer_jid: String,
    pub peer_name: String,
    pub peer_avatar_url: Option<String>,
    pub is_video: bool,
    pub is_outgoing: bool,
    /// One of: "missed" | "answered" | "rejected" | "outgoing"
    pub outcome: String,
    pub timestamp: i64,
    pub duration_secs: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IncomingCallPayload {
    pub call_id: String,
    pub peer_jid: String,
    pub peer_name: String,
    pub peer_avatar_url: Option<String>,
    pub is_video: bool,
}

/// A group that belongs to a community.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CommunityGroup {
    pub jid: String,
    pub name: String,
    /// `"announcement"`, `"general"` or `"regular"`.
    pub kind: String,
    pub participant_count: Option<u32>,
}

/// A community the account belongs to, with the subgroups the account is a member of.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CommunitySummary {
    pub jid: String,
    pub name: String,
    pub avatar_url: Option<String>,
    pub participant_count: Option<u32>,
    pub groups: Vec<CommunityGroup>,
}
