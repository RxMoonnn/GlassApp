//! Catching up with the phone: HD copies of a photo or video, messages an older version lost,
//! and the progress shown while WhatsApp delivers what arrived with the app closed.
use super::*;
use whatsapp_rust::waproto::whatsapp::message_association::AssociationType;

/// What a message sent alongside another one is for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Companion {
    /// The same photo or video in better quality.
    Hd,
    /// Another encoding, or the short video of a "live" photo: nothing to show.
    Extra,
}

/// WhatsApp sends some photos and videos twice, as one normal message and a linked copy that
/// must never appear on its own. Returns the message that copy belongs to.
pub(super) fn companion_of(msg: &wa::Message) -> Option<(String, Companion)> {
    let mut current = msg;
    for _ in 0..8 {
        if let Some(link) = current
            .message_context_info
            .as_option()
            .and_then(|info| info.message_association.as_option())
        {
            let kind = match link.association_type {
                Some(AssociationType::HD_VIDEO_DUAL_UPLOAD | AssociationType::HD_IMAGE_DUAL_UPLOAD) => {
                    Some(Companion::Hd)
                }
                Some(
                    AssociationType::MOTION_PHOTO
                    | AssociationType::HEVC_VIDEO_DUAL_UPLOAD
                    | AssociationType::AV1_VIDEO_DUAL_UPLOAD
                    | AssociationType::STREAMED_HD_VIDEO_DUAL_UPLOAD
                    | AssociationType::ORIGINAL_VIDEO_DUAL_UPLOAD
                    | AssociationType::ORIGINAL_IMAGE_DUAL_UPLOAD,
                ) => Some(Companion::Extra),
                _ => None,
            };
            let parent = link
                .parent_message_key
                .as_option()
                .and_then(|key| key.id.clone())
                .filter(|id| !id.is_empty());
            if let (Some(kind), Some(parent)) = (kind, parent) {
                return Some((parent, kind));
            }
        }
        let Some(next) = unwrap_once(current) else { break };
        current = next;
    }
    None
}

/// Keeps the HD copy with its message. The normal file stays as a fallback.
pub(super) fn store_companion(db: &DataStore, parent: &str, child: &str, kind: Companion, msg: &wa::Message) {
    if kind == Companion::Hd {
        if let Err(e) = db.save_hd_copy(parent, child, &ProtoMessage::encode_to_vec(msg)) {
            warn!("Could not keep an HD copy: {e}");
        }
    }
}

/// One-time clean-up of the copies stored as separate messages by earlier versions.
pub(super) fn merge_stored_companions(db: &DataStore) -> Result<usize> {
    let mut merges = Vec::new();
    for (chat, id, raw) in db.media_raw_messages()? {
        let Ok(msg) = wa::Message::decode_from_slice(&raw) else { continue };
        if let Some((parent, kind)) = companion_of(&msg) {
            merges.push((chat, id, parent, (kind == Companion::Hd).then_some(raw)));
        }
    }
    db.merge_companions(&merges)
}

/// The HD file of a photo or video, when WhatsApp still has it.
pub(super) async fn download_hd(client: &Arc<Client>, db: &DataStore, message_id: &str) -> Option<String> {
    let raw = db.hd_copy(message_id)?;
    let msg = wa::Message::decode_from_slice(&raw).ok()?;
    let base = unwrap_message_deep(&msg);
    if let Some(img) = base.image_message.as_option() {
        let mime = img.mimetype.as_deref().unwrap_or("image/jpeg");
        return try_download_data_url(Some(client), img, mime, MAX_ON_DEMAND_MEDIA_BYTES).await;
    }
    let vid = base.video_message.as_option()?;
    let mime = vid.mimetype.as_deref().unwrap_or("video/mp4");
    try_download_data_url(Some(client), vid, mime, MAX_ON_DEMAND_VIDEO_BYTES).await
}

/// Replaces a photo already in the chat with its HD copy once both are here.
pub(super) fn show_hd_photo(client: &Arc<Client>, db: &Arc<DataStore>, app: &AppHandle, chat: String, parent: String) {
    let (client, db, app) = (Arc::clone(client), Arc::clone(db), app.clone());
    tokio::spawn(async move {
        // The normal photo may still be downloading on another task.
        for _ in 0..20 {
            if db.message_exists(&chat, &parent) {
                break;
            }
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
        let small = db
            .hd_copy(&parent)
            .and_then(|raw| wa::Message::decode_from_slice(&raw).ok())
            .is_some_and(|msg| {
                unwrap_message_deep(&msg)
                    .image_message
                    .as_option()
                    .is_some_and(|img| img.file_length.unwrap_or(0) <= MAX_INLINE_MEDIA_BYTES)
            });
        if !small || !db.message_exists(&chat, &parent) {
            return;
        }
        if let Some(media) = download_hd(&client, &db, &parent).await {
            if let Ok(Some(updated)) = db.update_message_media(&chat, &parent, Some(&media), None) {
                let _ = app.emit("wa:message", &updated);
            }
        }
    });
}

const RECOVERY_META: &str = "recover_dropped_messages_v1";
static RECOVERY_RUNNING: AtomicBool = AtomicBool::new(false);

/// Versions before 0.2.0 dropped messages that arrived while the app was still connecting.
/// WhatsApp does not send them again, but their keys were kept, so the affected chats are
/// known. Each one is asked for once: every request shows a notice on the phone.
pub(super) fn recover_dropped_messages(client: &Arc<Client>, db: &Arc<DataStore>, session_db: PathBuf) {
    if db.get_meta(RECOVERY_META).as_deref() == Some("1") || RECOVERY_RUNNING.swap(true, Ordering::SeqCst) {
        return;
    }
    let (client, db) = (Arc::clone(client), Arc::clone(db));
    tokio::spawn(async move {
        // Let the pending messages arrive first, they are not missing.
        tokio::time::sleep(Duration::from_secs(45)).await;
        let look_db = Arc::clone(&db);
        let gaps = tokio::task::spawn_blocking(move || find_gaps(&look_db, &session_db)).await;
        let gaps = match gaps {
            Ok(Ok(gaps)) => gaps,
            other => {
                warn!("Could not look for dropped messages: {other:?}");
                RECOVERY_RUNNING.store(false, Ordering::SeqCst);
                return;
            }
        };
        let mut complete = true;
        for gap in gaps {
            let Ok(target) = gap.chat.parse::<Jid>() else { continue };
            let key = format!("dropped:{}", gap.chat);
            if db.sync_mark(&key).is_some() {
                continue;
            }
            match client
                .fetch_message_history(&target, &gap.anchor_id, gap.anchor_from_me, gap.anchor_ts, 100)
                .await
            {
                Ok(_) => {
                    info!("Asked the phone for {} dropped message(s) of one chat", gap.missing);
                    db.claim_sync(&key, gap.anchor_ts);
                }
                Err(e) => {
                    warn!("Could not ask for dropped messages: {e}");
                    complete = false;
                }
            }
            tokio::time::sleep(Duration::from_secs(3)).await;
        }
        if complete {
            let _ = db.set_meta(RECOVERY_META, "1");
        }
        RECOVERY_RUNNING.store(false, Ordering::SeqCst);
    });
}

#[derive(Debug)]
struct Gap {
    chat: String,
    missing: usize,
    anchor_id: String,
    anchor_from_me: bool,
    anchor_ts: i64,
}

fn find_gaps(db: &DataStore, session_db: &Path) -> Result<Vec<Gap>> {
    let conn = rusqlite::Connection::open_with_flags(
        session_db,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
    )?;
    let since = crate::db::now_secs() - 7 * 86_400;
    let mut stmt = conn.prepare(
        "SELECT DISTINCT chat, msg_id, message_ts FROM msg_secrets WHERE message_ts > ?1",
    )?;
    let rows = stmt.query_map([since], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, i64>(2)?))
    })?;
    let mut missing: HashMap<String, (usize, i64)> = HashMap::new();
    for (chat, id, ts) in rows.flatten() {
        if chat == "status@broadcast" || chat.ends_with("@newsletter") || db.knows_message(&id) {
            continue;
        }
        let entry = missing.entry(chat).or_default();
        entry.0 += 1;
        entry.1 = entry.1.max(ts);
    }
    let mut gaps: Vec<Gap> = missing
        .into_iter()
        // A single one is usually something that is not shown, like the header of an album.
        .filter(|(_, (count, _))| *count > 1)
        .map(|(chat, (missing, newest))| {
            let canonical = db.resolve_canonical_jid(&chat);
            let (anchor_id, anchor_from_me, anchor_ts) = db
                .first_message_after(&canonical, newest)
                .unwrap_or_else(|| (String::new(), false, crate::db::now_secs() + 60));
            Gap { chat, missing, anchor_id, anchor_from_me, anchor_ts }
        })
        .collect();
    gaps.sort_by(|a, b| b.missing.cmp(&a.missing));
    gaps.truncate(6);
    Ok(gaps)
}

/// Messages announced for this connection and how many were handled. Zero means idle.
static EXPECTED: AtomicUsize = AtomicUsize::new(0);
static HANDLED: AtomicUsize = AtomicUsize::new(0);

#[derive(Clone, serde::Serialize)]
struct CatchUpPayload {
    total: usize,
    handled: usize,
    done: bool,
}

fn report(app: &AppHandle, total: usize, handled: usize, done: bool) {
    let _ = app.emit("wa:catch_up", CatchUpPayload { total, handled: handled.min(total), done });
}

pub(super) fn catch_up_started(app: &AppHandle, messages: i32) {
    let total = usize::try_from(messages).unwrap_or(0);
    HANDLED.store(0, Ordering::SeqCst);
    EXPECTED.store(total, Ordering::SeqCst);
    report(app, total, 0, total == 0);
}

pub(super) fn catch_up_advanced(app: &AppHandle, messages: usize) {
    let total = EXPECTED.load(Ordering::SeqCst);
    if total == 0 {
        return;
    }
    let before = HANDLED.fetch_add(messages, Ordering::SeqCst);
    let now = before + messages;
    // About a hundred updates at most, however many messages there are.
    let step = (total / 100).max(1);
    if before / step != now / step {
        report(app, total, now, false);
    }
}

pub(super) fn catch_up_finished(app: &AppHandle) {
    let total = EXPECTED.swap(0, Ordering::SeqCst);
    report(app, total, total, true);
}

/// Preview, length and waveform carried by a message whose file may not be here yet.
#[derive(Debug, Default, Clone, serde::Serialize)]
pub struct MessageExtras {
    pub thumbnail: Option<String>,
    pub pages: Option<u32>,
    pub file_size: Option<u64>,
    pub seconds: Option<u32>,
    pub waveform: Option<Vec<u8>>,
}

pub fn message_extras(raw: &[u8]) -> MessageExtras {
    let mut out = MessageExtras::default();
    let Ok(msg) = wa::Message::decode_from_slice(raw) else { return out };
    let base = unwrap_message_deep(&msg);
    if let Some(doc) = base.document_message.as_option() {
        out.pages = doc.page_count.filter(|n| *n > 0);
        out.file_size = doc.file_length;
        out.thumbnail = doc
            .jpeg_thumbnail
            .as_deref()
            .filter(|b| !b.is_empty())
            .map(|b| encode_data_url("image/jpeg", b));
    } else if let Some(audio) = base.audio_message.as_option() {
        out.seconds = audio.seconds.filter(|n| *n > 0);
        out.file_size = audio.file_length;
        out.waveform = audio
            .waveform
            .as_deref()
            .filter(|w| w.iter().any(|v| *v > 0))
            .map(|w| w.iter().take(256).map(|v| (*v).min(100)).collect());
    }
    out
}

/// The larger preview image of a link, sent as a separate encrypted file.
pub(super) struct LinkThumb<'a>(pub &'a wa::message::ExtendedTextMessage);

impl Downloadable for LinkThumb<'_> {
    fn direct_path(&self) -> Option<&str> {
        self.0.thumbnail_direct_path.as_deref()
    }
    fn media_key(&self) -> Option<&[u8]> {
        self.0.media_key.as_deref()
    }
    fn file_enc_sha256(&self) -> Option<&[u8]> {
        self.0.thumbnail_enc_sha256.as_deref()
    }
    fn file_sha256(&self) -> Option<&[u8]> {
        self.0.thumbnail_sha256.as_deref()
    }
    fn file_length(&self) -> Option<u64> {
        None
    }
    fn app_info(&self) -> MediaType {
        MediaType::LinkThumbnail
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn photo(text: &str) -> wa::Message {
        let mut img = wa::message::ImageMessage::default();
        img.caption = Some(text.into());
        let mut msg = wa::Message::default();
        msg.image_message = img.into();
        msg
    }

    fn linked(kind: AssociationType, parent: &str) -> wa::Message {
        let mut key = wa::MessageKey::default();
        key.id = Some(parent.into());
        let mut link = wa::MessageAssociation::default();
        link.association_type = Some(kind);
        link.parent_message_key = key.into();
        let mut info = wa::MessageContextInfo::default();
        info.message_association = link.into();
        let mut wrapper = wa::message::FutureProofMessage::default();
        let mut inner = photo("hd");
        inner.message_context_info = info.into();
        wrapper.message = inner.into();
        let mut msg = wa::Message::default();
        msg.associated_child_message = wrapper.into();
        msg
    }

    #[test]
    fn copies_are_recognised_and_album_photos_are_not() {
        assert_eq!(
            companion_of(&linked(AssociationType::HD_IMAGE_DUAL_UPLOAD, "A")),
            Some(("A".into(), Companion::Hd))
        );
        assert_eq!(
            companion_of(&linked(AssociationType::MOTION_PHOTO, "A")),
            Some(("A".into(), Companion::Extra))
        );
        assert_eq!(companion_of(&linked(AssociationType::MEDIA_ALBUM, "A")), None);
        assert_eq!(companion_of(&photo("x")), None);
    }

    #[test]
    fn extras_come_from_the_message() {
        let mut audio = wa::message::AudioMessage::default();
        audio.seconds = Some(18);
        audio.waveform = Some(vec![0, 40, 200]);
        let mut msg = wa::Message::default();
        msg.audio_message = audio.into();
        let extras = message_extras(&ProtoMessage::encode_to_vec(&msg));
        assert_eq!(extras.seconds, Some(18));
        assert_eq!(extras.waveform, Some(vec![0, 40, 100]));
        assert!(message_extras(b"\xff\xff").thumbnail.is_none());
    }

    /// Dry run on a copy of a real folder: `GLASSAPP_COPY=... cargo test --lib real_ -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn real_data_dry_run() {
        let dir = PathBuf::from(std::env::var("GLASSAPP_COPY").unwrap());
        let db = DataStore::open(dir.join("glassapp_data.db")).unwrap();
        println!("self chat: {}", db.mark_self_chat_read().unwrap());
        println!("merged: {}", merge_stored_companions(&db).unwrap());
        println!("merged again: {}", merge_stored_companions(&db).unwrap());
        for gap in find_gaps(&db, &dir.join("wa_session.db")).unwrap() {
            println!("gap: missing={} anchor={} ts={}", gap.missing, !gap.anchor_id.is_empty(), gap.anchor_ts);
        }
        let start = std::time::Instant::now();
        let list = db.list_saved_stickers().unwrap();
        println!("stickers {} with audio {} in {:?}", list.len(), list.iter().filter(|s| s.has_audio).count(), start.elapsed());
    }
}
