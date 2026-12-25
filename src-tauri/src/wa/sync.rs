//! Keeps chats, contacts, statuses and stickers the same here and on the phone.
//!
//! Outgoing changes are confirmed by WhatsApp before they are stored, so the app never shows
//! something as done that the phone does not have. Incoming ones carry a time mark, so a
//! replayed old change cannot undo a newer one.
use super::*;
use crate::db::now_secs;
use std::fmt::Display;
use std::future::Future;
use std::sync::LazyLock;
use whatsapp_rust::{
    AppStateResyncMode, ClearChatOptions, MediaDeletion, PinDuration, StarredMessages,
    WAPatchName, message_range, schemas,
};

type Reply<T> = std::result::Result<T, String>;
type MessageRange = wa::sync_action_value::SyncActionMessageRange;

const PHONE_TIMEOUT: Duration = Duration::from_secs(20);
/// The favorite chats exactly as the phone lists them, to send the whole list back.
const FAVORITES_META: &str = "phone_favorite_chats";
const FIRST_SYNC_META: &str = "phone_link_synced_v1";
/// Which address the phone uses for one-to-one chats, learned from its own changes.
const JID_FORM_META: &str = "phone_chat_jid_form";

static STICKER_DOWNLOADS: Semaphore = Semaphore::const_new(4);
static STATUS_DOWNLOADS: Semaphore = Semaphore::const_new(3);
static STATUS_LOCKS: LazyLock<StdMutex<HashMap<String, Arc<AsyncMutex<()>>>>> =
    LazyLock::new(Default::default);
/// Checking a time mark and applying its change happen as one step.
static APPLY: StdMutex<()> = StdMutex::new(());
static PURGE_RUNNING: AtomicBool = AtomicBool::new(false);
static LAST_BLOCKLIST: AtomicUsize = AtomicUsize::new(0);

pub(super) const LOTTIE_MIME: &str = "application/was";

/// Animated drawings travel as `application/was`; every other sticker is a WebP picture.
pub(super) fn sticker_mime(data_url: &str) -> &'static str {
    if data_url.starts_with("data:application/was") { LOTTIE_MIME } else { "image/webp" }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn explain(error: impl Display) -> String {
    let text = error.to_string();
    warn!("WhatsApp rejected a change: {text}");
    if text.contains("no app state sync key") {
        "El teléfono aún no compartió las claves de sincronización. Abre WhatsApp en el teléfono y reintenta.".into()
    } else if text.contains("no usable connection") || text.contains("not connected") {
        "No hay conexión con WhatsApp. El cambio no se aplicó.".into()
    } else {
        format!("WhatsApp no aceptó el cambio. {text}")
    }
}

async fn phone<T, E: Display>(
    request: impl Future<Output = std::result::Result<T, E>>,
) -> Reply<T> {
    tokio::time::timeout(PHONE_TIMEOUT, request)
        .await
        .map_err(|_| "WhatsApp tardó demasiado en responder. Revisa la conexión y reintenta.".to_string())?
        .map_err(explain)
}

fn is_group(jid: &Jid) -> bool {
    jid.to_string().ends_with("@g.us")
}

/// Channels have no chat settings on the phone's side; those stay in this app.
fn is_local_only(jid: &str) -> bool {
    is_channel_jid(jid) || jid.starts_with("status@")
}

impl WhatsAppManager {
    async fn online(&self) -> Reply<Arc<Client>> {
        if self.snapshot().status != "connected" {
            return Err("No hay conexión con WhatsApp. El cambio no se aplicó.".into());
        }
        self.client
            .lock()
            .await
            .as_ref()
            .cloned()
            .ok_or_else(|| "No hay conexión con WhatsApp. El cambio no se aplicó.".into())
    }

    /// The address under which the phone keeps this chat.
    async fn phone_jid(&self, client: &Client, chat_jid: &str) -> Reply<Jid> {
        let canonical = self.db.resolve_canonical_jid(chat_jid);
        let jid = canonical
            .parse::<Jid>()
            .map_err(|_| "Este chat no tiene una dirección válida.".to_string())?
            .to_non_ad();
        if !jid.is_pn()
            || self.db.get_meta(JID_FORM_META).as_deref() == Some("pn")
            || !client.is_lid_migrated().await
        {
            return Ok(jid);
        }
        if let Ok(Some(entry)) = client.get_lid_pn_entry(&jid).await {
            if let Ok(lid) = format!("{}@lid", entry.lid).parse() {
                return Ok(lid);
            }
        }
        Ok(self
            .db
            .linked_jids(&canonical)
            .into_iter()
            .find(|j| j.ends_with("@lid"))
            .and_then(|j| j.parse().ok())
            .unwrap_or(jid))
    }

    /// Tells the phone which messages a chat-wide change covers.
    fn covered_messages(&self, jid: &Jid, chat_jid: &str) -> Option<MessageRange> {
        let last = self.db.last_message(chat_jid).ok().flatten()?;
        let ts = normalize_unix_seconds(last.timestamp);
        let sender = last.sender_jid.parse::<Jid>().ok().map(|j| j.to_non_ad());
        let id = MessageId::new(&last.id).ok()?;
        let sender = sender.as_ref().filter(|_| is_group(jid));
        let target = MessageRef::new(jid, id, sender, last.from_me).ok()?;
        Some(message_range(ts, None, [(target, ts)]))
    }

    fn mark_local(&self, kind: &str, chat_jid: &str) {
        let canonical = self.db.resolve_canonical_jid(chat_jid);
        self.db.claim_sync(&format!("{kind}:{canonical}"), now_ms());
    }

    pub async fn sync_pin_chat(&self, chat_jid: &str, pinned: bool) -> Reply<()> {
        if is_local_only(chat_jid) {
            return Ok(());
        }
        let client = self.online().await?;
        let jid = self.phone_jid(&client, chat_jid).await?;
        let actions = client.chat_actions();
        if pinned {
            phone(actions.pin_chat(&jid)).await?;
        } else {
            phone(actions.unpin_chat(&jid)).await?;
        }
        self.mark_local("pin", chat_jid);
        Ok(())
    }

    pub async fn sync_archive_chat(&self, chat_jid: &str, archived: bool) -> Reply<()> {
        if is_local_only(chat_jid) {
            return Ok(());
        }
        let client = self.online().await?;
        let jid = self.phone_jid(&client, chat_jid).await?;
        let range = self.covered_messages(&jid, chat_jid);
        let actions = client.chat_actions();
        if archived {
            phone(actions.archive_chat(&jid, range)).await?;
        } else {
            phone(actions.unarchive_chat(&jid, range)).await?;
        }
        self.mark_local("archive", chat_jid);
        Ok(())
    }

    pub async fn sync_mute_chat(&self, chat_jid: &str, muted: bool) -> Reply<()> {
        if is_local_only(chat_jid) {
            return Ok(());
        }
        let client = self.online().await?;
        let jid = self.phone_jid(&client, chat_jid).await?;
        let actions = client.chat_actions();
        if muted {
            phone(actions.mute_chat(&jid)).await?;
        } else {
            phone(actions.unmute_chat(&jid)).await?;
        }
        self.mark_local("mute", chat_jid);
        Ok(())
    }

    /// Mark a chat read or unread on the phone's chat list.
    pub async fn sync_chat_read_flag(&self, chat_jid: &str, read: bool) -> Reply<()> {
        if is_local_only(chat_jid) {
            return Ok(());
        }
        let client = self.online().await?;
        let jid = self.phone_jid(&client, chat_jid).await?;
        let range = self.covered_messages(&jid, chat_jid);
        phone(client.chat_actions().mark_chat_as_read(&jid, read, range)).await?;
        self.mark_local("read", chat_jid);
        Ok(())
    }

    /// The phone keeps one list with every favorite chat, so the whole list is sent back.
    pub async fn sync_favorite_chat(&self, chat_jid: &str, favorite: bool) -> Reply<()> {
        if is_local_only(chat_jid) {
            return Ok(());
        }
        let client = self.online().await?;
        if self.db.get_meta(FAVORITES_META).is_none() {
            // Without the phone's list, sending ours would erase its favorites. The list comes
            // as an event after the sync; none arrives when the phone has no favorites.
            first_sync(&client, &self.db).await?;
            for _ in 0..20 {
                if self.db.get_meta(FAVORITES_META).is_some() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(250)).await;
            }
        }
        let canonical = self.db.resolve_canonical_jid(chat_jid);
        let mut list = phone_favorites(&self.db);
        list.retain(|id| self.db.resolve_canonical_jid(id) != canonical);
        if favorite {
            list.push(self.phone_jid(&client, chat_jid).await?.to_string());
        }
        let now = now_ms();
        let mut action = wa::sync_action_value::FavoritesAction::default();
        action.favorites = list
            .iter()
            .map(|id| {
                let mut item = wa::sync_action_value::favorites_action::Favorite::default();
                item.id = Some(id.clone());
                item
            })
            .collect();
        let mut value = wa::SyncActionValue::default();
        value.favorites_action = action.into();
        value.timestamp = Some(now);
        phone(client.send_app_state_action(&schemas::FAVORITES, &[], &value)).await?;
        self.db.claim_sync("favorites", now);
        store_phone_favorites(&self.db, &list);
        Ok(())
    }

    pub async fn sync_block_contact(&self, chat_jid: &str, blocked: bool) -> Reply<()> {
        let client = self.online().await?;
        let canonical = self.db.resolve_canonical_jid(chat_jid);
        let jid = canonical
            .parse::<Jid>()
            .map_err(|_| "Este contacto no tiene una dirección válida.".to_string())?
            .to_non_ad();
        if !(jid.is_pn() || jid.is_lid()) {
            return Err("Solo se pueden bloquear contactos individuales.".into());
        }
        // WhatsApp asks for both addresses of the contact; fetch them when one is unknown.
        if !matches!(client.get_lid_pn_entry(&jid).await, Ok(Some(_))) {
            phone(client.contacts().get_user_info(std::slice::from_ref(&jid))).await?;
        }
        let blocking = client.blocking();
        if blocked {
            phone(blocking.block(&jid)).await?;
        } else {
            phone(blocking.unblock(&jid)).await?;
        }
        if phone(blocking.is_blocked(&jid)).await? != blocked {
            return Err("WhatsApp no aplicó el cambio en la lista de bloqueados. Reintenta.".into());
        }
        Ok(())
    }

    pub async fn sync_clear_chat(&self, chat_jid: &str) -> Reply<()> {
        if is_local_only(chat_jid) {
            return Ok(());
        }
        let client = self.online().await?;
        let jid = self.phone_jid(&client, chat_jid).await?;
        let Some(range) = self.covered_messages(&jid, chat_jid) else {
            return Ok(());
        };
        let options = ClearChatOptions::default()
            .with_starred_messages(StarredMessages::Delete)
            .with_media(MediaDeletion::Delete);
        phone(client.chat_actions().clear_chat_with_options(&jid, options, Some(range))).await
    }

    pub async fn sync_delete_chat(&self, chat_jid: &str) -> Reply<()> {
        if is_local_only(chat_jid) {
            return Ok(());
        }
        let client = self.online().await?;
        let jid = self.phone_jid(&client, chat_jid).await?;
        let range = self.covered_messages(&jid, chat_jid);
        phone(client.chat_actions().delete_chat(&jid, true, range)).await
    }

    pub async fn sync_save_contact(&self, jid: &str, name: &str) -> Reply<()> {
        let client = self.online().await?;
        let target = self
            .db
            .resolve_canonical_jid(jid)
            .parse::<Jid>()
            .map_err(|_| "Este contacto no tiene una dirección válida.".to_string())?
            .to_non_ad();
        if !target.is_pn() {
            return Err("WhatsApp no comparte el número de este contacto, así que no se puede guardar en el teléfono.".into());
        }
        let first = name.split_whitespace().next().map(ToOwned::to_owned);
        phone(client.chat_actions().save_contact(&target, Some(name.to_owned()), first, true)).await
    }

    /// Address one stored message the way the phone knows it and hand it to `action`.
    async fn message_parts(
        &self,
        client: &Client,
        chat_jid: &str,
        message_id: &str,
    ) -> Reply<(Jid, MessageId, Option<Jid>, ChatMessage)> {
        let canonical = self.db.resolve_canonical_jid(chat_jid);
        let message = self
            .db
            .get_message_by_chat_and_id(&canonical, message_id)
            .ok()
            .flatten()
            .or_else(|| self.db.get_message_by_id(message_id).ok().flatten())
            .ok_or("El mensaje ya no está en este dispositivo.")?;
        let jid = self.phone_jid(client, chat_jid).await?;
        let sender = message
            .sender_jid
            .parse::<Jid>()
            .ok()
            .filter(|_| is_group(&jid) && !message.from_me)
            .map(|j| j.to_non_ad());
        let id = MessageId::new(message_id).map_err(explain)?;
        Ok((jid, id, sender, message))
    }

    pub async fn sync_star_message(
        &self,
        chat_jid: &str,
        message_id: &str,
        starred: bool,
    ) -> Reply<()> {
        if is_local_only(chat_jid) {
            return Ok(());
        }
        let client = self.online().await?;
        let (jid, id, sender, message) = self.message_parts(&client, chat_jid, message_id).await?;
        let target =
            MessageRef::new(&jid, id, sender.as_ref(), message.from_me).map_err(explain)?;
        let actions = client.chat_actions();
        if starred {
            phone(actions.star_message(&target)).await?;
        } else {
            phone(actions.unstar_message(&target)).await?;
        }
        self.db.claim_sync(&format!("star:{message_id}"), now_ms());
        Ok(())
    }

    pub async fn sync_delete_message_for_me(&self, chat_jid: &str, message_id: &str) -> Reply<()> {
        if is_local_only(chat_jid) {
            return Ok(());
        }
        let client = self.online().await?;
        let (jid, id, sender, message) = self.message_parts(&client, chat_jid, message_id).await?;
        let target =
            MessageRef::new(&jid, id, sender.as_ref(), message.from_me).map_err(explain)?;
        let ts = normalize_unix_seconds(message.timestamp);
        phone(client.chat_actions().delete_message_for_me(&target, true, Some(ts))).await
    }

    /// Pin (or unpin) a message for everyone in the chat, as WhatsApp does.
    pub async fn sync_pin_message(
        &self,
        chat_jid: &str,
        message_id: &str,
        pinned: bool,
    ) -> Reply<()> {
        if is_local_only(chat_jid) {
            return Ok(());
        }
        let client = self.online().await?;
        let (jid, id, sender, message) = self.message_parts(&client, chat_jid, message_id).await?;
        let target =
            MessageRef::new(&jid, id, sender.as_ref(), message.from_me).map_err(explain)?;
        if pinned {
            phone(client.pin_message(&target, PinDuration::default())).await?;
        } else {
            phone(client.unpin_message(&target)).await?;
        }
        Ok(())
    }

    pub async fn sync_mute_status_author(&self, author_jid: &str, muted: bool) -> Reply<()> {
        let client = self.online().await?;
        let jid = self.phone_jid(&client, author_jid).await?;
        phone(client.chat_actions().set_user_status_mute(&jid, muted)).await?;
        self.mark_local("status", author_jid);
        Ok(())
    }

    /// Read the blocked contacts from WhatsApp, which does not announce changes to them.
    pub async fn refresh_blocked(&self) {
        let now = now_secs() as usize;
        if now.saturating_sub(LAST_BLOCKLIST.load(Ordering::SeqCst)) < 5 {
            return;
        }
        LAST_BLOCKLIST.store(now, Ordering::SeqCst);
        if let Ok(client) = self.online().await {
            pull_blocked(&client, &self.db, &self.app).await;
        }
    }

    /// Favorite a sticker on the phone too. Returns it as stored in "Favoritos".
    pub async fn sync_favorite_sticker(&self, sticker: SavedSticker) -> Reply<SavedSticker> {
        let client = self.online().await?;
        let payload = sticker
            .media_data_url
            .split_once(";base64,")
            .map(|(_, data)| data)
            .unwrap_or_default();
        let bytes = BASE64
            .decode(payload.trim())
            .ok()
            .filter(|b| !b.is_empty())
            .ok_or("El archivo del sticker no es válido.")?;
        // A fresh upload: the one in the message may have expired on WhatsApp's servers.
        let upload = phone(client.upload(bytes, MediaType::Sticker, UploadOptions::default())).await?;
        let hash = BASE64.encode(upload.file_sha256);
        let mut st = wa::message::StickerMessage::default();
        st.url = Some(upload.url);
        st.direct_path = Some(upload.direct_path);
        st.media_key = Some(upload.media_key.to_vec());
        st.file_enc_sha256 = Some(upload.file_enc_sha256.to_vec());
        st.file_sha256 = Some(upload.file_sha256.to_vec());
        st.file_length = Some(upload.file_length);
        let mime = sticker_mime(&sticker.media_data_url);
        st.mimetype = Some(mime.to_string());
        st.is_lottie = (mime == LOTTIE_MIME).then_some(true);
        st.width = Some(512);
        st.height = Some(512);
        st.is_animated = Some(sticker.is_animated);
        self.send_sticker_favorite(&client, &hash, &st, true).await?;
        let saved = SavedSticker { id: format!("fav:{hash}"), ..sticker };
        self.db
            .save_sticker(&saved, Some(&sticker_raw(st)))
            .map_err(|e| e.to_string())?;
        Ok(saved)
    }

    async fn send_sticker_favorite(
        &self,
        client: &Client,
        hash: &str,
        st: &wa::message::StickerMessage,
        favorite: bool,
    ) -> Reply<()> {
        let now = now_ms();
        let mut action = wa::sync_action_value::StickerAction::default();
        action.url = st.url.clone();
        action.direct_path = st.direct_path.clone();
        action.media_key = st.media_key.clone();
        action.file_enc_sha256 = st.file_enc_sha256.clone();
        action.file_length = st.file_length;
        action.mimetype = st.mimetype.clone();
        action.height = st.height;
        action.width = st.width;
        action.is_lottie = st.is_lottie;
        action.is_favorite = Some(favorite);
        let mut value = wa::SyncActionValue::default();
        value.sticker_action = action.into();
        value.timestamp = Some(now);
        phone(client.send_app_state_action(&schemas::FAVORITE_STICKER, &[hash], &value)).await?;
        self.db.claim_sync(&format!("sticker:{hash}"), now);
        Ok(())
    }

    pub async fn remove_saved_sticker(&self, id: &str) -> Reply<()> {
        if let Some(hash) = id.strip_prefix("fav:") {
            let client = self.online().await?;
            let st = self
                .db
                .get_saved_sticker(id)
                .ok()
                .flatten()
                .and_then(|(_, raw)| raw)
                .and_then(|raw| sticker_from_raw(&raw))
                .unwrap_or_default();
            self.send_sticker_favorite(&client, hash, &st, false).await?;
        }
        self.db.delete_saved_sticker(id).map_err(|e| e.to_string())
    }
}

fn phone_favorites(db: &DataStore) -> Vec<String> {
    db.get_meta(FAVORITES_META)
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

fn store_phone_favorites(db: &DataStore, list: &[String]) {
    if let Ok(raw) = serde_json::to_string(list) {
        if let Err(e) = db.set_meta(FAVORITES_META, &raw) {
            warn!("Could not store the favorite chats: {e}");
        }
    }
}

fn sticker_raw(st: wa::message::StickerMessage) -> Vec<u8> {
    let mut message = wa::Message::default();
    message.sticker_message = st.into();
    ProtoMessage::encode_to_vec(&message)
}

fn sticker_from_raw(raw: &[u8]) -> Option<wa::message::StickerMessage> {
    let message = wa::Message::decode_from_slice(raw).ok()?;
    unwrap_message_deep(&message).sticker_message.as_option().cloned()
}

/// Bring every synced setting from the phone once, for accounts linked before this existed.
async fn first_sync(client: &Client, db: &DataStore) -> Reply<()> {
    let report = client
        .resync_app_state(
            [WAPatchName::RegularLow, WAPatchName::RegularHigh],
            AppStateResyncMode::Snapshot,
        )
        .await
        .map_err(explain)?;
    if !report.all_synced() {
        return Err("El teléfono aún no compartió todos los ajustes. Reintenta en un momento.".into());
    }
    db.set_meta(FIRST_SYNC_META, "1").map_err(|e| e.to_string())
}

async fn pull_blocked(client: &Client, db: &DataStore, app: &AppHandle) {
    match phone(client.blocking().get_blocklist()).await {
        Ok(entries) => {
            let mut jids = Vec::with_capacity(entries.len());
            for entry in entries {
                let jid = entry.jid.to_non_ad();
                if let Ok(Some(pair)) = client.get_lid_pn_entry(&jid).await {
                    jids.push(format!("{}@s.whatsapp.net", pair.phone_number));
                    jids.push(format!("{}@lid", pair.lid));
                }
                jids.push(db.resolve_canonical_jid(&jid.to_string()));
            }
            if let Ok(updated) = db.replace_blocked_chats(&jids) {
                for chat in updated {
                    let _ = app.emit("wa:chat_updated", &chat);
                }
            }
        }
        Err(e) => warn!("Could not read the blocked contacts: {e}"),
    }
}

/// Everything that has to be caught up after connecting.
pub(super) fn on_connected(client: &Arc<Client>, db: &Arc<DataStore>, app: &AppHandle) {
    if !PURGE_RUNNING.swap(true, Ordering::SeqCst) {
        let db = Arc::clone(db);
        let app = app.clone();
        tokio::spawn(async move {
            loop {
                let task_db = Arc::clone(&db);
                match tokio::task::spawn_blocking(move || task_db.purge_expired_statuses()).await {
                    Ok(Ok(0)) => {}
                    Ok(Ok(_)) => {
                        let _ = app.emit("wa:statuses_updated", ());
                    }
                    other => warn!("Could not delete expired statuses: {other:?}"),
                }
                tokio::time::sleep(Duration::from_secs(600)).await;
            }
        });
    }

    let client = Arc::clone(client);
    let db = Arc::clone(db);
    let app = app.clone();
    tokio::spawn(async move {
        pull_blocked(&client, &db, &app).await;
        if db.get_meta(FIRST_SYNC_META).as_deref() != Some("1") {
            if let Err(e) = first_sync(&client, &db).await {
                warn!("First settings sync failed: {e}");
            }
        }
        for (id, raw, saved_at) in db.take_pending_stickers().unwrap_or_default() {
            if let Some(st) = sticker_from_raw(&raw) {
                spawn_favorite_download(&client, &db, &app, id, st, saved_at);
            }
        }
        for id in db.statuses_to_preload(60).unwrap_or_default() {
            preload_status(&client, &db, id);
        }
    });
}

/// The file of a favorite sticker. The link the phone shares is often expired, so a copy
/// already here, or the link of a message with the same sticker, serves too.
async fn favorite_file(
    client: &Client,
    db: &DataStore,
    hash: &str,
    st: &wa::message::StickerMessage,
) -> Reply<String> {
    if let Ok(Some((recent, _))) = db.get_saved_sticker(&format!("rec:{hash}")) {
        return Ok(recent.media_data_url);
    }
    let mut links = vec![st.clone()];
    if let Some(sha) = st.file_sha256.as_deref() {
        for (media, raw) in db.sticker_messages(sha).unwrap_or_default() {
            // The hash may also be there because the message quotes that sticker.
            let Some(same) = sticker_from_raw(&raw).filter(|s| s.file_sha256.as_deref() == Some(sha))
            else {
                continue;
            };
            if let Some(media) = media {
                return Ok(media);
            }
            links.push(same);
        }
    }
    let mut failure = "El archivo está vacío.".to_string();
    for link in &links {
        match phone(client.download(link, DownloadLimits::default())).await {
            Ok(bytes) if !bytes.is_empty() => {
                return Ok(encode_data_url(link.mimetype.as_deref().unwrap_or("image/webp"), &bytes));
            }
            Ok(_) => {}
            Err(e) => failure = e,
        }
    }
    Err(failure)
}

fn spawn_favorite_download(
    client: &Arc<Client>,
    db: &Arc<DataStore>,
    app: &AppHandle,
    id: String,
    st: wa::message::StickerMessage,
    saved_at: i64,
) {
    let (client, db, app) = (Arc::clone(client), Arc::clone(db), app.clone());
    tokio::spawn(async move {
        let hash = id.trim_start_matches("fav:");
        let key = format!("sticker:{hash}");
        let mark = db.sync_mark(&key);
        let Ok(_permit) = STICKER_DOWNLOADS.acquire().await else { return };
        let media_data_url = match favorite_file(&client, &db, hash, &st).await {
            Ok(media) => media,
            Err(e) => return warn!("Could not download a favorite sticker, will retry: {e}"),
        };
        // It may have been removed from favorites while it was downloading.
        if db.sync_mark(&key) != mark {
            return;
        }
        let is_animated = media_data_url
            .split_once(";base64,")
            .and_then(|(_, data)| BASE64.decode(data).ok())
            .is_some_and(|bytes| is_animated_webp(&bytes));
        let sticker =
            SavedSticker { id: id.clone(), media_data_url, audio_data_url: None, has_audio: false, is_animated, saved_at };
        if db.save_sticker(&sticker, Some(&sticker_raw(st))).is_ok() {
            let _ = db.remove_pending_sticker(&id);
            let _ = app.emit("wa:stickers_updated", ());
        }
    });
}

/// Remember a sticker this account sent from any device in "Recientes".
pub(super) fn note_sent_sticker(db: &DataStore, app: &AppHandle, msg: &ChatMessage, raw: &[u8]) {
    let Some(media) = msg.media_data_url.clone().filter(|m| m.starts_with("data:image/")) else {
        return;
    };
    let st = sticker_from_raw(raw);
    let hash = st.as_ref().and_then(|s| s.file_sha256.as_deref()).filter(|h| !h.is_empty());
    let sticker = SavedSticker {
        id: hash.map_or_else(|| format!("rec:{}", msg.id), |h| format!("rec:{}", BASE64.encode(h))),
        media_data_url: media,
        has_audio: msg.audio_data_url.is_some(),
        audio_data_url: msg.audio_data_url.clone(),
        is_animated: st.as_ref().and_then(|s| s.is_animated).unwrap_or(false),
        saved_at: msg.timestamp,
    };
    if db.note_recent_sticker(&sticker, raw).is_ok() {
        let _ = app.emit("wa:stickers_updated", ());
    }
}

/// Download the full photo or video of a status, once even if asked for twice.
pub(super) async fn fetch_status_media(
    client: &Arc<Client>,
    db: &Arc<DataStore>,
    status_id: &str,
) -> Reply<StatusItem> {
    let lock = Arc::clone(
        STATUS_LOCKS
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .entry(status_id.to_owned())
            .or_default(),
    );
    let result = {
        let _one_at_a_time = lock.lock().await;
        fetch_status_media_once(client, db, status_id).await
    };
    let mut locks = STATUS_LOCKS.lock().unwrap_or_else(|e| e.into_inner());
    if Arc::strong_count(&lock) <= 2 {
        locks.remove(status_id);
    }
    result
}

async fn fetch_status_media_once(
    client: &Arc<Client>,
    db: &Arc<DataStore>,
    status_id: &str,
) -> Reply<StatusItem> {
    if let Some(ready) = db.get_cached_status_media(status_id).map_err(|e| e.to_string())? {
        return Ok(ready);
    }
    let (_, raw) = db
        .get_status_raw_proto(status_id)
        .map_err(|e| e.to_string())?
        .ok_or("Este estado ya no está disponible.")?;
    let message = wa::Message::decode_from_slice(&raw).map_err(|e| e.to_string())?;
    let base = message.get_base_message();
    let media = if let Some(img) = base.image_message.as_option() {
        let mime = img.mimetype.as_deref().unwrap_or("image/jpeg");
        try_download_data_url(Some(client), img, mime, MAX_ON_DEMAND_MEDIA_BYTES).await
    } else if let Some(vid) = base.video_message.as_option().or_else(|| base.ptv_message.as_option()) {
        let mime = vid.mimetype.as_deref().unwrap_or("video/mp4");
        try_download_data_url(Some(client), vid, mime, MAX_ON_DEMAND_VIDEO_BYTES).await
    } else {
        None
    }
    .ok_or("No se pudo descargar el estado.")?;
    db.update_status_media(status_id, &media)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "Este estado ya no está disponible.".into())
}

/// Have the photo or video on disk before it is opened. The UI asks for it only when needed:
/// sending every status to it would freeze it.
pub(super) fn preload_status(client: &Arc<Client>, db: &Arc<DataStore>, status_id: String) {
    let (client, db) = (Arc::clone(client), Arc::clone(db));
    tokio::spawn(async move {
        let Ok(_permit) = STATUS_DOWNLOADS.acquire().await else { return };
        if let Err(e) = fetch_status_media(&client, &db, &status_id).await {
            debug!("Status {status_id} not preloaded: {e}");
        }
    });
}

fn learn_jid_form(db: &DataStore, jid: &Jid, from_full_sync: bool) {
    let form = if jid.is_lid() {
        "lid"
    } else if jid.is_pn() {
        "pn"
    } else {
        return;
    };
    if !from_full_sync && db.get_meta(JID_FORM_META).as_deref() != Some(form) {
        let _ = db.set_meta(JID_FORM_META, form);
    }
}

fn emit_chats(app: &AppHandle, chats: Result<Vec<ChatSummary>>) {
    for chat in chats.unwrap_or_default() {
        let _ = app.emit("wa:chat_updated", &chat);
    }
}

/// Apply a change made on the phone. Returns `false` for events handled elsewhere.
pub(super) fn apply_phone_change(
    event: &Event,
    client: &Arc<Client>,
    db: &Arc<DataStore>,
    app: &AppHandle,
) -> bool {
    let _step = APPLY.lock().unwrap_or_else(|e| e.into_inner());
    // `None` when a newer change to the same setting was already applied.
    let claim = |kind: &str, jid: &Jid, ts_ms: i64| {
        let jid = jid.to_non_ad_string();
        let canonical = db.resolve_canonical_jid(&jid);
        db.claim_sync(&format!("{kind}:{canonical}"), ts_ms).then_some(jid)
    };
    match event {
        Event::PinUpdate(u) => {
            learn_jid_form(db, &u.jid, u.from_full_sync);
            if let (Some(pinned), Some(jid)) =
                (u.action.pinned, claim("pin", &u.jid, u.timestamp.timestamp_millis()))
            {
                emit_chats(app, db.set_chat_pinned(&jid, pinned));
            }
        }
        Event::ArchiveUpdate(u) => {
            learn_jid_form(db, &u.jid, u.from_full_sync);
            if let Some(jid) = claim("archive", &u.jid, u.timestamp.timestamp_millis()) {
                emit_chats(app, db.set_chat_archived(&jid, u.action.archived.unwrap_or(false)));
            }
        }
        Event::MuteUpdate(u) => {
            learn_jid_form(db, &u.jid, u.from_full_sync);
            if let (Some(muted), Some(jid)) =
                (u.action.muted, claim("mute", &u.jid, u.timestamp.timestamp_millis()))
            {
                let expired = u.action.mute_end_timestamp.is_some_and(|end| end > 0 && end < now_ms());
                emit_chats(app, db.set_chat_muted(&jid, muted && !expired));
                let _ = app.emit("wa:statuses_updated", ());
            }
        }
        Event::UserStatusMuteUpdate(u) => {
            if let Some(jid) = claim("status", &u.jid, u.timestamp.timestamp_millis()) {
                if db.set_status_author_muted(&jid, u.muted).is_ok() {
                    let _ = app.emit("wa:statuses_updated", ());
                }
            }
        }
        Event::FavoritesUpdate(u) => {
            if db.claim_sync("favorites", u.timestamp.timestamp_millis()) {
                let list: Vec<String> =
                    u.action.favorites.iter().filter_map(|f| f.id.clone()).collect();
                store_phone_favorites(db, &list);
                emit_chats(app, db.replace_favorite_chats(&list));
            }
        }
        Event::StarUpdate(u) => {
            if db.claim_sync(&format!("star:{}", u.message_id), u.timestamp.timestamp_millis()) {
                let chat = db.resolve_canonical_jid(&u.chat_jid.to_non_ad_string());
                let starred = u.action.starred.unwrap_or(false);
                if db.set_message_starred(&chat, &u.message_id, starred).unwrap_or(false) {
                    if let Ok(Some(message)) = db.get_message_by_chat_and_id(&chat, &u.message_id) {
                        let _ = app.emit("wa:message", &message);
                    }
                    let _ = app.emit("wa:starred_updated", ());
                }
            }
        }
        // Old deletions come again in a full sync; the messages kept since then stay.
        Event::ClearChatUpdate(u) if !u.from_full_sync => {
            learn_jid_form(db, &u.jid, false);
            let until = covered_until(u.action.message_range.as_option(), u.timestamp.timestamp());
            clear_from_phone(db, app, &u.jid, until, !u.delete_starred, false);
        }
        Event::DeleteChatUpdate(u) if !u.from_full_sync => {
            learn_jid_form(db, &u.jid, false);
            let until = covered_until(u.action.message_range.as_option(), u.timestamp.timestamp());
            clear_from_phone(db, app, &u.jid, until, false, true);
        }
        Event::ClearChatUpdate(_) | Event::DeleteChatUpdate(_) => {}
        Event::DeleteMessageForMeUpdate(u) => {
            let chat = db.resolve_canonical_jid(&u.chat_jid.to_non_ad_string());
            if db.delete_message_local(&chat, &u.message_id).is_ok() && !u.from_full_sync {
                let payload = serde_json::json!({ "chat_jid": chat, "message_id": u.message_id });
                let _ = app.emit("wa:message_removed", payload);
            }
        }
        Event::RemoveRecentStickerUpdate(u) => {
            if !u.from_full_sync && db.delete_saved_sticker(&format!("rec:{}", u.filehash)).is_ok() {
                let _ = app.emit("wa:stickers_updated", ());
            }
        }
        Event::FavoriteStickerUpdate(u) => {
            // Saved or removed from favorites on the phone: shown here at once.
            let id = format!("fav:{}", u.filehash);
            if !db.claim_sync(&format!("sticker:{}", u.filehash), u.timestamp.timestamp_millis()) {
                return true;
            }
            let act = &u.action;
            if act.is_favorite != Some(true) {
                let _ = db.remove_pending_sticker(&id);
                if db.delete_saved_sticker(&id).is_ok() {
                    let _ = app.emit("wa:stickers_updated", ());
                }
            } else if db.get_saved_sticker(&id).ok().flatten().is_none() {
                let mut st = wa::message::StickerMessage::default();
                st.url = act.url.clone();
                st.direct_path = act.direct_path.clone();
                st.media_key = act.media_key.clone();
                st.file_enc_sha256 = act.file_enc_sha256.clone();
                st.file_sha256 = BASE64.decode(&u.filehash).ok();
                st.file_length = act.file_length;
                st.mimetype = act.mimetype.clone().or_else(|| Some("image/webp".into()));
                st.height = act.height;
                st.width = act.width;
                st.is_lottie = act.is_lottie;
                let saved_at = u.timestamp.timestamp();
                if let Err(e) = db.add_pending_sticker(&id, &sticker_raw(st.clone()), saved_at) {
                    warn!("Could not queue a favorite sticker: {e}");
                }
                spawn_favorite_download(client, db, app, id, st, saved_at);
            }
        }
        _ => return false,
    }
    true
}

fn covered_until(range: Option<&MessageRange>, fallback: i64) -> i64 {
    range
        .and_then(|r| r.last_message_timestamp.max(r.last_system_message_timestamp))
        .map(normalize_unix_seconds)
        .unwrap_or(fallback)
}

fn clear_from_phone(
    db: &DataStore,
    app: &AppHandle,
    jid: &Jid,
    until: i64,
    keep_starred: bool,
    remove_chat: bool,
) {
    let chat = db.resolve_canonical_jid(&jid.to_non_ad_string());
    match db.clear_chat_until(&chat, until, keep_starred, remove_chat) {
        Ok(()) => {
            let _ = app.emit("wa:chat_cleared", &chat);
            let _ = app.emit("wa:chats_reloaded", ());
        }
        Err(e) => error!("Could not apply a chat cleared on the phone: {e}"),
    }
}

/// A message pinned or unpinned by anyone in the chat. Returns `true` when it was one.
pub(super) fn apply_message_pin(
    base: &wa::Message,
    chat_jid: &str,
    db: &DataStore,
    app: &AppHandle,
) -> bool {
    use wa::message::pin_in_chat_message::Type;
    let Some(pin) = base.pin_in_chat_message.as_option() else {
        return false;
    };
    let Some(target) = pin.key.as_option().and_then(|k| k.id.as_deref()) else {
        return true;
    };
    let current = db.ensure_direct_chat(chat_jid, None).ok().and_then(|c| c.pinned_message_id);
    let next = match pin.r#type {
        Some(Type::PinForAll) => Some(target),
        Some(Type::UnpinForAll) if current.as_deref() == Some(target) => None,
        _ => return true,
    };
    if let Ok(Some(chat)) = db.set_chat_pinned_message(chat_jid, next) {
        let _ = app.emit("wa:chat_updated", &chat);
    }
    true
}
