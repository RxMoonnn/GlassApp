const personalKeys = ["glassapp.selfPhoto", "glassapp.savedFiles", "glassapp.recentEmojis"];
const ownerKey = "glassapp.workspace";

export function selectWorkspace(storage: Storage, jid: string | null | undefined) {
  const owner = jid?.split("@")[0].split(":")[0];
  if (!owner || storage.getItem(ownerKey) !== owner) {
    for (const key of personalKeys) storage.removeItem(key);
    storage.removeItem(ownerKey);
    if (owner) storage.setItem(ownerKey, owner);
  }
}

export type DraftPrefill = { jid: string; text: string };

export function applyPrefill(request: DraftPrefill, jid: string, draft: string) {
  if (request.jid !== jid) return draft;
  return draft.trim() ? draft + "\n" + request.text : request.text;
}

export const metaJid = "13135550002@s.whatsapp.net";

/** Meta AI and WhatsApp's other assistants: they answer messages but take no calls. */
export function isAssistant(jid?: string | null): boolean {
  return Boolean(jid && /@bot$|^(1313555\d{4}|131655500\d{2})@s\.whatsapp\.net$/.test(jid));
}

export function webLink(value?: string | null): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.username || url.password) return null;
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
}

const userOf = (jid?: string | null) => jid?.split("@")[0].split(":")[0];

/** The chat one keeps with oneself. */
export function isOwnChat(chatJid?: string | null, selfJid?: string | null): boolean {
  return Boolean(chatJid?.endsWith("@s.whatsapp.net") && userOf(chatJid) === userOf(selfJid));
}
