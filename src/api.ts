import { createDemo } from "./demo";
import { Channel, invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type {
  CallRecord,
  CallStatePayload,
  CallVideoState,
  CallWindowState,
  MessageNotice,
  CatchUpPayload,
  ChatMessage,
  ChatSummary,
  CommunitySummary,
  IncomingCallPayload,
  LinkPreview,
  MessageExtras,
  PresencePayload,
  ReceiptPayload,
  SavedSticker,
  SessionSnapshot,
  StatusItem,
} from "./types";

export function isTauriEnv(): boolean {
  return __DESKTOP__ || (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window);
}

declare const __DESKTOP__: boolean;
const demo = __DESKTOP__ || isTauriEnv() ? ({} as ReturnType<typeof createDemo>) : createDemo();
const nowSec = () => Math.floor(Date.now() / 1000);
// Multiple demo sends can share one millisecond. Their identities must stay distinct.
let demoSequence = 0;
const demoId = (prefix: string) => `${prefix}-${Date.now()}-${++demoSequence}`;

// ============================================================================
// Tauri IPC Commands (100% aligned with src-tauri/src/lib.rs & models.rs)
// ============================================================================
export async function getSessionState(): Promise<SessionSnapshot> {
  if (!isTauriEnv()) return { ...demo.demoSession };
  return invoke<SessionSnapshot>("get_session_state");
}

export async function startWhatsApp(): Promise<SessionSnapshot> {
  if (!isTauriEnv()) return { ...demo.demoSession };
  return invoke<SessionSnapshot>("start_whatsapp");
}

export async function logoutWhatsApp(erase = false): Promise<SessionSnapshot> {
  if (!isTauriEnv()) {
    demo.demoSession = {
      status: "qr",
      qr_code: "2@glassapp-demo-qr-session-preview-link-device",
      self_jid: null,
      self_name: null,
      error: null,
    };
    return { ...demo.demoSession };
  }
  return invoke<SessionSnapshot>("logout_whatsapp", { erase });
}

export async function listChats(): Promise<ChatSummary[]> {
  if (!isTauriEnv()) return demo.demoChats.map((c) => ({ ...c }));
  return invoke<ChatSummary[]>("list_chats");
}

export async function getMessages(
  chatJid: string,
  limit = 80,
  beforeTimestamp?: number | null,
  beforeId?: string
): Promise<ChatMessage[]> {
  if (!isTauriEnv()) {
    const all = demo.demoMessages[chatJid] ?? [];
    const cursor = all.findIndex(m => m.id === beforeId);
    const filtered =
      beforeTimestamp != null
        ? all.filter((m, i) => m.timestamp < beforeTimestamp || (m.timestamp === beforeTimestamp && i < cursor))
        : all;
    return filtered.slice(-limit).map((m) => ({ ...m }));
  }
  return invoke<ChatMessage[]>("get_messages", {
    chatJid,
    limit,
    beforeTimestamp: beforeTimestamp ?? null,
    beforeId: beforeId ?? null,
  });
}

export async function getChatMediaIndex(chatJid: string): Promise<ChatMessage[]> {
  if (!isTauriEnv()) {
    const all = demo.demoMessages[chatJid] ?? [];
    return all
      .filter(
        (m) =>
          m.kind === "image" ||
          m.kind === "video" ||
          m.kind === "document" ||
          Boolean(m.text && /https?:\/\//i.test(m.text))
      )
      .sort((a, b) => b.timestamp - a.timestamp)
      .map((m) => ({ ...m }));
  }
  return invoke<ChatMessage[]>("get_chat_media_index", { chatJid });
}

export async function refreshAvatar(jid: string, known?: string | null): Promise<string | null> {
  if (!isTauriEnv()) return null;
  return invoke<string | null>("refresh_avatar", { jid, known: known ?? null });
}

export async function getFullProfilePicture(jid: string): Promise<string | null> {
  if (!isTauriEnv()) {
    return demo.demoChats.find((c) => c.jid === jid)?.avatar_url ?? null;
  }
  return invoke<string | null>("get_full_profile_picture", { jid });
}

export async function sendMessage(
  chatJid: string,
  text: string,
  quotedId?: string | null
): Promise<ChatMessage> {
  if (!isTauriEnv()) {
    const existingList = demo.demoMessages[chatJid] ?? [];
    const quotedMsg = quotedId ? existingList.find((m) => m.id === quotedId) : undefined;
    const msg: ChatMessage = {
      id: demoId("local"),
      chat_jid: chatJid,
      sender_jid: demo.demoSession.self_jid || "me",
      sender_name: demo.demoSession.self_name || "Tú",
      from_me: true,
      timestamp: nowSec(),
      kind: "text",
      text,
      starred: false,
      quoted_id: quotedMsg?.id ?? null,
      quoted_sender: quotedMsg
        ? quotedMsg.from_me
          ? "Tú"
          : quotedMsg.sender_name
        : null,
      quoted_text: quotedMsg
        ? quotedMsg.text ||
          quotedMsg.file_name ||
          (quotedMsg.kind === "image"
            ? "📷 Imagen"
            : quotedMsg.kind === "video"
              ? "🎥 Video"
              : quotedMsg.kind === "audio"
                ? "🎵 Nota de voz"
                : quotedMsg.kind === "sticker" || quotedMsg.kind === "audio_sticker"
                  ? "✨ Sticker"
                  : "Mensaje")
        : null,
    };
    demo.demoMessages[chatJid] = [...existingList, msg];
    demo.demoChats = demo.demoChats.map((c) =>
      c.jid === chatJid ? { ...c, last_message: text, timestamp: msg.timestamp } : c
    );
    return msg;
  }
  return invoke<ChatMessage>("send_message", {
    chatJid,
    text,
    quotedId: quotedId ?? null,
  });
}

export const sendTextMessage = sendMessage;

export async function sendFileMessage(
  chatJid: string,
  fileName: string,
  mime: string,
  dataBase64: string,
  caption?: string
): Promise<ChatMessage> {
  if (!isTauriEnv()) {
    const safeMime = mime || "application/octet-stream";
    const dataUrl = `data:${safeMime};base64,${dataBase64}`;
    const kind = safeMime.startsWith("image/")
      ? "image"
      : safeMime.startsWith("video/")
        ? "video"
        : safeMime.startsWith("audio/")
          ? "audio"
          : "document";
    const msg: ChatMessage = {
      id: demoId("local-file"),
      chat_jid: chatJid,
      sender_jid: demo.demoSession.self_jid || "me",
      sender_name: demo.demoSession.self_name || "Tú",
      from_me: true,
      timestamp: nowSec(),
      kind,
      text: caption?.trim() || (kind === "document" ? fileName : null),
      media_data_url: kind === "image" || kind === "video" ? dataUrl : null,
      audio_data_url: kind === "audio" ? dataUrl : null,
      mime: safeMime,
      file_name: fileName,
      starred: false,
    };
    demo.demoMessages[chatJid] = [...(demo.demoMessages[chatJid] ?? []), msg];
    const preview =
      caption?.trim() ||
      (kind === "image"
        ? "📷 Imagen"
        : kind === "video"
          ? "🎥 Video"
          : kind === "audio"
            ? "🎵 Audio"
            : `📎 ${fileName}`);
    demo.demoChats = demo.demoChats.map((c) =>
      c.jid === chatJid ? { ...c, last_message: preview, timestamp: msg.timestamp } : c
    );
    return msg;
  }
  return invoke<ChatMessage>("send_file_message", {
    chatJid,
    fileName,
    mime,
    dataBase64,
    caption: caption?.trim() ? caption.trim() : null,
  });
}

export async function sendVoiceNote(
  chatJid: string,
  mime: string,
  dataBase64: string,
  durationSecs: number
): Promise<ChatMessage> {
  if (!isTauriEnv()) {
    const safeMime = mime || "audio/webm";
    const dataUrl = `data:${safeMime};base64,${dataBase64}`;
    const msg: ChatMessage = {
      id: demoId("local-voice"),
      chat_jid: chatJid,
      sender_jid: demo.demoSession.self_jid || "me",
      sender_name: demo.demoSession.self_name || "Tú",
      from_me: true,
      timestamp: nowSec(),
      kind: "audio",
      text: `Nota de voz (${Math.max(1, Math.round(durationSecs))}s)`,
      audio_data_url: dataUrl,
      mime: safeMime,
      starred: false,
    };
    demo.demoMessages[chatJid] = [...(demo.demoMessages[chatJid] ?? []), msg];
    demo.demoChats = demo.demoChats.map((c) =>
      c.jid === chatJid ? { ...c, last_message: "🎤 Nota de voz", timestamp: msg.timestamp } : c
    );
    return msg;
  }
  return invoke<ChatMessage>("send_voice_note", {
    chatJid,
    mime,
    dataBase64,
    durationSecs: Math.max(1, Math.round(durationSecs)),
  });
}

export async function searchMessages(
  query: string,
  limit = 40
): Promise<ChatMessage[]> {
  const trimmed = query.trim();
  if (!trimmed) return [];
  if (!isTauriEnv()) {
    const q = trimmed.toLowerCase();
    return Object.values(demo.demoMessages)
      .flat()
      .filter(
        (m) => !m.revoked && [m.text, m.file_name, m.sender_name].some(
          (value) => value?.toLowerCase().includes(q)
        )
      )
      .sort((a, b) => b.timestamp - a.timestamp)
      .slice(0, limit)
      .map((m) => ({ ...m }));
  }
  return invoke<ChatMessage[]>("search_messages", { query: trimmed, limit });
}

export async function listStatuses(): Promise<StatusItem[]> {
  if (!isTauriEnv()) return demo.demoStatuses.map((s) => ({ ...s }));
  return invoke<StatusItem[]>("list_statuses");
}

export async function markStatusViewed(statusId: string): Promise<void> {
  if (!isTauriEnv()) {
    demo.demoStatuses = demo.demoStatuses.map((s) => (s.id === statusId ? { ...s, viewed: true } : s));
    return;
  }
  await invoke<void>("mark_status_viewed", { statusId });
}

export async function markChatRead(chatJid: string): Promise<void> {
  if (!isTauriEnv()) {
    demo.demoChats = demo.demoChats.map((c) => (c.jid === chatJid ? { ...c, unread: 0 } : c));
    return;
  }
  await invoke<void>("mark_chat_read", { chatJid });
}

export async function toggleStarMessage(chatJid: string, messageId: string): Promise<boolean> {
  if (!isTauriEnv()) {
    let nextStarred = false;
    const list = demo.demoMessages[chatJid] ?? [];
    demo.demoMessages[chatJid] = list.map((m) => {
      if (m.id === messageId) {
        nextStarred = !m.starred;
        return { ...m, starred: nextStarred };
      }
      return m;
    });
    return nextStarred;
  }
  return invoke<boolean>("toggle_star_message", { chatJid, messageId });
}

export async function listStarredMessages(): Promise<ChatMessage[]> {
  if (!isTauriEnv()) {
    return Object.values(demo.demoMessages)
      .flat()
      .filter((m) => m.starred)
      .sort((a, b) => b.timestamp - a.timestamp);
  }
  return invoke<ChatMessage[]>("list_starred_messages");
}

export async function downloadMessageMedia(
  chatJid: string,
  messageId: string,
  allowReupload = true
): Promise<ChatMessage> {
  if (!isTauriEnv()) {
    const existing = (demo.demoMessages[chatJid] ?? []).find((m) => m.id === messageId);
    if (existing) return { ...existing };
    throw new Error(`Message not found: ${messageId}`);
  }
  return invoke<ChatMessage>("download_message_media", { chatJid, messageId, allowReupload });
}

export async function getMessageExtras(chatJid: string, messageId: string): Promise<MessageExtras> {
  if (!isTauriEnv()) return demo.demoExtras[messageId] ?? {};
  return invoke<MessageExtras>("get_message_extras", { chatJid, messageId });
}

/** `ask` is true only after a click: opening a page shows its owner this PC's address. */
export async function getLinkPreview(url: string, ask = false): Promise<LinkPreview> {
  if (!isTauriEnv()) return demo.demoLinkPreview(url, ask);
  return invoke<LinkPreview>("get_link_preview", { url, ask });
}

export interface UpdateCheck {
  state: "newer" | "current" | "unavailable";
  latest: string | null;
  url: string;
}

export async function checkForUpdates(): Promise<UpdateCheck> {
  if (!isTauriEnv()) {
    // The browser preview can show the notice by setting this by hand.
    const example = (window as { glassappDemoUpdate?: UpdateCheck }).glassappDemoUpdate;
    return example ?? { state: "current", latest: null, url: "https://github.com/RxMoonnn/GlassApp/releases" };
  }
  return invoke<UpdateCheck>("check_for_updates");
}

export interface VaultState {
  phase: "opening" | "encrypting" | "locked" | "ready" | "failed";
  error: string | null;
  has_password: boolean;
  encrypted: boolean;
}

// The browser preview keeps an example password in memory only.
let demoVault: VaultState = { phase: "ready", error: null, has_password: false, encrypted: true };
let demoPassword: string | null = null;
const demoVaultListeners = new Set<(state: VaultState) => void>();
function changeDemoVault(change: Partial<VaultState>) {
  demoVault = { ...demoVault, ...change };
  demoVaultListeners.forEach((listener) => listener(demoVault));
}

/** Reports the state now and every change. */
export async function followVault(listener: (state: VaultState) => void): Promise<() => void> {
  if (!isTauriEnv()) {
    demoVaultListeners.add(listener);
    listener(demoVault);
    return () => demoVaultListeners.delete(listener);
  }
  let changed = false;
  const stop = await listen<VaultState>("vault:state", (e) => {
    changed = true;
    listener(e.payload);
  });
  const now = await invoke<VaultState>("vault_state");
  // A change that arrived meanwhile is newer than this answer.
  if (!changed) listener(now);
  return stop;
}

export async function unlockVault(password: string): Promise<void> {
  if (!isTauriEnv()) {
    if (password !== demoPassword) throw new Error("La contraseña no es correcta.");
    changeDemoVault({ phase: "ready" });
    return;
  }
  await invoke<void>("unlock_vault", { password });
}

export async function lockVault(): Promise<void> {
  if (!isTauriEnv()) return changeDemoVault({ phase: "locked" });
  await invoke<void>("lock_vault");
}

/** Without `next` the password is removed. */
export async function setVaultPassword(current: string | null, next: string | null): Promise<void> {
  if (!isTauriEnv()) {
    if (demoPassword !== null && current !== demoPassword) throw new Error("La contraseña no es correcta.");
    demoPassword = next;
    return changeDemoVault({ has_password: next !== null });
  }
  await invoke<void>("set_vault_password", { current, next });
}

export async function resetVault(): Promise<void> {
  if (!isTauriEnv()) {
    demoPassword = null;
    return changeDemoVault({ phase: "ready", has_password: false });
  }
  await invoke<void>("reset_vault");
}

export async function downloadStatusMedia(statusId: string): Promise<StatusItem> {
  if (!isTauriEnv()) {
    const existing = demo.demoStatuses.find((s) => s.id === statusId);
    if (existing) return { ...existing };
    throw new Error(`Status not found: ${statusId}`);
  }
  return invoke<StatusItem>("download_status_media", { statusId });
}

export async function resyncChatHistory(chatJid: string): Promise<void> {
  if (!isTauriEnv()) {
    return;
  }
  await invoke<void>("resync_chat_history", { chatJid });
}

export async function sendReaction(
  chatJid: string,
  messageId: string,
  emoji: string
): Promise<void> {
  if (!isTauriEnv()) {
    const list = demo.demoMessages[chatJid] ?? [];
    demo.demoMessages[chatJid] = list.map((m) => {
      if (m.id !== messageId) return m;
      const others = (m.reactions ?? []).filter((r) => !r.from_me);
      if (!emoji) {
        return { ...m, reactions: others };
      }
      return {
        ...m,
        reactions: [
          ...others,
          {
            emoji,
            sender_jid: demo.demoSession.self_jid || "me",
            sender_name: demo.demoSession.self_name || "Tú",
            from_me: true,
          },
        ],
      };
    });
    return;
  }
  await invoke<void>("send_reaction", { chatJid, messageId, emoji });
}

export async function editMessage(
  chatJid: string,
  messageId: string,
  newText: string
): Promise<ChatMessage> {
  if (!isTauriEnv()) {
    const list = demo.demoMessages[chatJid] ?? [];
    let updatedMsg: ChatMessage | null = null;
    demo.demoMessages[chatJid] = list.map((m) => {
      if (m.id === messageId) {
        updatedMsg = { ...m, text: newText, edited: true };
        return updatedMsg;
      }
      return m;
    });
    if (!updatedMsg) {
      throw new Error(`Message not found: ${messageId}`);
    }
    return updatedMsg;
  }
  return invoke<ChatMessage>("edit_message", { chatJid, messageId, newText });
}

export async function revokeMessage(
  chatJid: string,
  messageId: string,
  forEveryone: boolean
): Promise<void> {
  if (!isTauriEnv()) {
    const list = demo.demoMessages[chatJid] ?? [];
    if (forEveryone) {
      demo.demoMessages[chatJid] = list.map((m) =>
        m.id === messageId
          ? {
              ...m,
              revoked: true,
              text: null,
              media_data_url: null,
              audio_data_url: null,
              reactions: [],
            }
          : m
      );
    } else {
      demo.demoMessages[chatJid] = list.filter((m) => m.id !== messageId);
    }
    return;
  }
  await invoke<void>("revoke_message", { chatJid, messageId, forEveryone });
}

export async function saveSticker(messageId: string): Promise<SavedSticker> {
  if (!isTauriEnv()) {
    const allMsgs = Object.values(demo.demoMessages).flat();
    const found = allMsgs.find((m) => m.id === messageId);
    const created: SavedSticker = {
      id: demoId("stk"),
      media_data_url: found?.media_data_url || demo.DEMO_STICKER_SVG,
      audio_data_url: found?.audio_data_url ?? null,
      is_animated: false,
      saved_at: nowSec(),
    };
    if (!demo.demoSavedStickers.some((s) => s.media_data_url === created.media_data_url)) {
      demo.demoSavedStickers = [created, ...demo.demoSavedStickers];
    }
    return created;
  }
  return invoke<SavedSticker>("save_sticker", { messageId });
}

export async function listSavedStickers(): Promise<SavedSticker[]> {
  if (!isTauriEnv()) {
    return demo.demoSavedStickers.map((s) => ({ ...s }));
  }
  return invoke<SavedSticker[]>("list_saved_stickers");
}

export async function deleteSavedSticker(id: string): Promise<void> {
  if (!isTauriEnv()) {
    demo.demoSavedStickers = demo.demoSavedStickers.filter((s) => s.id !== id);
    return;
  }
  await invoke<void>("delete_saved_sticker", { stickerId: id });
}

/** Reads from WhatsApp the changes made on the phone that it does not announce (blocks). */
export async function refreshPhoneState(): Promise<void> {
  if (!isTauriEnv()) return;
  await invoke<void>("refresh_phone_state");
}

export async function sendSavedSticker(
  chatJid: string,
  stickerId: string
): Promise<ChatMessage> {
  if (!isTauriEnv()) {
    const stk = demo.demoSavedStickers.find((s) => s.id === stickerId);
    const msg: ChatMessage = {
      id: demoId("local-stk"),
      chat_jid: chatJid,
      sender_jid: demo.demoSession.self_jid || "me",
      sender_name: demo.demoSession.self_name || "Tú",
      from_me: true,
      timestamp: nowSec(),
      kind: stk?.audio_data_url ? "audio_sticker" : "sticker",
      media_data_url: stk?.media_data_url || demo.DEMO_STICKER_SVG,
      audio_data_url: stk?.audio_data_url ?? null,
      starred: false,
    };
    demo.demoMessages[chatJid] = [...(demo.demoMessages[chatJid] ?? []), msg];
    demo.demoChats = demo.demoChats.map((c) =>
      c.jid === chatJid ? { ...c, last_message: "✨ Sticker", timestamp: msg.timestamp } : c
    );
    return msg;
  }
  return invoke<ChatMessage>("send_saved_sticker", { chatJid, stickerId });
}

export async function togglePinChat(chatJid: string, pinned: boolean): Promise<void> {
  if (!isTauriEnv()) {
    demo.demoChats = demo.demoChats.map((c) => (c.jid === chatJid ? { ...c, pinned } : c));
    return;
  }
  await invoke<void>("toggle_pin_chat", { chatJid, pinned });
}

export async function toggleArchiveChat(chatJid: string, archived: boolean): Promise<void> {
  if (!isTauriEnv()) {
    demo.demoChats = demo.demoChats.map((c) => (c.jid === chatJid ? { ...c, archived } : c));
    return;
  }
  await invoke<void>("toggle_archive_chat", { chatJid, archived });
}

export async function toggleMuteChat(chatJid: string, muted: boolean): Promise<void> {
  if (!isTauriEnv()) {
    demo.demoChats = demo.demoChats.map((c) => (c.jid === chatJid ? { ...c, muted } : c));
    return;
  }
  await invoke<void>("toggle_mute_chat", { chatJid, muted });
}

export async function forwardMessage(
  sourceChatJid: string,
  messageId: string,
  targetChatJids: string[]
): Promise<ChatMessage[]> {
  if (!isTauriEnv()) {
    const src = (demo.demoMessages[sourceChatJid] ?? []).find((m) => m.id === messageId);
    if (!src) return [];
    const created: ChatMessage[] = [];
    for (const targetJid of targetChatJids) {
      const ts = nowSec();
      const fwd: ChatMessage = {
        ...src,
        id: demoId("fwd"),
        chat_jid: targetJid,
        sender_jid: demo.demoSession.self_jid || "me",
        sender_name: demo.demoSession.self_name || "Tú",
        from_me: true,
        timestamp: ts,
        starred: false,
        forwarded: true,
        quoted_id: null,
        quoted_sender: null,
        quoted_text: null,
        reactions: [],
      };
      demo.demoMessages[targetJid] = [...(demo.demoMessages[targetJid] ?? []), fwd];
      const preview =
        fwd.text?.trim() ||
        fwd.file_name ||
        (fwd.kind === "image"
          ? "📷 Imagen"
          : fwd.kind === "video"
            ? "🎥 Video"
            : fwd.kind === "audio"
              ? "🎵 Nota de voz"
              : "Mensaje reenviado");
      demo.demoChats = demo.demoChats.map((c) =>
        c.jid === targetJid ? { ...c, last_message: preview, timestamp: ts } : c
      );
      created.push(fwd);
    }
    return created;
  }
  return invoke<ChatMessage[]>("forward_message", {
    sourceChatJid,
    messageId,
    targetChatJids,
  });
}

export async function pinMessageInChat(
  chatJid: string,
  messageId: string | null
): Promise<void> {
  if (!isTauriEnv()) {
    demo.demoChats = demo.demoChats.map((c) =>
      c.jid === chatJid ? { ...c, pinned_message_id: messageId } : c
    );
    return;
  }
  await invoke<void>("pin_message_in_chat", { chatJid, messageId });
}

export async function toggleUnreadChat(chatJid: string, unread: boolean): Promise<void> {
  if (!isTauriEnv()) {
    demo.demoChats = demo.demoChats.map((c) =>
      c.jid === chatJid ? { ...c, unread: unread ? Math.max(1, c.unread) : 0 } : c
    );
    return;
  }
  await invoke<void>("toggle_unread_chat", { chatJid, unread });
}

export async function toggleFavoriteChat(
  chatJid: string,
  favorite: boolean
): Promise<void> {
  if (!isTauriEnv()) {
    demo.demoChats = demo.demoChats.map((c) => (c.jid === chatJid ? { ...c, favorite } : c));
    return;
  }
  await invoke<void>("toggle_favorite_chat", { chatJid, favorite });
}

export async function saveContactName(chatJid: string, name: string): Promise<void> {
  const trimmed = name.trim();
  if (!trimmed) return;
  if (!isTauriEnv()) {
    demo.demoChats = demo.demoChats.map((c) =>
      c.jid === chatJid ? { ...c, name: trimmed } : c
    );
    return;
  }
  await invoke<void>("save_contact_name", { jid: chatJid, name: trimmed });
}

export async function toggleBlockContact(
  chatJid: string,
  blocked: boolean
): Promise<void> {
  if (!isTauriEnv()) {
    demo.demoChats = demo.demoChats.map((c) => (c.jid === chatJid ? { ...c, blocked } : c));
    return;
  }
  await invoke<void>("toggle_block_contact", { jid: chatJid, blocked });
}

export async function clearChatMessages(chatJid: string): Promise<void> {
  if (!isTauriEnv()) {
    demo.demoMessages[chatJid] = [];
    demo.demoChats = demo.demoChats.map((c) =>
      c.jid === chatJid ? { ...c, last_message: "", pinned_message_id: null } : c
    );
    return;
  }
  await invoke<void>("clear_chat_messages", { chatJid });
}

export async function deleteChat(chatJid: string): Promise<void> {
  if (!isTauriEnv()) {
    delete demo.demoMessages[chatJid];
    demo.demoChats = demo.demoChats.filter((c) => c.jid !== chatJid);
    return;
  }
  await invoke<void>("delete_chat", { chatJid });
}

export async function openOrCreateDirectChat(
  jid: string,
  name?: string | null
): Promise<ChatSummary> {
  if (!isTauriEnv()) {
    const existing = demo.demoChats.find((c) => c.jid === jid);
    if (existing) return { ...existing };
    const created: ChatSummary = {
      jid,
      name: name?.trim() || jid.split("@")[0] || "Contacto",
      last_message: "",
      timestamp: nowSec(),
      unread: 0,
      is_group: false,
      pinned: false,
      muted: false,
      archived: false,
      favorite: false,
      blocked: false,
      pinned_message_id: null,
      avatar_hue: (jid.length * 47) % 360,
    };
    demo.demoChats = [created, ...demo.demoChats];
    if (!demo.demoMessages[jid]) demo.demoMessages[jid] = [];
    return { ...created };
  }
  return invoke<ChatSummary>("open_or_create_direct_chat", {
    jid,
    name: name?.trim() || null,
  });
}

export async function toggleMuteStatusAuthor(
  authorJid: string,
  muted: boolean
): Promise<void> {
  if (!isTauriEnv()) {
    demo.demoStatuses = demo.demoStatuses.map((s) =>
      s.author_jid === authorJid ? { ...s, muted } : s
    );
    return;
  }
  await invoke<void>("toggle_mute_status_author", { authorJid, muted });
}

export async function subscribeChatPresence(chatJid: string): Promise<void> {
  if (!isTauriEnv()) {
    return;
  }
  await invoke<void>("subscribe_chat_presence", { chatJid });
}

export async function listCalls(): Promise<CallRecord[]> {
  if (!isTauriEnv()) {
    return demo.demoCalls.map((c) => ({ ...c }));
  }
  return invoke<CallRecord[]>("list_calls");
}

export async function logOutgoingCall(
  peerJid: string,
  isVideo: boolean,
  durationSecs = 0,
  callId: string | null = null
): Promise<CallRecord> {
  if (!isTauriEnv()) {
    const peer = demo.demoChats.find((c) => c.jid === peerJid);
    const record: CallRecord = {
      id: callId || demoId("call-local"),
      peer_jid: peerJid,
      peer_name: peer?.name || peerJid.split("@")[0] || peerJid,
      peer_avatar_url: peer?.avatar_url ?? null,
      is_video: isVideo,
      is_outgoing: true,
      outcome: durationSecs > 0 ? "answered" : "cancelled",
      timestamp: nowSec(),
      duration_secs: Math.max(0, Math.round(durationSecs)),
    };
    demo.demoCalls = [record, ...demo.demoCalls];
    return { ...record };
  }
  return invoke<CallRecord>("log_outgoing_call", {
    peerJid,
    isVideo,
    durationSecs,
    callId,
  });
}

export async function rejectIncomingCall(callId: string, peerJid: string): Promise<void> {
  if (!isTauriEnv()) {
    const peer = demo.demoChats.find((c) => c.jid === peerJid);
    const record: CallRecord = {
      id: callId || demoId("call-rej"),
      peer_jid: peerJid,
      peer_name: peer?.name || peerJid.split("@")[0] || peerJid,
      peer_avatar_url: peer?.avatar_url ?? null,
      is_video: false,
      is_outgoing: false,
      outcome: "rejected",
      timestamp: nowSec(),
      duration_secs: 0,
    };
    demo.demoCalls = [record, ...demo.demoCalls];
    return;
  }
  await invoke<void>("reject_incoming_call", { callId, peerJid });
}

export async function startOutgoingCall(peerJid: string, isVideo: boolean): Promise<string> {
  if (!isTauriEnv()) {
    return demoId("call");
  }
  return invoke<string>("start_outgoing_call", { peerJid, isVideo });
}

/** The call of the small window, now and each time it changes. */
export async function followCallWindow(onChange: (call: CallWindowState) => void): Promise<() => void> {
  if (!isTauriEnv()) {
    const peer = demo.demoChats[0];
    const other = demo.demoChats[2];
    const ongoing = location.hash === "#llamada-en-curso" || location.hash === "#llamada-segunda";
    onChange({
      call_id: "demo", peer_jid: peer.jid, peer_name: peer.name, peer_avatar_url: peer.avatar_url ?? null,
      is_video: false, ongoing, muted: false, connected_at: ongoing ? Date.now() - 65_000 : null, detached: ongoing,
      waiting: location.hash === "#llamada-segunda" ? {
        call_id: "demo-2", peer_jid: other.jid, peer_name: other.name, peer_avatar_url: other.avatar_url ?? null, is_video: false,
      } : null,
    });
    return () => {};
  }
  const stop = await listen<CallWindowState>("wa:call_window", (e) => onChange(e.payload));
  const call = await invoke<CallWindowState | null>("call_popup_info");
  if (call) onChange(call);
  return stop;
}

/** Tells the small window about the call in progress, or that there is none. */
export async function setCallWindow(call: CallWindowState | null): Promise<void> {
  if (!isTauriEnv()) return;
  await invoke<void>("set_call_window", { call });
}

export async function callWindowAction(action: "mute" | "hangup" | "open" | "swap" | "decline"): Promise<void> {
  if (!isTauriEnv()) return;
  await invoke<void>("call_window_action", { action });
}

/** `null` only hides the window; the call keeps ringing. */
export async function answerCallPopup(callId: string, accept: boolean | null): Promise<void> {
  if (!isTauriEnv()) return;
  await invoke<void>("answer_call_popup", { callId, accept });
}

export async function notifyMessage(notice: MessageNotice): Promise<void> {
  if (!isTauriEnv()) return;
  await invoke<void>("notify_message", { notice });
}

export async function acceptIncomingCall(callId: string): Promise<void> {
  if (!isTauriEnv()) {
    return;
  }
  await invoke<void>("accept_incoming_call", { callId });
}

export async function listCommunities(): Promise<CommunitySummary[]> {
  if (!isTauriEnv()) {
    return [];
  }
  return invoke<CommunitySummary[]>("list_communities");
}

export async function setCallMuted(callId: string, muted: boolean): Promise<void> {
  if (!isTauriEnv()) {
    return;
  }
  await invoke<void>("set_call_muted", { callId, muted });
}

/** How loud the other person is, from 0 to 1. */
export async function getCallLevel(callId: string): Promise<number> {
  if (!isTauriEnv()) return Math.abs(Math.sin(Date.now() / 260) * Math.sin(Date.now() / 910)) * 0.6;
  return invoke<number>("call_level", { callId });
}

// Without a backend the camera comes back as the other person's picture.
let demoViewer: ((packet: ArrayBuffer) => void) | null = null;

/** Receives the other person's encoded pictures. */
export async function watchCallVideo(
  callId: string,
  onPacket: (packet: ArrayBuffer) => void
): Promise<void> {
  if (!isTauriEnv()) {
    demoViewer = onPacket;
    return;
  }
  const viewer = new Channel<ArrayBuffer>(onPacket);
  await invoke<void>("watch_call_video", { callId, viewer });
}

/** Asks for a complete picture after one that could not be drawn. */
export async function refreshCallVideo(callId: string): Promise<void> {
  if (!isTauriEnv()) return;
  await invoke<void>("refresh_call_video", { callId });
}

export async function startCallVideo(callId: string): Promise<void> {
  if (!isTauriEnv()) return;
  await invoke<void>("start_call_video", { callId });
}

export async function stopCallVideo(callId: string): Promise<void> {
  if (!isTauriEnv()) return;
  await invoke<void>("stop_call_video", { callId });
}

/** Sends one encoded picture. False when it was dropped and a keyframe must follow. */
export async function sendCallVideo(callId: string, data: Uint8Array, micros: number): Promise<boolean> {
  if (!isTauriEnv()) {
    const packet = new Uint8Array(6 + data.length);
    // The type of the first unit: 1 is a picture that needs the previous ones.
    packet[0] = (data[data[2] === 1 ? 3 : 4] & 31) === 1 ? 0 : 1;
    packet.set(data, 6);
    demoViewer?.(packet.buffer);
    return true;
  }
  return invoke<boolean>("send_call_video", data, {
    headers: { "x-call": callId, "x-time": String(micros) },
  });
}

export async function endActiveCall(callId: string, peerJid: string): Promise<void> {
  if (!isTauriEnv()) {
    return;
  }
  await invoke<void>("end_active_call", { callId, peerJid });
}

// ============================================================================
// Tauri Event Subscriptions
// ============================================================================
export interface WhatsAppEventHandlers {
  onStatus?: (snapshot: SessionSnapshot) => void;
  onQr?: (payload: { qr: string }) => void;
  onCatchUp?: (payload: CatchUpPayload) => void;
  onChatUpdated?: (chat: ChatSummary) => void;
  onChatsReloaded?: () => void;
  onMessage?: (message: ChatMessage) => void;
  onReceipt?: (payload: ReceiptPayload) => void;
  onStatusStory?: (story: StatusItem) => void;
  onStatusesUpdated?: () => void;
  onStickersUpdated?: () => void;
  onStatusViewed?: (ids: string[]) => void;
  onStatusDeleted?: (id: string) => void;
  onMessageRemoved?: (payload: { chat_jid: string; message_id: string }) => void;
  onChatCleared?: (chatJid: string) => void;
  onStarredUpdated?: () => void;
  onPresence?: (payload: PresencePayload) => void;
  onCallsUpdated?: () => void;
  onCallIncoming?: (payload: IncomingCallPayload) => void;
  /** Answered or rejected from the small call window. */
  onCallAnswer?: (payload: { call_id: string; accept: boolean }) => void;
  onCallVideo?: (payload: { call_id: string; state: CallVideoState }) => void;
  /** A message of the small window was clicked. */
  onNoticeOpen?: (chatJid: string) => void;
  /** A button of the small call window. */
  onCallAction?: (action: string) => void;
  onCallEnded?: (payload: { call_id?: string } | null) => void;
  onCallState?: (payload: CallStatePayload) => void;
}

export async function subscribeWhatsAppEvents(
  handlers: WhatsAppEventHandlers
): Promise<() => void> {
  if (!isTauriEnv()) {
    // Lets the browser preview play events by hand, for example someone typing.
    Object.assign(window, { glassappDemo: handlers });
    return () => {};
  }

  const unlisteners: UnlistenFn[] = [];

  if (handlers.onStatus) {
    unlisteners.push(
      await listen<SessionSnapshot>("wa:status", (e) => handlers.onStatus?.(e.payload))
    );
  }
  if (handlers.onQr) {
    unlisteners.push(
      await listen<{ qr: string }>("wa:qr", (e) => handlers.onQr?.(e.payload))
    );
  }
  if (handlers.onCatchUp) {
    unlisteners.push(
      await listen<CatchUpPayload>("wa:catch_up", (e) => handlers.onCatchUp?.(e.payload))
    );
  }
  if (handlers.onChatUpdated) {
    unlisteners.push(
      await listen<ChatSummary>("wa:chat_updated", (e) =>
        handlers.onChatUpdated?.(e.payload)
      )
    );
  }
  if (handlers.onChatsReloaded) {
    unlisteners.push(
      await listen<unknown>("wa:chats_reloaded", () => handlers.onChatsReloaded?.())
    );
  }
  if (handlers.onMessage) {
    unlisteners.push(
      await listen<ChatMessage>("wa:message", (e) => handlers.onMessage?.(e.payload))
    );
  }
  if (handlers.onReceipt) {
    unlisteners.push(
      await listen<ReceiptPayload>("wa:receipt", (e) =>
        handlers.onReceipt?.(e.payload)
      )
    );
  }
  if (handlers.onStatusStory) {
    unlisteners.push(
      await listen<StatusItem>("wa:status_story", (e) =>
        handlers.onStatusStory?.(e.payload)
      )
    );
  }
  if (handlers.onStatusesUpdated) {
    unlisteners.push(
      await listen<unknown>("wa:statuses_updated", () =>
        handlers.onStatusesUpdated?.()
      )
    );
  }
  if (handlers.onStickersUpdated) {
    unlisteners.push(
      await listen<unknown>("wa:stickers_updated", () => handlers.onStickersUpdated?.())
    );
  }
  if (handlers.onStatusDeleted) {
    unlisteners.push(await listen<string>("wa:status_deleted", (e) => handlers.onStatusDeleted?.(e.payload)));
  }
  if (handlers.onStatusViewed) {
    unlisteners.push(
      await listen<string[]>("wa:status_viewed", (e) => handlers.onStatusViewed?.(e.payload))
    );
  }
  if (handlers.onMessageRemoved) {
    unlisteners.push(
      await listen<{ chat_jid: string; message_id: string }>("wa:message_removed", (e) =>
        handlers.onMessageRemoved?.(e.payload)
      )
    );
  }
  if (handlers.onChatCleared) {
    unlisteners.push(
      await listen<string>("wa:chat_cleared", (e) => handlers.onChatCleared?.(e.payload))
    );
  }
  if (handlers.onStarredUpdated) {
    unlisteners.push(
      await listen<unknown>("wa:starred_updated", () => handlers.onStarredUpdated?.())
    );
  }
  if (handlers.onPresence) {
    unlisteners.push(
      await listen<PresencePayload>("wa:presence", (e) =>
        handlers.onPresence?.(e.payload)
      )
    );
  }
  if (handlers.onCallsUpdated) {
    unlisteners.push(
      await listen<unknown>("wa:calls_updated", () => handlers.onCallsUpdated?.())
    );
  }
  if (handlers.onCallIncoming) {
    unlisteners.push(
      await listen<IncomingCallPayload>("wa:call_incoming", (e) =>
        handlers.onCallIncoming?.(e.payload)
      )
    );
  }
  if (handlers.onCallAnswer) {
    unlisteners.push(
      await listen<{ call_id: string; accept: boolean }>("wa:call_answer", (e) =>
        handlers.onCallAnswer?.(e.payload)
      )
    );
  }
  if (handlers.onCallVideo) {
    unlisteners.push(
      await listen<{ call_id: string; state: CallVideoState }>("wa:call_video", (e) =>
        handlers.onCallVideo?.(e.payload)
      )
    );
  }
  if (handlers.onNoticeOpen) {
    unlisteners.push(await listen<string>("wa:notice_open", (e) => handlers.onNoticeOpen?.(e.payload)));
  }
  if (handlers.onCallAction) {
    unlisteners.push(await listen<string>("wa:call_action", (e) => handlers.onCallAction?.(e.payload)));
  }
  if (handlers.onCallEnded) {
    unlisteners.push(
      await listen<string | { call_id?: string } | null>("wa:call_ended", (e) => {
        // The backend emits the bare call id as a string; normalize it to an object.
        const raw = e.payload;
        const callId = typeof raw === "string" ? raw : raw?.call_id;
        handlers.onCallEnded?.(callId ? { call_id: callId } : null);
      })
    );
  }
  if (handlers.onCallState) {
    unlisteners.push(
      await listen<CallStatePayload>("wa:call_state", (e) =>
        handlers.onCallState?.(e.payload)
      )
    );
  }

  return () => {
    for (const unlisten of unlisteners) {
      unlisten();
    }
  };
}
