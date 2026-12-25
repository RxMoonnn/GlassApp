/**
 * Normalizes Unix timestamps in either seconds or milliseconds to milliseconds.
 */
export function toMs(timestamp: number): number {
  if (!timestamp || !Number.isFinite(timestamp)) return Date.now();
  return timestamp < 1_000_000_000_000 ? timestamp * 1000 : timestamp;
}

export function formatChatListTime(timestamp: number): string {
  if (!timestamp) return "";
  const date = new Date(toMs(timestamp));
  const now = new Date();
  const isToday =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();

  if (isToday) {
    return date.toLocaleTimeString("es-ES", {
      hour: "2-digit",
      minute: "2-digit",
    });
  }

  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  const isYesterday =
    date.getFullYear() === yesterday.getFullYear() &&
    date.getMonth() === yesterday.getMonth() &&
    date.getDate() === yesterday.getDate();

  if (isYesterday) {
    return "Ayer";
  }

  return date.toLocaleDateString("es-ES", {
    day: "2-digit",
    month: "2-digit",
  });
}

export function formatMessageTime(timestamp: number): string {
  if (!timestamp) return "";
  const date = new Date(toMs(timestamp));
  return date.toLocaleTimeString("es-ES", {
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function formatRelativeTime(timestamp: number): string {
  if (!timestamp) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - toMs(timestamp)) / 1000));
  if (diffSec < 60) return "Ahora mismo";
  if (diffSec < 3600) return `Hace ${Math.floor(diffSec / 60)} min`;
  if (diffSec < 86400) return `Hace ${Math.floor(diffSec / 3600)} h`;
  return formatChatListTime(timestamp);
}

const LEADING_NOISE_RE = /^[\s+~@.,:;!?\-–—_()[\]{}"'`´«»/\\|•·#*]+/;
const TOKEN_EDGE_NOISE_RE = /^[\s+~@.,:;!?\-–—_()[\]{}"'`´«»/\\|•·#*]+|[\s+~@.,:;!?\-–—_()[\]{}"'`´«»/\\|•·#*]+$/g;

export function isPhoneLikeName(name: string): boolean {
  const clean = name.trim();
  if (!clean) return false;
  const withoutNoise = clean.replace(/[\s+~@\-–—().]/g, "");
  return /^\d{4,}$/.test(withoutNoise);
}

export function getInitials(name: string): string {
  const stripped = name.trim().replace(LEADING_NOISE_RE, "").trim();
  if (!stripped) return "";

  if (isPhoneLikeName(name) || !/\p{L}/u.test(stripped)) {
    const digits = stripped.replace(/\D/g, "");
    if (digits.length >= 2) {
      return digits.slice(-2);
    }
    if (digits.length === 1) {
      return digits;
    }
    return "";
  }

  const parts = stripped
    .split(/\s+/)
    .map((part) => part.replace(TOKEN_EDGE_NOISE_RE, ""))
    .filter((part) => /\p{L}/u.test(part));

  if (parts.length === 0) return "";
  if (parts.length === 1) {
    return Array.from(parts[0]).slice(0, 2).join("").toUpperCase();
  }
  const first = Array.from(parts[0])[0] ?? "";
  const second = Array.from(parts[1])[0] ?? "";
  return `${first}${second}`.toUpperCase();
}

export function getAvatarGradient(seed: string, hue?: number | null): string {
  let h: number;
  if (typeof hue === "number" && Number.isFinite(hue)) {
    h = ((hue % 360) + 360) % 360;
  } else {
    let hash = 0;
    for (let i = 0; i < seed.length; i++) {
      hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
    }
    h = hash % 360;
  }
  const h2 = (h + 38) % 360;
  return `linear-gradient(135deg, hsl(${h} 82% 60%) 0%, hsl(${h2} 76% 48%) 100%)`;
}

export function formatJidAsPhone(jid?: string | null): string | null {
  if (!jid) return null;
  const user = jid.split("@")[0]?.split(":")[0] ?? "";
  if (/^\d{7,}$/.test(user)) {
    return `+${user}`;
  }
  return jid;
}
