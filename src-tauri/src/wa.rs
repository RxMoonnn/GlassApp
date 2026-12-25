mod catchup;
mod maintenance;
mod sync;
pub use catchup::{MessageExtras, message_extras};
use maintenance::{remove_session_files, start_backfills};
use crate::call_audio::CallAudio;
use crate::call_video::VideoLink;
use crate::db::DataStore;
use crate::vault::SessionDb;
use crate::models::{
    CallRecord, ChatMessage, ChatSummary, CommunityGroup, CommunitySummary, IncomingCallPayload,
    PresencePayload, QrPayload,
    ReceiptPayload, SavedSticker, SessionSnapshot, StatusItem, fallback_name_from_jid,
    hue_from_jid, is_bot_jid, is_channel_jid, is_fallback_name,
};
use anyhow::{Context, Result, anyhow};
use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use log::{debug, error, info, warn};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex as StdMutex, RwLock};
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use tokio::sync::{Mutex as AsyncMutex, Semaphore};
use whatsapp_rust::buffa::Message as ProtoMessage;
use whatsapp_rust::download::{ClientDownloadError, DownloadLimits, Downloadable, MediaType};
use whatsapp_rust::prelude::*;
use whatsapp_rust::store::{SqliteDatabase, SqliteDatabaseConfig};
use whatsapp_rust::types::call::IncomingCall;
use whatsapp_rust::types::message_ref::{MessageId, MessageRef};
use whatsapp_rust::upload::UploadOptions;
use whatsapp_rust::voip::{CallEvent, CallHandle};
use whatsapp_rust::{
    GroupHierarchy, SubgroupKind,
    MediaRetryResult, MediaReuploadRequest, ProfilePictureRequest, ProfilePictureTarget,
    ProfilePictureType,
};

const MAX_INLINE_MEDIA_BYTES: u64 = 6 * 1024 * 1024;
const MAX_INLINE_VIDEO_BYTES: u64 = 4 * 1024 * 1024;
const MAX_ON_DEMAND_MEDIA_BYTES: u64 = 16 * 1024 * 1024;
const MAX_ON_DEMAND_VIDEO_BYTES: u64 = 32 * 1024 * 1024;
const MAX_ON_DEMAND_DOCUMENT_BYTES: u64 = 32 * 1024 * 1024;

/// Leaves a missed call in its chat, which moves to the top like with a message.
fn note_missed_call(db: &Arc<DataStore>, app: &AppHandle, call_id: &str) {
    let (db, app, call_id) = (Arc::clone(db), app.clone(), call_id.to_string());
    tokio::spawn(async move {
        // The notice that it was answered on the phone can come right after the end of the call.
        tokio::time::sleep(Duration::from_secs(2)).await;
        let Some((chat_jid, is_video, timestamp)) = db.missed_call(&call_id) else { return };
        if db.message_exists(&chat_jid, &call_id) {
            return;
        }
        let text = if is_video { "Videollamada perdida" } else { "Llamada de voz perdida" };
        let msg = ChatMessage {
            id: call_id,
            chat_jid: chat_jid.clone(),
            sender_jid: chat_jid.clone(),
            sender_name: db.resolve_chat_title(&chat_jid),
            timestamp,
            kind: "call".to_string(),
            text: Some(text.to_string()),
            receipt_status: "sent".to_string(),
            ..Default::default()
        };
        if let Err(e) = db.upsert_message(&msg) {
            warn!("Could not store a missed call: {e}");
            return;
        }
        let chat = ChatSummary {
            jid: chat_jid.clone(),
            name: msg.sender_name.clone(),
            last_message: text.to_string(),
            timestamp,
            unread: 1,
            is_group: chat_jid.ends_with("@g.us"),
            avatar_hue: hue_from_jid(&chat_jid),
            ..Default::default()
        };
        match db.upsert_chat(&chat, false) {
            Ok(updated) => {
                let _ = app.emit("wa:message", &msg);
                let _ = app.emit("wa:chat_updated", &updated);
            }
            Err(e) => warn!("Could not move the chat of a missed call: {e}"),
        }
    });
}

/// Meta AI only answers messages that name the assistant they are for and carry a secret of their
/// own, which its answer is encrypted with. Any other message stays as it is.
fn for_recipient(jid: &Jid, mut msg: wa::Message) -> wa::Message {
    if !is_bot_jid(&jid.to_string()) {
        return msg;
    }
    let mut context = msg.message_context_info.as_option().cloned().unwrap_or_default();
    if context.message_secret.is_none() {
        context.message_secret = Some(wacore::reporting_token::generate_message_secret().to_vec());
    }
    if context.bot_metadata.as_option().is_none() {
        let mut bot = wa::BotMetadata::default();
        bot.persona_id = Some("867051314767696$760019659443059".to_string());
        context.bot_metadata = bot.into();
    }
    msg.message_context_info = context.into();
    msg
}

/// Meta AI writes its answer in parts, and each one replaces the previous. Returns the id of the
/// answer this part belongs to and the text it brings, or `None` for a message of its own.
fn bot_answer_part(message: &wa::Message, edit_target: Option<&str>) -> Option<(String, wa::Message)> {
    let base = unwrap_message_deep(message);
    if let Some(edit) = base.protocol_message.as_option() {
        if edit.r#type != Some(wa::message::protocol_message::Type::MESSAGE_EDIT) {
            return None;
        }
        let named = edit.key.as_option().and_then(|k| k.id.as_deref());
        let id = named.or(edit_target).map(str::trim).filter(|s| !s.is_empty())?;
        return Some((id.to_string(), edit.edited_message.as_option()?.clone()));
    }
    let id = edit_target.map(str::trim).filter(|s| !s.is_empty())?;
    Some((id.to_string(), message.clone()))
}

fn is_own_account(client: &Client, jid: &Jid) -> bool {
    [client.pn(), client.lid()]
        .into_iter()
        .flatten()
        .any(|own| own.user == jid.user && own.server == jid.server)
}

/// The status this message asks to delete.
fn deleted_status(msg: &wa::Message) -> Option<String> {
    let notice = unwrap_message_deep(msg).protocol_message.as_option()?;
    if notice.r#type != Some(wa::message::protocol_message::Type::REVOKE) {
        return None;
    }
    let id = notice.key.as_option()?.id.as_deref()?.trim();
    (!id.is_empty()).then(|| id.to_string())
}

/// Tells the interface when the other person mutes or unmutes. The library acknowledges that notice
/// but does not report it, so it is read from the notice itself.
struct PeerMute {
    app: AppHandle,
    call_id: String,
}

fn peer_mute(node: &whatsapp_rust::wacore_binary::NodeRef<'_>, call_id: &str) -> Option<bool> {
    let notice = node.get_optional_child("mute_v2")?;
    if notice.attrs().optional_string("call-id")? != call_id {
        return None;
    }
    match notice.attrs().optional_string("mute-state")?.as_ref() {
        "1" => Some(true),
        "0" => Some(false),
        _ => None,
    }
}

impl whatsapp_rust::types::events::EventHandler for PeerMute {
    fn handle_event(&self, event: Arc<Event>) {
        let Event::RawNode(node) = &*event else { return };
        if node.tag() != "call" {
            return;
        }
        if let Some(muted) = peer_mute(node.get(), &self.call_id) {
            let state = if muted { "muted" } else { "unmuted" };
            let _ = self.app.emit(
                "wa:call_video",
                CallVideoPayload { call_id: self.call_id.clone(), state },
            );
        }
    }
}

/// Normalize a Unix timestamp to seconds (WhatsApp `HistorySyncOnDemandRequest` expects Unix seconds).
fn normalize_unix_seconds(ts: i64) -> i64 {
    if ts > 10_000_000_000 {
        ts / 1000
    } else {
        ts
    }
}

fn format_chat_preview(preview: &str, from_me: bool) -> String {
    if from_me && !preview.is_empty() && !preview.starts_with("Tú: ") {
        format!("Tú: {preview}")
    } else {
        preview.to_string()
    }
}

#[derive(Clone, serde::Serialize)]
struct CallStatePayload {
    call_id: String,
    state: &'static str,
    message: Option<String>,
}

#[derive(Clone, serde::Serialize)]
struct CallVideoPayload {
    call_id: String,
    /// "on" | "off" | "request" | "cancelled" | "declined" | "keyframe"
    state: &'static str,
}

pub struct WhatsAppManager {
    call_links: Arc<StdMutex<HashMap<String, Arc<VideoLink>>>>,
    mute_turn: AsyncMutex<()>,
    app: AppHandle,
    db: Arc<DataStore>,
    session_db: SessionDb,
    snapshot: Arc<RwLock<SessionSnapshot>>,
    lifecycle: AsyncMutex<()>,
    bot_handle: AsyncMutex<Option<BotHandle>>,
    client: AsyncMutex<Option<Arc<Client>>>,
    metadata_sync_running: Arc<AtomicBool>,
    pending_incoming_calls: Arc<StdMutex<HashMap<String, IncomingCall>>>,
    active_calls: Arc<StdMutex<HashMap<String, (Jid, Jid)>>>,
    active_call_handles: Arc<AsyncMutex<HashMap<String, CallHandle>>>,
    call_audio: Arc<StdMutex<HashMap<String, CallAudio>>>,
}

impl WhatsAppManager {
    pub fn new(app: AppHandle, db: Arc<DataStore>, session_db: SessionDb) -> Self {
        Self {
            app,
            db,
            session_db,
            snapshot: Arc::new(RwLock::new(SessionSnapshot::default())),
            lifecycle: AsyncMutex::new(()),
            bot_handle: AsyncMutex::new(None),
            client: AsyncMutex::new(None),
            metadata_sync_running: Arc::new(AtomicBool::new(false)),
            pending_incoming_calls: Arc::new(StdMutex::new(HashMap::new())),
            active_calls: Arc::new(StdMutex::new(HashMap::new())),
            active_call_handles: Arc::new(AsyncMutex::new(HashMap::new())),
            call_audio: Arc::new(StdMutex::new(HashMap::new())),
            call_links: Arc::new(StdMutex::new(HashMap::new())),
            mute_turn: AsyncMutex::new(()),
        }
    }

    /// Release the audio devices of a call, if it still holds them.
    fn stop_call_audio(&self, call_id: &str) {
        let audio = self
            .call_audio
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(call_id);
        drop(audio);
    }

    pub async fn call_handle(&self, call_id: &str) -> Option<CallHandle> {
        self.active_call_handles.lock().await.get(call_id).cloned()
    }

    pub fn call_video(&self, call_id: &str) -> Option<Arc<VideoLink>> {
        self.call_links
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(call_id)
            .cloned()
    }

    fn set_mic(&self, call_id: &str, muted: bool) -> Result<()> {
        self.call_audio
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(call_id)
            .ok_or_else(|| anyhow!("No active call audio for {call_id}"))?
            .set_mic_muted(muted);
        Ok(())
    }

    /// Moves every call in progress to another microphone or speaker.
    pub fn switch_call_audio(
        &self,
        input: bool,
        id: &str,
    ) -> Vec<async_channel::Receiver<Result<(), String>>> {
        self.call_audio
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .values()
            .map(|audio| audio.switch(input, id.to_string()))
            .collect()
    }

    /// Mutes here and tells the other phone. The microphone never opens while the other phone
    /// still shows it muted.
    pub async fn set_call_muted(&self, call_id: &str, muted: bool) -> Result<()> {
        // Two quick presses must reach the other phone in the order they were made.
        let _turn = self.mute_turn.lock().await;
        if muted {
            self.set_mic(call_id, true)?;
        }
        if let Some(handle) = self.call_handle(call_id).await {
            tokio::time::timeout(Duration::from_secs(4), handle.set_muted(muted))
                .await
                .map_err(|_| anyhow!("The mute notice was not sent in time"))??;
        }
        if !muted {
            self.set_mic(call_id, false)?;
        }
        Ok(())
    }

    pub fn call_level(&self, call_id: &str) -> f32 {
        self.call_audio
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(call_id)
            .map_or(0.0, CallAudio::level)
    }

    /// Follow a call's media events: tell the UI when audio is flowing or failed, and free the
    /// audio devices once the call's media closes.
    fn watch_call_events(
        &self,
        client: &Arc<Client>,
        handle: &CallHandle,
        call_id: String,
        link: Arc<VideoLink>,
    ) {
        let raw_nodes = client.acquire_raw_node_forwarding();
        let peer_mute = client.subscribe(
            whatsapp_rust::types::events::EventInterest::of(&[EventKind::RawNode]),
            Arc::new(PeerMute { app: self.app.clone(), call_id: call_id.clone() }),
        );
        let Some(mut events) = handle.take_events() else {
            warn!("Call {call_id}: event stream already taken");
            return;
        };
        let app = self.app.clone();
        let call_audio = Arc::clone(&self.call_audio);
        let handles = Arc::clone(&self.active_call_handles);
        let links = Arc::clone(&self.call_links);
        links
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(call_id.clone(), Arc::clone(&link));
        tokio::spawn(async move {
            let _until_the_end = (raw_nodes, peer_mute);
            let emit_video = |state: &'static str| {
                let _ = app.emit(
                    "wa:call_video",
                    CallVideoPayload { call_id: call_id.clone(), state },
                );
            };
            let emit_state = |state: &'static str, message: Option<String>| {
                let _ = app.emit(
                    "wa:call_state",
                    CallStatePayload {
                        call_id: call_id.clone(),
                        state,
                        message,
                    },
                );
            };
            // Without audio there is no call: hang up, or the other phone keeps waiting.
            let hang_up = async || {
                let handle = handles.lock().await.remove(&call_id);
                if let Some(handle) = handle {
                    let _ = handle.terminate().await;
                    let _ = app.emit("wa:calls_updated", ());
                }
            };
            while let Ok(event) = events.recv().await {
                match event {
                    CallEvent::MediaConnected => {
                        emit_state("connected", None);
                        // Muted while it rang: nobody had answered yet to be told.
                        let muted = call_audio
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .get(&call_id)
                            .is_some_and(CallAudio::mic_muted);
                        let handle = handles.lock().await.get(&call_id).cloned();
                        if let Some(handle) = handle.filter(|_| muted) {
                            if let Err(e) = handle.set_muted(true).await {
                                warn!("Call {call_id}: could not announce the mute: {e}");
                            }
                        }
                    }
                    CallEvent::PeerVideoStateChanged { state, upgrade_token, .. } => {
                        if let Some(word) = link.peer_changed(state, upgrade_token) {
                            emit_video(word);
                        }
                    }
                    CallEvent::VideoKeyframeNeeded => emit_video("keyframe"),
                    CallEvent::MediaSetupFailed(reason) => {
                        warn!("Call {call_id}: media setup failed: {reason}");
                        emit_state(
                            "failed",
                            Some("No se pudo establecer el audio de la llamada".into()),
                        );
                        hang_up().await;
                    }
                    CallEvent::RelayAllocateFailed(code) => {
                        warn!("Call {call_id}: relay allocation failed ({code})");
                        emit_state("failed", Some("No se pudo conectar con el servidor de llamadas".into()));
                        hang_up().await;
                    }
                    CallEvent::RelayAllocateTimedOut | CallEvent::RelayReconnectTimedOut => {
                        warn!("Call {call_id}: relay timed out");
                        emit_state("failed", Some("Se perdió la conexión de la llamada".into()));
                        hang_up().await;
                    }
                    CallEvent::Closed(reason) => {
                        info!("Call {call_id}: media closed ({reason:?})");
                        break;
                    }
                    _ => {}
                }
            }
            let audio = call_audio
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&call_id);
            drop(audio);
            links
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&call_id);
            let was_active = handles.lock().await.remove(&call_id).is_some();
            if was_active {
                let _ = app.emit("wa:call_ended", &call_id);
                let _ = app.emit("wa:calls_updated", ());
            }
        });
    }

    pub fn snapshot(&self) -> SessionSnapshot {
        self.snapshot
            .read()
            .expect("snapshot lock poisoned")
            .clone()
    }

    fn update_snapshot(&self, f: impl FnOnce(&mut SessionSnapshot)) -> SessionSnapshot {
        update_snapshot_and_emit(&self.app, &self.snapshot, f)
    }

    pub async fn start(&self) -> Result<SessionSnapshot> {
        let _guard = self.lifecycle.lock().await;
        if let Some(mode) = self.db.pending_logout()? {
            if self.bot_handle.lock().await.is_some() {
                // A fresh process cannot inherit background synchronizers from the old account.
                self.app.request_restart();
                return Ok(self.snapshot());
            }
            remove_session_files(&self.session_db.path).await?;
            self.db.finish_logout(mode.starts_with("erase"))?;
            if mode.ends_with("-unconfirmed") {
                return Err(anyhow!("Sesión local cerrada. Verifica la desvinculación en Dispositivos vinculados del teléfono y pulsa Reintentar."));
            }
        }

        {
            let guard = self.bot_handle.lock().await;
            if guard.is_some() {
                if self.snapshot().status == "disconnected" {
                    self.app.request_restart();
                }
                return Ok(self.snapshot());
            }
        }

        if let Some(parent) = self.session_db.path.parent() {
            std::fs::create_dir_all(parent).with_context(|| {
                format!("failed to create session directory {}", parent.display())
            })?;
        }

        self.update_snapshot(|s| {
            s.status = "connecting".to_string();
            s.error = None;
        });

        let store = match open_session_store(&self.session_db).await {
            Ok(store) => store,
            Err(e) => {
                let msg = format!("Failed to open WhatsApp session store: {e}");
                self.update_snapshot(|s| {
                    s.status = "disconnected".to_string();
                    s.error = Some(msg.clone());
                });
                return Err(anyhow!(msg));
            }
        };

        let app_handle = self.app.clone();
        let db = Arc::clone(&self.db);
        let snapshot_arc = Arc::clone(&self.snapshot);
        let sync_flag = Arc::clone(&self.metadata_sync_running);
        let session_db = self.session_db.clone();
        let pending_incoming_calls = Arc::clone(&self.pending_incoming_calls);
        let active_calls = Arc::clone(&self.active_calls);
        let active_call_handles = Arc::clone(&self.active_call_handles);
        let call_audio = Arc::clone(&self.call_audio);

        let interests = [
            EventKind::PairingQrCode,
            EventKind::PairSuccess,
            EventKind::Connected,
            EventKind::Disconnected,
            EventKind::LoggedOut,
            EventKind::Messages,
            EventKind::Receipt,
            EventKind::HistorySync,
            EventKind::ContactUpdate,
            EventKind::PinUpdate,
            EventKind::MuteUpdate,
            EventKind::ArchiveUpdate,
            EventKind::MarkChatAsReadUpdate,
            EventKind::DeleteMessageForMeUpdate,
            EventKind::FavoriteStickerUpdate,
            EventKind::RemoveRecentStickerUpdate,
            EventKind::FavoritesUpdate,
            EventKind::StarUpdate,
            EventKind::ClearChatUpdate,
            EventKind::DeleteChatUpdate,
            EventKind::UserStatusMuteUpdate,
            EventKind::PictureUpdate,
            EventKind::Presence,
            EventKind::ChatPresence,
            EventKind::CallLogSync,
            EventKind::CallLogHistory,
            EventKind::IncomingCall,
            EventKind::MissedCall,
            EventKind::CallEndedElsewhere,
            EventKind::OfflineSyncPreview,
            EventKind::OfflineSyncCompleted,
            EventKind::OfflineSyncInterrupted,
        ];

        // Link as the Windows desktop client does: ask the phone for a full history
        // backfill (up to a year) at pairing instead of the recent-only sync a browser
        // gets. Messages from before a chat moved to LID addressing can only arrive this
        // way: the phone does not serve them on demand. Applies only to a new link.
        let device_props = wacore::store::DevicePropsOverride::new()
            .with_os("GlassApp")
            .with_platform_type(wa::device_props::PlatformType::UWP)
            .with_require_full_sync(true)
            .with_history_sync_config({
                let mut cfg = wacore::store::device::default_history_sync_config();
                cfg.full_sync_days_limit = Some(365);
                cfg.on_demand_ready = Some(true);
                cfg.complete_on_demand_ready = Some(true);
                cfg
            });

        let bot = match Bot::builder()
            .with_backend(store)
            .with_device_props(device_props)
            // The default queue holds 256 events and drops the rest, which are not sent again:
            // too few for everything that arrives after a day with the app closed.
            .with_event_delivery(whatsapp_rust::bot::EventDelivery::BoundedConcurrent {
                capacity: 50_000,
                max_concurrency: 16,
            })
            .on_event_for(&interests, move |event, client| {
                let app = app_handle.clone();
                let db = Arc::clone(&db);
                let snapshot = Arc::clone(&snapshot_arc);
                let sync_flag = Arc::clone(&sync_flag);
                let session_db = session_db.clone();
                let pending_incoming_calls = Arc::clone(&pending_incoming_calls);
                let active_calls = Arc::clone(&active_calls);
                let active_call_handles = Arc::clone(&active_call_handles);
                let call_audio = Arc::clone(&call_audio);
                async move {
                    handle_wa_event(
                        event,
                        client,
                        app,
                        db,
                        snapshot,
                        sync_flag,
                        session_db,
                        pending_incoming_calls,
                        active_calls,
                        active_call_handles,
                        call_audio,
                    )
                    .await;
                }
            })
            .build()
            .await
        {
            Ok(b) => b,
            Err(e) => {
                let msg = format!("Failed to initialize WhatsApp client: {e}");
                self.update_snapshot(|s| {
                    s.status = "disconnected".to_string();
                    s.error = Some(msg.clone());
                });
                return Err(anyhow!(msg));
            }
        };

        let client = bot.client();
        let handle = bot.spawn();

        *self.client.lock().await = Some(client);
        *self.bot_handle.lock().await = Some(handle);

        info!("GlassApp WhatsApp session started");
        Ok(self.snapshot())
    }

    pub async fn send_text(
        &self,
        chat_jid: String,
        text: String,
        quoted_id: Option<String>,
    ) -> Result<ChatMessage> {
        let trimmed = text.trim();
        if trimmed.is_empty() {
            return Err(anyhow!("Message text cannot be empty"));
        }

        let client = {
            let guard = self.client.lock().await;
            guard
                .as_ref()
                .cloned()
                .ok_or_else(|| anyhow!("WhatsApp session is not running"))?
        };

        let jid: Jid = chat_jid
            .parse()
            .map_err(|e| anyhow!("Invalid recipient JID '{chat_jid}': {e}"))?;

        let clean_quoted_id = quoted_id
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        let (proto_msg, local_quoted_id, local_quoted_sender, local_quoted_text) =
            if let Some(qid) = clean_quoted_id {
                let quoted_row = self.db.get_message_by_id(&qid)?;
                let mut ctx = wa::ContextInfo::default();
                ctx.stanza_id = Some(qid.clone());

                let (q_sender, q_text) = if let Some(q) = quoted_row {
                    if !q.from_me && !q.sender_jid.is_empty() && q.sender_jid != "me" {
                        ctx.participant = Some(q.sender_jid.clone());
                    }
                    let preview = q
                        .text
                        .clone()
                        .filter(|s| !s.is_empty())
                        .unwrap_or_else(|| preview_for_message(&q));
                    let mut quoted_proto = wa::Message::default();
                    quoted_proto.conversation = Some(preview.clone());
                    ctx.quoted_message = quoted_proto.into();
                    (Some(q.sender_name), Some(preview))
                } else {
                    (None, None)
                };

                let mut ext = wa::message::ExtendedTextMessage::default();
                ext.text = Some(trimmed.to_string());
                ext.context_info = ctx.into();

                let mut msg_proto = wa::Message::default();
                msg_proto.extended_text_message = ext.into();
                (msg_proto, Some(qid), q_sender, q_text)
            } else {
                (wa::Message::text(trimmed), None, None, None)
            };

        let send_res = client
            .send_message(jid.clone(), for_recipient(&jid, proto_msg))
            .await
            .map_err(|e| anyhow!("Failed to send WhatsApp message: {e}"))?;

        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0);

        let self_jid = client
            .pn()
            .map(|j| j.to_string())
            .unwrap_or_else(|| "me".to_string());
        let self_name = {
            let pn = client.push_name();
            if pn.is_empty() {
                "You".to_string()
            } else {
                pn
            }
        };

        let msg = ChatMessage {
            id: send_res.message_id.to_string(),
            chat_jid: chat_jid.clone(),
            sender_jid: self_jid,
            sender_name: self_name,
            from_me: true,
            timestamp: now,
            kind: "text".to_string(),
            text: Some(trimmed.to_string()),
            media_data_url: None,
            audio_data_url: None,
            mime: None,
            file_name: None,
            starred: false,
            buttons: None,
            quoted_id: local_quoted_id,
            quoted_sender: local_quoted_sender,
            quoted_text: local_quoted_text,
            receipt_status: "sent".to_string(),
            edited: false,
            revoked: false,
            forwarded: false,
            reactions: Vec::new(),
            mentions: None,
            link_title: None,
            link_description: None,
            link_url: None,
        };

        self.db.upsert_message(&msg)?;

        let resolved_chat_name = self.db.resolve_chat_title(&chat_jid);

        let summary = self.db.upsert_chat(
            &ChatSummary {
                jid: chat_jid.clone(),
                name: resolved_chat_name,
                last_message: format_chat_preview(trimmed, true),
                timestamp: now,
                unread: 0,
                is_group: chat_jid.ends_with("@g.us"),
                is_channel: is_channel_jid(&chat_jid),
                pinned: false,
                muted: false,
                archived: false,
                avatar_hue: hue_from_jid(&chat_jid),
                avatar_url: None,
                favorite: false,
                blocked: false,
                pinned_message_id: None,
                last_status: None,
            },
            true,
        )?;

        let _ = self.app.emit("wa:message", &msg);
        let _ = self.app.emit("wa:chat_updated", &summary);

        Ok(msg)
    }

    pub async fn send_reaction(
        &self,
        chat_jid: String,
        message_id: String,
        emoji: String,
    ) -> Result<()> {
        let client = {
            let guard = self.client.lock().await;
            guard
                .as_ref()
                .cloned()
                .ok_or_else(|| anyhow!("WhatsApp session is not running"))?
        };

        let jid: Jid = chat_jid
            .parse()
            .map_err(|e| anyhow!("Invalid recipient JID '{chat_jid}': {e}"))?;

        let target = self.db.get_message_by_id(&message_id).ok().flatten();
        let target_from_me = target.as_ref().map(|m| m.from_me).unwrap_or(false);
        let participant = if chat_jid.ends_with("@g.us") {
            target
                .as_ref()
                .filter(|m| !m.from_me && !m.sender_jid.is_empty() && m.sender_jid != "me")
                .map(|m| m.sender_jid.clone())
        } else {
            None
        };

        let now_secs = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0);
        let now_ms = now_secs * 1000;

        let mut key = wa::MessageKey::default();
        key.remote_jid = Some(chat_jid.clone());
        key.from_me = Some(target_from_me);
        key.id = Some(message_id.clone());
        key.participant = participant;

        let mut reaction = wa::message::ReactionMessage::default();
        reaction.key = key.into();
        reaction.text = Some(emoji.clone());
        reaction.sender_timestamp_ms = Some(now_ms);

        let mut proto_msg = wa::Message::default();
        proto_msg.reaction_message = reaction.into();

        client
            .send_message(jid.clone(), for_recipient(&jid, proto_msg))
            .await
            .map_err(|e| anyhow!("Failed to send WhatsApp reaction: {e}"))?;

        let self_jid = client
            .pn()
            .map(|j| j.to_string())
            .unwrap_or_else(|| "me".to_string());
        let self_name = {
            let pn = client.push_name();
            if pn.is_empty() {
                "Tú".to_string()
            } else {
                pn
            }
        };
        let canonical_chat = self.db.resolve_canonical_jid(&chat_jid);
        if let Err(e) = self.db.upsert_reaction(
            &canonical_chat,
            &message_id,
            &self_jid,
            &self_name,
            true,
            &emoji,
            now_secs,
        ) {
            warn!("Failed to persist own reaction on {message_id}: {e}");
        }
        if let Ok(Some(updated)) = self
            .db
            .get_message_by_chat_and_id(&canonical_chat, &message_id)
            .or_else(|_| self.db.get_message_by_id(&message_id))
        {
            let _ = self.app.emit("wa:message", &updated);
        }

        Ok(())
    }

    pub async fn edit_message(
        &self,
        chat_jid: String,
        message_id: String,
        new_text: String,
    ) -> Result<ChatMessage> {
        let trimmed = new_text.trim();
        if trimmed.is_empty() {
            return Err(anyhow!("Edited message text cannot be empty"));
        }

        let client = {
            let guard = self.client.lock().await;
            guard
                .as_ref()
                .cloned()
                .ok_or_else(|| anyhow!("WhatsApp session is not running"))?
        };

        let jid: Jid = chat_jid
            .parse()
            .map_err(|e| anyhow!("Invalid chat JID '{chat_jid}': {e}"))?;

        client
            .edit_message_raw(
                jid,
                message_id.clone(),
                wa::Message::text(trimmed),
                whatsapp_rust::EditOptions::default(),
            )
            .await
            .map_err(|e| anyhow!("Failed to edit WhatsApp message: {e}"))?;

        let canonical_chat = self.db.resolve_canonical_jid(&chat_jid);
        let updated = self
            .db
            .apply_message_edit(&canonical_chat, &message_id, trimmed)?
            .ok_or_else(|| anyhow!("Message {message_id} not found in database"))?;

        let _ = self.app.emit("wa:message", &updated);
        Ok(updated)
    }

    pub async fn revoke_message(
        &self,
        chat_jid: String,
        message_id: String,
        for_everyone: bool,
    ) -> Result<()> {
        let canonical_chat = self.db.resolve_canonical_jid(&chat_jid);

        if !for_everyone {
            self.sync_delete_message_for_me(&chat_jid, &message_id).await.map_err(|e| anyhow!(e))?;
            self.db.delete_message_local(&canonical_chat, &message_id)?;
            return Ok(());
        }

        let client = {
            let guard = self.client.lock().await;
            guard
                .as_ref()
                .cloned()
                .ok_or_else(|| anyhow!("WhatsApp session is not running"))?
        };

        let jid: Jid = chat_jid
            .parse()
            .map_err(|e| anyhow!("Invalid chat JID '{chat_jid}': {e}"))?;

        let target = self
            .db
            .get_message_by_chat_and_id(&canonical_chat, &message_id)
            .ok()
            .flatten()
            .or_else(|| self.db.get_message_by_id(&message_id).ok().flatten());

        let revoke_type = match target {
            Some(ref m) if !m.from_me && chat_jid.ends_with("@g.us") => {
                let sender: Jid = m
                    .sender_jid
                    .parse()
                    .map_err(|e| anyhow!("Invalid sender JID '{}': {e}", m.sender_jid))?;
                whatsapp_rust::send::RevokeType::Admin {
                    original_sender: sender,
                }
            }
            _ => whatsapp_rust::send::RevokeType::Sender,
        };

        client
            .revoke_message_raw(jid, message_id.clone(), revoke_type)
            .await
            .map_err(|e| anyhow!("Failed to revoke WhatsApp message: {e}"))?;

        if let Some(updated) = self.db.mark_message_revoked(&canonical_chat, &message_id)? {
            let _ = self.app.emit("wa:message", &updated);
        }

        Ok(())
    }

    pub async fn send_voice_note(
        &self,
        chat_jid: String,
        mime: String,
        data_base64: String,
        duration_secs: u32,
    ) -> std::result::Result<ChatMessage, String> {
        let client = {
            let guard = self.client.lock().await;
            guard
                .as_ref()
                .cloned()
                .ok_or_else(|| "WhatsApp session is not running".to_string())?
        };

        let jid: Jid = chat_jid
            .parse()
            .map_err(|e| format!("Invalid recipient JID '{chat_jid}': {e}"))?;

        let b64_payload = match data_base64.split_once(";base64,") {
            Some((_, rest)) if data_base64.starts_with("data:") => rest,
            _ => data_base64.as_str(),
        }
        .trim();

        let bytes = crate::downloads::decode_limited(b64_payload, 25 * 1024 * 1024)?;
        if bytes.is_empty() {
            return Err("Voice note payload cannot be empty".to_string());
        }

        let clean_mime = {
            let m = mime.trim();
            if m.is_empty() {
                "audio/ogg; codecs=opus"
            } else {
                m
            }
        };

        let upload = client
            .upload(bytes.clone(), MediaType::Audio, UploadOptions::default())
            .await
            .map_err(|e| format!("Failed to upload voice note to WhatsApp: {e}"))?;

        let mut aud = wa::message::AudioMessage::default();
        aud.url = Some(upload.url);
        aud.direct_path = Some(upload.direct_path);
        aud.media_key = Some(upload.media_key.to_vec());
        aud.file_enc_sha256 = Some(upload.file_enc_sha256.to_vec());
        aud.file_sha256 = Some(upload.file_sha256.to_vec());
        aud.file_length = Some(upload.file_length);
        aud.media_key_timestamp = Some(upload.media_key_timestamp);
        aud.streaming_sidecar = upload.streaming_sidecar;
        aud.mimetype = Some(clean_mime.to_string());
        aud.ptt = Some(true);
        aud.seconds = Some(duration_secs);

        let mut proto_msg = wa::Message::default();
        proto_msg.audio_message = aud.into();

        let raw_proto = ProtoMessage::encode_to_vec(&proto_msg);

        let send_res = client
            .send_message(jid.clone(), for_recipient(&jid, proto_msg))
            .await
            .map_err(|e| format!("Failed to send WhatsApp voice note: {e}"))?;

        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0);

        let self_jid = client
            .pn()
            .map(|j| j.to_string())
            .unwrap_or_else(|| "me".to_string());
        let self_name = {
            let pn = client.push_name();
            if pn.is_empty() {
                "You".to_string()
            } else {
                pn
            }
        };

        let data_url = encode_data_url(clean_mime, &bytes);

        let msg = ChatMessage {
            id: send_res.message_id.to_string(),
            chat_jid: chat_jid.clone(),
            sender_jid: self_jid,
            sender_name: self_name,
            from_me: true,
            timestamp: now,
            kind: "audio".to_string(),
            text: None,
            media_data_url: None,
            audio_data_url: Some(data_url),
            mime: Some(clean_mime.to_string()),
            file_name: None,
            starred: false,
            buttons: None,
            quoted_id: None,
            quoted_sender: None,
            quoted_text: None,
            receipt_status: "sent".to_string(),
            edited: false,
            revoked: false,
            forwarded: false,
            reactions: Vec::new(),
            mentions: None,
            link_title: None,
            link_description: None,
            link_url: None,
        };

        self.db.upsert_message(&msg).map_err(|e| e.to_string())?;
        if !raw_proto.is_empty() {
            if let Err(e) = self.db.save_message_raw(&chat_jid, &msg.id, &raw_proto) {
                debug!("Failed to store raw_proto for sent voice note {}: {e}", msg.id);
            }
        }

        let resolved_chat_name = self.db.resolve_chat_title(&chat_jid);
        let summary = self
            .db
            .upsert_chat(
                &ChatSummary {
                    jid: chat_jid.clone(),
                    name: resolved_chat_name,
                    last_message: format_chat_preview("Nota de voz", true),
                    timestamp: now,
                    unread: 0,
                    is_group: chat_jid.ends_with("@g.us"),
                    is_channel: is_channel_jid(&chat_jid),
                    pinned: false,
                    muted: false,
                    archived: false,
                    avatar_hue: hue_from_jid(&chat_jid),
                    avatar_url: None,
                    favorite: false,
                    blocked: false,
                    pinned_message_id: None,
                    last_status: None,
                },
                true,
            )
            .map_err(|e| e.to_string())?;

        let _ = self.app.emit("wa:message", &msg);
        let _ = self.app.emit("wa:chat_updated", &summary);

        Ok(msg)
    }

    pub async fn send_file(
        &self,
        chat_jid: &str,
        file_name: &str,
        mime: &str,
        data_base64: &str,
        caption: Option<&str>,
    ) -> Result<ChatMessage> {
        anyhow::ensure!(!is_channel_jid(chat_jid), "No puedes adjuntar archivos a un canal de solo lectura");
        let client = {
            let guard = self.client.lock().await;
            guard
                .as_ref()
                .cloned()
                .ok_or_else(|| anyhow!("WhatsApp session is not running"))?
        };

        let jid: Jid = chat_jid
            .parse()
            .map_err(|e| anyhow!("Invalid recipient JID '{chat_jid}': {e}"))?;

        let b64_payload = match data_base64.split_once(";base64,") {
            Some((_, rest)) if data_base64.starts_with("data:") => rest,
            _ => data_base64,
        }
        .trim();

        let bytes = crate::downloads::decode_limited(b64_payload, 25 * 1024 * 1024).map_err(anyhow::Error::msg)?;
        if bytes.is_empty() {
            return Err(anyhow!("File payload cannot be empty"));
        }

        let clean_mime = {
            let m = mime.split(';').next().unwrap_or(mime).trim();
            if m.is_empty() {
                "application/octet-stream"
            } else {
                m
            }
        };
        let clean_caption = caption
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        let clean_file_name = {
            let f = file_name.trim();
            if f.is_empty() { "file" } else { f }
        };

        let (media_type, kind) = if clean_mime.starts_with("image/") {
            (MediaType::Image, "image")
        } else if clean_mime.starts_with("video/") {
            (MediaType::Video, "video")
        } else if clean_mime.starts_with("audio/") && clean_caption.is_none() {
            (MediaType::Audio, "audio")
        } else {
            (MediaType::Document, "document")
        };

        let upload = client
            .upload(bytes.clone(), media_type, UploadOptions::default())
            .await
            .map_err(|e| anyhow!("Failed to upload media to WhatsApp: {e}"))?;

        let mut proto_msg = wa::Message::default();
        match media_type {
            MediaType::Image => {
                let mut img = wa::message::ImageMessage::default();
                img.url = Some(upload.url);
                img.direct_path = Some(upload.direct_path);
                img.media_key = Some(upload.media_key.to_vec());
                img.file_sha256 = Some(upload.file_sha256.to_vec());
                img.file_enc_sha256 = Some(upload.file_enc_sha256.to_vec());
                img.file_length = Some(upload.file_length);
                img.media_key_timestamp = Some(upload.media_key_timestamp);
                img.mimetype = Some(clean_mime.to_string());
                img.caption = clean_caption.clone();
                proto_msg.image_message = img.into();
            }
            MediaType::Video => {
                let mut vid = wa::message::VideoMessage::default();
                vid.url = Some(upload.url);
                vid.direct_path = Some(upload.direct_path);
                vid.media_key = Some(upload.media_key.to_vec());
                vid.file_sha256 = Some(upload.file_sha256.to_vec());
                vid.file_enc_sha256 = Some(upload.file_enc_sha256.to_vec());
                vid.file_length = Some(upload.file_length);
                vid.media_key_timestamp = Some(upload.media_key_timestamp);
                vid.streaming_sidecar = upload.streaming_sidecar;
                vid.mimetype = Some(clean_mime.to_string());
                vid.caption = clean_caption.clone();
                proto_msg.video_message = vid.into();
            }
            MediaType::Audio => {
                let mut aud = wa::message::AudioMessage::default();
                aud.url = Some(upload.url);
                aud.direct_path = Some(upload.direct_path);
                aud.media_key = Some(upload.media_key.to_vec());
                aud.file_sha256 = Some(upload.file_sha256.to_vec());
                aud.file_enc_sha256 = Some(upload.file_enc_sha256.to_vec());
                aud.file_length = Some(upload.file_length);
                aud.media_key_timestamp = Some(upload.media_key_timestamp);
                aud.streaming_sidecar = upload.streaming_sidecar;
                aud.mimetype = Some(clean_mime.to_string());
                proto_msg.audio_message = aud.into();
            }
            _ => {
                let mut doc = wa::message::DocumentMessage::default();
                doc.url = Some(upload.url);
                doc.direct_path = Some(upload.direct_path);
                doc.media_key = Some(upload.media_key.to_vec());
                doc.file_sha256 = Some(upload.file_sha256.to_vec());
                doc.file_enc_sha256 = Some(upload.file_enc_sha256.to_vec());
                doc.file_length = Some(upload.file_length);
                doc.media_key_timestamp = Some(upload.media_key_timestamp);
                doc.mimetype = Some(clean_mime.to_string());
                doc.file_name = Some(clean_file_name.to_string());
                doc.title = Some(clean_file_name.to_string());
                doc.caption = clean_caption.clone();
                proto_msg.document_message = doc.into();
            }
        }

        let raw_proto = ProtoMessage::encode_to_vec(&proto_msg);

        let send_res = client
            .send_message(jid.clone(), for_recipient(&jid, proto_msg))
            .await
            .map_err(|e| anyhow!("Failed to send WhatsApp media message: {e}"))?;

        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0);

        let self_jid = client
            .pn()
            .map(|j| j.to_string())
            .unwrap_or_else(|| "me".to_string());
        let self_name = {
            let pn = client.push_name();
            if pn.is_empty() {
                "You".to_string()
            } else {
                pn
            }
        };

        let inline_data_url = if bytes.len() as u64 <= MAX_INLINE_MEDIA_BYTES {
            Some(encode_data_url(clean_mime, &bytes))
        } else {
            None
        };

        let (media_data_url, audio_data_url) = match kind {
            "image" | "video" => (inline_data_url, None),
            "audio" => (None, inline_data_url),
            _ => (None, None),
        };

        let msg = ChatMessage {
            id: send_res.message_id.to_string(),
            chat_jid: chat_jid.to_string(),
            sender_jid: self_jid,
            sender_name: self_name,
            from_me: true,
            timestamp: now,
            kind: kind.to_string(),
            text: clean_caption,
            media_data_url,
            audio_data_url,
            mime: Some(clean_mime.to_string()),
            file_name: Some(clean_file_name.to_string()),
            starred: false,
            buttons: None,
            quoted_id: None,
            quoted_sender: None,
            quoted_text: None,
            receipt_status: "sent".to_string(),
            edited: false,
            revoked: false,
            forwarded: false,
            reactions: Vec::new(),
            mentions: None,
            link_title: None,
            link_description: None,
            link_url: None,
        };

        // The transport has already acknowledged this upload. A cache failure
        // must not turn it into a retryable send and duplicate it for the recipient.
        if self.db.upsert_message(&msg).is_err() {
            error!("No se pudo guardar el adjunto enviado en el historial local");
        }
        if !raw_proto.is_empty() {
            if let Err(e) = self.db.save_message_raw(chat_jid, &msg.id, &raw_proto) {
                debug!("Failed to store raw_proto for sent media {}: {e}", msg.id);
            }
        }

        let resolved_chat_name = self.db.resolve_chat_title(chat_jid);
        let preview = format_chat_preview(&preview_for_message(&msg), true);

        let summary = self.db.upsert_chat(
            &ChatSummary {
                jid: chat_jid.to_string(),
                name: resolved_chat_name,
                last_message: preview,
                timestamp: now,
                unread: 0,
                is_group: chat_jid.ends_with("@g.us"),
                is_channel: is_channel_jid(chat_jid),
                pinned: false,
                muted: false,
                archived: false,
                avatar_hue: hue_from_jid(chat_jid),
                avatar_url: None,
                favorite: false,
                blocked: false,
                pinned_message_id: None,
                last_status: None,
            },
            true,
        );

        let _ = self.app.emit("wa:message", &msg);
        match summary {
            Ok(chat) => { let _ = self.app.emit("wa:chat_updated", &chat); }
            Err(_) => error!("No se pudo actualizar la vista previa del adjunto enviado"),
        }

        Ok(msg)
    }

    pub async fn logout(&self, erase: bool) -> Result<SessionSnapshot> {
        let _guard = self.lifecycle.lock().await;
        let mode = if erase { "erase" } else { "keep" };
        // Commit intent before disconnecting, so an interrupted logout is retried at boot.
        self.db.set_meta("session_invalidated", &format!("{mode}-unconfirmed"))?;
        let snap = self.update_snapshot(|s| {
            *s = SessionSnapshot::default();
            s.status = "connecting".into();
        });
        if let Some(client) = self.client.lock().await.take() {
            let report = client.logout().await;
            if matches!(report.deregistration, whatsapp_rust::client::DeregistrationOutcome::Confirmed) {
                if self.db.set_meta("session_invalidated", mode).is_err() {
                    warn!("No se pudo guardar la confirmación del servidor");
                }
            }
        }
        if let Some(handle) = self.bot_handle.lock().await.take() {
            let report = handle.shutdown().await;
            if report.shutdown.device.is_err() {
                warn!("No se pudo guardar el último estado de la sesión revocada");
            }
        }
        self.app.request_restart();
        Ok(snap)
    }

    pub async fn download_message_media(
        &self,
        chat_jid: &str,
        message_id: &str,
        allow_reupload: bool,
    ) -> Result<ChatMessage> {
        let client = {
            let guard = self.client.lock().await;
            guard
                .as_ref()
                .cloned()
                .ok_or_else(|| anyhow!("WhatsApp session is not running"))?
        };

        if let Some(hd) = catchup::download_hd(&client, &self.db, message_id).await {
            if let Some(updated) = self.db.update_message_media(chat_jid, message_id, Some(&hd), None)? {
                let _ = self.app.emit("wa:message", &updated);
                return Ok(updated);
            }
        }

        let raw = self
            .db
            .get_message_raw(chat_jid, message_id)?
            .ok_or_else(|| anyhow!("No stored media metadata for message {message_id}"))?;

        let stored_msg = self.db.get_message_by_id(message_id).ok().flatten();
        let reupload_ctx = MediaReuploadContext {
            chat_jid,
            message_id,
            sender_jid: stored_msg.as_ref().map(|m| m.sender_jid.as_str()),
            from_me: stored_msg.as_ref().map(|m| m.from_me).unwrap_or(false),
            allow_reupload,
        };

        let proto_msg = wa::Message::decode_from_slice(&raw)
            .map_err(|e| anyhow!("Failed to decode stored message protobuf: {e}"))?;
        let base = unwrap_message_deep(&proto_msg);

        let mut media_data_url: Option<String> = None;
        let mut audio_data_url: Option<String> = None;
        let mut expired_error: Option<&'static str> = None;
        let mut last_error: Option<String> = None;

        if let Some(wrapper) = base.audio_sticker_message.as_option() {
            if let Some(inner) = wrapper.message.as_option() {
                let inner_base = unwrap_message_deep(inner);
                if let Some(st) = inner_base.sticker_message.as_option() {
                    let st_mime = st.mimetype.as_deref().unwrap_or("image/webp");
                    match download_sticker_with_reupload(
                        &client,
                        st,
                        st_mime,
                        MAX_ON_DEMAND_MEDIA_BYTES,
                        &reupload_ctx,
                    )
                    .await
                    {
                        MediaDownloadOutcome::DataUrl(u) => media_data_url = Some(u),
                        MediaDownloadOutcome::Expired => {
                            expired_error =
                                Some("Este sticker expiró en los servidores de WhatsApp");
                        }
                        MediaDownloadOutcome::Failed(err) => last_error = Some(err),
                    }
                    if let Some(aud) = extract_sticker_audio(st)
                        .or_else(|| inner_base.audio_message.as_option())
                    {
                        let aud_mime = aud.mimetype.as_deref().unwrap_or("audio/ogg");
                        if let MediaDownloadOutcome::DataUrl(u) = download_media_with_reupload(
                            &client,
                            aud,
                            aud_mime,
                            MAX_ON_DEMAND_MEDIA_BYTES,
                            &reupload_ctx,
                        )
                        .await
                        {
                            audio_data_url = Some(u);
                        }
                    }
                }
            }
        } else if let Some(wrapper) = base.lottie_sticker_message.as_option() {
            if let Some(inner) = wrapper.message.as_option() {
                if let Some(st) = unwrap_message_deep(inner).sticker_message.as_option() {
                    let st_mime = st.mimetype.as_deref().unwrap_or("application/was");
                    match download_sticker_with_reupload(
                        &client,
                        st,
                        st_mime,
                        MAX_ON_DEMAND_MEDIA_BYTES,
                        &reupload_ctx,
                    )
                    .await
                    {
                        MediaDownloadOutcome::DataUrl(u) => media_data_url = Some(u),
                        MediaDownloadOutcome::Expired => {
                            expired_error =
                                Some("Este sticker expiró en los servidores de WhatsApp");
                        }
                        MediaDownloadOutcome::Failed(err) => last_error = Some(err),
                    }
                }
            }
        } else if let Some(st) = base.sticker_message.as_option() {
            let st_mime = st.mimetype.as_deref().unwrap_or("image/webp");
            match download_sticker_with_reupload(
                &client,
                st,
                st_mime,
                MAX_ON_DEMAND_MEDIA_BYTES,
                &reupload_ctx,
            )
            .await
            {
                MediaDownloadOutcome::DataUrl(u) => media_data_url = Some(u),
                MediaDownloadOutcome::Expired => {
                    expired_error = Some("Este sticker expiró en los servidores de WhatsApp");
                }
                MediaDownloadOutcome::Failed(err) => last_error = Some(err),
            }
            if let Some(aud) = extract_sticker_audio(st) {
                let aud_mime = aud.mimetype.as_deref().unwrap_or("audio/ogg");
                if let MediaDownloadOutcome::DataUrl(u) = download_media_with_reupload(
                    &client,
                    aud,
                    aud_mime,
                    MAX_ON_DEMAND_MEDIA_BYTES,
                    &reupload_ctx,
                )
                .await
                {
                    audio_data_url = Some(u);
                }
            }
        } else if let Some(img) = base.image_message.as_option() {
            let img_mime = img.mimetype.as_deref().unwrap_or("image/jpeg");
            let downloaded = match download_media_with_reupload(
                &client,
                img,
                img_mime,
                MAX_ON_DEMAND_MEDIA_BYTES,
                &reupload_ctx,
            )
            .await
            {
                MediaDownloadOutcome::DataUrl(u) => Some(u),
                MediaDownloadOutcome::Expired => {
                    expired_error = Some("Esta imagen expiró en los servidores de WhatsApp");
                    None
                }
                MediaDownloadOutcome::Failed(err) => {
                    last_error = Some(err);
                    None
                }
            };
            media_data_url = downloaded.or_else(|| {
                img.jpeg_thumbnail
                    .as_deref()
                    .filter(|b| !b.is_empty())
                    .map(|b| encode_data_url("image/jpeg", b))
            });
        } else if let Some(aud) = base.audio_message.as_option() {
            let aud_mime = aud.mimetype.as_deref().unwrap_or("audio/ogg");
            match download_media_with_reupload(
                &client,
                aud,
                aud_mime,
                MAX_ON_DEMAND_MEDIA_BYTES,
                &reupload_ctx,
            )
            .await
            {
                MediaDownloadOutcome::DataUrl(u) => audio_data_url = Some(u),
                MediaDownloadOutcome::Expired => {
                    expired_error = Some("Este audio expiró en los servidores de WhatsApp");
                }
                MediaDownloadOutcome::Failed(err) => last_error = Some(err),
            }
        } else if let Some(vid) = base
            .video_message
            .as_option()
            .or_else(|| base.ptv_message.as_option())
        {
            let vid_mime = vid.mimetype.as_deref().unwrap_or("video/mp4");
            let downloaded = match download_media_with_reupload(
                &client,
                vid,
                vid_mime,
                MAX_ON_DEMAND_VIDEO_BYTES,
                &reupload_ctx,
            )
            .await
            {
                MediaDownloadOutcome::DataUrl(u) => Some(u),
                MediaDownloadOutcome::Expired => {
                    expired_error = Some("Este video expiró en los servidores de WhatsApp");
                    None
                }
                MediaDownloadOutcome::Failed(err) => {
                    last_error = Some(err);
                    None
                }
            };
            media_data_url = downloaded.or_else(|| {
                vid.jpeg_thumbnail
                    .as_deref()
                    .filter(|b| !b.is_empty())
                    .map(|b| encode_data_url("image/jpeg", b))
            });
        } else if let Some(doc) = base.document_message.as_option() {
            let doc_mime = doc
                .mimetype
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("application/octet-stream");
            match download_media_with_reupload(
                &client,
                doc,
                doc_mime,
                MAX_ON_DEMAND_DOCUMENT_BYTES,
                &reupload_ctx,
            )
            .await
            {
                MediaDownloadOutcome::DataUrl(u) => media_data_url = Some(u),
                MediaDownloadOutcome::Expired => {
                    expired_error = Some("Este documento expiró en los servidores de WhatsApp");
                }
                MediaDownloadOutcome::Failed(err) => last_error = Some(err),
            }
        } else {
            let (nested_img, nested_vid) = extract_nested_header_media(base);
            if let Some(img) = nested_img {
                let img_mime = img.mimetype.as_deref().unwrap_or("image/jpeg");
                let downloaded = match download_media_with_reupload(
                    &client,
                    img,
                    img_mime,
                    MAX_ON_DEMAND_MEDIA_BYTES,
                    &reupload_ctx,
                )
                .await
                {
                    MediaDownloadOutcome::DataUrl(u) => Some(u),
                    MediaDownloadOutcome::Expired => {
                        expired_error = Some("Esta imagen expiró en los servidores de WhatsApp");
                        None
                    }
                    MediaDownloadOutcome::Failed(err) => {
                        last_error = Some(err);
                        None
                    }
                };
                media_data_url = downloaded.or_else(|| {
                    img.jpeg_thumbnail
                        .as_deref()
                        .filter(|b| !b.is_empty())
                        .map(|b| encode_data_url("image/jpeg", b))
                });
            } else if let Some(vid) = nested_vid {
                let vid_mime = vid.mimetype.as_deref().unwrap_or("video/mp4");
                let downloaded = match download_media_with_reupload(
                    &client,
                    vid,
                    vid_mime,
                    MAX_ON_DEMAND_VIDEO_BYTES,
                    &reupload_ctx,
                )
                .await
                {
                    MediaDownloadOutcome::DataUrl(u) => Some(u),
                    MediaDownloadOutcome::Expired => {
                        expired_error = Some("Este video expiró en los servidores de WhatsApp");
                        None
                    }
                    MediaDownloadOutcome::Failed(err) => {
                        last_error = Some(err);
                        None
                    }
                };
                media_data_url = downloaded.or_else(|| {
                    vid.jpeg_thumbnail
                        .as_deref()
                        .filter(|b| !b.is_empty())
                        .map(|b| encode_data_url("image/jpeg", b))
                });
            }
        }

        if media_data_url.is_none() && audio_data_url.is_none() {
            if let Some(msg) = expired_error {
                return Err(anyhow!("{msg}"));
            }
            if let Some(err) = last_error {
                return Err(anyhow!("No se pudo descargar el archivo: {err}"));
            }
            return Err(anyhow!("No se pudo descargar el archivo para este mensaje"));
        }

        let updated = self
            .db
            .update_message_media(
                chat_jid,
                message_id,
                media_data_url.as_deref(),
                audio_data_url.as_deref(),
            )?
            .ok_or_else(|| anyhow!("Message {message_id} not found in database"))?;

        let _ = self.app.emit("wa:message", &updated);
        Ok(updated)
    }

    pub async fn download_status_media(&self, status_id: String) -> Result<StatusItem, String> {
        let client = {
            let guard = self.client.lock().await;
            guard
                .as_ref()
                .cloned()
                .ok_or_else(|| "WhatsApp session is not running".to_string())?
        };

        sync::fetch_status_media(&client, &self.db, &status_id).await
    }

    pub async fn resync_chat_history(&self, chat_jid: &str) -> Result<()> {
        let client = {
            let guard = self.client.lock().await;
            guard
                .as_ref()
                .cloned()
                .ok_or_else(|| anyhow!("WhatsApp session is not running"))?
        };

        let jid: Jid = chat_jid
            .parse()
            .map_err(|e| anyhow!("Invalid chat JID '{chat_jid}': {e}"))?;

        // The anchor is the oldest stored message: the phone answers with the messages
        // before it. An empty chat asks from "now" with no anchor.
        // System notices ("X left the group") make poor anchors: the phone often answers
        // "nothing older" for them. A chat holding only notices asks from "now" instead.
        let anchor = match self.db.get_anchor_message_for_chat(chat_jid)? {
            Some(a) => Some(a),
            None if self.db.message_count(chat_jid)? == 0 => self.db.get_chat_anchor(chat_jid)?,
            None => None,
        };
        let (anchor_id, anchor_from_me, anchor_ts) = match anchor {
            Some((id, from_me, ts)) => {
                let ts = if ts > 0 {
                    ts
                } else {
                    self.db.get_chat_timestamp(chat_jid)?.unwrap_or(0)
                };
                (id, from_me, normalize_unix_seconds(ts))
            }
            None => {
                let now = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_secs() as i64)
                    .unwrap_or(0);
                (String::new(), false, now + 60)
            }
        };

        // Phones now index one-to-one chats by LID, and a request naming the phone-number
        // JID of such a chat is silently ignored, so ask under the LID when there is one.
        // Only ONE request goes out: every request shows a sync notice on the phone.
        let target_jid = if chat_jid.ends_with("@g.us") {
            chat_jid.to_string()
        } else {
            self.db
                .linked_jids(chat_jid)
                .into_iter()
                .find(|j| j.ends_with("@lid"))
                .unwrap_or_else(|| chat_jid.to_string())
        };

        let mut sent_any = false;
        let mut last_err: Option<String> = None;
        if let Ok(target) = target_jid.parse::<Jid>() {
            match client
                .fetch_message_history(&target, &anchor_id, anchor_from_me, anchor_ts, 100)
                .await
            {
                Ok(req_id) => {
                    sent_any = true;
                    info!(
                        "History request for {target_jid} (anchor={}, ts={anchor_ts}, req_id={req_id})",
                        if anchor_id.is_empty() { "none" } else { anchor_id.as_str() }
                    );
                }
                Err(e) => {
                    warn!("History request failed for {target_jid}: {e}");
                    last_err = Some(e.to_string());
                }
            }
        }
        let _ = jid;
        if !sent_any {
            return Err(anyhow!(
                "Failed to request chat history sync for {chat_jid}: {}",
                last_err.unwrap_or_else(|| "no valid chat id".into())
            ));
        }

        info!("Requested on-demand history resync for chat {chat_jid}");
        Ok(())
    }

    pub async fn save_sticker(&self, message_id: String) -> Result<SavedSticker, String> {
        let mut msg = self
            .db
            .get_message_by_id(&message_id)
            .map_err(|e| e.to_string())?
            .ok_or_else(|| format!("Message {message_id} not found"))?;

        if msg.media_data_url.is_none() {
            msg = self
                .download_message_media(&msg.chat_jid, &msg.id, true)
                .await
                .map_err(|e| e.to_string())?;
        }

        let media_data_url = msg
            .media_data_url
            .clone()
            .filter(|s| !s.is_empty())
            .ok_or_else(|| format!("Sticker media unavailable for message {message_id}"))?;

        let raw_proto = self
            .db
            .get_message_raw(&msg.chat_jid, &msg.id)
            .map_err(|e| e.to_string())?;

        let is_animated = raw_proto
            .as_deref()
            .and_then(|bytes| wa::Message::decode_from_slice(bytes).ok())
            .map(|proto| {
                let base = unwrap_message_deep(&proto);
                base.sticker_message
                    .as_option()
                    .and_then(|s| s.is_animated)
                    .or_else(|| {
                        base.audio_sticker_message
                            .as_option()
                            .and_then(|w| w.message.as_option())
                            .and_then(|m| unwrap_message_deep(m).sticker_message.as_option())
                            .and_then(|s| s.is_animated)
                    })
                    .or_else(|| {
                        base.lottie_sticker_message
                            .as_option()
                            .map(|_| true)
                    })
                    .unwrap_or(false)
            })
            .unwrap_or(false);

        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0);

        let sticker = SavedSticker {
            id: msg.id.clone(),
            media_data_url,
            has_audio: msg.kind == "audio_sticker",
            audio_data_url: msg.audio_data_url.clone(),
            is_animated,
            saved_at: now,
        };

        self.sync_favorite_sticker(sticker).await
    }

    pub async fn send_saved_sticker(
        &self,
        chat_jid: String,
        sticker_id: String,
    ) -> Result<ChatMessage, String> {
        let client = {
            let guard = self.client.lock().await;
            guard
                .as_ref()
                .cloned()
                .ok_or_else(|| "WhatsApp session is not running".to_string())?
        };

        let jid: Jid = chat_jid
            .parse()
            .map_err(|e| format!("Invalid recipient JID '{chat_jid}': {e}"))?;

        let (sticker, _stored_raw) = self
            .db
            .get_saved_sticker(&sticker_id)
            .map_err(|e| e.to_string())?
            .ok_or_else(|| format!("Saved sticker {sticker_id} not found"))?;

        let b64_payload = match sticker.media_data_url.split_once(";base64,") {
            Some((_, rest)) if sticker.media_data_url.starts_with("data:") => rest,
            _ => sticker.media_data_url.as_str(),
        }
        .trim();

        let bytes = BASE64
            .decode(b64_payload)
            .map_err(|e| format!("Invalid sticker base64 payload: {e}"))?;
        if bytes.is_empty() {
            return Err("Sticker payload cannot be empty".to_string());
        }

        let upload = client
            .upload(bytes, MediaType::Sticker, UploadOptions::default())
            .await
            .map_err(|e| format!("Failed to upload sticker to WhatsApp: {e}"))?;

        let mut st = wa::message::StickerMessage::default();
        st.url = Some(upload.url);
        st.direct_path = Some(upload.direct_path);
        st.media_key = Some(upload.media_key.to_vec());
        st.file_enc_sha256 = Some(upload.file_enc_sha256.to_vec());
        st.file_sha256 = Some(upload.file_sha256.to_vec());
        st.file_length = Some(upload.file_length);
        st.media_key_timestamp = Some(upload.media_key_timestamp);
        let mime = sync::sticker_mime(&sticker.media_data_url);
        st.mimetype = Some(mime.to_string());
        st.is_animated = Some(sticker.is_animated);

        let mut proto_msg = wa::Message::default();
        if mime == sync::LOTTIE_MIME {
            st.is_lottie = Some(true);
            let mut inner = wa::Message::default();
            inner.sticker_message = st.into();
            let mut wrapper = wa::message::FutureProofMessage::default();
            wrapper.message = inner.into();
            proto_msg.lottie_sticker_message = wrapper.into();
        } else {
            proto_msg.sticker_message = st.into();
        }
        let raw_proto = ProtoMessage::encode_to_vec(&proto_msg);

        let send_res = client
            .send_message(jid.clone(), for_recipient(&jid, proto_msg))
            .await
            .map_err(|e| format!("Failed to send WhatsApp sticker: {e}"))?;

        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0);

        let self_jid = client
            .pn()
            .map(|j| j.to_string())
            .unwrap_or_else(|| "me".to_string());
        let self_name = {
            let pn = client.push_name();
            if pn.is_empty() {
                "You".to_string()
            } else {
                pn
            }
        };

        let msg = ChatMessage {
            id: send_res.message_id.to_string(),
            chat_jid: chat_jid.clone(),
            sender_jid: self_jid,
            sender_name: self_name,
            from_me: true,
            timestamp: now,
            kind: "sticker".to_string(),
            text: None,
            media_data_url: Some(sticker.media_data_url),
            audio_data_url: sticker.audio_data_url,
            mime: Some(mime.to_string()),
            file_name: None,
            starred: false,
            buttons: None,
            quoted_id: None,
            quoted_sender: None,
            quoted_text: None,
            receipt_status: "sent".to_string(),
            edited: false,
            revoked: false,
            forwarded: false,
            reactions: Vec::new(),
            mentions: None,
            link_title: None,
            link_description: None,
            link_url: None,
        };

        self.db.upsert_message(&msg).map_err(|e| e.to_string())?;
        if !raw_proto.is_empty() {
            if let Err(e) = self.db.save_message_raw(&chat_jid, &msg.id, &raw_proto) {
                debug!("Failed to store raw_proto for sent sticker {}: {e}", msg.id);
            }
            sync::note_sent_sticker(&self.db, &self.app, &msg, &raw_proto);
        }

        let resolved_chat_name = self.db.resolve_chat_title(&chat_jid);
        let preview = format_chat_preview(&preview_for_message(&msg), true);

        let summary = self
            .db
            .upsert_chat(
                &ChatSummary {
                    jid: chat_jid.clone(),
                    name: resolved_chat_name,
                    last_message: preview,
                    timestamp: now,
                    unread: 0,
                    is_group: chat_jid.ends_with("@g.us"),
                    is_channel: is_channel_jid(&chat_jid),
                    pinned: false,
                    muted: false,
                    archived: false,
                    avatar_hue: hue_from_jid(&chat_jid),
                    avatar_url: None,
                    favorite: false,
                    blocked: false,
                    pinned_message_id: None,
                    last_status: None,
                },
                true,
            )
            .map_err(|e| e.to_string())?;

        let _ = self.app.emit("wa:message", &msg);
        let _ = self.app.emit("wa:chat_updated", &summary);

        Ok(msg)
    }

    /// A picture link that still works. `known` is the one the window already has: when it is the
    /// stored one, it failed or is about to expire, so WhatsApp is asked for another.
    pub async fn refresh_avatar(&self, jid: String, known: Option<String>) -> Result<Option<String>, String> {
        static TURNS: Semaphore = Semaphore::const_new(4);
        let _turn = TURNS.acquire().await.map_err(|e| e.to_string())?;

        let canonical = self.db.resolve_canonical_jid(&jid);
        let stored = self.db.resolve_avatar(&canonical);
        if stored.is_some() && stored != known && !avatar_is_stale(stored.as_deref()) {
            return Ok(stored);
        }
        let client = { self.client.lock().await.as_ref().cloned() }
            .filter(|_| self.snapshot().status == "connected")
            .ok_or("Sin conexión con WhatsApp")?;
        let parsed: Jid = canonical.parse().map_err(|e| format!("Invalid JID '{canonical}': {e}"))?;
        let target = if canonical.ends_with("@g.us") {
            ProfilePictureTarget::Group(&parsed)
        } else {
            ProfilePictureTarget::Contact(&parsed)
        };
        let found = client
            .pictures()
            .lookup(ProfilePictureRequest::new(target, ProfilePictureType::Preview))
            .await
            .map_err(|e| e.to_string())?
            .into_found()
            .map(|p| p.url)
            .filter(|u| !u.is_empty());
        if let Some(url) = &found {
            if let Ok(Some(updated)) = self.db.set_chat_avatar(&canonical, url) {
                let _ = self.app.emit("wa:chat_updated", &updated);
            }
            let _ = self.db.set_status_author_avatar(&canonical, url);
        }
        Ok(found)
    }

    pub async fn get_full_profile_picture(&self, jid: String) -> Result<Option<String>, String> {
        let client = {
            let guard = self.client.lock().await;
            guard
                .as_ref()
                .cloned()
                .ok_or_else(|| "WhatsApp session is not running".to_string())?
        };

        let parsed_jid: Jid = jid
            .parse()
            .map_err(|e| format!("Invalid JID '{jid}': {e}"))?;

        let target = if jid.ends_with("@g.us") {
            ProfilePictureTarget::Group(&parsed_jid)
        } else {
            ProfilePictureTarget::Contact(&parsed_jid)
        };
        let req = ProfilePictureRequest::new(target, ProfilePictureType::Full);
        let outcome = client
            .pictures()
            .lookup(req)
            .await
            .map_err(|e| format!("Failed to fetch full profile picture for {jid}: {e}"))?;

        if let Some(pic) = outcome.into_found() {
            if !pic.url.is_empty() {
                if let Ok(Some(updated)) = self.db.set_chat_avatar(&jid, &pic.url) {
                    let _ = self.app.emit("wa:chat_updated", &updated);
                }
                return Ok(Some(pic.url));
            }
        }

        Ok(None)
    }

    /// Communities the account belongs to, built from the server's group list. The last good
    /// result is cached so the view still has content while offline or reconnecting.
    pub async fn list_communities(&self) -> Result<Vec<CommunitySummary>> {
        const CACHE_KEY: &str = "communities_cache";
        let cached = || -> Vec<CommunitySummary> {
            self.db
                .get_meta(CACHE_KEY)
                .and_then(|raw| serde_json::from_str(&raw).ok())
                .unwrap_or_default()
        };

        let client = { self.client.lock().await.as_ref().cloned() };
        let Some(client) = client else {
            return Ok(cached());
        };

        let overviews = match client.groups().list_participating().await {
            Ok(list) => list,
            Err(e) => {
                warn!("Failed to list participating groups: {e}");
                return Ok(cached());
            }
        };

        let previous: HashMap<String, Option<String>> = cached()
            .into_iter()
            .map(|c| (c.jid, c.avatar_url))
            .collect();

        let mut communities: HashMap<String, CommunitySummary> = HashMap::new();
        let mut subgroups: Vec<(String, CommunityGroup)> = Vec::new();

        for overview in overviews {
            let jid = overview.id.to_string();
            let subject = overview
                .subject
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned);
            match overview.hierarchy {
                GroupHierarchy::Community => {
                    let name = subject.unwrap_or_else(|| "Comunidad".to_string());
                    communities.insert(
                        jid.clone(),
                        CommunitySummary {
                            jid,
                            name,
                            avatar_url: None,
                            participant_count: overview.participant_count,
                            groups: Vec::new(),
                        },
                    );
                }
                GroupHierarchy::Subgroup { parent, kind } => {
                    let kind = match kind {
                        SubgroupKind::Announcement => "announcement",
                        SubgroupKind::General => "general",
                        _ => "regular",
                    };
                    let name = subject
                        .or_else(|| self.db.resolve_name(&jid))
                        .unwrap_or_else(|| "Grupo".to_string());
                    subgroups.push((
                        parent.to_string(),
                        CommunityGroup {
                            jid,
                            name,
                            kind: kind.to_string(),
                            participant_count: overview.participant_count,
                        },
                    ));
                }
                _ => {}
            }
        }

        for (parent, group) in subgroups {
            if let Some(community) = communities.get_mut(&parent) {
                community.groups.push(group);
            }
        }

        let mut result: Vec<CommunitySummary> = communities.into_values().collect();
        for community in &mut result {
            community.groups.sort_by(|a, b| {
                let rank = |k: &str| match k {
                    "announcement" => 0,
                    "general" => 1,
                    _ => 2,
                };
                rank(&a.kind)
                    .cmp(&rank(&b.kind))
                    .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
            });

            community.avatar_url = self
                .db
                .resolve_avatar(&community.jid)
                .or_else(|| previous.get(&community.jid).cloned().flatten());
            if avatar_is_stale(community.avatar_url.as_deref()) {
                if let Ok(jid) = community.jid.parse::<Jid>() {
                    let req = ProfilePictureRequest::new(
                        ProfilePictureTarget::Group(&jid),
                        ProfilePictureType::Preview,
                    );
                    if let Ok(outcome) = client.pictures().lookup(req).await {
                        if let Some(pic) = outcome.into_found().filter(|p| !p.url.is_empty()) {
                            community.avatar_url = Some(pic.url);
                        }
                    }
                }
            }
        }
        result.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));

        if let Ok(raw) = serde_json::to_string(&result) {
            let _ = self.db.set_meta(CACHE_KEY, &raw);
        }
        Ok(result)
    }

    pub async fn subscribe_chat_presence(&self, chat_jid: String) -> Result<(), String> {
        let canonical = self.db.resolve_canonical_jid(&chat_jid);
        if !canonical.ends_with("@s.whatsapp.net") {
            return Ok(());
        }

        let client = {
            let guard = self.client.lock().await;
            guard.as_ref().cloned()
        };
        let Some(client) = client else {
            return Ok(());
        };

        let Ok(jid) = canonical.parse::<Jid>() else {
            return Ok(());
        };

        if let Err(e) = client.presence().subscribe(jid).await {
            debug!("Failed to subscribe presence for {canonical}: {e}");
        }
        Ok(())
    }

    pub async fn reject_incoming_call(&self, call_id: String, peer_jid: String) -> Result<()> {
        let client = {
            let guard = self.client.lock().await;
            guard
                .as_ref()
                .cloned()
                .ok_or_else(|| anyhow!("WhatsApp session is not running"))?
        };

        let pending = self
            .pending_incoming_calls
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&call_id);
        self.active_calls
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&call_id);

        if let Some(incoming) = pending {
            client
                .voip()
                .reject(&incoming)
                .await
                .map_err(|e| anyhow!("Failed to reject incoming call {call_id}: {e}"))?;
        } else {
            let canonical = self.db.resolve_canonical_jid(&peer_jid);
            let peer: Jid = canonical
                .parse()
                .map_err(|e| anyhow!("Invalid peer JID '{peer_jid}': {e}"))?;
            client
                .voip()
                .reject_call(&call_id, &peer, &peer)
                .await
                .map_err(|e| anyhow!("Failed to reject incoming call {call_id}: {e}"))?;
        }

        let _ = self.db.update_call_outcome(&call_id, "rejected", None);
        let _ = self.app.emit("wa:call_ended", &call_id);
        let _ = self.app.emit("wa:calls_updated", ());
        Ok(())
    }

    pub async fn accept_incoming_call(&self, call_id: String) -> Result<()> {
        let client = {
            let guard = self.client.lock().await;
            guard
                .as_ref()
                .cloned()
                .ok_or_else(|| anyhow!("WhatsApp session is not running"))?
        };

        let incoming = self
            .pending_incoming_calls
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&call_id)
            .ok_or_else(|| anyhow!("No pending incoming call found for {call_id}"))?;
        crate::call_popup::close_ringing(&self.app, &call_id);

        let is_video = matches!(
            &incoming.action,
            whatsapp_rust::types::call::CallAction::Offer { is_video: true, .. }
        );

        let (audio, ports) = match CallAudio::start(&self.db) {
            Ok(audio) => audio,
            Err(e) => {
                let _ = client.voip().reject(&incoming).await;
                let _ = self.db.update_call_outcome(&call_id, "rejected", None);
                let _ = self.app.emit("wa:calls_updated", ());
                return Err(e);
            }
        };
        let voip = client.voip();
        let link = VideoLink::new();
        let mut builder = voip.accept(&incoming).audio(ports.mic, ports.speaker);
        if is_video {
            builder = builder.video(link.camera(), link.screen());
        }

        let handle = match builder.start().await {
            Ok(handle) => handle,
            Err(e) => {
                warn!("Call {call_id}: could not be answered: {e}");
                // The other phone may already show the call as answered: end it there too.
                let pair = self
                    .active_calls
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove(&call_id);
                if let Some((peer, creator)) = pair {
                    let _ = client.voip().terminate(&call_id, &peer, &creator).await;
                }
                crate::call_popup::close(&self.app, &call_id);
                return Err(anyhow!("Failed to accept incoming call {call_id}: {e}"));
            }
        };

        self.call_audio
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(call_id.clone(), audio);
        // Held until the handle is stored, so a failure right at the start finds it to hang up.
        let mut handles = self.active_call_handles.lock().await;
        self.watch_call_events(&client, &handle, call_id.clone(), link);
        handles.insert(call_id.clone(), handle);
        drop(handles);

        let _ = self.db.update_call_outcome(&call_id, "answered", None);
        let _ = self.app.emit("wa:calls_updated", ());
        Ok(())
    }

    pub async fn start_outgoing_call(&self, peer_jid: String, is_video: bool) -> Result<String> {
        if is_bot_jid(&peer_jid) {
            return Err(anyhow!("Meta AI no recibe llamadas"));
        }
        let client = {
            let guard = self.client.lock().await;
            guard
                .as_ref()
                .cloned()
                .ok_or_else(|| anyhow!("WhatsApp session is not running"))?
        };

        let canonical = self.db.resolve_canonical_jid(&peer_jid);
        let peer: Jid = canonical
            .parse()
            .map_err(|e| anyhow!("Invalid peer JID '{peer_jid}': {e}"))?;

        let (audio, ports) = CallAudio::start(&self.db)?;
        let voip = client.voip();
        let link = VideoLink::new();
        let mut builder = voip.call(&peer).audio(ports.mic, ports.speaker);
        if is_video {
            builder = builder.video(link.camera(), link.screen());
        }
        let handle = builder
            .start()
            .await
            .map_err(|e| anyhow!("Failed to start outgoing call to {canonical}: {e}"))?;

        let call_id = handle.call_id().to_string();
        self.call_audio
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(call_id.clone(), audio);
        // Held until the handle is stored, so a failure right at the start finds it to hang up.
        let mut handles = self.active_call_handles.lock().await;
        self.watch_call_events(&client, &handle, call_id.clone(), link);
        let self_jid = client.pn().unwrap_or_else(|| peer.clone());

        self.active_calls
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(call_id.clone(), (peer.clone(), self_jid));
        handles.insert(call_id.clone(), handle);
        drop(handles);

        let peer_name = self
            .db
            .resolve_saved_name(&canonical)
            .unwrap_or_else(|| fallback_name_from_jid(&canonical));
        let peer_avatar_url = self.db.resolve_avatar(&canonical);
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0);

        let record = CallRecord {
            id: call_id.clone(),
            peer_jid: canonical,
            peer_name,
            peer_avatar_url,
            is_video,
            is_outgoing: true,
            outcome: "outgoing".to_string(),
            timestamp: now,
            duration_secs: 0,
        };
        let _ = self.db.upsert_call(&record);
        let _ = self.app.emit("wa:calls_updated", ());

        Ok(call_id)
    }

    pub async fn end_active_call(&self, call_id: String, peer_jid: String) -> Result<()> {
        let client = {
            let guard = self.client.lock().await;
            guard
                .as_ref()
                .cloned()
                .ok_or_else(|| anyhow!("WhatsApp session is not running"))?
        };

        self.pending_incoming_calls
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&call_id);
        let active_pair = self
            .active_calls
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&call_id);
        let handle = self.active_call_handles.lock().await.remove(&call_id);
        self.stop_call_audio(&call_id);

        if let Some(handle) = handle {
            let _ = handle.terminate().await;
        } else if let Some((peer, creator)) = active_pair {
            client
                .voip()
                .terminate(&call_id, &peer, &creator)
                .await
                .map_err(|e| anyhow!("Failed to terminate call {call_id}: {e}"))?;
        } else {
            let canonical = self.db.resolve_canonical_jid(&peer_jid);
            let peer: Jid = canonical
                .parse()
                .map_err(|e| anyhow!("Invalid peer JID '{peer_jid}': {e}"))?;
            client
                .voip()
                .terminate(&call_id, &peer, &peer)
                .await
                .map_err(|e| anyhow!("Failed to terminate call {call_id}: {e}"))?;
        }

        let _ = self.app.emit("wa:call_ended", &call_id);
        let _ = self.app.emit("wa:calls_updated", ());
        Ok(())
    }

    /// Tells WhatsApp that a status was seen here, so it is also seen on the phone. The author
    /// can see it too, exactly as when it is opened on the phone or in WhatsApp Web.
    pub async fn sync_status_viewed(&self, status_id: String) {
        let Some(client) = self.client.lock().await.as_ref().cloned() else { return };
        let Ok(Some(author)) = self.db.status_author(&status_id) else { return };
        let (Ok(status), Ok(author)) = ("status@broadcast".parse::<Jid>(), author.parse::<Jid>()) else {
            return;
        };
        if is_own_account(&client, &author) {
            return;
        }
        // With read receipts turned off, nobody may learn from here that a status was seen.
        use wacore::iq::privacy::{PrivacyCategory, PrivacyValue};
        match client.fetch_privacy_settings().await {
            Ok(settings) => {
                if matches!(settings.get_value(&PrivacyCategory::ReadReceipts), Some(PrivacyValue::None)) {
                    return;
                }
            }
            Err(e) => {
                warn!("Could not check read receipts, so a status is seen only here: {e}");
                return;
            }
        }
        if let Err(e) = client
            .mark_as_read(&status, Some(&author.to_non_ad()), &[status_id.as_str()])
            .await
        {
            warn!("Could not mark a status as seen on the phone: {e}");
        }
    }

    pub async fn sync_mark_chat_read(&self, chat_jid: String) {
        let client = {
            let guard = self.client.lock().await;
            guard.as_ref().cloned()
        };
        let Some(client) = client else {
            return;
        };
        let canonical = self.db.resolve_canonical_jid(&chat_jid);
        let Ok(jid) = canonical.parse::<Jid>() else {
            return;
        };
        let recent = self
            .db
            .get_recent_incoming_message_ids(&canonical, 20)
            .unwrap_or_default();

        if !recent.is_empty() {
            if canonical.ends_with("@g.us") {
                let mut by_sender: HashMap<String, Vec<String>> = HashMap::new();
                for (mid, sender) in recent {
                    by_sender.entry(sender).or_default().push(mid);
                }
                for (sender_str, ids) in by_sender {
                    let sender_jid = sender_str.parse::<Jid>().ok();
                    let refs: Vec<&str> = ids.iter().map(String::as_str).collect();
                    if let Err(e) = client
                        .mark_as_read(&jid, sender_jid.as_ref(), &refs)
                        .await
                    {
                        debug!("mark_as_read failed for group {canonical}: {e}");
                    }
                }
            } else {
                let refs: Vec<&str> = recent.iter().map(|(id, _)| id.as_str()).collect();
                if let Err(e) = client.mark_as_read(&jid, None, &refs).await {
                    debug!("mark_as_read failed for {canonical}: {e}");
                }
            }
        }

        if let Err(e) = self.sync_chat_read_flag(&chat_jid, true).await {
            warn!("Could not mark the chat as read on the phone: {e}");
        }
    }

    pub async fn forward_message(
        &self,
        source_chat_jid: String,
        message_id: String,
        target_chat_jids: Vec<String>,
    ) -> Result<Vec<ChatMessage>> {
        if target_chat_jids.is_empty() {
            return Ok(Vec::new());
        }

        let client = {
            let guard = self.client.lock().await;
            guard
                .as_ref()
                .cloned()
                .ok_or_else(|| anyhow!("WhatsApp session is not running"))?
        };

        let canonical_src = self.db.resolve_canonical_jid(&source_chat_jid);
        let src = self
            .db
            .get_message_by_chat_and_id(&canonical_src, &message_id)?
            .or_else(|| {
                self.db
                    .get_message_by_chat_and_id(&source_chat_jid, &message_id)
                    .ok()
                    .flatten()
            })
            .or_else(|| self.db.get_message_by_id(&message_id).ok().flatten())
            .ok_or_else(|| anyhow!("Source message {message_id} not found"))?;

        let raw_proto = self
            .db
            .get_message_raw(&src.chat_jid, &src.id)?
            .or_else(|| {
                self.db
                    .get_message_raw(&canonical_src, &src.id)
                    .ok()
                    .flatten()
            });

        let mut fwd_ctx = wa::ContextInfo::default();
        fwd_ctx.is_forwarded = Some(true);
        fwd_ctx.forwarding_score = Some(1);

        let is_media_kind = matches!(
            src.kind.as_str(),
            "image" | "video" | "gif" | "audio" | "document" | "sticker" | "audio_sticker"
        );

        let mut forwarded_proto: Option<wa::Message> = None;
        let mut effective_kind = src.kind.clone();

        if is_media_kind {
            if let Some(ref raw) = raw_proto {
                if let Ok(decoded) = wa::Message::decode_from_slice(raw) {
                    let base = unwrap_message_deep(&decoded);
                    let mut out = wa::Message::default();
                    let mut matched = false;

                    if let Some(img) = base.image_message.as_option() {
                        let mut cloned = img.clone();
                        cloned.context_info = fwd_ctx.clone().into();
                        out.image_message = cloned.into();
                        matched = true;
                    } else if let Some(vid) = base
                        .video_message
                        .as_option()
                        .or_else(|| base.ptv_message.as_option())
                    {
                        let mut cloned = vid.clone();
                        cloned.context_info = fwd_ctx.clone().into();
                        out.video_message = cloned.into();
                        matched = true;
                    } else if let Some(aud) = base.audio_message.as_option() {
                        let mut cloned = aud.clone();
                        cloned.context_info = fwd_ctx.clone().into();
                        out.audio_message = cloned.into();
                        matched = true;
                    } else if let Some(doc) = base.document_message.as_option() {
                        let mut cloned = doc.clone();
                        cloned.context_info = fwd_ctx.clone().into();
                        out.document_message = cloned.into();
                        matched = true;
                    } else if let Some(st) = base.sticker_message.as_option().or_else(|| {
                        base.audio_sticker_message
                            .as_option()
                            .and_then(|w| w.message.as_option())
                            .and_then(|m| unwrap_message_deep(m).sticker_message.as_option())
                    }) {
                        let mut cloned = st.clone();
                        cloned.context_info = fwd_ctx.clone().into();
                        out.sticker_message = cloned.into();
                        matched = true;
                    }

                    if matched {
                        forwarded_proto = Some(out);
                    }
                }
            }

            // Fallback: re-upload from cached data URL if raw_proto was missing or undecodable.
            if forwarded_proto.is_none() {
                let data_url_opt = match src.kind.as_str() {
                    "audio" => src.audio_data_url.as_deref(),
                    _ => src.media_data_url.as_deref(),
                };
                if let Some(data_url) = data_url_opt {
                    let b64_payload = match data_url.split_once(";base64,") {
                        Some((_, rest)) if data_url.starts_with("data:") => rest,
                        _ => data_url,
                    }
                    .trim();
                    if let Ok(bytes) = BASE64.decode(b64_payload) {
                        if !bytes.is_empty() {
                            let (media_type, default_mime) = match src.kind.as_str() {
                                "image" => (MediaType::Image, "image/jpeg"),
                                "video" | "gif" => (MediaType::Video, "video/mp4"),
                                "audio" => (MediaType::Audio, "audio/ogg"),
                                "sticker" | "audio_sticker" => (MediaType::Sticker, "image/webp"),
                                _ => (MediaType::Document, "application/octet-stream"),
                            };
                            let mime = src
                                .mime
                                .as_deref()
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                                .unwrap_or(default_mime);
                            if let Ok(upload) = client
                                .upload(bytes, media_type, UploadOptions::default())
                                .await
                            {
                                let mut out = wa::Message::default();
                                match media_type {
                                    MediaType::Image => {
                                        let mut img = wa::message::ImageMessage::default();
                                        img.url = Some(upload.url);
                                        img.direct_path = Some(upload.direct_path);
                                        img.media_key = Some(upload.media_key.to_vec());
                                        img.file_sha256 = Some(upload.file_sha256.to_vec());
                                        img.file_enc_sha256 = Some(upload.file_enc_sha256.to_vec());
                                        img.file_length = Some(upload.file_length);
                                        img.media_key_timestamp = Some(upload.media_key_timestamp);
                                        img.mimetype = Some(mime.to_string());
                                        img.caption = src.text.clone();
                                        img.context_info = fwd_ctx.clone().into();
                                        out.image_message = img.into();
                                    }
                                    MediaType::Video => {
                                        let mut vid = wa::message::VideoMessage::default();
                                        vid.url = Some(upload.url);
                                        vid.direct_path = Some(upload.direct_path);
                                        vid.media_key = Some(upload.media_key.to_vec());
                                        vid.file_sha256 = Some(upload.file_sha256.to_vec());
                                        vid.file_enc_sha256 = Some(upload.file_enc_sha256.to_vec());
                                        vid.file_length = Some(upload.file_length);
                                        vid.media_key_timestamp = Some(upload.media_key_timestamp);
                                        vid.streaming_sidecar = upload.streaming_sidecar;
                                        vid.mimetype = Some(mime.to_string());
                                        vid.caption = src.text.clone();
                                        if src.kind == "gif" {
                                            vid.gif_playback = Some(true);
                                        }
                                        vid.context_info = fwd_ctx.clone().into();
                                        out.video_message = vid.into();
                                    }
                                    MediaType::Audio => {
                                        let mut aud = wa::message::AudioMessage::default();
                                        aud.url = Some(upload.url);
                                        aud.direct_path = Some(upload.direct_path);
                                        aud.media_key = Some(upload.media_key.to_vec());
                                        aud.file_sha256 = Some(upload.file_sha256.to_vec());
                                        aud.file_enc_sha256 = Some(upload.file_enc_sha256.to_vec());
                                        aud.file_length = Some(upload.file_length);
                                        aud.media_key_timestamp = Some(upload.media_key_timestamp);
                                        aud.streaming_sidecar = upload.streaming_sidecar;
                                        aud.mimetype = Some(mime.to_string());
                                        aud.context_info = fwd_ctx.clone().into();
                                        out.audio_message = aud.into();
                                    }
                                    MediaType::Sticker => {
                                        let mut st = wa::message::StickerMessage::default();
                                        st.url = Some(upload.url);
                                        st.direct_path = Some(upload.direct_path);
                                        st.media_key = Some(upload.media_key.to_vec());
                                        st.file_sha256 = Some(upload.file_sha256.to_vec());
                                        st.file_enc_sha256 = Some(upload.file_enc_sha256.to_vec());
                                        st.file_length = Some(upload.file_length);
                                        st.media_key_timestamp = Some(upload.media_key_timestamp);
                                        st.mimetype = Some(mime.to_string());
                                        st.context_info = fwd_ctx.clone().into();
                                        out.sticker_message = st.into();
                                    }
                                    _ => {
                                        let mut doc = wa::message::DocumentMessage::default();
                                        doc.url = Some(upload.url);
                                        doc.direct_path = Some(upload.direct_path);
                                        doc.media_key = Some(upload.media_key.to_vec());
                                        doc.file_sha256 = Some(upload.file_sha256.to_vec());
                                        doc.file_enc_sha256 = Some(upload.file_enc_sha256.to_vec());
                                        doc.file_length = Some(upload.file_length);
                                        doc.media_key_timestamp = Some(upload.media_key_timestamp);
                                        doc.mimetype = Some(mime.to_string());
                                        doc.file_name = src.file_name.clone();
                                        doc.title = src.file_name.clone();
                                        doc.caption = src.text.clone();
                                        doc.context_info = fwd_ctx.clone().into();
                                        out.document_message = doc.into();
                                    }
                                }
                                forwarded_proto = Some(out);
                            }
                        }
                    }
                }
            }
        }

        let proto_msg = match forwarded_proto {
            Some(p) => p,
            None => {
                effective_kind = "text".to_string();
                let text_body = src
                    .text
                    .clone()
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| preview_for_message(&src));
                let mut ext = wa::message::ExtendedTextMessage::default();
                ext.text = Some(text_body);
                ext.context_info = fwd_ctx.into();
                let mut out = wa::Message::default();
                out.extended_text_message = ext.into();
                out
            }
        };

        let encoded_proto = if is_media_kind && effective_kind != "text" {
            ProtoMessage::encode_to_vec(&proto_msg)
        } else {
            Vec::new()
        };

        let self_jid = client
            .pn()
            .map(|j| j.to_string())
            .unwrap_or_else(|| "me".to_string());
        let self_name = {
            let pn = client.push_name();
            if pn.is_empty() {
                "You".to_string()
            } else {
                pn
            }
        };

        let mut sent_messages = Vec::with_capacity(target_chat_jids.len());
        for target_raw in target_chat_jids {
            let canonical_target = self.db.resolve_canonical_jid(&target_raw);
            if canonical_target.is_empty() {
                continue;
            }
            let jid: Jid = canonical_target
                .parse()
                .map_err(|e| anyhow!("Invalid recipient JID '{canonical_target}': {e}"))?;

            let send_res = client
                .send_message(jid.clone(), for_recipient(&jid, proto_msg.clone()))
                .await
                .map_err(|e| anyhow!("Failed to forward message to {canonical_target}: {e}"))?;

            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs() as i64)
                .unwrap_or(0);

            let sent_msg = ChatMessage {
                id: send_res.message_id.to_string(),
                chat_jid: canonical_target.clone(),
                sender_jid: self_jid.clone(),
                sender_name: self_name.clone(),
                from_me: true,
                timestamp: now,
                kind: effective_kind.clone(),
                text: if effective_kind == "text" {
                    src.text
                        .clone()
                        .filter(|s| !s.trim().is_empty())
                        .or_else(|| Some(preview_for_message(&src)))
                } else {
                    src.text.clone()
                },
                media_data_url: if effective_kind == "text" {
                    None
                } else {
                    src.media_data_url.clone()
                },
                audio_data_url: if effective_kind == "text" {
                    None
                } else {
                    src.audio_data_url.clone()
                },
                mime: if effective_kind == "text" {
                    None
                } else {
                    src.mime.clone()
                },
                file_name: if effective_kind == "text" {
                    None
                } else {
                    src.file_name.clone()
                },
                starred: false,
                buttons: None,
                quoted_id: None,
                quoted_sender: None,
                quoted_text: None,
                receipt_status: "sent".to_string(),
                edited: false,
                revoked: false,
                forwarded: true,
                reactions: Vec::new(),
                mentions: None,
            link_title: None,
            link_description: None,
            link_url: None,
            };

            self.db.upsert_message(&sent_msg)?;
            if !encoded_proto.is_empty() {
                if let Err(e) =
                    self.db
                        .save_message_raw(&canonical_target, &sent_msg.id, &encoded_proto)
                {
                    debug!(
                        "Failed to store raw_proto for forwarded media {}: {e}",
                        sent_msg.id
                    );
                }
            }

            let resolved_chat_name = self.db.resolve_chat_title(&canonical_target);
            let preview = format_chat_preview(&preview_for_message(&sent_msg), true);
            let summary = self.db.upsert_chat(
                &ChatSummary {
                    jid: canonical_target.clone(),
                    name: resolved_chat_name,
                    last_message: preview,
                    timestamp: now,
                    unread: 0,
                    is_group: canonical_target.ends_with("@g.us"),
                    is_channel: is_channel_jid(&canonical_target),
                    pinned: false,
                    muted: false,
                    archived: false,
                    avatar_hue: hue_from_jid(&canonical_target),
                    avatar_url: None,
                    favorite: false,
                    blocked: false,
                    pinned_message_id: None,
                    last_status: None,
                },
                true,
            )?;

            let _ = self.app.emit("wa:message", &sent_msg);
            let _ = self.app.emit("wa:chat_updated", &summary);
            sent_messages.push(sent_msg);
        }

        Ok(sent_messages)
    }
}

fn update_snapshot_and_emit(
    app: &AppHandle,
    snapshot: &Arc<RwLock<SessionSnapshot>>,
    f: impl FnOnce(&mut SessionSnapshot),
) -> SessionSnapshot {
    let updated = {
        let mut guard = snapshot.write().expect("snapshot lock poisoned");
        f(&mut guard);
        guard.clone()
    };
    let _ = app.emit("wa:status", &updated);
    updated
}

pub(crate) async fn open_session_store(session: &SessionDb) -> Result<SqliteStore> {
    let path = session.path.to_str().ok_or_else(|| anyhow!("session db path is not valid UTF-8"))?;
    let mut config = SqliteDatabaseConfig::default();
    if let Some(key) = session.key.clone() {
        config = config.with_connection_init(move |conn| {
            use diesel::connection::SimpleConnection;
            conn.batch_execute(&key.pragma())?;
            // Fails here, before anything is written, when the key is not the right one.
            conn.batch_execute("SELECT count(*) FROM sqlite_master;")?;
            Ok(())
        });
    }
    Ok(SqliteDatabase::open(path, config).await?.store(1))
}

fn read_lid_pn_mappings(session_db: &SessionDb) -> Result<Vec<(String, String)>> {
    let conn = session_db.open_read_only()?;
    let mut stmt = conn.prepare("SELECT lid, phone_number FROM lid_pn_mapping")?;
    let rows = stmt.query_map([], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

fn is_media_kind(kind: &str) -> bool {
    matches!(
        kind,
        "image" | "video" | "gif" | "audio" | "sticker" | "audio_sticker" | "document"
    )
}

async fn handle_wa_event(
    event: Arc<Event>,
    client: Arc<Client>,
    app: AppHandle,
    db: Arc<DataStore>,
    snapshot: Arc<RwLock<SessionSnapshot>>,
    sync_flag: Arc<AtomicBool>,
    session_db: SessionDb,
    pending_incoming_calls: Arc<StdMutex<HashMap<String, IncomingCall>>>,
    active_calls: Arc<StdMutex<HashMap<String, (Jid, Jid)>>>,
    active_call_handles: Arc<AsyncMutex<HashMap<String, CallHandle>>>,
    call_audio: Arc<StdMutex<HashMap<String, CallAudio>>>,
) {
    if !matches!(db.pending_logout(), Ok(None)) {
        return;
    }
    if !matches!(&*event, Event::PairingQrCode(_) | Event::PairSuccess(_) |
        Event::Connected(_) | Event::Disconnected(_) | Event::LoggedOut(_))
        && snapshot.read().expect("snapshot lock poisoned").status != "connected"
        // What arrives while reconnecting belongs to the same account and is not sent twice.
        && !client.pn().is_some_and(|pn| db.get_meta("account_user").as_deref() == Some(&*pn.user)) {
        return;
    }
    if sync::apply_phone_change(&event, &client, &db, &app) {
        return;
    }
    match &*event {
        Event::PairingQrCode(qr) => {
            info!("Received WhatsApp pairing QR code");
            let code = qr.code.clone();
            update_snapshot_and_emit(&app, &snapshot, |s| {
                s.status = "qr".to_string();
                s.qr_code = Some(code.clone());
                s.error = None;
            });
            let _ = app.emit("wa:qr", QrPayload { qr: code });
        }
        Event::PairSuccess(_) => {
            update_snapshot_and_emit(&app, &snapshot, |s| {
                if s.status != "connected" {
                    s.status = "connecting".into();
                    s.qr_code = None;
                }
            });
        }
        Event::Connected(_) => {
            let user = client.pn().map(|j| j.user.to_string()).unwrap_or_default();
            if let Err(e) = db.bind_account(&user) {
                update_snapshot_and_emit(&app, &snapshot, |s| {
                    *s = SessionSnapshot::default();
                    s.status = "disconnected".into();
                    s.error = Some(format!("No se pudo validar el historial. {e}"));
                });
                return;
            }
            start_backfills(&db, &app);
            let self_jid = client.pn().map(|j| j.to_string());
            let self_lid = client.lid().map(|j| j.to_string());
            let self_name = {
                let pn = client.push_name();
                if pn.is_empty() { None } else { Some(pn) }
            };
            update_snapshot_and_emit(&app, &snapshot, |s| {
                s.status = "connected".to_string();
                s.qr_code = None;
                if self_jid.is_some() {
                    s.self_jid = self_jid.clone();
                }
                if self_name.is_some() {
                    s.self_name = self_name.clone();
                }
                s.error = None;
            });
            sync::on_connected(&client, &db, &app);
            catchup::recover_dropped_messages(&client, &db, session_db.clone());

            // Persist own LID -> PN mapping immediately so self-chat messages from phone resolve canonically.
            if let (Some(lid), Some(pn)) = (&self_lid, &self_jid) {
                if let Err(e) = db.upsert_lid_pn_mapping(lid, pn) {
                    warn!("Failed to store self LID-PN mapping: {e}");
                }
            }

            // 1. Reconcile LID <-> PN mappings from wa_session.db into lid_pn_map, contacts & chats,
            //    then merge any duplicate @lid chats into their canonical PN chats.
            let reconcile_session = session_db.clone();
            let reconcile_db = Arc::clone(&db);
            let reconcile_app = app.clone();
            tokio::task::spawn_blocking(move || {
                match read_lid_pn_mappings(&reconcile_session) {
                    Ok(mappings) => {
                        info!(
                            "Reconciling {} LID-PN mappings from session DB",
                            mappings.len()
                        );
                        match reconcile_db.reconcile_lid_pn_mappings(&mappings) {
                            Ok(updated) => {
                                for chat in updated {
                                    let _ = reconcile_app.emit("wa:chat_updated", &chat);
                                }
                            }
                            Err(e) => warn!("Failed to reconcile LID-PN mappings: {e}"),
                        }
                    }
                    Err(e) => debug!("Could not read lid_pn_mapping from session DB: {e}"),
                }

                match reconcile_db.merge_duplicate_lid_chats() {
                    Ok(merged) if merged > 0 => {
                        info!("Merged/migrated {merged} LID chats into canonical PN chats");
                        let _ = reconcile_app.emit("wa:chats_reloaded", ());
                    }
                    Ok(_) => {}
                    Err(e) => warn!("Failed to merge duplicate LID chats: {e}"),
                }
            });

            // 2. Mark self chat(s) cleanly as "@username (Tú)" or "{self_name} (Tú)" or "Tú".
            let self_username = self_jid
                .as_deref()
                .and_then(|j| db.resolve_username(j))
                .or_else(|| self_lid.as_deref().and_then(|j| db.resolve_username(j)));
            let self_label = if let Some(ref u) = self_username {
                format!("{u} (Tú)")
            } else if let Some(n) = self_name.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                format!("{n} (Tú)")
            } else {
                "Tú".to_string()
            };
            for self_target in [self_jid.as_deref(), self_lid.as_deref()]
                .into_iter()
                .flatten()
            {
                if let Ok(Some(updated)) = db.set_chat_name(self_target, &self_label) {
                    let _ = app.emit("wa:chat_updated", &updated);
                }
            }

            spawn_metadata_and_avatar_sync(
                Arc::clone(&client),
                Arc::clone(&db),
                app.clone(),
                Arc::clone(&sync_flag),
            );

            // 3. Resync phone-book contacts (CriticalUnblockLow) and pins/mutes (RegularHigh)
            // if not yet completed for contacts_synced_v3.
            if db.get_meta("contacts_synced_v3").as_deref() != Some("1") {
                let resync_client = Arc::clone(&client);
                let resync_db = Arc::clone(&db);
                tokio::spawn(async move {
                    info!("Resyncing WhatsApp contacts (CriticalUnblockLow & RegularHigh)...");
                    match resync_client
                        .resync_app_state_collection(whatsapp_rust::WAPatchName::CriticalUnblockLow)
                        .await
                    {
                        Ok(_) => {
                            if let Err(e) = resync_db.set_meta("contacts_synced_v3", "1") {
                                warn!("Failed to persist contacts_synced_v3 flag: {e}");
                            }
                        }
                        Err(e) => {
                            warn!("Contact app-state resync (CriticalUnblockLow) failed: {e}");
                        }
                    }
                    if let Err(e) = resync_client
                        .resync_app_state_collection(whatsapp_rust::WAPatchName::RegularHigh)
                        .await
                    {
                        warn!("App-state resync (RegularHigh) failed: {e}");
                    }
                });
            }

            // 4. Resync archived & pinned state (RegularLow + RegularHigh) once for existing sessions.
            if db.get_meta("archive_pins_synced_v2").as_deref() != Some("1") {
                let resync_client = Arc::clone(&client);
                let resync_db = Arc::clone(&db);
                tokio::spawn(async move {
                    info!("Resyncing WhatsApp archives & pins (RegularLow & RegularHigh)...");
                    let low_ok = match resync_client
                        .resync_app_state_collection(whatsapp_rust::WAPatchName::RegularLow)
                        .await
                    {
                        Ok(_) => true,
                        Err(e) => {
                            warn!("App-state resync (RegularLow) failed: {e}");
                            false
                        }
                    };
                    let high_ok = match resync_client
                        .resync_app_state_collection(whatsapp_rust::WAPatchName::RegularHigh)
                        .await
                    {
                        Ok(_) => true,
                        Err(e) => {
                            warn!("App-state resync (RegularHigh) failed: {e}");
                            false
                        }
                    };
                    if low_ok && high_ok {
                        if let Err(e) = resync_db.set_meta("archive_pins_synced_v2", "1") {
                            warn!("Failed to persist archive_pins_synced_v1 flag: {e}");
                        }
                    }
                });
            }

            // 5. One-time PDO recovery for chats that have `unsupported` messages without `raw_proto`.
            if db.get_meta("recover_unsupported_pdo_v1").as_deref() != Some("1") {
                let pdo_client = Arc::clone(&client);
                let pdo_db = Arc::clone(&db);
                tokio::spawn(async move {
                    tokio::time::sleep(Duration::from_secs(2)).await;
                    match pdo_db.list_chats_with_unsupported_missing_proto(12) {
                        Ok(chats) => {
                            info!(
                                "PDO recovery: requesting history for {} chats with unsupported messages",
                                chats.len()
                            );
                            for (chat_jid, msg_id, from_me, ts) in chats {
                                let Ok(jid) = chat_jid.parse::<Jid>() else {
                                    continue;
                                };
                                match pdo_client
                                    .fetch_message_history(
                                        &jid,
                                        &msg_id,
                                        from_me,
                                        normalize_unix_seconds(ts),
                                        25,
                                    )
                                    .await
                                {
                                    Ok(req_id) => {
                                        info!(
                                            "PDO recovery requested for {chat_jid} (req_id={req_id})"
                                        );
                                    }
                                    Err(e) => {
                                        warn!("PDO recovery failed for {chat_jid}: {e}");
                                    }
                                }
                                tokio::time::sleep(Duration::from_millis(400)).await;
                            }
                            if let Err(e) = pdo_db.set_meta("recover_unsupported_pdo_v1", "1") {
                                warn!("Failed to persist recover_unsupported_pdo_v1 flag: {e}");
                            }
                        }
                        Err(e) => {
                            warn!("PDO recovery query failed: {e}");
                        }
                    }
                });
            }

            // 6. One-time PDO recovery for status stories missing raw_proto so HD media can be downloaded.
            if db.get_meta("recover_statuses_pdo_v1").as_deref() != Some("1") {
                let pdo_client = Arc::clone(&client);
                let pdo_db = Arc::clone(&db);
                tokio::spawn(async move {
                    tokio::time::sleep(Duration::from_secs(3)).await;
                    let Ok(status_jid) = "status@broadcast".parse::<Jid>() else {
                        return;
                    };

                    let oldest = match pdo_db.get_oldest_status_without_raw_proto() {
                        Ok(v) => v,
                        Err(e) => {
                            warn!("Status PDO recovery (oldest) query failed: {e}");
                            None
                        }
                    };
                    let newest = match pdo_db.get_newest_status_without_raw_proto() {
                        Ok(v) => v,
                        Err(e) => {
                            warn!("Status PDO recovery (newest) query failed: {e}");
                            None
                        }
                    };

                    let mut oldest_id: Option<String> = None;
                    if let Some((id, ts)) = oldest {
                        oldest_id = Some(id.clone());
                        match pdo_client
                            .fetch_message_history(
                                &status_jid,
                                &id,
                                false,
                                normalize_unix_seconds(ts),
                                35,
                            )
                            .await
                        {
                            Ok(req_id) => {
                                info!(
                                    "Status PDO recovery (oldest) requested (anchor={id}, req_id={req_id})"
                                );
                            }
                            Err(e) => {
                                warn!("Status PDO recovery (oldest) failed: {e}");
                            }
                        }
                    }

                    if let Some((id, ts)) = newest {
                        if oldest_id.as_deref() != Some(id.as_str()) {
                            tokio::time::sleep(Duration::from_millis(400)).await;
                            match pdo_client
                                .fetch_message_history(
                                    &status_jid,
                                    &id,
                                    false,
                                    normalize_unix_seconds(ts),
                                    35,
                                )
                                .await
                            {
                                Ok(req_id) => {
                                    info!(
                                        "Status PDO recovery (newest) requested (anchor={id}, req_id={req_id})"
                                    );
                                }
                                Err(e) => {
                                    warn!("Status PDO recovery (newest) failed: {e}");
                                }
                            }
                        }
                    }

                    if let Err(e) = pdo_db.set_meta("recover_statuses_pdo_v1", "1") {
                        warn!("Failed to persist recover_statuses_pdo_v1 flag: {e}");
                    }
                });
            }

            // 7. One-time PDO placeholder resend recovery for statuses missing raw_proto.
            if db.get_meta("recover_statuses_placeholder_v1").as_deref() != Some("1") {
                let pdo_client = Arc::clone(&client);
                let pdo_db = Arc::clone(&db);
                tokio::spawn(async move {
                    tokio::time::sleep(Duration::from_secs(4)).await;
                    let Ok(status_jid) = "status@broadcast".parse::<Jid>() else {
                        return;
                    };
                    match pdo_db.list_statuses_without_raw_proto(12) {
                        Ok(statuses) => {
                            let total = statuses.len();
                            let mut requested = 0usize;
                            for (status_id, author_jid_str, _ts) in statuses {
                                let Ok(sender_jid) = author_jid_str.parse::<Jid>() else {
                                    continue;
                                };
                                let mut msg_info =
                                    whatsapp_rust::types::message::MessageInfo::default();
                                msg_info.is_status_stanza = true;
                                msg_info.id = status_id.clone().into();
                                msg_info.source.chat = status_jid.clone();
                                msg_info.source.sender = sender_jid;
                                msg_info.source.is_group = true;
                                msg_info.source.is_from_me = false;
                                let info_arc = Arc::new(msg_info);
                                match pdo_client
                                    .retry_pdo_placeholder_resend_request(&info_arc)
                                    .await
                                {
                                    Ok(Some(req_id)) => {
                                        requested += 1;
                                        info!(
                                            "Status PDO placeholder resend requested for {status_id} (author={author_jid_str}, req_id={req_id})"
                                        );
                                    }
                                    Ok(None) => {
                                        debug!(
                                            "Status PDO placeholder resend already pending for {status_id}"
                                        );
                                    }
                                    Err(e) => {
                                        warn!(
                                            "Status PDO placeholder resend failed for {status_id}: {e}"
                                        );
                                    }
                                }
                                tokio::time::sleep(Duration::from_millis(350)).await;
                            }
                            info!(
                                "Status PDO placeholder resend complete: requested {requested}/{total} statuses"
                            );
                            if let Err(e) =
                                pdo_db.set_meta("recover_statuses_placeholder_v1", "1")
                            {
                                warn!(
                                    "Failed to persist recover_statuses_placeholder_v1 flag: {e}"
                                );
                            }
                        }
                        Err(e) => {
                            warn!("Status PDO placeholder resend query failed: {e}");
                        }
                    }
                });
            }
            // 7b. One-time repair of unread badges inflated by re-delivered messages.
            if db.get_meta("repair_unread_counts_v1").as_deref() != Some("1") {
                match db.repair_inflated_unread_counts() {
                    Ok(n) => {
                        info!("Repaired {n} inflated unread counters");
                        let _ = db.set_meta("repair_unread_counts_v1", "1");
                        let _ = app.emit("wa:chats_reloaded", ());
                    }
                    Err(e) => warn!("Failed to repair unread counters: {e}"),
                }
            }

            // 7b. "Recientes": download the stickers this account sent most recently, one per
            //     file, so the tray is filled even when they were never opened here.
            static RECENT_STICKERS_STARTED: AtomicBool = AtomicBool::new(false);
            if !RECENT_STICKERS_STARTED.swap(true, Ordering::SeqCst)
                && let Ok(protos) = db.recent_sent_sticker_protos(400)
            {
                let mut seen = std::collections::HashSet::new();
                let mut pending: Vec<(String, wa::StickerMetadata)> = Vec::new();
                for raw in protos {
                    let Ok(msg) = wa::Message::decode_from_slice(&raw) else {
                        continue;
                    };
                    let Some(st) = unwrap_message_deep(&msg).sticker_message.as_option() else {
                        continue;
                    };
                    let mut meta = wa::StickerMetadata::default();
                    meta.url = st.url.clone();
                    meta.file_sha256 = st.file_sha256.clone();
                    meta.file_enc_sha256 = st.file_enc_sha256.clone();
                    meta.media_key = st.media_key.clone();
                    meta.mimetype = st.mimetype.clone();
                    meta.height = st.height;
                    meta.width = st.width;
                    meta.direct_path = st.direct_path.clone();
                    meta.file_length = st.file_length;
                    meta.is_lottie = st.is_lottie;
                    let Some(id) = sticker_meta_id("rec", &meta) else { continue };
                    if seen.insert(id.clone()) {
                        pending.push((id, meta));
                    }
                    if pending.len() >= 40 {
                        break;
                    }
                }
                if !pending.is_empty() {
                    spawn_sticker_downloads(Arc::clone(&client), Arc::clone(&db), app.clone(), pending);
                }
            }

            if db.get_meta("repair_receipts_v1").as_deref() != Some("1") {
                match db.repair_receipt_statuses() {
                    Ok(n) => {
                        info!("Repaired {n} message tick(s)");
                        let _ = db.set_meta("repair_receipts_v1", "1");
                        if n > 0 {
                            let _ = app.emit("wa:chats_reloaded", ());
                        }
                    }
                    Err(e) => warn!("Failed to repair ticks: {e}"),
                }
            }

            // 8. One-time resync of RegularLow so existing read states and favorite stickers from the phone arrive.
            if db.get_meta("resync_read_state_v3").as_deref() != Some("1") {
                let resync_client = Arc::clone(&client);
                let resync_db = Arc::clone(&db);
                tokio::spawn(async move {
                    info!("Resyncing WhatsApp read state (RegularLow)...");
                    match resync_client
                        .resync_app_state_collection(whatsapp_rust::WAPatchName::RegularLow)
                        .await
                    {
                        Ok(_) => {
                            if let Err(e) = resync_db.set_meta("resync_read_state_v3", "1") {
                                warn!("Failed to persist resync_read_state_v1 flag: {e}");
                            }
                        }
                        Err(e) => {
                            warn!("Read-state app-state resync (RegularLow) failed: {e}");
                        }
                    }
                });
            }

            // 9. One-time migration `normalize_unsaved_chat_names_v1`:
            //    Force CriticalUnblockLow sync -> wait 2.5s for ContactUpdate -> batch get_user_info
            //    for unsaved 1-to-1 chats -> normalize titles to book > business > @username > formatted phone.
            if db.get_meta("normalize_unsaved_chat_names_v1").as_deref() != Some("1") {
                let norm_client = Arc::clone(&client);
                let norm_db = Arc::clone(&db);
                let norm_app = app.clone();
                let norm_self_jid = self_jid.clone();
                let norm_self_lid = self_lid.clone();
                let norm_self_name = self_name.clone();
                tokio::spawn(async move {
                    info!("Running normalize_unsaved_chat_names_v1: resyncing CriticalUnblockLow...");
                    if let Err(e) = norm_client
                        .resync_app_state_collection(whatsapp_rust::WAPatchName::CriticalUnblockLow)
                        .await
                    {
                        warn!("normalize_unsaved_chat_names_v1 CriticalUnblockLow resync failed: {e}");
                    }

                    // Wait for ContactUpdate events to land and mark phonebook contacts as source = 'book'.
                    tokio::time::sleep(Duration::from_millis(2500)).await;

                    let unsaved_chats = match norm_db.list_unsaved_direct_chats() {
                        Ok(list) => list,
                        Err(e) => {
                            warn!("normalize_unsaved_chat_names_v1 list_unsaved_direct_chats failed: {e}");
                            return;
                        }
                    };

                    let mut query_jids: Vec<Jid> = Vec::new();
                    for chat_jid in &unsaved_chats {
                        let linked = norm_db.linked_jids(chat_jid);
                        let preferred = linked
                            .iter()
                            .find(|j| j.ends_with("@s.whatsapp.net"))
                            .cloned()
                            .unwrap_or_else(|| chat_jid.clone());
                        if let Ok(parsed) = preferred.parse::<Jid>() {
                            if !query_jids.contains(&parsed) {
                                query_jids.push(parsed);
                            }
                        }
                    }
                    if let Some(ref sj) = norm_self_jid {
                        if let Ok(parsed) = sj.parse::<Jid>() {
                            if !query_jids.contains(&parsed) {
                                query_jids.push(parsed);
                            }
                        }
                    }

                    let self_jid_bare = norm_self_jid.as_deref().map(bare_jid);
                    let self_lid_bare = norm_self_lid.as_deref().map(bare_jid);
                    let mut detected_self_username: Option<String> = None;

                    for chunk in query_jids.chunks(40) {
                        match norm_client.contacts().get_user_info(chunk).await {
                            Ok(map) => {
                                for (jid, info) in map {
                                    let verified = info
                                        .verified_name
                                        .as_ref()
                                        .and_then(|v| v.name.as_deref())
                                        .map(str::trim)
                                        .filter(|s| !s.is_empty())
                                        .map(ToOwned::to_owned);
                                    let username = info
                                        .username
                                        .as_deref()
                                        .map(str::trim)
                                        .filter(|s| !s.is_empty())
                                        .map(|u| {
                                            let handle = u.trim_start_matches('@').trim();
                                            format!("@{handle}")
                                        })
                                        .filter(|s| s.len() > 1);
                                    let pn_str = info
                                        .pn_jid
                                        .as_ref()
                                        .map(ToString::to_string)
                                        .unwrap_or_else(|| jid.to_string());
                                    let lid_str = info.lid.as_ref().map(ToString::to_string);

                                    let pn_bare = bare_jid(&pn_str);
                                    let is_self = self_jid_bare.as_deref() == Some(pn_bare.as_str())
                                        || lid_str.as_deref().is_some_and(|l| {
                                            self_lid_bare.as_deref() == Some(bare_jid(l).as_str())
                                        });
                                    if is_self && detected_self_username.is_none() {
                                        if let Some(ref u) = username {
                                            detected_self_username = Some(u.clone());
                                        }
                                    }

                                    if let Some(ref biz) = verified {
                                        let _ = norm_db.upsert_contact(
                                            &pn_str,
                                            Some(biz),
                                            lid_str.as_deref(),
                                            None,
                                            "business",
                                            username.as_deref(),
                                        );
                                    } else if let Some(ref u) = username {
                                        let _ = norm_db.upsert_contact(
                                            &pn_str,
                                            Some(u),
                                            lid_str.as_deref(),
                                            None,
                                            "username",
                                            Some(u),
                                        );
                                    }
                                }
                            }
                            Err(e) => {
                                warn!("normalize_unsaved_chat_names_v1 get_user_info batch failed: {e}");
                            }
                        }
                        tokio::time::sleep(Duration::from_millis(150)).await;
                    }

                    let mut self_jids: Vec<String> = Vec::new();
                    if let Some(ref sj) = norm_self_jid {
                        self_jids.push(sj.clone());
                    }
                    if let Some(ref sl) = norm_self_lid {
                        self_jids.push(sl.clone());
                    }
                    let final_self_label = if let Some(ref u) = detected_self_username {
                        format!("{u} (Tú)")
                    } else if let Some(u) = norm_self_jid
                        .as_deref()
                        .and_then(|j| norm_db.resolve_username(j))
                    {
                        format!("{u} (Tú)")
                    } else if let Some(n) = norm_self_name
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        format!("{n} (Tú)")
                    } else {
                        "Tú".to_string()
                    };

                    match norm_db.normalize_unsaved_chat_names(&self_jids, Some(&final_self_label)) {
                        Ok(changed) => {
                            info!(
                                "normalize_unsaved_chat_names_v1 complete: normalized {changed} direct chats"
                            );
                            let _ = norm_app.emit("wa:chats_reloaded", ());
                            if let Err(e) =
                                norm_db.set_meta("normalize_unsaved_chat_names_v1", "1")
                            {
                                warn!(
                                    "Failed to persist normalize_unsaved_chat_names_v1 flag: {e}"
                                );
                            }
                        }
                        Err(e) => {
                            warn!("normalize_unsaved_chat_names_v1 DB update failed: {e}");
                        }
                    }
                });
            }
        }
        Event::Disconnected(_) => {
            warn!("WhatsApp disconnected");
            update_snapshot_and_emit(&app, &snapshot, |s| {
                // A linked account keeps trying on its own; only an unlinked one goes back to the code.
                if s.status == "connected" || client.pn().is_some() {
                    s.status = "connecting".to_string();
                } else {
                    s.status = "disconnected".to_string();
                }
            });
        }
        Event::LoggedOut(info_out) => {
            warn!("WhatsApp logged out: {:?}", info_out.reason);
            if let Err(e) = db.set_meta("session_invalidated", "1") {
                error!("No se pudo guardar la desvinculación: {e}");
            }
            update_snapshot_and_emit(&app, &snapshot, |s| {
                s.status = "disconnected".to_string();
                s.qr_code = None;
                s.self_jid = None;
                s.self_name = None;
                s.error = Some("Se cerró la sesión desde el teléfono. Escanea el código QR para volver a vincular GlassApp.".to_string());
            });
        }
        Event::ContactUpdate(update) => {
            let jid_str = update.jid.to_string();
            let action = &update.action;
            let book_name = action
                .full_name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .or_else(|| {
                    action
                        .first_name
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                });
            let at_username = action
                .username
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|u| {
                    let handle = u.trim_start_matches('@').trim();
                    format!("@{handle}")
                })
                .filter(|s| s.len() > 1);
            let mut lid: Option<String> = action
                .lid_jid
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string())
                .or_else(|| {
                    if jid_str.ends_with("@lid") {
                        Some(jid_str.clone())
                    } else {
                        None
                    }
                });
            let mut pn: Option<String> = action
                .pn_jid
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string());

            if lid.is_none() || pn.is_none() {
                if let Ok(Some(entry)) = client.get_lid_pn_entry(&update.jid).await {
                    if lid.is_none() && !entry.lid.is_empty() {
                        lid = Some(format!("{}@lid", entry.lid));
                    }
                    if pn.is_none() && !entry.phone_number.is_empty() {
                        pn = Some(format!("{}@s.whatsapp.net", entry.phone_number));
                    }
                }
            }

            let primary_jid = pn.as_deref().unwrap_or(&jid_str);

            if let (Some(l), Some(p)) = (&lid, &pn) {
                let _ = db.upsert_lid_pn_mapping(l, p);
            }

            let (contact_name, source) = if let Some(bn) = book_name {
                (Some(bn), "book")
            } else if let Some(ref u) = at_username {
                (Some(u.as_str()), "username")
            } else {
                (None, "push")
            };

            if let Ok(updated_chats) = db.upsert_contact(
                primary_jid,
                contact_name,
                lid.as_deref(),
                None,
                source,
                at_username.as_deref(),
            ) {
                for chat in updated_chats {
                    let _ = app.emit("wa:chat_updated", &chat);
                }
            }
            // Phone-book contact names are authoritative; update matching chats (including linked LIDs) directly too.
            if let Some(authoritative_name) = book_name {
                let mut targets: HashSet<String> = HashSet::new();
                targets.insert(jid_str.clone());
                if let Some(ref p) = pn {
                    targets.insert(p.clone());
                }
                if let Some(ref l) = lid {
                    targets.insert(l.clone());
                }
                for linked in db.linked_jids(primary_jid) {
                    targets.insert(linked);
                }
                for target in targets {
                    if let Ok(Some(updated)) = db.set_chat_name(&target, authoritative_name) {
                        let _ = app.emit("wa:chat_updated", &updated);
                    }
                }
            }
        }
        Event::MarkChatAsReadUpdate(update) => {
            let read = update.action.read.unwrap_or(true);
            let read_ts = update
                .action_timestamp
                .unwrap_or(update.timestamp)
                .timestamp();
            let raw_jid = update.jid.to_string();
            let canonical = db.resolve_canonical_jid(&raw_jid);
            // A full sync repeats old "unread" marks of chats that were read since.
            if !read && update.from_full_sync
                || !db.claim_sync(&format!("read:{canonical}"), update.timestamp.timestamp_millis())
            {
                return;
            }
            info!(
                "Read state from another device: {canonical} read={read} until={read_ts} (full_sync={})",
                update.from_full_sync
            );
            let mut targets: HashSet<String> = HashSet::new();
            targets.insert(raw_jid);
            targets.insert(canonical.clone());
            for linked in db.linked_jids(&canonical) {
                targets.insert(linked);
            }
            for target in targets {
                if read {
                    let result = if read_ts > 0 {
                        db.mark_chat_read_until(&target, read_ts)
                    } else {
                        db.mark_chat_read(&target)
                    };
                    if let Ok(Some(updated)) = result {
                        let _ = app.emit("wa:chat_updated", &updated);
                    }
                } else if let Ok(Some(updated)) = db.mark_chat_unread(&target) {
                    let _ = app.emit("wa:chat_updated", &updated);
                }
            }
        }
        Event::PictureUpdate(update) => {
            if !update.removed {
                let pic_client = Arc::clone(&client);
                let pic_db = Arc::clone(&db);
                let pic_app = app.clone();
                let target_jid = update.jid.clone();
                tokio::spawn(async move {
                    let raw_jid_str = target_jid.to_string();
                    let canonical = pic_db.resolve_canonical_jid(&raw_jid_str);
                    let lookup_jid = canonical.parse::<Jid>().unwrap_or(target_jid);
                    let target = if canonical.ends_with("@g.us") {
                        ProfilePictureTarget::Group(&lookup_jid)
                    } else {
                        ProfilePictureTarget::Contact(&lookup_jid)
                    };
                    let req = ProfilePictureRequest::new(target, ProfilePictureType::Preview);
                    if let Ok(outcome) = pic_client.pictures().lookup(req).await {
                        if let Some(pic) = outcome.into_found() {
                            if !pic.url.is_empty() {
                                if let Ok(Some(updated)) =
                                    pic_db.set_chat_avatar(&canonical, &pic.url)
                                {
                                    let _ = pic_app.emit("wa:chat_updated", &updated);
                                }
                                let _ = pic_db.set_status_author_avatar(&canonical, &pic.url);
                            }
                        }
                    }
                });
            }
        }
        Event::OfflineSyncPreview(p) => catchup::catch_up_started(&app, p.messages),
        Event::OfflineSyncCompleted(_) | Event::OfflineSyncInterrupted(_) => {
            catchup::catch_up_finished(&app);
        }
        Event::Presence(p) => {
            let chat_jid = db.resolve_canonical_jid(&p.from.to_string());
            let status = if matches!(p.status, whatsapp_rust::PresenceStatus::Available) {
                "online"
            } else {
                "offline"
            };
            let last_seen = p.last_seen.map(|dt| dt.timestamp());
            let _ = app.emit(
                "wa:presence",
                PresencePayload {
                    chat_jid,
                    status: status.to_string(),
                    last_seen,
                },
            );
        }
        Event::ChatPresence(cp) => {
            let chat_jid = db.resolve_canonical_jid(&cp.source.chat.to_string());
            let status = match cp.state {
                whatsapp_rust::ChatActivity::Typing => "typing",
                whatsapp_rust::ChatActivity::RecordingAudio => "recording",
                _ => "paused",
            };
            let _ = app.emit(
                "wa:presence",
                PresencePayload {
                    chat_jid,
                    status: status.to_string(),
                    last_seen: None,
                },
            );
        }
        Event::Messages(_) => {
            let mut handled = 0;
            for inbound in event.messages() {
                process_inbound_message(inbound, &client, &app, &db).await;
                handled += 1;
            }
            catchup::catch_up_advanced(&app, handled);
        }
        Event::Receipt(receipt) => {
            use whatsapp_rust::types::presence::ReceiptType;
            let is_self_read = matches!(
                receipt.r#type,
                ReceiptType::ReadSelf | ReceiptType::PlayedSelf
            );
            let status = match receipt.r#type {
                ReceiptType::Read
                | ReceiptType::ReadSelf
                | ReceiptType::Played
                | ReceiptType::PlayedSelf => Some("read"),
                ReceiptType::Delivered => Some("delivered"),
                _ => None,
            };
            let raw_chat_jid = receipt.source.chat.to_string();
            let canonical = db.resolve_canonical_jid(&raw_chat_jid);

            // Statuses viewed on the phone. The notice usually names status@broadcast, but it can
            // also come from the account itself, so the message ids decide.
            let is_status_receipt = raw_chat_jid.starts_with("status@");
            let from_this_account = receipt.source.is_from_me
                || is_own_account(&client, &receipt.source.sender)
                || is_own_account(&client, &receipt.source.chat);
            if status == Some("read") && from_this_account {
                let mut ids: Vec<String> = receipt.message_ids.iter().map(ToString::to_string).collect();
                if is_status_receipt {
                    // Also the ones that have not arrived yet.
                    for id in &ids {
                        if let Err(e) = db.mark_status_viewed(id) {
                            error!("Could not store a status seen on the phone: {e}");
                        }
                    }
                } else {
                    ids = db.mark_known_statuses_viewed(&ids).unwrap_or_else(|e| {
                        error!("Could not store a status seen on the phone: {e}");
                        Vec::new()
                    });
                }
                if !ids.is_empty() {
                    let _ = app.emit("wa:status_viewed", &ids);
                    return;
                }
            }
            if is_status_receipt {
                return;
            }

            if is_self_read {
                info!(
                    "Read receipt from own device for {canonical}: {} message(s), offline={:?}",
                    receipt.message_ids.len(),
                    receipt.offline
                );
                // Another device of this account read the chat. Everything up to the moment of
                // reading (or the newest message the receipt names) is read.
                let ids: Vec<String> = receipt.message_ids.iter().map(|id| id.to_string()).collect();
                let mut read_ts = receipt.timestamp.timestamp();
                let mut targets: HashMap<String, i64> = HashMap::new();
                // Resolve chats through the stored messages too, so a receipt addressed with a
                // LID or PN form we do not use for the chat still finds it.
                for (chat, ts) in db.chats_for_message_ids(&ids) {
                    read_ts = read_ts.max(ts);
                    targets.insert(chat, 0);
                }
                targets.insert(raw_chat_jid, 0);
                targets.insert(canonical.clone(), 0);
                for linked in db.linked_jids(&canonical) {
                    targets.insert(linked, 0);
                }
                for target in targets.into_keys() {
                    if let Ok(Some(updated)) = db.mark_chat_read_until(&target, read_ts) {
                        let _ = app.emit("wa:chat_updated", &updated);
                    }
                }
            }

            if let Some(status_str) = status {
                let message_ids: Vec<String> = receipt
                    .message_ids
                    .iter()
                    .map(|id| id.to_string())
                    .filter(|s| !s.is_empty())
                    .collect();
                if !message_ids.is_empty() {
                    match db.update_messages_receipt_status(&canonical, &message_ids, status_str) {
                        Ok(reach) if !reach.is_empty() => {
                            for (chat, up_to) in reach {
                                let one_to_one =
                                    !chat.ends_with("@g.us") && !chat.ends_with("@newsletter");
                                if let Ok(Some(summary)) = db.get_chat(&chat) {
                                    let _ = app.emit("wa:chat_updated", &summary);
                                }
                                let _ = app.emit(
                                    "wa:receipt",
                                    ReceiptPayload {
                                        chat_jid: chat,
                                        message_ids: message_ids.clone(),
                                        status: status_str.to_string(),
                                        up_to_ts: one_to_one.then_some(up_to),
                                    },
                                );
                            }
                        }
                        Ok(_) => {
                            let _ = app.emit(
                                "wa:receipt",
                                ReceiptPayload {
                                    chat_jid: canonical,
                                    message_ids,
                                    status: status_str.to_string(),
                                    up_to_ts: None,
                                },
                            );
                        }
                        Err(e) => debug!("Failed to update receipt status for {canonical}: {e}"),
                    }
                }
            }
        }
        Event::CallLogSync(sync) => {
            let self_jid = client.pn().map(|j| j.to_string());
            let self_lid = client.lid().map(|j| j.to_string());
            if let Some(rec) = build_call_record_from_proto(
                &db,
                &sync.call_id,
                Some(&sync.call_creator_jid.to_string()),
                sync.from_me,
                sync.timestamp.timestamp(),
                &sync.record,
                self_jid.as_deref(),
                self_lid.as_deref(),
            ) {
                if let Err(e) = db.upsert_call(&rec) {
                    debug!("Failed to persist CallLogSync {}: {e}", rec.id);
                } else {
                    let _ = app.emit("wa:calls_updated", ());
                }
            }
        }
        Event::CallLogHistory(hist) => {
            let self_jid = client.pn().map(|j| j.to_string());
            let self_lid = client.lid().map(|j| j.to_string());
            let call_id = hist
                .record
                .call_id
                .as_deref()
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
                .unwrap_or_else(|| {
                    format!(
                        "hist-{}",
                        hist.timestamp.map(|t| t.timestamp()).unwrap_or(0)
                    )
                });
            let creator_str = hist.call_creator_jid.as_ref().map(ToString::to_string);
            let from_me = hist.from_me.unwrap_or(false);
            let fallback_ts = hist.timestamp.map(|t| t.timestamp()).unwrap_or(0);
            if let Some(rec) = build_call_record_from_proto(
                &db,
                &call_id,
                creator_str.as_deref(),
                from_me,
                fallback_ts,
                &hist.record,
                self_jid.as_deref(),
                self_lid.as_deref(),
            ) {
                if let Err(e) = db.upsert_call(&rec) {
                    debug!("Failed to persist CallLogHistory {}: {e}", rec.id);
                } else {
                    let _ = app.emit("wa:calls_updated", ());
                }
            }
        }
        Event::IncomingCall(incoming) => {
            use whatsapp_rust::types::call::CallAction;
            let now_ts = incoming
                .timestamp
                .map(|t| t.timestamp())
                .unwrap_or_else(|| {
                    std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .map(|d| d.as_secs() as i64)
                        .unwrap_or(0)
                });
            match &incoming.action {
                CallAction::Offer {
                    call_id,
                    call_creator,
                    caller_pn,
                    is_video,
                    group_jid,
                    ..
                } => {
                    pending_incoming_calls
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .insert(call_id.clone(), incoming.as_ref().clone());
                    active_calls
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .insert(call_id.clone(), (incoming.from.clone(), call_creator.clone()));
                    let raw_peer = group_jid
                        .as_ref()
                        .or(caller_pn.as_ref())
                        .unwrap_or(call_creator)
                        .to_string();
                    let peer_jid = db.resolve_canonical_jid(&raw_peer);
                    // Name priority: address book > business > @username > formatted phone.
                    // The caller's push name is never shown for unknown numbers.
                    let peer_name = db
                        .resolve_saved_name(&peer_jid)
                        .unwrap_or_else(|| fallback_name_from_jid(&peer_jid));
                    let peer_avatar_url = db.resolve_avatar(&peer_jid);

                    let rec = CallRecord {
                        id: call_id.clone(),
                        peer_jid: peer_jid.clone(),
                        peer_name: peer_name.clone(),
                        peer_avatar_url: peer_avatar_url.clone(),
                        is_video: *is_video,
                        is_outgoing: false,
                        outcome: "missed".to_string(),
                        timestamp: now_ts,
                        duration_secs: 0,
                    };
                    let _ = db.upsert_call(&rec);

                    let payload = IncomingCallPayload {
                        call_id: call_id.clone(),
                        peer_jid,
                        peer_name,
                        peer_avatar_url,
                        is_video: *is_video,
                    };
                    let _ = app.emit("wa:call_incoming", &payload);
                    crate::call_popup::show(&app, &db, &payload);
                    let _ = app.emit("wa:calls_updated", ());
                }
                CallAction::Terminate {
                    call_id,
                    reason,
                    duration,
                    ..
                } => {
                    pending_incoming_calls
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .remove(call_id);
                    active_calls
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .remove(call_id);
                    active_call_handles.lock().await.remove(call_id);
                    let audio = call_audio
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .remove(call_id);
                    drop(audio);
                    let dur_secs = duration.map(|d| d as i64);
                    let outcome = if dur_secs.unwrap_or(0) > 0
                        || reason.as_deref() == Some("accepted_elsewhere")
                    {
                        "answered"
                    } else if reason.as_deref() == Some("rejected_elsewhere") {
                        "rejected"
                    } else {
                        "missed"
                    };
                    let _ = db.update_call_outcome(call_id, outcome, dur_secs);
                    note_missed_call(&db, &app, call_id);
                    let _ = app.emit("wa:call_ended", call_id);
                    let _ = app.emit("wa:calls_updated", ());
                }
                // One of the other person's devices cannot take the call; the rest keep ringing.
                CallAction::Reject { reason: Some(reason), .. }
                    if matches!(reason.as_str(), "busy" | "enc") => {}
                CallAction::Reject { call_id, .. } => {
                    pending_incoming_calls
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .remove(call_id);
                    active_calls
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .remove(call_id);
                    active_call_handles.lock().await.remove(call_id);
                    let audio = call_audio
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .remove(call_id);
                    drop(audio);
                    let _ = db.update_call_outcome(call_id, "rejected", None);
                    let _ = app.emit("wa:call_ended", call_id);
                    let _ = app.emit("wa:calls_updated", ());
                }
                _ => {}
            }
        }
        Event::MissedCall(missed) => {
            let peer_jid = db.resolve_canonical_jid(&missed.from.to_string());
            let peer_name = db
                .resolve_saved_name(&peer_jid)
                .unwrap_or_else(|| fallback_name_from_jid(&peer_jid));
            let rec = CallRecord {
                id: missed.call_id.clone(),
                peer_jid,
                peer_name,
                peer_avatar_url: None,
                is_video: false,
                is_outgoing: false,
                outcome: "missed".to_string(),
                timestamp: missed.timestamp.timestamp(),
                duration_secs: 0,
            };
            let _ = db.upsert_call(&rec);
            note_missed_call(&db, &app, &missed.call_id);
            let _ = app.emit("wa:call_ended", &missed.call_id);
            let _ = app.emit("wa:calls_updated", ());
        }
        Event::CallEndedElsewhere(ended) => {
            use whatsapp_rust::types::call::ElsewhereOutcome;
            let outcome = match ended.outcome {
                ElsewhereOutcome::Accepted => "answered",
                ElsewhereOutcome::Rejected => "rejected",
                _ => "missed",
            };
            let peer_jid = db.resolve_canonical_jid(&ended.from.to_string());
            let peer_name = db
                .resolve_saved_name(&peer_jid)
                .unwrap_or_else(|| fallback_name_from_jid(&peer_jid));
            let rec = CallRecord {
                id: ended.call_id.clone(),
                peer_jid,
                peer_name,
                peer_avatar_url: None,
                is_video: false,
                is_outgoing: false,
                outcome: outcome.to_string(),
                timestamp: ended.timestamp.timestamp(),
                duration_secs: 0,
            };
            let _ = db.upsert_call(&rec);
            let _ = app.emit("wa:call_ended", &ended.call_id);
            let _ = app.emit("wa:calls_updated", ());
        }
        Event::HistorySync(lazy_sync) => {
            // The phone sends its favorite and recent stickers inside the history sync.
            if let Some(sync) = lazy_sync.get() {
                let mut pending: Vec<(String, wa::StickerMetadata)> = Vec::new();
                for st in &sync.favorite_stickers {
                    if let Some(id) = sticker_meta_id("fav", st) {
                        pending.push((id, st.clone()));
                    }
                }
                for st in &sync.recent_stickers {
                    if let Some(id) = sticker_meta_id("rec", st) {
                        pending.push((id, st.clone()));
                    }
                }
                if !pending.is_empty() {
                    info!(
                        "History sync carried {} favorite and {} recent sticker(s)",
                        sync.favorite_stickers.len(),
                        sync.recent_stickers.len()
                    );
                    spawn_sticker_downloads(Arc::clone(&client), Arc::clone(&db), app.clone(), pending);
                }
            }
            let sync_clone = (**lazy_sync).clone();
            let db_clone = Arc::clone(&db);
            let app_clone = app.clone();
            let self_jid = client.pn().map(|j| j.to_string());
            let self_lid = client.lid().map(|j| j.to_string());
            let self_name = {
                let pn = client.push_name();
                if pn.is_empty() { None } else { Some(pn) }
            };
            let res = tokio::task::spawn_blocking(move || {
                import_history_sync(
                    &sync_clone,
                    &db_clone,
                    &app_clone,
                    self_jid.as_deref(),
                    self_lid.as_deref(),
                    self_name.as_deref(),
                )
            })
            .await;
            if let Err(e) = res {
                error!("HistorySync import task failed: {e}");
            }
            // Pins, archives and mutes arrive by app-state sync right after linking, usually
            // before the chats exist here, so they found nothing to update. Once the first
            // big batch of chats is in, replay those collections.
            let is_bootstrap = lazy_sync
                .get()
                .map(|s| {
                    s.sync_type == wa::history_sync::HistorySyncType::INITIAL_BOOTSTRAP
                        || (s.sync_type == wa::history_sync::HistorySyncType::FULL
                            && s.progress.unwrap_or(0) >= 100)
                })
                .unwrap_or(false);
            if is_bootstrap {
                let c = Arc::clone(&client);
                tokio::spawn(async move {
                    for name in [
                        whatsapp_rust::WAPatchName::RegularLow,
                        whatsapp_rust::WAPatchName::RegularHigh,
                        whatsapp_rust::WAPatchName::Regular,
                    ] {
                        if let Err(e) = c.resync_app_state_collection(name).await {
                            warn!("App-state replay after history sync failed: {e}");
                        }
                    }
                    info!("Replayed pins, archives and mutes after history sync");
                });
            }
            spawn_metadata_and_avatar_sync(
                Arc::clone(&client),
                Arc::clone(&db),
                app.clone(),
                Arc::clone(&sync_flag),
            );
        }
        _ => {}
    }
}

/// WhatsApp's picture links carry their expiry date (`oe`, hexadecimal seconds) and stop working
/// after a few days. A missing link, or one with less than a day left, has to be asked for again.
fn avatar_is_stale(url: Option<&str>) -> bool {
    let Some(url) = url.map(str::trim).filter(|u| !u.is_empty()) else {
        return true;
    };
    url.split(['?', '&'])
        .find_map(|part| part.strip_prefix("oe="))
        .and_then(|hex| i64::from_str_radix(hex, 16).ok())
        .is_some_and(|expires| expires < crate::db::now_secs() + 86_400)
}

#[cfg(test)]
mod avatar_tests {
    use super::*;
    use crate::db::now_secs;

    #[test]
    fn expired_picture_links_are_asked_for_again() {
        let link = |secs: i64| format!("https://pps.whatsapp.net/v/a.jpg?ccb=1&oe={:X}&_nc=1", now_secs() + secs);
        assert!(avatar_is_stale(None));
        assert!(avatar_is_stale(Some(" ")));
        assert!(avatar_is_stale(Some(&link(-60))));
        assert!(avatar_is_stale(Some(&link(3_600))));
        assert!(!avatar_is_stale(Some(&link(5 * 86_400))));
        assert!(!avatar_is_stale(Some("https://static.whatsapp.net/a.png")));
    }
}

fn spawn_metadata_and_avatar_sync(
    client: Arc<Client>,
    db: Arc<DataStore>,
    app: AppHandle,
    sync_flag: Arc<AtomicBool>,
) {
    if sync_flag
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return;
    }

    tokio::spawn(async move {
        let chats = match db.list_chats() {
            Ok(list) => list,
            Err(e) => {
                warn!("Background metadata sync failed to list chats: {e}");
                sync_flag.store(false, Ordering::SeqCst);
                return;
            }
        };

        // 0a. Followed channels: their real names and pictures (the history only carries the
        //     numeric id), plus channels followed but without any message yet.
        match client.newsletter().list_subscribed().await {
            Ok(list) => {
                for meta in list {
                    let jid = meta.jid.to_string();
                    let name = meta.name.trim().to_string();
                    if name.is_empty() {
                        continue;
                    }
                    let summary = ChatSummary {
                        jid: jid.clone(),
                        name: name.clone(),
                        last_message: String::new(),
                        timestamp: 0,
                        unread: 0,
                        is_group: false,
                        is_channel: true,
                        pinned: false,
                        muted: meta.muted.unwrap_or(false),
                        archived: false,
                        avatar_hue: hue_from_jid(&jid),
                        avatar_url: None,
                        favorite: false,
                        blocked: false,
                        pinned_message_id: None,
                        last_status: None,
                    };
                    let _ = db.upsert_chat_history(&summary, false);
                    let mut updated = db.set_chat_name(&jid, &name).ok().flatten();
                    if let Some(url) = meta.preview_url.as_deref().or(meta.picture_url.as_deref()) {
                        if !url.is_empty() {
                            // Channel pictures come back as a path on the media host.
                            let url = if url.starts_with('/') {
                                format!("https://mmg.whatsapp.net{url}")
                            } else {
                                url.to_string()
                            };
                            if let Ok(Some(u)) = db.set_chat_avatar(&jid, &url) {
                                updated = Some(u);
                            }
                        }
                    }
                    if let Some(u) = updated {
                        let _ = app.emit("wa:chat_updated", &u);
                    }
                }
            }
            Err(e) => debug!("Could not list followed channels: {e}"),
        }

        // 0. Batch-query verified Business names (e.g. Dropi, WOM Colombia) and @usernames
        //    for non-group chats that still only have a phone number or fallback name.
        let mut user_query_jids: Vec<Jid> = Vec::new();
        for chat in chats.iter() {
            if user_query_jids.len() >= 150 {
                break;
            }
            if chat.is_group || chat.is_channel || !is_fallback_name(&chat.name, &chat.jid) {
                continue;
            }
            // Prefer the @s.whatsapp.net PN JID if linked, else the chat JID itself.
            let linked = db.linked_jids(&chat.jid);
            let preferred = linked
                .iter()
                .find(|j| j.ends_with("@s.whatsapp.net"))
                .cloned()
                .unwrap_or_else(|| chat.jid.clone());
            if let Ok(jid) = preferred.parse::<Jid>() {
                if !user_query_jids.contains(&jid) {
                    user_query_jids.push(jid);
                }
            }
        }
        for (i, chunk) in user_query_jids.chunks(25).enumerate() {
            // Spaced out: a burst right after linking is answered with rate-overlimit.
            if i > 0 {
                tokio::time::sleep(Duration::from_millis(1500)).await;
            }
            match client.contacts().get_user_info(chunk).await {
                Ok(map) => {
                    for (jid, info) in map {
                        let verified = info
                            .verified_name
                            .as_ref()
                            .and_then(|v| v.name.as_deref())
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(ToOwned::to_owned);
                        let username = info
                            .username
                            .as_deref()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(|u| {
                                if u.starts_with('@') {
                                    u.to_owned()
                                } else {
                                    format!("@{u}")
                                }
                            });
                        let (best_name, source) = if let Some(ref v) = verified {
                            (Some(v.as_str()), "business")
                        } else if let Some(ref u) = username {
                            (Some(u.as_str()), "username")
                        } else {
                            (None, "push")
                        };
                        if best_name.is_some() {
                            let pn_str = info
                                .pn_jid
                                .as_ref()
                                .map(ToString::to_string)
                                .unwrap_or_else(|| jid.to_string());
                            let lid_str = info.lid.as_ref().map(ToString::to_string);
                            if let Ok(updated) = db.upsert_contact(
                                &pn_str,
                                best_name,
                                lid_str.as_deref(),
                                None,
                                source,
                                username.as_deref(),
                            ) {
                                for summary in updated {
                                    let _ = app.emit("wa:chat_updated", &summary);
                                }
                            }
                        }
                    }
                }
                Err(e) => warn!("Batch get_user_info failed: {e}"),
            }
            tokio::time::sleep(std::time::Duration::from_millis(150)).await;
        }

        // Sort so non-archived, non-channel chats are synced FIRST, then archived chats.
        let mut ordered_chats = chats;
        ordered_chats.sort_by(|a, b| {
            a.is_channel
                .cmp(&b.is_channel)
                .then_with(|| a.archived.cmp(&b.archived))
                .then_with(|| b.timestamp.cmp(&a.timestamp))
        });

        let avatars_found = Arc::new(AtomicUsize::new(0));
        let semaphore = Arc::new(Semaphore::new(6));
        let mut handles = Vec::new();

        for chat in ordered_chats.into_iter() {
            if chat.is_channel {
                continue;
            }
            let Ok(jid) = chat.jid.parse::<Jid>() else {
                continue;
            };
            let needs_group_meta = chat.is_group && is_fallback_name(&chat.name, &chat.jid);
            let needs_avatar = avatar_is_stale(chat.avatar_url.as_deref());
            if !needs_group_meta && !needs_avatar {
                continue;
            }

            let Ok(permit) = semaphore.clone().acquire_owned().await else {
                break;
            };
            let client = Arc::clone(&client);
            let db = Arc::clone(&db);
            let app = app.clone();
            let avatars_found = Arc::clone(&avatars_found);

            handles.push(tokio::spawn(async move {
                let _permit = permit;

                // 1. Fetch group subject/metadata when group name is missing or fallback
                if needs_group_meta {
                    match client.groups().fetch_metadata(&jid).await {
                        Ok(meta) => {
                            if let Some(subject) = meta
                                .subject
                                .as_deref()
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                            {
                                if let Ok(Some(updated)) = db.set_chat_name(&chat.jid, subject) {
                                    let _ = app.emit("wa:chat_updated", &updated);
                                }
                            }
                        }
                        Err(e) => {
                            debug!("Failed to fetch group metadata for {}: {e}", chat.jid);
                        }
                    }
                }

                // 2. Fetch profile picture URL for ALL chats without one that still works.
                //    Resolve @lid -> canonical @s.whatsapp.net PN first so LID chats
                //    reliably return their profile photo.
                if needs_avatar {
                    let canonical = db.resolve_canonical_jid(&chat.jid);
                    let lookup_jid = canonical.parse::<Jid>().unwrap_or_else(|_| jid.clone());
                    let target = if chat.is_group {
                        ProfilePictureTarget::Group(&lookup_jid)
                    } else {
                        ProfilePictureTarget::Contact(&lookup_jid)
                    };
                    let req = ProfilePictureRequest::new(target, ProfilePictureType::Preview);
                    let mut pic_url: Option<String> = match client.pictures().lookup(req).await {
                        Ok(outcome) => outcome
                            .into_found()
                            .map(|p| p.url)
                            .filter(|u| !u.is_empty()),
                        Err(e) => {
                            debug!("Failed to fetch profile picture for {}: {e}", lookup_jid);
                            None
                        }
                    };

                    // Fallback to original JID if canonical PN lookup failed and differed
                    if pic_url.is_none() && lookup_jid != jid && !chat.is_group {
                        let req2 = ProfilePictureRequest::new(
                            ProfilePictureTarget::Contact(&jid),
                            ProfilePictureType::Preview,
                        );
                        if let Ok(outcome) = client.pictures().lookup(req2).await {
                            pic_url = outcome
                                .into_found()
                                .map(|p| p.url)
                                .filter(|u| !u.is_empty());
                        }
                    }

                    if let Some(url) = pic_url {
                        avatars_found.fetch_add(1, Ordering::Relaxed);
                        if let Ok(Some(updated)) = db.set_chat_avatar(&chat.jid, &url) {
                            let _ = app.emit("wa:chat_updated", &updated);
                        }
                        let _ = db.set_status_author_avatar(&chat.jid, &url);
                        if canonical != chat.jid {
                            if let Ok(Some(updated2)) = db.set_chat_avatar(&canonical, &url) {
                                let _ = app.emit("wa:chat_updated", &updated2);
                            }
                            let _ = db.set_status_author_avatar(&canonical, &url);
                        }
                    }
                }
            }));

            tokio::time::sleep(Duration::from_millis(15)).await;
        }

        for handle in handles {
            let _ = handle.await;
        }
        let total_avatars = avatars_found.load(Ordering::Relaxed);
        if total_avatars > 0 {
            info!("Background avatar sync populated {total_avatars} profile pictures");
        }

        // 3. Fetch profile pictures for status authors missing an avatar URL.
        if let Ok(authors) = db.list_status_authors_missing_avatar() {
            let mut updated_count = 0usize;
            for author_jid in authors {
                let Ok(jid) = author_jid.parse::<Jid>() else {
                    continue;
                };
                let req = ProfilePictureRequest::new(
                    ProfilePictureTarget::Contact(&jid),
                    ProfilePictureType::Preview,
                );
                match client.pictures().lookup(req).await {
                    Ok(outcome) => {
                        if let Some(pic) = outcome.into_found() {
                            if !pic.url.is_empty()
                                && db.set_status_author_avatar(&author_jid, &pic.url).is_ok()
                            {
                                updated_count += 1;
                                if updated_count % 3 == 0 {
                                    let _ = app.emit("wa:statuses_updated", ());
                                }
                            }
                        }
                    }
                    Err(e) => {
                        debug!(
                            "Failed to fetch profile picture for status author {}: {e}",
                            author_jid
                        );
                    }
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            if updated_count > 0 {
                let _ = app.emit("wa:statuses_updated", ());
            }
        }

        sync_flag.store(false, Ordering::SeqCst);
    });
}

async fn process_inbound_message(
    inbound: &InboundMessage,
    client: &Arc<Client>,
    app: &AppHandle,
    db: &Arc<DataStore>,
) {
    let info = &inbound.info;
    let raw_chat_jid = info.source.chat.to_string();
    let chat_jid = db.resolve_canonical_jid(&raw_chat_jid);
    let sender_jid = info.source.sender.to_string();

    // Persist incoming push_name into contacts as `source = 'push'` (for group sender labels only;
    // never overwrites 1-to-1 chat titles).
    if !info.source.is_from_me && !info.push_name.is_empty() {
        let _ = db.upsert_contact(&sender_jid, Some(&info.push_name), None, None, "push", None);
    }

    // A saved contact name always wins over the sender's self-chosen push name.
    let sender_name = if let Some(saved) = db.resolve_saved_name(&sender_jid) {
        saved
    } else if !info.push_name.is_empty() {
        info.push_name.to_string()
    } else {
        fallback_name_from_jid(&sender_jid)
    };
    let timestamp = info.timestamp.timestamp();
    let mut msg_id = info.id.to_string();

    let mut message = Arc::clone(&inbound.message);
    let mut unfinished = false;
    if is_bot_jid(&sender_jid) {
        use whatsapp_rust::types::message::BotEditType;
        let part = info.bot_info.as_deref();
        let edit = part.and_then(|b| b.edit_type.as_ref());
        unfinished = matches!(edit, Some(BotEditType::First | BotEditType::Inner));
        let target = part
            .filter(|_| matches!(edit, Some(BotEditType::Inner | BotEditType::Last)))
            .and_then(|b| b.edit_target_id.as_deref());
        if let Some((id, content)) = bot_answer_part(&message, target) {
            msg_id = id;
            message = Arc::new(content);
        }
    }

    // A better copy of a message that is already in the chat, not a message of its own.
    if let Some((parent, kind)) = catchup::companion_of(&message) {
        if !info.is_status_stanza && chat_jid != "status@broadcast" {
            catchup::store_companion(db, &parent, &msg_id, kind, &message);
            if kind == catchup::Companion::Hd {
                catchup::show_hd_photo(client, db, app, chat_jid, parent);
            }
        }
        return;
    }

    // Check if this is a WhatsApp Status story broadcast
    if info.is_status_stanza || chat_jid == "status@broadcast" {
        if let Some(id) = deleted_status(&message) {
            match db.delete_status(&id, &sender_jid) {
                Ok(true) => {
                    let _ = app.emit("wa:status_deleted", &id);
                }
                Ok(false) => {}
                Err(e) => warn!("Could not delete a status: {e}"),
            }
            return;
        }
        let raw = ProtoMessage::encode_to_vec(&*message);
        let raw_opt = (!raw.is_empty()).then_some(raw.as_slice());
        if let Some(mut status_item) = extract_status_item(
            &msg_id,
            &sender_jid,
            &sender_name,
            timestamp,
            &message,
            // Shown right away with its preview; the file follows in the background.
            None,
            false,
        )
        .await
        {
            status_item.has_hd_media =
                matches!(status_item.kind.as_str(), "image" | "video") && raw_opt.is_some();
            match db.upsert_status(&status_item, raw_opt) {
                Ok(Some(stored)) => {
                    let _ = app.emit("wa:status_story", &stored);
                    if stored.has_hd_media && !stored.viewed && !stored.muted {
                        sync::preload_status(client, db, stored.id);
                    }
                }
                Ok(None) => {}
                Err(e) => error!("Failed to store status item {}: {e}", status_item.id),
            }
        }
        return;
    }

    if handle_special_control_message(
        &message,
        &chat_jid,
        &sender_jid,
        &sender_name,
        info.source.is_from_me,
        timestamp,
        db,
        app,
        true,
    ) {
        return;
    }

    if is_ignorable_container(&message) {
        return;
    }

    let classified = classify_message(&message, Some(client)).await;
    // The first parts of an answer can say only that it is on its way.
    if classified.skip || (unfinished && classified.kind == "unsupported") {
        return;
    }

    let mentions = resolve_mentions(db, &classified.mentioned_jids);

    let chat_msg = ChatMessage {
        id: msg_id,
        chat_jid: chat_jid.clone(),
        sender_jid: sender_jid.clone(),
        sender_name: sender_name.clone(),
        from_me: info.source.is_from_me,
        timestamp,
        kind: classified.kind.clone(),
        text: classified.text.clone(),
        media_data_url: classified.media_data_url,
        audio_data_url: classified.audio_data_url,
        mime: classified.mime,
        file_name: classified.file_name,
        starred: false,
        buttons: classified.buttons,
        quoted_id: classified.quoted_id,
        quoted_sender: resolve_quoted_sender(db, classified.quoted_sender),
        quoted_text: classified.quoted_text,
        receipt_status: "sent".to_string(),
        edited: false,
        revoked: false,
        forwarded: classified.forwarded,
        reactions: Vec::new(),
        mentions,
        link_title: classified.link_title,
        link_description: classified.link_description,
        link_url: classified.link_url,
    };

    // Messages can be delivered more than once (offline queue, retries, LID/PN copies):
    // only a message we have never stored counts towards the unread badge.
    let already_known = db.message_exists(&chat_jid, &chat_msg.id);
    if already_known && unfinished {
        // Parts can be handled out of order: a shorter one must not undo a longer one.
        let length = |text: &Option<String>| text.as_deref().map_or(0, str::len);
        if let Ok(Some(stored)) = db.get_message_by_chat_and_id(&chat_jid, &chat_msg.id) {
            if length(&stored.text) > length(&chat_msg.text) {
                return;
            }
        }
    }
    if let Err(e) = db.upsert_message(&chat_msg) {
        error!("Failed to store message {}: {e}", chat_msg.id);
        return;
    }

    if is_media_kind(&chat_msg.kind) || chat_msg.kind == "unsupported" {
        let raw = ProtoMessage::encode_to_vec(&*message);
        if !raw.is_empty() {
            if let Err(e) = db.save_message_raw(&chat_jid, &chat_msg.id, &raw) {
                debug!("Failed to store raw_proto for message {}: {e}", chat_msg.id);
            }
            if chat_msg.from_me && chat_msg.kind == "sticker" && !already_known {
                sync::note_sent_sticker(db, app, &chat_msg, &raw);
            }
            if matches!(chat_msg.kind.as_str(), "sticker" | "audio_sticker") && !already_known {
                preload_sticker(client, db, app, &chat_msg, raw);
            }
        }
    }

    let chat_name = if info.source.is_group {
        db.resolve_name(&chat_jid)
            .unwrap_or_else(|| fallback_name_from_jid(&chat_jid))
    } else {
        db.resolve_chat_title(&chat_jid)
    };

    let preview = format_chat_preview(&preview_for_message(&chat_msg), info.source.is_from_me);
    let summary_in = ChatSummary {
        jid: chat_jid.clone(),
        name: chat_name,
        last_message: preview,
        timestamp,
        unread: if info.source.is_from_me || already_known || chat_msg.kind == "system" {
            0
        } else {
            1
        },
        is_group: info.source.is_group || chat_jid.ends_with("@g.us"),
        is_channel: is_channel_jid(&chat_jid),
        pinned: false,
        muted: false,
        archived: false,
        avatar_hue: hue_from_jid(&chat_jid),
        avatar_url: None,
        favorite: false,
        blocked: false,
        pinned_message_id: None,
        last_status: None,
    };

    match db.upsert_chat(&summary_in, info.source.is_from_me) {
        Ok(updated_chat) => {
            let _ = app.emit("wa:message", &chat_msg);
            let _ = app.emit("wa:chat_updated", &updated_chat);
        }
        Err(e) => {
            error!("Failed to upsert chat {}: {e}", chat_jid);
        }
    }
}

struct ClassifiedMessage {
    kind: String,
    text: Option<String>,
    media_data_url: Option<String>,
    audio_data_url: Option<String>,
    mime: Option<String>,
    file_name: Option<String>,
    buttons: Option<Vec<String>>,
    quoted_id: Option<String>,
    quoted_sender: Option<String>,
    quoted_text: Option<String>,
    forwarded: bool,
    mentioned_jids: Vec<String>,
    link_title: Option<String>,
    link_description: Option<String>,
    link_url: Option<String>,
    skip: bool,
}

impl ClassifiedMessage {
    fn skipped() -> Self {
        Self {
            kind: "unsupported".to_string(),
            text: None,
            media_data_url: None,
            audio_data_url: None,
            mime: None,
            file_name: None,
            buttons: None,
            quoted_id: None,
            quoted_sender: None,
            quoted_text: None,
            forwarded: false,
            mentioned_jids: Vec::new(),
            link_title: None,
            link_description: None,
            link_url: None,
            skip: true,
        }
    }
}

fn extract_context_meta(base: &wa::Message) -> (bool, Vec<String>) {
    let Some(ctx) = extract_context_info(base) else {
        return (false, Vec::new());
    };
    let forwarded =
        ctx.is_forwarded.unwrap_or(false) || ctx.forwarding_score.unwrap_or(0) > 0;
    let mentioned_jids = ctx.mentioned_jid.clone();
    (forwarded, mentioned_jids)
}

fn resolve_mentions(db: &DataStore, mentioned_jids: &[String]) -> Option<HashMap<String, String>> {
    if mentioned_jids.is_empty() {
        return None;
    }
    let mut map = HashMap::new();
    for raw in mentioned_jids {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let user_token = trimmed
            .split('@')
            .next()
            .unwrap_or(trimmed)
            .split(':')
            .next()
            .unwrap_or(trimmed)
            .trim();
        if user_token.is_empty() {
            continue;
        }
        let canonical = db.resolve_canonical_jid(trimmed);
        let name = db
            .resolve_name(&canonical)
            .or_else(|| db.resolve_name(trimmed))
            .unwrap_or_else(|| fallback_name_from_jid(&canonical));
        map.insert(user_token.to_string(), name);
    }
    (!map.is_empty()).then_some(map)
}

fn extract_edited_text(edited_msg: &wa::Message) -> Option<String> {
    let base = unwrap_message_deep(edited_msg);
    if let Some(t) = base.conversation.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        return Some(t.to_string());
    }
    if let Some(ext) = base.extended_text_message.as_option() {
        if let Some(t) = ext.text.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            return Some(t.to_string());
        }
    }
    if let Some(img) = base.image_message.as_option() {
        if let Some(t) = img.caption.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            return Some(t.to_string());
        }
    }
    if let Some(vid) = base
        .video_message
        .as_option()
        .or_else(|| base.ptv_message.as_option())
    {
        if let Some(t) = vid.caption.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            return Some(t.to_string());
        }
    }
    if let Some(doc) = base.document_message.as_option() {
        if let Some(t) = doc.caption.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            return Some(t.to_string());
        }
    }
    None
}

/// Intercept reactions, message edits, and message revokes BEFORE `is_ignorable_container()`.
/// Returns `true` if the message was handled as a control/mutation event.
#[allow(clippy::too_many_arguments)]
fn handle_special_control_message(
    proto_msg: &wa::Message,
    chat_jid: &str,
    sender_jid: &str,
    sender_name: &str,
    from_me: bool,
    timestamp: i64,
    db: &DataStore,
    app: &AppHandle,
    emit_events: bool,
) -> bool {
    let base = unwrap_message_deep(proto_msg);

    if emit_events && sync::apply_message_pin(base, chat_jid, db, app) {
        return true;
    }

    // 1. Plain reaction message
    if let Some(rx) = base.reaction_message.as_option() {
        if let Some(target_id) = rx
            .key
            .as_option()
            .and_then(|k| k.id.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let emoji = rx.text.as_deref().unwrap_or("").trim();
            if let Err(e) = db.upsert_reaction(
                chat_jid,
                target_id,
                sender_jid,
                sender_name,
                from_me,
                emoji,
                timestamp,
            ) {
                debug!("Failed to upsert reaction on {target_id}: {e}");
            } else if emit_events {
                if let Ok(Some(updated)) = db
                    .get_message_by_chat_and_id(chat_jid, target_id)
                    .or_else(|_| db.get_message_by_id(target_id))
                {
                    let _ = app.emit("wa:message", &updated);
                }
            }
        }
        return true;
    }

    // 1b. Encrypted reaction message (handled separately when decrypted; never store as unsupported)
    if base.enc_reaction_message.as_option().is_some() {
        return true;
    }

    // 2. Protocol messages: REVOKE & MESSAGE_EDIT
    if let Some(pm) = base.protocol_message.as_option() {
        use wa::message::protocol_message::Type as ProtoType;
        match pm.r#type {
            Some(ProtoType::REVOKE) => {
                if let Some(target_id) = pm
                    .key
                    .as_option()
                    .and_then(|k| k.id.as_deref())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    match db.mark_message_revoked(chat_jid, target_id) {
                        Ok(Some(updated)) if emit_events => {
                            let _ = app.emit("wa:message", &updated);
                        }
                        Err(e) => {
                            debug!("Failed to mark message {target_id} revoked: {e}");
                        }
                        _ => {}
                    }
                }
                return true;
            }
            Some(ProtoType::MESSAGE_EDIT) => {
                let target_id = pm
                    .key
                    .as_option()
                    .and_then(|k| k.id.as_deref())
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let new_text = pm
                    .edited_message
                    .as_option()
                    .and_then(extract_edited_text);
                if let (Some(tid), Some(txt)) = (target_id, new_text) {
                    match db.apply_message_edit(chat_jid, tid, &txt) {
                        Ok(Some(updated)) if emit_events => {
                            let _ = app.emit("wa:message", &updated);
                        }
                        Err(e) => {
                            debug!("Failed to apply message edit on {tid}: {e}");
                        }
                        _ => {}
                    }
                }
                return true;
            }
            _ => {}
        }
    }

    false
}

fn resolve_quoted_sender(db: &DataStore, participant: Option<String>) -> Option<String> {
    participant
        .map(|p| p.trim().to_string())
        .filter(|p| !p.is_empty())
        .map(|p| {
            db.resolve_name(&p)
                .unwrap_or_else(|| fallback_name_from_jid(&p))
        })
}

/// Recursively unwrap all WhatsApp wrapper envelopes (ephemeral, view-once,
/// document_with_caption, edited, associated_child, device_sent, group_mentioned)
/// regardless of nesting order.
fn unwrap_message_deep(msg: &wa::Message) -> &wa::Message {
    let mut current = msg;
    for _ in 0..8 {
        let Some(inner) = unwrap_once(current) else { break };
        current = inner;
    }
    current
}

/// The message inside the outermost wrapper, if there is one.
fn unwrap_once(msg: &wa::Message) -> Option<&wa::Message> {
    if let Some(inner) = msg.device_sent_message.as_option().and_then(|m| m.message.as_option()) {
        return Some(inner);
    }
    [
        &msg.ephemeral_message,
        &msg.view_once_message,
        &msg.view_once_message_v2,
        &msg.view_once_message_v2_extension,
        &msg.document_with_caption_message,
        &msg.edited_message,
        &msg.associated_child_message,
        &msg.group_mentioned_message,
        &msg.bot_invoke_message,
    ]
    .into_iter()
    .find_map(|wrapper| wrapper.as_option().and_then(|m| m.message.as_option()))
}

fn extract_poll_creation(base: &wa::Message) -> Option<&wa::message::PollCreationMessage> {
    base.poll_creation_message
        .as_option()
        .or_else(|| base.poll_creation_message_v2.as_option())
        .or_else(|| base.poll_creation_message_v3.as_option())
        .or_else(|| base.poll_creation_message_v5.as_option())
        .or_else(|| base.poll_creation_message_v6.as_option())
}

fn extract_context_info(base: &wa::Message) -> Option<&wa::ContextInfo> {
    if let Some(ext) = base.extended_text_message.as_option() {
        if let Some(ctx) = ext.context_info.as_option() {
            return Some(ctx);
        }
    }
    if let Some(img) = base.image_message.as_option() {
        if let Some(ctx) = img.context_info.as_option() {
            return Some(ctx);
        }
    }
    if let Some(vid) = base
        .video_message
        .as_option()
        .or_else(|| base.ptv_message.as_option())
    {
        if let Some(ctx) = vid.context_info.as_option() {
            return Some(ctx);
        }
    }
    if let Some(aud) = base.audio_message.as_option() {
        if let Some(ctx) = aud.context_info.as_option() {
            return Some(ctx);
        }
    }
    if let Some(doc) = base.document_message.as_option() {
        if let Some(ctx) = doc.context_info.as_option() {
            return Some(ctx);
        }
    }
    if let Some(st) = base.sticker_message.as_option() {
        if let Some(ctx) = st.context_info.as_option() {
            return Some(ctx);
        }
    }
    if let Some(poll) = extract_poll_creation(base) {
        if let Some(ctx) = poll.context_info.as_option() {
            return Some(ctx);
        }
    }
    if let Some(wrapper) = base.audio_sticker_message.as_option() {
        if let Some(inner) = wrapper.message.as_option() {
            if let Some(st) = unwrap_message_deep(inner).sticker_message.as_option() {
                if let Some(ctx) = st.context_info.as_option() {
                    return Some(ctx);
                }
            }
        }
    }
    if let Some(wrapper) = base.lottie_sticker_message.as_option() {
        if let Some(inner) = wrapper.message.as_option() {
            if let Some(st) = unwrap_message_deep(inner).sticker_message.as_option() {
                if let Some(ctx) = st.context_info.as_option() {
                    return Some(ctx);
                }
            }
        }
    }
    if let Some(rich) = base.rich_response_message.as_option() {
        if let Some(ctx) = rich.context_info.as_option() {
            return Some(ctx);
        }
    }
    None
}

fn extract_quoted_preview(qm: &wa::Message) -> Option<String> {
    let base = unwrap_message_deep(qm);
    if let Some(t) = base.conversation.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        return Some(t.to_string());
    }
    if let Some(ext) = base.extended_text_message.as_option() {
        if let Some(t) = ext.text.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            return Some(t.to_string());
        }
    }
    if let Some(rich) = base.rich_response_message.as_option() {
        if let Some(text) = extract_ai_rich_response_text(rich) {
            return Some(text);
        }
    }
    if let Some(poll) = extract_poll_creation(base) {
        return Some(
            match poll.name.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                Some(q) => format!("📊 {q}"),
                None => "📊 Encuesta".to_string(),
            },
        );
    }
    if let Some(img) = base.image_message.as_option() {
        return Some(
            img.caption
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
                .unwrap_or_else(|| "[Foto]".to_string()),
        );
    }
    if let Some(vid) = base
        .video_message
        .as_option()
        .or_else(|| base.ptv_message.as_option())
    {
        let is_gif = base
            .video_message
            .as_option()
            .and_then(|v| v.gif_playback)
            == Some(true);
        let fallback = if is_gif { "[GIF]" } else { "[Video]" };
        return Some(
            vid.caption
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
                .unwrap_or_else(|| fallback.to_string()),
        );
    }
    if base.audio_message.as_option().is_some() {
        return Some("[Audio]".to_string());
    }
    if base.sticker_message.as_option().is_some()
        || base.audio_sticker_message.as_option().is_some()
        || base.lottie_sticker_message.as_option().is_some()
    {
        return Some("[Sticker]".to_string());
    }
    if let Some(doc) = base.document_message.as_option() {
        return Some(
            doc.caption
                .as_deref()
                .or(doc.file_name.as_deref())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
                .unwrap_or_else(|| "[Documento]".to_string()),
        );
    }
    None
}

fn extract_quote_fields(base: &wa::Message) -> (Option<String>, Option<String>, Option<String>) {
    let Some(ctx) = extract_context_info(base) else {
        return (None, None, None);
    };
    let quoted_id = ctx
        .stanza_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    if quoted_id.is_none() {
        return (None, None, None);
    }
    let quoted_sender = ctx
        .participant
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    let quoted_text = ctx
        .quoted_message
        .as_option()
        .and_then(extract_quoted_preview);
    (quoted_id, quoted_sender, quoted_text)
}

struct MediaReuploadContext<'a> {
    chat_jid: &'a str,
    message_id: &'a str,
    sender_jid: Option<&'a str>,
    from_me: bool,
    /// Asking the phone to re-upload shows a sync notice there: only for explicit clicks.
    allow_reupload: bool,
}

enum MediaDownloadOutcome {
    DataUrl(String),
    Expired,
    Failed(String),
}

struct PatchedDirectPath<'a> {
    inner: &'a dyn Downloadable,
    direct_path: String,
}

impl Downloadable for PatchedDirectPath<'_> {
    fn direct_path(&self) -> Option<&str> {
        Some(&self.direct_path)
    }
    fn media_key(&self) -> Option<&[u8]> {
        self.inner.media_key()
    }
    fn file_enc_sha256(&self) -> Option<&[u8]> {
        self.inner.file_enc_sha256()
    }
    fn file_sha256(&self) -> Option<&[u8]> {
        self.inner.file_sha256()
    }
    fn file_length(&self) -> Option<u64> {
        self.inner.file_length()
    }
    fn app_info(&self) -> MediaType {
        self.inner.app_info()
    }
    fn static_url(&self) -> Option<&str> {
        self.inner.static_url()
    }
}

fn extract_direct_path_from_url(url: &str) -> Option<String> {
    let trimmed = url.trim();
    if trimmed.starts_with('/') {
        return Some(trimmed.to_string());
    }
    let after_scheme = trimmed.split_once("://").map(|(_, rest)| rest)?;
    let slash_idx = after_scheme.find('/')?;
    let path = &after_scheme[slash_idx..];
    if path.len() > 1 {
        Some(path.to_string())
    } else {
        None
    }
}

async fn attempt_media_reupload(
    client: &Arc<Client>,
    downloadable: &dyn Downloadable,
    ctx: &MediaReuploadContext<'_>,
) -> Option<String> {
    if !ctx.allow_reupload {
        return None;
    }
    let media_key_bytes = downloadable.media_key()?;
    let media_key: &[u8; 32] = media_key_bytes.try_into().ok()?;
    let chat_jid: Jid = ctx.chat_jid.parse().ok()?;
    let msg_id = MessageId::new(ctx.message_id).ok()?;
    let sender_jid: Option<Jid> = ctx
        .sender_jid
        .filter(|s| !s.is_empty() && *s != "me")
        .and_then(|s| s.parse().ok());
    let target = MessageRef::new(&chat_jid, msg_id, sender_jid.as_ref(), ctx.from_me).ok()?;

    let req = MediaReuploadRequest { target, media_key };
    match client.media_reupload().request(&req).await {
        Ok(MediaRetryResult::Success { direct_path }) if !direct_path.is_empty() => {
            info!(
                "Media reupload succeeded for message {} in {}",
                ctx.message_id, ctx.chat_jid
            );
            Some(direct_path)
        }
        Ok(other) => {
            debug!(
                "Media reupload returned {:?} for message {}",
                other, ctx.message_id
            );
            None
        }
        Err(e) => {
            debug!("Media reupload failed for message {}: {e}", ctx.message_id);
            None
        }
    }
}

async fn download_media_with_reupload(
    client: &Arc<Client>,
    downloadable: &dyn Downloadable,
    mime: &str,
    max_bytes: u64,
    ctx: &MediaReuploadContext<'_>,
) -> MediaDownloadOutcome {
    if let Some(len) = downloadable.file_length() {
        if len > max_bytes {
            return MediaDownloadOutcome::Failed(format!(
                "El archivo excede el límite permitido ({len} bytes)"
            ));
        }
    }

    let Some(first) = download_bytes(client, downloadable).await else {
        return MediaDownloadOutcome::Failed("La descarga tardó demasiado".to_string());
    };
    match first {
        Ok(bytes) => {
            if bytes.len() as u64 > max_bytes {
                return MediaDownloadOutcome::Failed("El archivo excede el límite permitido".to_string());
            }
            MediaDownloadOutcome::DataUrl(encode_data_url(mime, &bytes))
        }
        Err(ClientDownloadError::ReferenceRejected(_)) => {
            if let Some(new_direct_path) = attempt_media_reupload(client, downloadable, ctx).await {
                let patched = PatchedDirectPath {
                    inner: downloadable,
                    direct_path: new_direct_path,
                };
                let Some(second) = download_bytes(client, &patched).await else {
                    return MediaDownloadOutcome::Failed("La descarga tardó demasiado".to_string());
                };
                match second {
                    Ok(bytes) => {
                        if bytes.len() as u64 <= max_bytes {
                            return MediaDownloadOutcome::DataUrl(encode_data_url(mime, &bytes));
                        }
                        return MediaDownloadOutcome::Failed(
                            "El archivo excede el límite permitido".to_string(),
                        );
                    }
                    Err(ClientDownloadError::ReferenceRejected(_)) => {
                        return MediaDownloadOutcome::Expired;
                    }
                    Err(e) => {
                        debug!("Media re-download after reupload failed ({mime}): {e}");
                        return MediaDownloadOutcome::Expired;
                    }
                }
            }
            MediaDownloadOutcome::Expired
        }
        Err(e) => {
            debug!("Media download failed ({mime}): {e}");
            MediaDownloadOutcome::Failed(e.to_string())
        }
    }
}

/// A download that gives up on a connection that stopped answering and starts again. The library
/// waits for it without end. `None` when no attempt got an answer in time.
async fn download_bytes(
    client: &Arc<Client>,
    downloadable: &dyn Downloadable,
) -> Option<Result<Vec<u8>, ClientDownloadError>> {
    // Large files get a second more for every 50 kB.
    let extra = downloadable.file_length().unwrap_or(0) / 50_000;
    for secs in [8, 15, 30] {
        let limit = Duration::from_secs(secs + extra);
        let download = client.download(downloadable, DownloadLimits::default());
        if let Ok(result) = tokio::time::timeout(limit, download).await {
            return Some(result);
        }
        warn!("A download did not finish in {} s", limit.as_secs());
    }
    None
}

/// The file of a sticker that just arrived, so it is there when its chat is opened.
fn preload_sticker(
    client: &Arc<Client>,
    db: &Arc<DataStore>,
    app: &AppHandle,
    msg: &ChatMessage,
    raw: Vec<u8>,
) {
    static TURNS: Semaphore = Semaphore::const_new(4);
    let (client, db, app) = (Arc::clone(client), Arc::clone(db), app.clone());
    let (chat_jid, id) = (msg.chat_jid.clone(), msg.id.clone());
    tokio::spawn(async move {
        let Ok(_turn) = TURNS.acquire().await else { return };
        let Ok(message) = wa::Message::decode_from_slice(&raw) else { return };
        let base = unwrap_message_deep(&message);
        let wrapped = base
            .audio_sticker_message
            .as_option()
            .or_else(|| base.lottie_sticker_message.as_option())
            .and_then(|wrapper| wrapper.message.as_option())
            .map(unwrap_message_deep);
        let Some(st) = wrapped.unwrap_or(base).sticker_message.as_option() else { return };
        let ctx = MediaReuploadContext {
            chat_jid: &chat_jid,
            message_id: &id,
            sender_jid: None,
            from_me: false,
            allow_reupload: false,
        };
        let mime = st.mimetype.as_deref().unwrap_or("image/webp");
        let MediaDownloadOutcome::DataUrl(image) =
            download_sticker_with_reupload(&client, st, mime, MAX_ON_DEMAND_MEDIA_BYTES, &ctx).await
        else {
            return;
        };
        if let Ok(Some(updated)) = db.update_message_media(&chat_jid, &id, Some(&image), None) {
            let _ = app.emit("wa:message", &updated);
        }
    });
}

async fn download_sticker_with_reupload(
    client: &Arc<Client>,
    st: &wa::message::StickerMessage,
    mime: &str,
    max_bytes: u64,
    ctx: &MediaReuploadContext<'_>,
) -> MediaDownloadOutcome {
    let has_direct_path = st
        .direct_path
        .as_deref()
        .map(str::trim)
        .is_some_and(|s| !s.is_empty());
    if has_direct_path {
        download_media_with_reupload(client, st, mime, max_bytes, ctx).await
    } else if let Some(path) = st
        .url
        .as_deref()
        .and_then(extract_direct_path_from_url)
    {
        let patched = PatchedDirectPath {
            inner: st,
            direct_path: path,
        };
        download_media_with_reupload(client, &patched, mime, max_bytes, ctx).await
    } else {
        download_media_with_reupload(client, st, mime, max_bytes, ctx).await
    }
}

async fn try_download_data_url(
    client: Option<&Arc<Client>>,
    downloadable: &dyn Downloadable,
    mime: &str,
    max_bytes: u64,
) -> Option<String> {
    let client = client?;
    if let Some(len) = downloadable.file_length() {
        if len > max_bytes {
            debug!("Skipping inline download: file_length={len} exceeds cap={max_bytes}");
            return None;
        }
    }
    match download_bytes(client, downloadable).await? {
        Ok(bytes) => {
            if bytes.len() as u64 > max_bytes {
                return None;
            }
            Some(encode_data_url(mime, &bytes))
        }
        Err(e) => {
            debug!("Media download failed ({mime}): {e}");
            None
        }
    }
}

fn encode_data_url(mime: &str, bytes: &[u8]) -> String {
    let clean_mime = mime.split(';').next().unwrap_or(mime).trim();
    let encoded = BASE64.encode(bytes);
    format!("data:{clean_mime};base64,{encoded}")
}

/// Returns `true` for non-displayable container/control messages (album containers,
/// protocol messages, sender key distributions, reactions, or `message_context_info`-only
/// payloads with no visible content).
fn is_ignorable_container(msg: &wa::Message) -> bool {
    let base = unwrap_message_deep(msg);
    if base.album_message.as_option().is_some()
        || base.protocol_message.as_option().is_some()
        || base.sender_key_distribution_message.as_option().is_some()
        || base.reaction_message.as_option().is_some()
        || base.enc_reaction_message.as_option().is_some()
    {
        return true;
    }

    // Fast path: if any known visible content field is present, keep the message.
    if base.conversation.is_some()
        || base.extended_text_message.as_option().is_some()
        || base.image_message.as_option().is_some()
        || base.video_message.as_option().is_some()
        || base.ptv_message.as_option().is_some()
        || base.audio_message.as_option().is_some()
        || base.document_message.as_option().is_some()
        || base.sticker_message.as_option().is_some()
        || base.audio_sticker_message.as_option().is_some()
        || base.lottie_sticker_message.as_option().is_some()
        || extract_poll_creation(base).is_some()
        || base.interactive_message.as_option().is_some()
        || base.template_message.as_option().is_some()
        || base.buttons_message.as_option().is_some()
        || base.list_message.as_option().is_some()
    {
        return false;
    }

    // Ignore empty or `message_context_info`-only messages that carry no visible payload.
    let mut stripped = base.clone();
    stripped.message_context_info = Default::default();
    ProtoMessage::encode_to_vec(&stripped).is_empty()
}

fn classify_message_sync(msg: &wa::Message) -> ClassifiedMessage {
    if is_ignorable_container(msg) {
        return ClassifiedMessage::skipped();
    }

    let base = unwrap_message_deep(msg);

    let (quoted_id, quoted_sender, quoted_text) = extract_quote_fields(base);
    let (forwarded, mentioned_jids) = extract_context_meta(base);

    if let Some(poll) = extract_poll_creation(base) {
        let question = poll
            .name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        let options: Vec<String> = poll
            .options
            .iter()
            .filter_map(|opt| {
                opt.option_name
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToOwned::to_owned)
            })
            .collect();
        return ClassifiedMessage {
            kind: "poll".to_string(),
            text: question,
            media_data_url: None,
            audio_data_url: None,
            mime: None,
            file_name: None,
            buttons: (!options.is_empty()).then_some(options),
            quoted_id,
            quoted_sender,
            quoted_text,
            forwarded,
            mentioned_jids,
            link_title: None,
            link_description: None,
            link_url: None,
            skip: false,
        };
    }

    if let Some(wrapper) = base.audio_sticker_message.as_option() {
        let mut mime = Some("image/webp".to_string());
        if let Some(inner) = wrapper.message.as_option() {
            if let Some(st) = inner.sticker_message.as_option() {
                if let Some(m) = st.mimetype.clone() {
                    mime = Some(m);
                }
            }
        }
        return ClassifiedMessage {
            kind: "audio_sticker".to_string(),
            text: None,
            media_data_url: None,
            audio_data_url: None,
            mime,
            file_name: None,
            buttons: None,
            quoted_id,
            quoted_sender,
            quoted_text,
            forwarded,
            mentioned_jids,
            link_title: None,
            link_description: None,
            link_url: None,
            skip: false,
        };
    }

    if let Some(wrapper) = base.lottie_sticker_message.as_option() {
        let mime = wrapper
            .message
            .as_option()
            .and_then(|inner| inner.sticker_message.as_option())
            .and_then(|st| st.mimetype.clone())
            .or_else(|| Some("application/was".to_string()));
        return ClassifiedMessage {
            kind: "sticker".to_string(),
            text: None,
            media_data_url: None,
            audio_data_url: None,
            mime,
            file_name: None,
            buttons: None,
            quoted_id,
            quoted_sender,
            quoted_text,
            forwarded,
            mentioned_jids,
            link_title: None,
            link_description: None,
            link_url: None,
            skip: false,
        };
    }

    if let Some(st) = base.sticker_message.as_option() {
        return ClassifiedMessage {
            kind: "sticker".to_string(),
            text: None,
            media_data_url: None,
            audio_data_url: None,
            mime: st.mimetype.clone().or_else(|| Some("image/webp".to_string())),
            file_name: None,
            buttons: None,
            quoted_id,
            quoted_sender,
            quoted_text,
            forwarded,
            mentioned_jids,
            link_title: None,
            link_description: None,
            link_url: None,
            skip: false,
        };
    }

    if let Some(img) = base.image_message.as_option() {
        let thumb = img
            .jpeg_thumbnail
            .as_deref()
            .filter(|b| !b.is_empty())
            .map(|b| encode_data_url("image/jpeg", b));
        return ClassifiedMessage {
            kind: "image".to_string(),
            text: img.caption.clone().filter(|s| !s.is_empty()),
            media_data_url: thumb,
            audio_data_url: None,
            mime: img.mimetype.clone().or_else(|| Some("image/jpeg".to_string())),
            file_name: None,
            buttons: None,
            quoted_id,
            quoted_sender,
            quoted_text,
            forwarded,
            mentioned_jids,
            link_title: None,
            link_description: None,
            link_url: None,
            skip: false,
        };
    }

    if let Some(vid) = base
        .video_message
        .as_option()
        .or_else(|| base.ptv_message.as_option())
    {
        let is_gif = base
            .video_message
            .as_option()
            .and_then(|v| v.gif_playback)
            == Some(true);
        let thumb = vid
            .jpeg_thumbnail
            .as_deref()
            .filter(|b| !b.is_empty())
            .map(|b| encode_data_url("image/jpeg", b));
        return ClassifiedMessage {
            kind: if is_gif { "gif" } else { "video" }.to_string(),
            text: vid.caption.clone().filter(|s| !s.is_empty()),
            media_data_url: thumb,
            audio_data_url: None,
            mime: vid.mimetype.clone().or_else(|| Some("video/mp4".to_string())),
            file_name: None,
            buttons: None,
            quoted_id,
            quoted_sender,
            quoted_text,
            forwarded,
            mentioned_jids,
            link_title: None,
            link_description: None,
            link_url: None,
            skip: false,
        };
    }

    if let Some(aud) = base.audio_message.as_option() {
        return ClassifiedMessage {
            kind: "audio".to_string(),
            text: None,
            media_data_url: None,
            audio_data_url: None,
            mime: aud.mimetype.clone().or_else(|| Some("audio/ogg".to_string())),
            file_name: None,
            buttons: None,
            quoted_id,
            quoted_sender,
            quoted_text,
            forwarded,
            mentioned_jids,
            link_title: None,
            link_description: None,
            link_url: None,
            skip: false,
        };
    }

    if let Some(doc) = base.document_message.as_option() {
        let thumb = doc
            .jpeg_thumbnail
            .as_deref()
            .filter(|b| !b.is_empty())
            .map(|b| encode_data_url("image/jpeg", b));
        return ClassifiedMessage {
            kind: "document".to_string(),
            text: doc.caption.clone().filter(|s| !s.is_empty()),
            media_data_url: thumb,
            audio_data_url: None,
            mime: doc.mimetype.clone(),
            file_name: doc.file_name.clone(),
            buttons: None,
            quoted_id,
            quoted_sender,
            quoted_text,
            forwarded,
            mentioned_jids,
            link_title: None,
            link_description: None,
            link_url: None,
            skip: false,
        };
    }

    if let Some(loc) = base.location_message.as_option() {
        let lat = loc.degrees_latitude.unwrap_or(0.0);
        let lng = loc.degrees_longitude.unwrap_or(0.0);
        let name_or_address = loc
            .name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| {
                loc.address
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            })
            .unwrap_or("");
        let thumb = loc
            .jpeg_thumbnail
            .as_deref()
            .filter(|b| !b.is_empty())
            .map(|b| encode_data_url("image/jpeg", b));
        return ClassifiedMessage {
            kind: "location".to_string(),
            text: Some(format!("{lat:.6},{lng:.6}|{name_or_address}")),
            media_data_url: thumb,
            audio_data_url: None,
            mime: None,
            file_name: None,
            buttons: None,
            quoted_id,
            quoted_sender,
            quoted_text,
            forwarded,
            mentioned_jids,
            link_title: None,
            link_description: None,
            link_url: None,
            skip: false,
        };
    }

    if let Some(loc) = base.live_location_message.as_option() {
        let lat = loc.degrees_latitude.unwrap_or(0.0);
        let lng = loc.degrees_longitude.unwrap_or(0.0);
        let name_or_address = loc
            .caption
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("Ubicación en tiempo real");
        let thumb = loc
            .jpeg_thumbnail
            .as_deref()
            .filter(|b| !b.is_empty())
            .map(|b| encode_data_url("image/jpeg", b));
        return ClassifiedMessage {
            kind: "location".to_string(),
            text: Some(format!("{lat:.6},{lng:.6}|{name_or_address}")),
            media_data_url: thumb,
            audio_data_url: None,
            mime: None,
            file_name: None,
            buttons: None,
            quoted_id,
            quoted_sender,
            quoted_text,
            forwarded,
            mentioned_jids,
            link_title: None,
            link_description: None,
            link_url: None,
            skip: false,
        };
    }

    if let Some(contact) = base.contact_message.as_option() {
        let display_name = contact
            .display_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("Contacto");
        let phone = contact
            .vcard
            .as_deref()
            .map(extract_phone_from_vcard)
            .unwrap_or_default();
        return ClassifiedMessage {
            kind: "contact".to_string(),
            text: Some(format!("{display_name}|{phone}")),
            media_data_url: None,
            audio_data_url: None,
            mime: None,
            file_name: None,
            buttons: None,
            quoted_id,
            quoted_sender,
            quoted_text,
            forwarded,
            mentioned_jids,
            link_title: None,
            link_description: None,
            link_url: None,
            skip: false,
        };
    }

    if let Some(contacts_arr) = base.contacts_array_message.as_option() {
        let first = contacts_arr.contacts.first();
        let display_name = contacts_arr
            .display_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| {
                first
                    .and_then(|c| c.display_name.as_deref())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            })
            .unwrap_or("Contacto");
        let phone = first
            .and_then(|c| c.vcard.as_deref())
            .map(extract_phone_from_vcard)
            .unwrap_or_default();
        return ClassifiedMessage {
            kind: "contact".to_string(),
            text: Some(format!("{display_name}|{phone}")),
            media_data_url: None,
            audio_data_url: None,
            mime: None,
            file_name: None,
            buttons: None,
            quoted_id,
            quoted_sender,
            quoted_text,
            forwarded,
            mentioned_jids,
            link_title: None,
            link_description: None,
            link_url: None,
            skip: false,
        };
    }

    if let Some(ext) = base.extended_text_message.as_option() {
        if let Some(text) = ext.text.clone().filter(|s| !s.is_empty()) {
            let link_title = ext.title.clone().filter(|s| !s.trim().is_empty());
            let link_description = ext.description.clone().filter(|s| !s.trim().is_empty());
            let link_url = ext.matched_text.clone().filter(|s| !s.trim().is_empty());
            let media_data_url = ext
                .jpeg_thumbnail
                .as_deref()
                .filter(|b| !b.is_empty())
                .map(|b| encode_data_url("image/jpeg", b));
            return ClassifiedMessage {
                kind: "text".to_string(),
                text: Some(text),
                media_data_url,
                audio_data_url: None,
                mime: None,
                file_name: None,
                buttons: None,
                quoted_id,
                quoted_sender,
                quoted_text,
                forwarded,
                mentioned_jids,
                link_title,
                link_description,
                link_url,
                skip: false,
            };
        }
    }

    if let Some(text) = base.conversation.clone().filter(|s| !s.is_empty()) {
        return ClassifiedMessage {
            kind: "text".to_string(),
            text: Some(text),
            media_data_url: None,
            audio_data_url: None,
            mime: None,
            file_name: None,
            buttons: None,
            quoted_id,
            quoted_sender,
            quoted_text,
            forwarded,
            mentioned_jids,
            link_title: None,
            link_description: None,
            link_url: None,
            skip: false,
        };
    }

    if let Some(rich) = base.rich_response_message.as_option() {
        if let Some(text) = extract_ai_rich_response_text(rich) {
            return ClassifiedMessage {
                kind: "text".to_string(),
                text: Some(text),
                media_data_url: None,
                audio_data_url: None,
                mime: None,
                file_name: None,
                buttons: None,
                quoted_id,
                quoted_sender,
                quoted_text,
                forwarded,
                mentioned_jids,
                link_title: None,
            link_description: None,
            link_url: None,
            skip: false,
            };
        }
    }

    if let Some(mut extra) = classify_notice_like_message(base) {
        extra.quoted_id = quoted_id;
        extra.quoted_sender = quoted_sender;
        extra.quoted_text = quoted_text;
        extra.forwarded = forwarded;
        extra.mentioned_jids = mentioned_jids;
        return extra;
    }

    if let Some(mut rich) = classify_rich_business_message(base) {
        rich.quoted_id = quoted_id;
        rich.quoted_sender = quoted_sender;
        rich.quoted_text = quoted_text;
        rich.forwarded = forwarded;
        rich.mentioned_jids = mentioned_jids;
        return rich;
    }

    ClassifiedMessage {
        kind: "unsupported".to_string(),
        text: None,
        media_data_url: None,
        audio_data_url: None,
        mime: None,
        file_name: None,
        buttons: None,
        quoted_id,
        quoted_sender,
        quoted_text,
        forwarded,
        mentioned_jids,
        link_title: None,
            link_description: None,
            link_url: None,
            skip: false,
    }
}

fn extract_ai_rich_response_text(rich: &wa::AIRichResponseMessage) -> Option<String> {
    let mut parts: Vec<String> = Vec::new();
    for sub in &rich.submessages {
        if let Some(t) = sub
            .message_text
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            parts.push(t.to_string());
        }
        if let Some(code) = sub.code_metadata.as_option() {
            let mut buf = String::new();
            for block in &code.code_blocks {
                if let Some(content) = block.code_content.as_deref() {
                    buf.push_str(content);
                }
            }
            if !buf.trim().is_empty() {
                let lang = code.code_language.as_deref().map(str::trim).unwrap_or("");
                parts.push(format!("```{lang}\n{buf}\n```"));
            }
        }
        if let Some(grid) = sub.grid_image_metadata.as_option() {
            for image in &grid.image_urls {
                push_non_empty(&mut parts, rich_image_url(image));
            }
        }
        if let Some(img) = sub.image_metadata.as_option() {
            push_non_empty(&mut parts, img.image_url.as_option().and_then(rich_image_url));
            if let Some(caption) = img
                .image_text
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                parts.push(caption.to_string());
            }
        }
        if let Some(tbl) = sub.table_metadata.as_option() {
            let mut lines: Vec<String> = Vec::new();
            if let Some(title) = tbl
                .title
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                lines.push(title.to_string());
            }
            for row in &tbl.rows {
                let row_text = row
                    .items
                    .iter()
                    .map(|s| s.trim())
                    .filter(|s| !s.is_empty())
                    .collect::<Vec<_>>()
                    .join(" | ");
                if !row_text.is_empty() {
                    lines.push(row_text);
                }
            }
            if !lines.is_empty() {
                parts.push(lines.join("\n"));
            }
        }
        if let Some(latex) = sub.latex_metadata.as_option() {
            if let Some(t) = latex
                .text
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                parts.push(t.to_string());
            } else {
                let exprs: Vec<&str> = latex
                    .expressions
                    .iter()
                    .filter_map(|e| e.latex_expression.as_deref().map(str::trim))
                    .filter(|s| !s.is_empty())
                    .collect();
                if !exprs.is_empty() {
                    parts.push(exprs.join(" "));
                }
            }
        }
        if let Some(map) = sub.map_metadata.as_option() {
            for ann in &map.annotations {
                let mut ann_parts = Vec::new();
                push_non_empty(&mut ann_parts, ann.title.as_deref());
                push_non_empty(&mut ann_parts, ann.body.as_deref());
                if !ann_parts.is_empty() {
                    parts.push(ann_parts.join(" — "));
                }
            }
        }
        if let Some(items) = sub.content_items_metadata.as_option() {
            for item in &items.items_metadata {
                if let Some(
                    wa::ai_rich_response_content_items_metadata::ai_rich_response_content_item_metadata::AiRichResponseContentItem::ReelItem(reel),
                ) = item.ai_rich_response_content_item.as_ref()
                {
                    push_non_empty(&mut parts, reel.title.as_deref());
                }
            }
        }
    }

    if parts.is_empty() {
        None
    } else {
        Some(parts.join("\n\n"))
    }
}

/// Where a picture in an answer can be opened: the page it comes from, or the picture.
fn rich_image_url(image: &wa::AIRichResponseImageURL) -> Option<&str> {
    [&image.source_url, &image.image_high_res_url, &image.image_preview_url]
        .into_iter()
        .find_map(|url| url.as_deref().filter(|u| u.starts_with("https://")))
}

fn push_non_empty(parts: &mut Vec<String>, s: Option<&str>) {
    if let Some(trimmed) = s.map(str::trim).filter(|t| !t.is_empty()) {
        parts.push(trimmed.to_string());
    }
}

fn extract_nested_header_media<'a>(
    base: &'a wa::Message,
) -> (
    Option<&'a wa::message::ImageMessage>,
    Option<&'a wa::message::VideoMessage>,
) {
    if let Some(im) = base.interactive_message.as_option() {
        if let Some(h) = im.header.as_option() {
            match h.media.as_ref() {
                Some(wa::message::interactive_message::header::Media::ImageMessage(img)) => {
                    return (Some(img), None);
                }
                Some(wa::message::interactive_message::header::Media::VideoMessage(vid)) => {
                    return (None, Some(vid));
                }
                _ => {}
            }
        }
    }

    if let Some(tpl) = base.template_message.as_option() {
        if let Some(h) = tpl.hydrated_template.as_option() {
            match h.title.as_ref() {
                Some(wa::message::template_message::hydrated_four_row_template::Title::ImageMessage(img)) => {
                    return (Some(img), None);
                }
                Some(wa::message::template_message::hydrated_four_row_template::Title::VideoMessage(vid)) => {
                    return (None, Some(vid));
                }
                _ => {}
            }
        }
        if let Some(ref fmt) = tpl.format {
            match fmt {
                wa::message::template_message::Format::HydratedFourRowTemplate(h) => {
                    match h.title.as_ref() {
                        Some(wa::message::template_message::hydrated_four_row_template::Title::ImageMessage(img)) => {
                            return (Some(img), None);
                        }
                        Some(wa::message::template_message::hydrated_four_row_template::Title::VideoMessage(vid)) => {
                            return (None, Some(vid));
                        }
                        _ => {}
                    }
                }
                wa::message::template_message::Format::InteractiveMessageTemplate(im) => {
                    if let Some(h) = im.header.as_option() {
                        match h.media.as_ref() {
                            Some(wa::message::interactive_message::header::Media::ImageMessage(img)) => {
                                return (Some(img), None);
                            }
                            Some(wa::message::interactive_message::header::Media::VideoMessage(vid)) => {
                                return (None, Some(vid));
                            }
                            _ => {}
                        }
                    }
                }
                wa::message::template_message::Format::FourRowTemplate(f) => {
                    match f.title.as_ref() {
                        Some(wa::message::template_message::four_row_template::Title::ImageMessage(img)) => {
                            return (Some(img), None);
                        }
                        Some(wa::message::template_message::four_row_template::Title::VideoMessage(vid)) => {
                            return (None, Some(vid));
                        }
                        _ => {}
                    }
                }
                _ => {}
            }
        }
    }

    if let Some(btn) = base.buttons_message.as_option() {
        match btn.header.as_ref() {
            Some(wa::message::buttons_message::Header::ImageMessage(img)) => {
                return (Some(img), None);
            }
            Some(wa::message::buttons_message::Header::VideoMessage(vid)) => {
                return (None, Some(vid));
            }
            _ => {}
        }
    }

    (None, None)
}

fn extract_interactive_buttons(im: &wa::message::InteractiveMessage) -> Vec<String> {
    let mut buttons = Vec::new();
    if let Some(wa::message::interactive_message::InteractiveMessage::NativeFlowMessage(nfm)) =
        im.interactive_message.as_ref()
    {
        for btn in &nfm.buttons {
            let mut label: Option<String> = None;
            if let Some(params_json) = btn.button_params_json.as_deref() {
                if let Ok(val) = serde_json::from_str::<serde_json::Value>(params_json) {
                    label = val
                        .get("display_text")
                        .or_else(|| val.get("title"))
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(ToOwned::to_owned);
                }
            }
            if label.is_none() {
                label = btn
                    .name
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToOwned::to_owned);
            }
            if let Some(l) = label {
                buttons.push(l);
            }
        }
    }
    buttons
}

fn extract_hydrated_template_buttons(
    h: &wa::message::template_message::HydratedFourRowTemplate,
) -> Vec<String> {
    let mut buttons = Vec::new();
    for btn in &h.hydrated_buttons {
        let label = match btn.hydrated_button.as_ref() {
            Some(wa::hydrated_template_button::HydratedButton::QuickReplyButton(b)) => {
                b.display_text.as_deref()
            }
            Some(wa::hydrated_template_button::HydratedButton::UrlButton(b)) => {
                b.display_text.as_deref()
            }
            Some(wa::hydrated_template_button::HydratedButton::CallButton(b)) => {
                b.display_text.as_deref()
            }
            _ => None,
        };
        push_non_empty(&mut buttons, label);
    }
    buttons
}

fn extract_interactive_text(im: &wa::message::InteractiveMessage) -> Option<String> {
    let mut parts = Vec::new();
    if let Some(h) = im.header.as_option() {
        push_non_empty(&mut parts, h.title.as_deref());
        push_non_empty(&mut parts, h.subtitle.as_deref());
    }
    if let Some(b) = im.body.as_option() {
        push_non_empty(&mut parts, b.text.as_deref());
    }
    if let Some(f) = im.footer.as_option() {
        push_non_empty(&mut parts, f.text.as_deref());
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join("\n"))
    }
}

fn extract_hydrated_template_text(
    h: &wa::message::template_message::HydratedFourRowTemplate,
) -> Option<String> {
    let mut parts = Vec::new();
    if let Some(wa::message::template_message::hydrated_four_row_template::Title::HydratedTitleText(
        ref title,
    )) = h.title
    {
        push_non_empty(&mut parts, Some(title.as_str()));
    }
    push_non_empty(&mut parts, h.hydrated_content_text.as_deref());
    push_non_empty(&mut parts, h.hydrated_footer_text.as_deref());
    if parts.is_empty() {
        None
    } else {
        Some(parts.join("\n"))
    }
}

fn extract_hsm_text(hsm: &wa::message::HighlyStructuredMessage) -> Option<String> {
    let params: Vec<&str> = hsm
        .params
        .iter()
        .map(String::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    if !params.is_empty() {
        return Some(params.join(" "));
    }
    hsm.element_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

fn extract_four_row_template_text(
    f: &wa::message::template_message::FourRowTemplate,
) -> Option<String> {
    let mut parts = Vec::new();
    if let Some(c) = f.content.as_option() {
        if let Some(t) = extract_hsm_text(c) {
            parts.push(t);
        }
    }
    if let Some(ft) = f.footer.as_option() {
        if let Some(t) = extract_hsm_text(ft) {
            parts.push(t);
        }
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join("\n"))
    }
}

/// Messages WhatsApp shows inline that are neither text nor media: call records, replies
/// to business buttons and lists, products, group invites and placeholders for messages
/// the phone did not forward.
/// Stable id for a sticker described by history-sync metadata: the file hash when present.
fn sticker_meta_id(prefix: &str, st: &wa::StickerMetadata) -> Option<String> {
    let hash = st
        .file_sha256
        .as_deref()
        .or(st.file_enc_sha256.as_deref())
        .filter(|h| !h.is_empty())?;
    st.direct_path.as_deref().filter(|p| !p.is_empty())?;
    Some(format!("{prefix}:{}", BASE64.encode(hash)))
}

/// Download stickers one after another and add them to the saved-stickers tray.
fn spawn_sticker_downloads(
    client: Arc<Client>,
    db: Arc<DataStore>,
    app: AppHandle,
    items: Vec<(String, wa::StickerMetadata)>,
) {
    tokio::spawn(async move {
        let mut added = 0usize;
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0);
        for (n, (id, meta)) in items.into_iter().enumerate() {
            if db.get_saved_sticker(&id).ok().flatten().is_some() {
                continue;
            }
            let mut st = wa::message::StickerMessage::default();
            st.url = meta.url.clone();
            st.direct_path = meta.direct_path.clone();
            st.media_key = meta.media_key.clone();
            st.file_enc_sha256 = meta.file_enc_sha256.clone();
            st.file_sha256 = meta.file_sha256.clone();
            st.file_length = meta.file_length;
            st.mimetype = meta.mimetype.clone().or_else(|| Some("image/webp".to_string()));
            st.height = meta.height;
            st.width = meta.width;
            st.is_lottie = meta.is_lottie;
            match download_bytes(&client, &st).await.unwrap_or_else(|| Ok(Vec::new())) {
                Ok(bytes) if !bytes.is_empty() => {
                    let mime = st.mimetype.clone().unwrap_or_else(|| "image/webp".to_string());
                    let sticker = SavedSticker {
                        id: id.clone(),
                        media_data_url: encode_data_url(&mime, &bytes),
                        audio_data_url: None,
                        has_audio: false,
                        is_animated: is_animated_webp(&bytes),
                        // Keep the phone's order: later entries sort lower.
                        saved_at: meta.last_sticker_sent_ts.map(|t| t / 1000).unwrap_or(now - n as i64),
                    };
                    let mut proto_msg = wa::Message::default();
                    proto_msg.sticker_message = st.into();
                    let raw = ProtoMessage::encode_to_vec(&proto_msg);
                    if db.save_sticker(&sticker, Some(&raw)).is_ok() {
                        added += 1;
                        if added % 8 == 0 {
                            let _ = app.emit("wa:stickers_updated", ());
                        }
                    }
                }
                Ok(_) => {}
                Err(e) => warn!("Could not download sticker {id}: {e}"),
            }
        }
        if added > 0 {
            info!("Saved {added} sticker(s) from the phone");
            let _ = app.emit("wa:stickers_updated", ());
        }
    });
}

/// An animated WebP has an `ANIM` chunk inside its RIFF container.
fn is_animated_webp(bytes: &[u8]) -> bool {
    bytes.len() > 16
        && &bytes[0..4] == b"RIFF"
        && &bytes[8..12] == b"WEBP"
        && bytes[12..bytes.len().min(4096)].windows(4).any(|w| w == b"ANIM")
}

fn classify_notice_like_message(base: &wa::Message) -> Option<ClassifiedMessage> {
    let make = |kind: &str, text: String| {
        let mut c = ClassifiedMessage::skipped();
        c.kind = kind.to_string();
        c.text = Some(text);
        c.skip = false;
        c
    };

    if let Some(call) = base.call_log_messsage.as_option() {
        use wa::message::call_log_message::CallOutcome;
        let video = call.is_video.unwrap_or(false);
        let noun = if video { "Videollamada" } else { "Llamada de voz" };
        let outcome = call.call_outcome.unwrap_or(CallOutcome::CONNECTED);
        let text = match outcome {
            CallOutcome::MISSED
            | CallOutcome::SILENCED_BY_DND
            | CallOutcome::SILENCED_UNKNOWN_CALLER => format!("{noun} perdida"),
            CallOutcome::REJECTED => format!("{noun} rechazada"),
            CallOutcome::FAILED => format!("{noun} sin respuesta"),
            _ => {
                let secs = call.duration_secs.unwrap_or(0).max(0);
                if secs == 0 {
                    noun.to_string()
                } else if secs < 60 {
                    format!("{noun} · {secs} s")
                } else {
                    format!("{noun} · {} min", (secs + 30) / 60)
                }
            }
        };
        return Some(make("call", text));
    }

    if let Some(reply) = base.buttons_response_message.as_option() {
        if let Some(wa::message::buttons_response_message::Response::SelectedDisplayText(t)) =
            reply.response.as_ref()
        {
            if !t.trim().is_empty() {
                return Some(make("text", t.trim().to_string()));
            }
        }
    }
    if let Some(reply) = base.template_button_reply_message.as_option() {
        if let Some(t) = reply.selected_display_text.as_deref().map(str::trim).filter(|t| !t.is_empty()) {
            return Some(make("text", t.to_string()));
        }
    }
    if let Some(reply) = base.list_response_message.as_option() {
        let title = reply.title.as_deref().map(str::trim).filter(|t| !t.is_empty());
        let desc = reply.description.as_deref().map(str::trim).filter(|t| !t.is_empty());
        if let Some(text) = match (title, desc) {
            (Some(t), Some(d)) => Some(format!("{t}\n{d}")),
            (Some(t), None) => Some(t.to_string()),
            (None, Some(d)) => Some(d.to_string()),
            _ => None,
        } {
            return Some(make("text", text));
        }
    }
    if let Some(product) = base.product_message.as_option() {
        let title = product
            .product
            .as_option()
            .and_then(|p| p.title.as_deref())
            .map(str::trim)
            .filter(|t| !t.is_empty())
            .unwrap_or("Producto");
        let body = product.body.as_deref().map(str::trim).filter(|t| !t.is_empty());
        let text = match body {
            Some(b) => format!("🛍️ {title}\n{b}"),
            None => format!("🛍️ {title}"),
        };
        return Some(make("text", text));
    }
    if let Some(invite) = base.group_invite_message.as_option() {
        let name = invite
            .group_name
            .as_deref()
            .map(str::trim)
            .filter(|t| !t.is_empty())
            .unwrap_or("un grupo");
        return Some(make("text", format!("👥 Invitación para unirte a {name}")));
    }
    if base.placeholder_message.as_option().is_some() {
        return Some(make(
            "system",
            "Este mensaje solo se puede ver en tu teléfono.".to_string(),
        ));
    }
    None
}

fn classify_rich_business_message(base: &wa::Message) -> Option<ClassifiedMessage> {
    let (nested_img, nested_vid) = extract_nested_header_media(base);
    let mut kind = "text".to_string();
    let mut media_data_url: Option<String> = None;
    let mut mime: Option<String> = None;

    if let Some(img) = nested_img {
        kind = "image".to_string();
        media_data_url = img
            .jpeg_thumbnail
            .as_deref()
            .filter(|b| !b.is_empty())
            .map(|b| encode_data_url("image/jpeg", b));
        mime = img
            .mimetype
            .clone()
            .or_else(|| Some("image/jpeg".to_string()));
    } else if let Some(vid) = nested_vid {
        kind = "video".to_string();
        media_data_url = vid
            .jpeg_thumbnail
            .as_deref()
            .filter(|b| !b.is_empty())
            .map(|b| encode_data_url("image/jpeg", b));
        mime = vid
            .mimetype
            .clone()
            .or_else(|| Some("video/mp4".to_string()));
    } else if let Some(im) = base.interactive_message.as_option() {
        if let Some(h) = im.header.as_option() {
            if let Some(wa::message::interactive_message::header::Media::JpegThumbnail(ref bytes)) =
                h.media
            {
                if !bytes.is_empty() {
                    kind = "image".to_string();
                    media_data_url = Some(encode_data_url("image/jpeg", bytes));
                    mime = Some("image/jpeg".to_string());
                }
            }
        }
    }

    let mut text: Option<String> = None;
    let mut buttons: Vec<String> = Vec::new();

    if let Some(im) = base.interactive_message.as_option() {
        text = extract_interactive_text(im);
        buttons = extract_interactive_buttons(im);
    } else if let Some(tpl) = base.template_message.as_option() {
        if let Some(h) = tpl.hydrated_template.as_option() {
            text = extract_hydrated_template_text(h);
            buttons = extract_hydrated_template_buttons(h);
        }
        if let Some(ref fmt) = tpl.format {
            match fmt {
                wa::message::template_message::Format::HydratedFourRowTemplate(h) => {
                    if text.is_none() {
                        text = extract_hydrated_template_text(h);
                    }
                    if buttons.is_empty() {
                        buttons = extract_hydrated_template_buttons(h);
                    }
                }
                wa::message::template_message::Format::InteractiveMessageTemplate(im) => {
                    if text.is_none() {
                        text = extract_interactive_text(im);
                    }
                    if buttons.is_empty() {
                        buttons = extract_interactive_buttons(im);
                    }
                }
                wa::message::template_message::Format::FourRowTemplate(f) => {
                    if text.is_none() {
                        text = extract_four_row_template_text(f);
                    }
                }
                _ => {}
            }
        }
    } else if let Some(btn) = base.buttons_message.as_option() {
        let mut parts = Vec::new();
        if let Some(wa::message::buttons_message::Header::Text(ref h)) = btn.header {
            push_non_empty(&mut parts, Some(h.as_str()));
        }
        push_non_empty(&mut parts, btn.content_text.as_deref());
        push_non_empty(&mut parts, btn.footer_text.as_deref());
        if !parts.is_empty() {
            text = Some(parts.join("\n"));
        }
        for b in &btn.buttons {
            let label = b
                .button_text
                .as_option()
                .and_then(|bt| bt.display_text.as_deref());
            push_non_empty(&mut buttons, label);
        }
    } else if let Some(list) = base.list_message.as_option() {
        let mut parts = Vec::new();
        push_non_empty(&mut parts, list.title.as_deref());
        push_non_empty(&mut parts, list.description.as_deref());
        push_non_empty(&mut parts, list.footer_text.as_deref());
        if !parts.is_empty() {
            text = Some(parts.join("\n"));
        }
        push_non_empty(&mut buttons, list.button_text.as_deref());
        if buttons.is_empty() {
            for sec in &list.sections {
                push_non_empty(&mut buttons, sec.title.as_deref());
            }
        }
    } else {
        return None;
    }

    if text.is_none() && media_data_url.is_none() && buttons.is_empty() && kind == "text" {
        return None;
    }

    Some(ClassifiedMessage {
        kind,
        text,
        media_data_url,
        audio_data_url: None,
        mime,
        file_name: None,
        buttons: (!buttons.is_empty()).then_some(buttons),
        quoted_id: None,
        quoted_sender: None,
        quoted_text: None,
        forwarded: false,
        mentioned_jids: Vec::new(),
        link_title: None,
            link_description: None,
            link_url: None,
            skip: false,
    })
}

fn run_backfill_raw_messages_v1(db: &Arc<DataStore>, app: &AppHandle) {
    let rows = match db.list_raw_messages_for_backfill() {
        Ok(r) => r,
        Err(e) => {
            warn!("backfill_raw_messages_v1 query failed: {e}");
            return;
        }
    };

    let mut thumbs_updated = 0usize;
    let mut business_updated = 0usize;

    for (chat_jid, msg_id, kind, raw_proto) in rows {
        let Ok(proto_msg) = wa::Message::decode_from_slice(&raw_proto) else {
            continue;
        };
        let base = unwrap_message_deep(&proto_msg);

        if kind == "video" || kind == "image" {
            let (nested_img, nested_vid) = extract_nested_header_media(base);
            let thumb_bytes = if kind == "video" {
                base.video_message
                    .as_option()
                    .or(nested_vid)
                    .and_then(|v| v.jpeg_thumbnail.as_deref())
            } else {
                base.image_message
                    .as_option()
                    .or(nested_img)
                    .and_then(|i| i.jpeg_thumbnail.as_deref())
            };
            if let Some(bytes) = thumb_bytes.filter(|b| !b.is_empty()) {
                let data_url = encode_data_url("image/jpeg", bytes);
                if let Ok(Some(updated_msg)) =
                    db.update_message_media(&chat_jid, &msg_id, Some(&data_url), None)
                {
                    thumbs_updated += 1;
                    let _ = app.emit("wa:message", &updated_msg);
                }
            }
        } else if kind == "unsupported" {
            let classified = classify_message_sync(&proto_msg);
            if classified.kind != "unsupported" && !classified.skip {
                if let Ok((msg_opt, chat_opt)) = db.update_message_text_kind(
                    &chat_jid,
                    &msg_id,
                    &classified.kind,
                    classified.text.as_deref(),
                    classified.media_data_url.as_deref(),
                    classified.mime.as_deref(),
                    classified.buttons.as_deref(),
                ) {
                    if let Some(updated_msg) = msg_opt {
                        business_updated += 1;
                        let _ = app.emit("wa:message", &updated_msg);
                    }
                    if let Some(updated_chat) = chat_opt {
                        let _ = app.emit("wa:chat_updated", &updated_chat);
                    }
                }
            }
        }
    }

    if let Err(e) = db.set_meta("backfill_raw_messages_v2", "1") {
        warn!("Failed to persist backfill_raw_messages_v1 flag: {e}");
    } else {
        info!(
            "backfill_raw_messages_v1 complete: {} thumbnails, {} business messages updated",
            thumbs_updated, business_updated
        );
    }
}

fn extract_media_jpeg_thumbnail(base: &wa::Message) -> Option<&[u8]> {
    if let Some(bytes) = base
        .video_message
        .as_option()
        .and_then(|v| v.jpeg_thumbnail.as_deref())
        .filter(|b| !b.is_empty())
    {
        return Some(bytes);
    }
    if let Some(bytes) = base
        .ptv_message
        .as_option()
        .and_then(|v| v.jpeg_thumbnail.as_deref())
        .filter(|b| !b.is_empty())
    {
        return Some(bytes);
    }
    if let Some(bytes) = base
        .image_message
        .as_option()
        .and_then(|i| i.jpeg_thumbnail.as_deref())
        .filter(|b| !b.is_empty())
    {
        return Some(bytes);
    }
    let (nested_img, nested_vid) = extract_nested_header_media(base);
    if let Some(bytes) = nested_vid
        .and_then(|v| v.jpeg_thumbnail.as_deref())
        .filter(|b| !b.is_empty())
    {
        return Some(bytes);
    }
    if let Some(bytes) = nested_img
        .and_then(|i| i.jpeg_thumbnail.as_deref())
        .filter(|b| !b.is_empty())
    {
        return Some(bytes);
    }
    if let Some(im) = base.interactive_message.as_option() {
        if let Some(h) = im.header.as_option() {
            if let Some(wa::message::interactive_message::header::Media::JpegThumbnail(ref bytes)) =
                h.media
            {
                if !bytes.is_empty() {
                    return Some(bytes.as_slice());
                }
            }
        }
    }
    None
}

fn run_backfill_video_thumbnails_v2(db: &Arc<DataStore>, app: &AppHandle) {
    let rows = match db.list_media_missing_thumb() {
        Ok(r) => r,
        Err(e) => {
            warn!("backfill_video_thumbnails_v2 query failed: {e}");
            return;
        }
    };

    let total = rows.len();
    let mut recovered = 0usize;

    for (chat_jid, msg_id, _kind, raw_proto) in rows {
        let Ok(proto_msg) = wa::Message::decode_from_slice(&raw_proto) else {
            continue;
        };
        let base = unwrap_message_deep(&proto_msg);
        if let Some(bytes) = extract_media_jpeg_thumbnail(base) {
            let data_url = encode_data_url("image/jpeg", bytes);
            if let Ok(Some(updated_msg)) =
                db.update_message_media(&chat_jid, &msg_id, Some(&data_url), None)
            {
                recovered += 1;
                let _ = app.emit("wa:message", &updated_msg);
            }
        }
    }

    if let Err(e) = db.set_meta("backfill_video_thumbnails_v2", "1") {
        warn!("Failed to persist backfill_video_thumbnails_v2 flag: {e}");
    } else {
        info!(
            "backfill_video_thumbnails_v2 complete: recovered {recovered} thumbnails out of {total} media messages"
        );
    }
}

fn run_backfill_polls_v1(db: &Arc<DataStore>, app: &AppHandle) {
    let rows = match db.list_unsupported_raw_messages() {
        Ok(r) => r,
        Err(e) => {
            warn!("backfill_polls_v1 query failed: {e}");
            return;
        }
    };

    let mut polls_updated = 0usize;
    for (chat_jid, msg_id, raw_proto) in rows {
        let Ok(proto_msg) = wa::Message::decode_from_slice(&raw_proto) else {
            continue;
        };
        let classified = classify_message_sync(&proto_msg);
        if classified.kind == "poll" && !classified.skip {
            if let Ok((msg_opt, chat_opt)) = db.update_message_text_kind(
                &chat_jid,
                &msg_id,
                &classified.kind,
                classified.text.as_deref(),
                classified.media_data_url.as_deref(),
                classified.mime.as_deref(),
                classified.buttons.as_deref(),
            ) {
                if let Some(updated_msg) = msg_opt {
                    polls_updated += 1;
                    let _ = app.emit("wa:message", &updated_msg);
                }
                if let Some(updated_chat) = chat_opt {
                    let _ = app.emit("wa:chat_updated", &updated_chat);
                }
            }
        }
    }

    if let Err(e) = db.set_meta("backfill_polls_v1", "1") {
        warn!("Failed to persist backfill_polls_v1 flag: {e}");
    } else {
        info!("backfill_polls_v1 complete: {polls_updated} polls upgraded");
    }
}

fn run_backfill_meta_ai_v1(db: &Arc<DataStore>, app: &AppHandle) {
    let rows = match db.list_unsupported_raw_messages() {
        Ok(r) => r,
        Err(e) => {
            warn!("backfill_meta_ai_v1 query failed: {e}");
            return;
        }
    };

    let mut upgraded = 0usize;
    for (chat_jid, msg_id, raw_proto) in rows {
        let Ok(proto_msg) = wa::Message::decode_from_slice(&raw_proto) else {
            continue;
        };
        let classified = classify_message_sync(&proto_msg);
        if classified.kind != "unsupported" && !classified.skip {
            if let Ok((msg_opt, chat_opt)) = db.update_message_text_kind(
                &chat_jid,
                &msg_id,
                &classified.kind,
                classified.text.as_deref(),
                classified.media_data_url.as_deref(),
                classified.mime.as_deref(),
                classified.buttons.as_deref(),
            ) {
                if let Some(updated_msg) = msg_opt {
                    upgraded += 1;
                    let _ = app.emit("wa:message", &updated_msg);
                }
                if let Some(updated_chat) = chat_opt {
                    let _ = app.emit("wa:chat_updated", &updated_chat);
                }
            }
        }
    }

    if let Err(e) = db.set_meta("backfill_meta_ai_v1", "1") {
        warn!("Failed to persist backfill_meta_ai_v1 flag: {e}");
    } else {
        info!("backfill_meta_ai_v1 complete: {upgraded} Meta AI / rich messages upgraded");
    }
}

fn run_backfill_gifs_v1(db: &Arc<DataStore>, app: &AppHandle) {
    let rows = match db.list_video_raw_messages() {
        Ok(r) => r,
        Err(e) => {
            warn!("backfill_gifs_v1 query failed: {e}");
            return;
        }
    };

    let mut gifs_reclassified = 0usize;
    for (chat_jid, msg_id, raw_proto) in rows {
        let Ok(proto_msg) = wa::Message::decode_from_slice(&raw_proto) else {
            continue;
        };
        let base = unwrap_message_deep(&proto_msg);
        if base
            .video_message
            .as_option()
            .and_then(|v| v.gif_playback)
            == Some(true)
        {
            if let Ok(Some(updated_msg)) = db.update_message_kind(&chat_jid, &msg_id, "gif") {
                gifs_reclassified += 1;
                let _ = app.emit("wa:message", &updated_msg);
            }
        }
    }

    if let Err(e) = db.set_meta("backfill_gifs_v1", "1") {
        warn!("Failed to persist backfill_gifs_v1 flag: {e}");
    } else {
        info!("backfill_gifs_v1 complete: {gifs_reclassified} GIFs reclassified");
    }
}

fn extract_sticker_audio(st: &wa::message::StickerMessage) -> Option<&wa::message::AudioMessage> {
    match st.audio.as_ref()? {
        wa::message::sticker_message::Audio::AudioMessage(aud) => Some(aud),
        _ => None,
    }
}

async fn classify_message(msg: &wa::Message, client: Option<&Arc<Client>>) -> ClassifiedMessage {
    if is_ignorable_container(msg) {
        return ClassifiedMessage::skipped();
    }

    let base = unwrap_message_deep(msg);

    let (quoted_id, quoted_sender, quoted_text) = extract_quote_fields(base);
    let (forwarded, mentioned_jids) = extract_context_meta(base);

    // Audio sticker (FutureProofMessage wrapping sticker + optional audio)
    if let Some(wrapper) = base.audio_sticker_message.as_option() {
        let mut media_data_url = None;
        let mut audio_data_url = None;
        let mut mime = Some("image/webp".to_string());

        if let Some(inner) = wrapper.message.as_option() {
            let inner_base = unwrap_message_deep(inner);
            if let Some(st) = inner_base.sticker_message.as_option() {
                let st_mime = st.mimetype.as_deref().unwrap_or("image/webp");
                mime = Some(st_mime.to_string());
                media_data_url =
                    try_download_data_url(client, st, st_mime, MAX_INLINE_MEDIA_BYTES).await;
                if let Some(aud) =
                    extract_sticker_audio(st).or_else(|| inner_base.audio_message.as_option())
                {
                    let aud_mime = aud.mimetype.as_deref().unwrap_or("audio/ogg");
                    audio_data_url =
                        try_download_data_url(client, aud, aud_mime, MAX_INLINE_MEDIA_BYTES).await;
                }
            }
        }

        return ClassifiedMessage {
            kind: "audio_sticker".to_string(),
            text: None,
            media_data_url,
            audio_data_url,
            mime,
            file_name: None,
            buttons: None,
            quoted_id,
            quoted_sender,
            quoted_text,
            forwarded,
            mentioned_jids,
            link_title: None,
            link_description: None,
            link_url: None,
            skip: false,
        };
    }

    // Lottie sticker
    if let Some(wrapper) = base.lottie_sticker_message.as_option() {
        let mut media_data_url = None;
        let mut mime = Some("application/was".to_string());
        if let Some(inner) = wrapper.message.as_option() {
            if let Some(st) = unwrap_message_deep(inner).sticker_message.as_option() {
                let st_mime = st.mimetype.as_deref().unwrap_or("application/was");
                mime = Some(st_mime.to_string());
                media_data_url =
                    try_download_data_url(client, st, st_mime, MAX_INLINE_MEDIA_BYTES).await;
            }
        }
        return ClassifiedMessage {
            kind: "sticker".to_string(),
            text: None,
            media_data_url,
            audio_data_url: None,
            mime,
            file_name: None,
            buttons: None,
            quoted_id,
            quoted_sender,
            quoted_text,
            forwarded,
            mentioned_jids,
            link_title: None,
            link_description: None,
            link_url: None,
            skip: false,
        };
    }

    // Standard sticker (or unwrapped audio sticker carrying `st.audio`)
    if let Some(st) = base.sticker_message.as_option() {
        let st_mime = st.mimetype.as_deref().unwrap_or("image/webp");
        let media_data_url =
            try_download_data_url(client, st, st_mime, MAX_INLINE_MEDIA_BYTES).await;
        let audio_data_url = if let Some(aud) = extract_sticker_audio(st) {
            let aud_mime = aud.mimetype.as_deref().unwrap_or("audio/ogg");
            try_download_data_url(client, aud, aud_mime, MAX_INLINE_MEDIA_BYTES).await
        } else {
            None
        };
        let kind = if extract_sticker_audio(st).is_some() {
            "audio_sticker"
        } else {
            "sticker"
        };
        return ClassifiedMessage {
            kind: kind.to_string(),
            text: None,
            media_data_url,
            audio_data_url,
            mime: Some(st_mime.to_string()),
            file_name: None,
            buttons: None,
            quoted_id,
            quoted_sender,
            quoted_text,
            forwarded,
            mentioned_jids,
            link_title: None,
            link_description: None,
            link_url: None,
            skip: false,
        };
    }

    // Image
    if let Some(img) = base.image_message.as_option() {
        let img_mime = img.mimetype.as_deref().unwrap_or("image/jpeg");
        let downloaded =
            try_download_data_url(client, img, img_mime, MAX_INLINE_MEDIA_BYTES).await;
        let media_data_url = downloaded.or_else(|| {
            img.jpeg_thumbnail
                .as_deref()
                .filter(|b| !b.is_empty())
                .map(|b| encode_data_url("image/jpeg", b))
        });
        return ClassifiedMessage {
            kind: "image".to_string(),
            text: img.caption.clone().filter(|s| !s.is_empty()),
            media_data_url,
            audio_data_url: None,
            mime: Some(img_mime.to_string()),
            file_name: None,
            buttons: None,
            quoted_id,
            quoted_sender,
            quoted_text,
            forwarded,
            mentioned_jids,
            link_title: None,
            link_description: None,
            link_url: None,
            skip: false,
        };
    }

    // Video / GIF (including video notes / PTV)
    if let Some(vid) = base
        .video_message
        .as_option()
        .or_else(|| base.ptv_message.as_option())
    {
        let is_gif = base
            .video_message
            .as_option()
            .and_then(|v| v.gif_playback)
            == Some(true);
        let vid_mime = vid.mimetype.as_deref().unwrap_or("video/mp4");
        let downloaded =
            try_download_data_url(client, vid, vid_mime, MAX_INLINE_VIDEO_BYTES).await;
        let media_data_url = downloaded.or_else(|| {
            vid.jpeg_thumbnail
                .as_deref()
                .filter(|b| !b.is_empty())
                .map(|b| encode_data_url("image/jpeg", b))
        });
        return ClassifiedMessage {
            kind: if is_gif { "gif" } else { "video" }.to_string(),
            text: vid.caption.clone().filter(|s| !s.is_empty()),
            media_data_url,
            audio_data_url: None,
            mime: Some(vid_mime.to_string()),
            file_name: None,
            buttons: None,
            quoted_id,
            quoted_sender,
            quoted_text,
            forwarded,
            mentioned_jids,
            link_title: None,
            link_description: None,
            link_url: None,
            skip: false,
        };
    }

    // Audio / voice note
    if let Some(aud) = base.audio_message.as_option() {
        let aud_mime = aud.mimetype.as_deref().unwrap_or("audio/ogg");
        let audio_data_url =
            try_download_data_url(client, aud, aud_mime, MAX_INLINE_MEDIA_BYTES).await;
        return ClassifiedMessage {
            kind: "audio".to_string(),
            text: None,
            media_data_url: None,
            audio_data_url,
            mime: Some(aud_mime.to_string()),
            file_name: None,
            buttons: None,
            quoted_id,
            quoted_sender,
            quoted_text,
            forwarded,
            mentioned_jids,
            link_title: None,
            link_description: None,
            link_url: None,
            skip: false,
        };
    }

    let mut classified = classify_message_sync(msg);
    if let Some(ext) = base
        .extended_text_message
        .as_option()
        .filter(|e| e.thumbnail_direct_path.is_some() && e.media_key.is_some())
    {
        let thumb = catchup::LinkThumb(ext);
        if let Some(image) = try_download_data_url(client, &thumb, "image/jpeg", 1024 * 1024).await {
            classified.media_data_url = Some(image);
        }
    }
    if client.is_some() && matches!(classified.kind.as_str(), "image" | "video") {
        let (nested_img, nested_vid) = extract_nested_header_media(base);
        if let Some(img) = nested_img {
            let img_mime = img.mimetype.as_deref().unwrap_or("image/jpeg");
            if let Some(hd) =
                try_download_data_url(client, img, img_mime, MAX_INLINE_MEDIA_BYTES).await
            {
                classified.media_data_url = Some(hd);
            }
        } else if let Some(vid) = nested_vid {
            let vid_mime = vid.mimetype.as_deref().unwrap_or("video/mp4");
            if let Some(hd) =
                try_download_data_url(client, vid, vid_mime, MAX_INLINE_VIDEO_BYTES).await
            {
                classified.media_data_url = Some(hd);
            }
        }
    }
    classified
}

async fn extract_status_item(
    id: &str,
    author_jid: &str,
    author_name: &str,
    timestamp: i64,
    msg: &wa::Message,
    client: Option<&Arc<Client>>,
    viewed: bool,
) -> Option<StatusItem> {
    let base = msg.get_base_message();

    if let Some(ext) = base.extended_text_message.as_option() {
        let text = ext.text.clone().filter(|s| !s.is_empty())?;
        let bg_hex = ext
            .background_argb
            .map(|argb| format!("#{:06X}", argb & 0x00FF_FFFF));
        return Some(StatusItem {
            chat_jid: None,
            id: id.to_string(),
            author_jid: author_jid.to_string(),
            author_name: author_name.to_string(),
            author_avatar_url: None,
            timestamp,
            kind: "text".to_string(),
            text: Some(text),
            media_data_url: None,
            background_hex: bg_hex,
            viewed,
            has_hd_media: false,
            muted: false,
        });
    }

    if let Some(text) = base.conversation.clone().filter(|s| !s.is_empty()) {
        return Some(StatusItem {
            chat_jid: None,
            id: id.to_string(),
            author_jid: author_jid.to_string(),
            author_name: author_name.to_string(),
            author_avatar_url: None,
            timestamp,
            kind: "text".to_string(),
            text: Some(text),
            media_data_url: None,
            background_hex: Some("#1D2D44".to_string()),
            viewed,
            has_hd_media: false,
            muted: false,
        });
    }

    if let Some(img) = base.image_message.as_option() {
        let img_mime = img.mimetype.as_deref().unwrap_or("image/jpeg");
        let downloaded =
            try_download_data_url(client, img, img_mime, MAX_INLINE_MEDIA_BYTES).await;
        let media = downloaded.or_else(|| {
            img.jpeg_thumbnail
                .as_deref()
                .filter(|b| !b.is_empty())
                .map(|b| encode_data_url("image/jpeg", b))
        });
        return Some(StatusItem {
            chat_jid: None,
            id: id.to_string(),
            author_jid: author_jid.to_string(),
            author_name: author_name.to_string(),
            author_avatar_url: None,
            timestamp,
            kind: "image".to_string(),
            text: img.caption.clone().filter(|s| !s.is_empty()),
            media_data_url: media,
            background_hex: None,
            viewed,
            has_hd_media: true,
            muted: false,
        });
    }

    if let Some(vid) = base.video_message.as_option() {
        let vid_mime = vid.mimetype.as_deref().unwrap_or("video/mp4");
        let downloaded =
            try_download_data_url(client, vid, vid_mime, MAX_INLINE_VIDEO_BYTES).await;
        let media = downloaded.or_else(|| {
            vid.jpeg_thumbnail
                .as_deref()
                .filter(|b| !b.is_empty())
                .map(|b| encode_data_url("image/jpeg", b))
        });
        return Some(StatusItem {
            chat_jid: None,
            id: id.to_string(),
            author_jid: author_jid.to_string(),
            author_name: author_name.to_string(),
            author_avatar_url: None,
            timestamp,
            kind: "video".to_string(),
            text: vid.caption.clone().filter(|s| !s.is_empty()),
            media_data_url: media,
            background_hex: None,
            viewed,
            has_hd_media: true,
            muted: false,
        });
    }

    None
}

fn extract_phone_from_vcard(vcard: &str) -> String {
    for line in vcard.lines() {
        let trimmed = line.trim();
        let upper = trimmed.to_ascii_uppercase();
        if upper.starts_with("TEL") {
            if let Some((_, value)) = trimmed.split_once(':') {
                let cleaned = value.trim();
                if !cleaned.is_empty() {
                    return cleaned.to_string();
                }
            }
        }
    }
    String::new()
}

fn preview_for_message(msg: &ChatMessage) -> String {
    if msg.kind == "poll" {
        return match msg.text.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(q) => format!("📊 {q}"),
            None => "📊 Encuesta".to_string(),
        };
    }
    if msg.kind == "location" {
        return "📍 Ubicación".to_string();
    }
    if msg.kind == "contact" {
        return "👤 Contacto".to_string();
    }
    if let Some(ref t) = msg.text {
        if !t.is_empty() {
            return t.clone();
        }
    }
    match msg.kind.as_str() {
        "image" => "Foto".to_string(),
        "video" => "Video".to_string(),
        "gif" => "GIF".to_string(),
        "audio" => "Nota de voz".to_string(),
        "sticker" => "Sticker".to_string(),
        "audio_sticker" => "Sticker con sonido".to_string(),
        "document" => msg
            .file_name
            .clone()
            .unwrap_or_else(|| "Documento".to_string()),
        _ => "Mensaje".to_string(),
    }
}

fn bare_jid(jid: &str) -> String {
    let trimmed = jid.trim();
    if let Some((user, domain)) = trimmed.split_once('@') {
        let base_user = user.split(':').next().unwrap_or(user);
        format!("{base_user}@{domain}")
    } else {
        trimmed.to_string()
    }
}

#[allow(clippy::too_many_arguments)]
fn build_call_record_from_proto(
    db: &DataStore,
    call_id: &str,
    creator_jid: Option<&str>,
    from_me: bool,
    fallback_ts: i64,
    record: &wa::CallLogRecord,
    self_jid: Option<&str>,
    self_lid: Option<&str>,
) -> Option<CallRecord> {
    let clean_id = call_id.trim();
    if clean_id.is_empty() {
        return None;
    }

    let self_jid_bare = self_jid.map(bare_jid);
    let self_lid_bare = self_lid.map(bare_jid);
    let is_self = |j: &str| -> bool {
        let b = bare_jid(j);
        self_jid_bare.as_deref() == Some(b.as_str()) || self_lid_bare.as_deref() == Some(b.as_str())
    };

    let raw_peer: Option<String> = record
        .group_jid
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .or_else(|| {
            if from_me {
                record
                    .participants
                    .iter()
                    .filter_map(|p| p.user_jid.as_deref())
                    .map(str::trim)
                    .find(|s| !s.is_empty() && !is_self(s))
                    .map(ToOwned::to_owned)
                    .or_else(|| {
                        creator_jid
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(ToOwned::to_owned)
                    })
            } else {
                creator_jid
                    .map(str::trim)
                    .filter(|s| !s.is_empty() && !is_self(s))
                    .map(ToOwned::to_owned)
                    .or_else(|| {
                        record
                            .call_creator_jid
                            .as_deref()
                            .map(str::trim)
                            .filter(|s| !s.is_empty() && !is_self(s))
                            .map(ToOwned::to_owned)
                    })
                    .or_else(|| {
                        record
                            .participants
                            .iter()
                            .filter_map(|p| p.user_jid.as_deref())
                            .map(str::trim)
                            .find(|s| !s.is_empty() && !is_self(s))
                            .map(ToOwned::to_owned)
                    })
            }
        });

    let raw_peer = raw_peer?;
    let peer_jid = db.resolve_canonical_jid(&raw_peer);
    let peer_name = db
        .resolve_saved_name(&peer_jid)
        .unwrap_or_else(|| fallback_name_from_jid(&peer_jid));

    let duration_secs = record.duration.unwrap_or(0).max(0);
    let timestamp = record
        .start_time
        .filter(|&t| t > 0)
        .unwrap_or(fallback_ts);
    let is_video = record.is_video.unwrap_or(false);

    let outcome = if from_me {
        "outgoing"
    } else {
        use wa::call_log_record::CallResult;
        match record.call_result {
            Some(CallResult::CONNECTED) | Some(CallResult::ACCEPTEDELSEWHERE) => "answered",
            Some(CallResult::REJECTED) => "rejected",
            _ => "missed",
        }
    };

    Some(CallRecord {
        id: clean_id.to_string(),
        peer_jid,
        peer_name,
        peer_avatar_url: None,
        is_video,
        is_outgoing: from_me,
        outcome: outcome.to_string(),
        timestamp,
        duration_secs,
    })
}

fn resolve_stub_actor(
    db: &DataStore,
    web_msg: &wa::WebMessageInfo,
    key: &wa::MessageKey,
) -> String {
    let raw = web_msg
        .message_stub_parameters
        .first()
        .map(String::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            web_msg
                .participant
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .or_else(|| {
            key.participant
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
        });

    let Some(actor_raw) = raw else {
        return "Alguien".to_string();
    };

    // Some WhatsApp stub parameters are JSON objects like {"pn":"573...@s.whatsapp.net","lid":"..."}
    let candidate_jid = if actor_raw.starts_with('{') {
        serde_json::from_str::<serde_json::Value>(actor_raw)
            .ok()
            .and_then(|v| {
                v.get("pn")
                    .or_else(|| v.get("jid"))
                    .or_else(|| v.get("lid"))
                    .and_then(|x| x.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToOwned::to_owned)
            })
            .unwrap_or_else(|| actor_raw.to_string())
    } else {
        actor_raw.to_string()
    };

    let canonical = db.resolve_canonical_jid(&candidate_jid);
    db.resolve_name(&canonical)
        .or_else(|| db.resolve_name(&candidate_jid))
        .unwrap_or_else(|| fallback_name_from_jid(&canonical))
}

fn format_stub_system_text(
    db: &DataStore,
    web_msg: &wa::WebMessageInfo,
    key: &wa::MessageKey,
    stub_type: wa::web_message_info::StubType,
) -> Option<String> {
    use wa::web_message_info::StubType;
    match stub_type {
        StubType::GROUP_PARTICIPANT_INVITE
        | StubType::GROUP_PARTICIPANT_LINKED_GROUP_JOIN
        | StubType::GROUP_PARTICIPANT_ADD_REQUEST_JOIN
        | StubType::GROUP_PARTICIPANT_JOINED_GROUP_AND_PARENT_GROUP
        | StubType::CAG_INVITE_AUTO_JOINED => {
            let who = resolve_stub_actor(db, web_msg, key);
            Some(format!("{who} se unió a través de un enlace de invitación."))
        }
        StubType::GROUP_PARTICIPANT_ADD => {
            let who = resolve_stub_actor(db, web_msg, key);
            Some(format!("{who} fue añadido al grupo."))
        }
        StubType::GROUP_PARTICIPANT_LEAVE => {
            let who = resolve_stub_actor(db, web_msg, key);
            Some(format!("{who} salió del grupo."))
        }
        StubType::GROUP_PARTICIPANT_REMOVE => {
            let who = resolve_stub_actor(db, web_msg, key);
            Some(format!("{who} fue eliminado del grupo."))
        }
        StubType::GROUP_CHANGE_SUBJECT => {
            let param = web_msg
                .message_stub_parameters
                .first()
                .map(String::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            match param {
                Some(subject) => Some(format!("El asunto del grupo cambió a \"{subject}\".")),
                None => Some("Cambió el asunto del grupo.".to_string()),
            }
        }
        StubType::GROUP_CREATE => Some("Se creó el grupo.".to_string()),
        StubType::GROUP_CHANGE_ANNOUNCE => {
            Some("Se actualizó la configuración de mensajes del grupo.".to_string())
        }
        _ => None,
    }
}

fn import_history_sync(
    lazy: &whatsapp_rust::types::events::LazyHistorySync,
    db: &Arc<DataStore>,
    app: &AppHandle,
    self_jid: Option<&str>,
    self_lid: Option<&str>,
    self_name: Option<&str>,
) {
    let Some(sync) = lazy.get() else {
        warn!("Failed to decode HistorySync payload");
        return;
    };

    let self_jid_bare = self_jid.map(bare_jid);
    let self_lid_bare = self_lid.map(bare_jid);

    // 1. Process pushnames FIRST so contacts table is populated before conversations
    //    (stored with `source = 'push'`, never overwriting 1-to-1 chat titles).
    for pn in &sync.pushnames {
        if let Some(id) = pn.id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            let pushname = pn
                .pushname
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let _ = db.upsert_contact(id, pushname, None, None, "push", None);
        }
    }

    // 2. Process phone_number_to_lid_mappings to link PN JIDs <-> LID JIDs
    for mapping in &sync.phone_number_to_lid_mappings {
        if let (Some(pn), Some(lid)) = (
            mapping
                .pn_jid
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty()),
            mapping
                .lid_jid
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty()),
        ) {
            let _ = db.upsert_lid_pn_mapping(lid, pn);
            let _ = db.upsert_contact(pn, None, Some(lid), None, "push", None);
        }
    }

    let mut imported_chats = 0usize;
    let mut imported_msgs = 0usize;
    let is_on_demand = matches!(
        sync.sync_type,
        wa::history_sync::HistorySyncType::ON_DEMAND
            | wa::history_sync::HistorySyncType::RECENT_CONVERSATIONS_ON_DEMAND
    );
    let emit_individual_msgs = is_on_demand || sync.conversations.len() <= 5;

    // 3. Process conversations
    if is_on_demand {
        for conv in &sync.conversations {
            info!(
                "On-demand history for {}: {} message(s), end_of_history={:?}",
                conv.id,
                conv.messages.len(),
                conv.end_of_history_transfer
            );
        }
    }
    for conv in &sync.conversations {
        let raw_chat_jid = conv.id.clone();
        if raw_chat_jid.is_empty() {
            continue;
        }
        if raw_chat_jid == "status@broadcast" {
            for hs_msg in &conv.messages {
                if let Some(web_msg) = hs_msg.message.as_option() {
                    import_history_status_msg(web_msg, db, app);
                }
            }
            continue;
        }

        let is_group = raw_chat_jid.ends_with("@g.us");
        let conv_name = conv.name.as_deref().map(str::trim).filter(|s| !s.is_empty());
        let conv_display_name = conv
            .display_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let conv_username = conv
            .username
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let conv_pn_jid = conv
            .pn_jid
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let conv_lid_jid = conv
            .lid_jid
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());

        // Persist PN <-> LID mapping & any conversation-level contact name
        if !is_group {
            let primary_contact_jid = conv_pn_jid.unwrap_or(&raw_chat_jid);
            let linked_lid = conv_lid_jid.or_else(|| {
                if raw_chat_jid.ends_with("@lid") {
                    Some(raw_chat_jid.as_str())
                } else {
                    None
                }
            });
            if let (Some(lid), Some(pn)) = (
                linked_lid,
                conv_pn_jid.or_else(|| {
                    if raw_chat_jid.ends_with("@s.whatsapp.net") {
                        Some(raw_chat_jid.as_str())
                    } else {
                        None
                    }
                }),
            ) {
                let _ = db.upsert_lid_pn_mapping(lid, pn);
            }
            let at_conv_username = conv_username.map(|u| {
                let handle = u.trim_start_matches('@').trim();
                format!("@{handle}")
            }).filter(|s| s.len() > 1);
            if let Some(ref at_u) = at_conv_username {
                let _ = db.upsert_contact(
                    primary_contact_jid,
                    Some(at_u),
                    linked_lid,
                    None,
                    "username",
                    Some(at_u),
                );
            } else {
                let push_hint = conv_name.or(conv_display_name);
                if push_hint.is_some() || linked_lid.is_some() {
                    let _ = db.upsert_contact(
                        primary_contact_jid,
                        push_hint,
                        linked_lid,
                        None,
                        "push",
                        None,
                    );
                }
            }
        }

        let chat_jid = db.resolve_canonical_jid(&raw_chat_jid);

        let chat_jid_bare = bare_jid(&chat_jid);
        let is_self_chat = !is_group
            && (self_jid_bare.as_deref() == Some(chat_jid_bare.as_str())
                || self_lid_bare.as_deref() == Some(chat_jid_bare.as_str())
                || conv_pn_jid.is_some_and(|p| self_jid_bare.as_deref() == Some(bare_jid(p).as_str()))
                || conv_lid_jid
                    .is_some_and(|l| self_lid_bare.as_deref() == Some(bare_jid(l).as_str())));

        // Business senders carry their verified name on each message: that is how
        // WhatsApp titles chats such as "Teramont Host" instead of a phone number.
        if !is_group && !is_self_chat {
            let biz = conv.messages.iter().find_map(|m| {
                let w = m.message.as_option()?;
                let from_me = w.key.as_option().and_then(|k| k.from_me).unwrap_or(false);
                if from_me {
                    return None;
                }
                w.verified_biz_name
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToOwned::to_owned)
            });
            if let Some(name) = biz {
                let _ = db.upsert_contact(&chat_jid, Some(&name), None, None, "business", None);
            }
        }

        let chat_name = if is_self_chat {
            if let Some(u) = db.resolve_username(&chat_jid) {
                format!("{u} (Tú)")
            } else if let Some(n) = self_name.map(str::trim).filter(|s| !s.is_empty()) {
                format!("{n} (Tú)")
            } else {
                "Tú".to_string()
            }
        } else if is_group {
            conv_name
                .or(conv_display_name)
                .map(|s| s.to_string())
                .or_else(|| db.resolve_name(&chat_jid))
                .unwrap_or_else(|| fallback_name_from_jid(&chat_jid))
        } else {
            db.resolve_chat_title(&chat_jid)
        };

        let mut latest_ts = conv
            .conversation_timestamp
            .or(conv.last_msg_timestamp)
            .unwrap_or(0) as i64;
        let mut latest_preview = String::new();
        let mut latest_from_me = false;
        let mut oldest_anchor: Option<(String, bool, i64)> = None;

        for hs_msg in &conv.messages {
            let Some(web_msg) = hs_msg.message.as_option() else {
                continue;
            };
            let Some(key) = web_msg.key.as_option() else {
                continue;
            };
            let Some(msg_id) = key.id.as_deref().filter(|s| !s.is_empty()) else {
                continue;
            };

            let from_me = key.from_me.unwrap_or(false);
            let ts = web_msg.message_timestamp.unwrap_or(0) as i64;

            // Record oldest real message key for this conversation even if the message is skipped/protocol.
            let should_update_anchor = match &oldest_anchor {
                None => true,
                Some((_, _, cur_ts)) => ts > 0 && (*cur_ts <= 0 || ts < *cur_ts),
            };
            if should_update_anchor {
                oldest_anchor = Some((msg_id.to_string(), from_me, ts));
            }

            let Some(proto_msg) = web_msg.message.as_option() else {
                if let Some(stub_type) = web_msg.message_stub_type {
                    if let Some(system_text) = format_stub_system_text(db, web_msg, key, stub_type) {
                        let chat_msg = ChatMessage {
                            id: msg_id.to_string(),
                            chat_jid: chat_jid.clone(),
                            sender_jid: "system".to_string(),
                            sender_name: "Sistema".to_string(),
                            from_me: false,
                            timestamp: ts,
                            kind: "system".to_string(),
                            text: Some(system_text),
                            media_data_url: None,
                            audio_data_url: None,
                            mime: None,
                            file_name: None,
                            starred: false,
                            buttons: None,
                            quoted_id: None,
                            quoted_sender: None,
                            quoted_text: None,
                            receipt_status: "sent".to_string(),
                            edited: false,
                            revoked: false,
                            forwarded: false,
                            reactions: Vec::new(),
                            mentions: None,
            link_title: None,
            link_description: None,
            link_url: None,
                        };

                        if ts >= latest_ts {
                            latest_ts = ts;
                            latest_preview = preview_for_message(&chat_msg);
                            latest_from_me = false;
                        }

                        if db.upsert_message(&chat_msg).is_ok() {
                            imported_msgs += 1;
                            if emit_individual_msgs && (is_on_demand || imported_msgs <= 100) {
                                let _ = app.emit("wa:message", &chat_msg);
                            }
                        }
                    }
                }
                continue;
            };

            let sender_jid = if from_me {
                "me".to_string()
            } else {
                web_msg
                    .participant
                    .as_deref()
                    .or(key.participant.as_deref())
                    .filter(|s| !s.is_empty())
                    .unwrap_or(&chat_jid)
                    .to_string()
            };

            let msg_push_name = web_msg
                .push_name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty());

            if !from_me {
                if let Some(pn) = msg_push_name {
                    let _ = db.upsert_contact(&sender_jid, Some(pn), None, None, "push", None);
                }
            }

            let sender_name = db
                .resolve_saved_name(&sender_jid)
                .or_else(|| msg_push_name.map(|s| s.to_string()))
                .unwrap_or_else(|| {
                    if from_me {
                        "You".to_string()
                    } else {
                        fallback_name_from_jid(&sender_jid)
                    }
                });

            if handle_special_control_message(
                proto_msg,
                &chat_jid,
                &sender_jid,
                &sender_name,
                from_me,
                ts,
                db,
                app,
                emit_individual_msgs,
            ) {
                continue;
            }

            if is_ignorable_container(proto_msg) {
                continue;
            }
            if let Some((parent, kind)) = catchup::companion_of(proto_msg) {
                catchup::store_companion(db, &parent, msg_id, kind, proto_msg);
                continue;
            }

            let classified = classify_message_sync(proto_msg);
            if classified.skip {
                continue;
            }

            let receipt_status = match web_msg.status {
                Some(wa::web_message_info::Status::READ)
                | Some(wa::web_message_info::Status::PLAYED) => "read",
                Some(wa::web_message_info::Status::DELIVERY_ACK) => "delivered",
                _ => "sent",
            }
            .to_string();

            let mentions = resolve_mentions(db, &classified.mentioned_jids);

            let chat_msg = ChatMessage {
                id: msg_id.to_string(),
                chat_jid: chat_jid.clone(),
                sender_jid,
                sender_name,
                from_me,
                timestamp: ts,
                kind: classified.kind,
                text: classified.text,
                media_data_url: classified.media_data_url,
                audio_data_url: classified.audio_data_url,
                mime: classified.mime,
                file_name: classified.file_name,
                starred: web_msg.starred.unwrap_or(false),
                buttons: classified.buttons,
                quoted_id: classified.quoted_id,
                quoted_sender: resolve_quoted_sender(db, classified.quoted_sender),
                quoted_text: classified.quoted_text,
                receipt_status,
                edited: false,
                revoked: false,
                forwarded: classified.forwarded,
                reactions: Vec::new(),
                mentions,
                link_title: classified.link_title,
                link_description: classified.link_description,
                link_url: classified.link_url,
            };

            if ts >= latest_ts {
                latest_ts = ts;
                latest_preview = preview_for_message(&chat_msg);
                latest_from_me = from_me;
            }

            if db.upsert_message(&chat_msg).is_ok() {
                if is_media_kind(&chat_msg.kind) || chat_msg.kind == "unsupported" {
                    let raw = ProtoMessage::encode_to_vec(proto_msg);
                    if !raw.is_empty() {
                        let _ = db.save_message_raw(&chat_jid, &chat_msg.id, &raw);
                    }
                }
                imported_msgs += 1;
                if emit_individual_msgs && (is_on_demand || imported_msgs <= 100) {
                    let _ = app.emit("wa:message", &chat_msg);
                }
            }
        }

        let summary = ChatSummary {
            jid: chat_jid.clone(),
            name: chat_name,
            last_message: format_chat_preview(&latest_preview, latest_from_me),
            timestamp: latest_ts,
            unread: conv.unread_count.unwrap_or(0),
            is_group,
            is_channel: is_channel_jid(&chat_jid),
            pinned: conv.pinned.unwrap_or(0) > 0,
            muted: conv.mute_end_time.unwrap_or(0) > 0,
            archived: conv.archived.unwrap_or(false),
            avatar_hue: hue_from_jid(&chat_jid),
            avatar_url: None,
            favorite: false,
            blocked: false,
            pinned_message_id: None,
            last_status: None,
        };

        if let Ok(updated) = db.upsert_chat_history(&summary, !is_on_demand && conv.unread_count.is_some()) {
            if let Some((anchor_id, anchor_from_me, anchor_ts)) = oldest_anchor {
                let _ = db.set_chat_anchor(&chat_jid, &anchor_id, anchor_from_me, anchor_ts);
            }
            if conv.end_of_history_transfer.unwrap_or(false)
                || (is_on_demand && conv.messages.is_empty())
            {
                let _ = app.emit("wa:history_complete", &chat_jid);
            }
            imported_chats += 1;
            let _ = app.emit("wa:chat_updated", &updated);
        }
    }

    // Also import any status_v3_messages carried in HistorySync
    for st_msg in &sync.status_v3_messages {
        import_history_status_msg(st_msg, db, app);
    }

    // Import recent_stickers from HistorySync if present (metadata-only entries with raw_proto)
    for (idx, sticker) in sync.recent_stickers.iter().enumerate() {
        let mut proto_msg = wa::Message::default();
        let mut st = wa::message::StickerMessage::default();
        st.url = sticker.url.clone();
        st.direct_path = sticker.direct_path.clone();
        st.media_key = sticker.media_key.clone();
        st.file_sha256 = sticker.file_sha256.clone();
        st.file_enc_sha256 = sticker.file_enc_sha256.clone();
        st.file_length = sticker.file_length;
        st.mimetype = sticker.mimetype.clone();
        proto_msg.sticker_message = st.into();
        let raw_proto = ProtoMessage::encode_to_vec(&proto_msg);
        if raw_proto.is_empty() {
            continue;
        }
        let id = sticker
            .file_sha256
            .as_deref()
            .filter(|b| !b.is_empty())
            .map(|b| format!("hs-{}", BASE64.encode(b)))
            .unwrap_or_else(|| format!("hs-recent-{idx}"));
        let saved = SavedSticker {
            id,
            media_data_url: String::new(),
            audio_data_url: None,
            has_audio: false,
            is_animated: false,
            saved_at: sticker.last_sticker_sent_ts.unwrap_or(0),
        };
        if !saved.media_data_url.is_empty() {
            let _ = db.save_sticker(&saved, Some(&raw_proto));
        }
    }

    // Merge/migrate any remaining @lid chats into their canonical PN rows (especially after ON_DEMAND imports).
    if is_on_demand || imported_chats > 0 {
        match db.merge_duplicate_lid_chats() {
            Ok(merged) if merged > 0 => {
                info!("Post-HistorySync merged/migrated {merged} LID chats into canonical PN chats");
                let _ = app.emit("wa:chats_reloaded", ());
            }
            Ok(_) => {}
            Err(e) => warn!("Post-HistorySync merge_duplicate_lid_chats failed: {e}"),
        }
    }

    info!(
        "HistorySync imported {} conversations and {} messages",
        imported_chats, imported_msgs
    );
}

fn import_history_status_msg(
    st_msg: &wa::WebMessageInfo,
    db: &Arc<DataStore>,
    app: &AppHandle,
) {
    let Some(key) = st_msg.key.as_option() else {
        return;
    };
    let Some(id) = key.id.as_deref().filter(|s| !s.is_empty()) else {
        return;
    };
    let Some(proto_msg) = st_msg.message.as_option() else {
        return;
    };
    let author_jid = st_msg
        .participant
        .as_deref()
        .or(key.participant.as_deref())
        .unwrap_or("unknown")
        .to_string();
    let author_name = db
        .resolve_saved_name(&author_jid)
        .or_else(|| {
            st_msg
                .push_name
                .as_deref()
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string())
        })
        .unwrap_or_else(|| fallback_name_from_jid(&author_jid));
    let ts = st_msg.message_timestamp.unwrap_or(0) as i64;
    let viewed = st_msg.status_already_viewed.unwrap_or(false);

    let raw = ProtoMessage::encode_to_vec(proto_msg);
    let raw_opt = (!raw.is_empty()).then_some(raw.as_slice());

    let base = proto_msg.get_base_message();
    let item = if let Some(ext) = base.extended_text_message.as_option() {
        ext.text.clone().filter(|s| !s.is_empty()).map(|text| StatusItem {
            chat_jid: None,
            id: id.to_string(),
            author_jid: author_jid.clone(),
            author_name: author_name.clone(),
            author_avatar_url: None,
            timestamp: ts,
            kind: "text".to_string(),
            text: Some(text),
            media_data_url: None,
            background_hex: ext
                .background_argb
                .map(|argb| format!("#{:06X}", argb & 0x00FF_FFFF)),
            viewed,
            has_hd_media: false,
            muted: false,
        })
    } else if let Some(text) = base.conversation.clone().filter(|s| !s.is_empty()) {
        Some(StatusItem {
            chat_jid: None,
            id: id.to_string(),
            author_jid: author_jid.clone(),
            author_name: author_name.clone(),
            author_avatar_url: None,
            timestamp: ts,
            kind: "text".to_string(),
            text: Some(text),
            media_data_url: None,
            background_hex: Some("#1D2D44".to_string()),
            viewed,
            has_hd_media: false,
            muted: false,
        })
    } else if let Some(img) = base.image_message.as_option() {
        let media = img
            .jpeg_thumbnail
            .as_deref()
            .filter(|b| !b.is_empty())
            .map(|b| encode_data_url("image/jpeg", b));
        Some(StatusItem {
            chat_jid: None,
            id: id.to_string(),
            author_jid: author_jid.clone(),
            author_name: author_name.clone(),
            author_avatar_url: None,
            timestamp: ts,
            kind: "image".to_string(),
            text: img.caption.clone().filter(|s| !s.is_empty()),
            media_data_url: media,
            background_hex: None,
            viewed,
            has_hd_media: raw_opt.is_some(),
            muted: false,
        })
    } else if let Some(vid) = base.video_message.as_option() {
        let media = vid
            .jpeg_thumbnail
            .as_deref()
            .filter(|b| !b.is_empty())
            .map(|b| encode_data_url("image/jpeg", b));
        Some(StatusItem {
            chat_jid: None,
            id: id.to_string(),
            author_jid: author_jid.clone(),
            author_name: author_name.clone(),
            author_avatar_url: None,
            timestamp: ts,
            kind: "video".to_string(),
            text: vid.caption.clone().filter(|s| !s.is_empty()),
            media_data_url: media,
            background_hex: None,
            viewed,
            has_hd_media: raw_opt.is_some(),
            muted: false,
        })
    } else {
        None
    };

    if let Some(status_item) = item {
        if let Ok(Some(stored)) = db.upsert_status(&status_item, raw_opt) {
            let _ = app.emit("wa:status_story", &stored);
        }
    }
}

#[cfg(test)]
mod call_notice_tests {
    use super::peer_mute;
    use wacore::stanza::call::build_mute_v2;

    #[test]
    fn the_other_persons_mute_is_read_for_this_call_only() {
        let jid = "1@lid".parse().unwrap();
        for muted in [true, false] {
            let node = build_mute_v2("CALL", &jid, &jid, "1", muted);
            assert_eq!(peer_mute(&node.as_node_ref(), "CALL"), Some(muted));
            assert_eq!(peer_mute(&node.as_node_ref(), "OTHER"), None);
        }
    }
}

#[cfg(test)]
mod assistant_tests {
    use super::*;

    fn text(body: &str) -> wa::Message {
        let mut msg = wa::Message::default();
        msg.conversation = Some(body.to_string());
        msg
    }

    #[test]
    fn only_messages_to_the_assistant_name_it() {
        let bot: Jid = crate::models::META_AI_JID.parse().unwrap();
        let sent = for_recipient(&bot, text("Hola"));
        let context = sent.message_context_info.as_option().unwrap();
        assert_eq!(context.message_secret.as_ref().map(|s| s.len()), Some(32));
        assert!(context.bot_metadata.as_option().unwrap().persona_id.is_some());
        let person: Jid = "456@s.whatsapp.net".parse().unwrap();
        assert!(for_recipient(&person, text("Hola")).message_context_info.as_option().is_none());
    }

    #[test]
    fn parts_of_an_answer_share_its_id() {
        assert!(bot_answer_part(&text("Hola"), None).is_none());
        let (id, part) = bot_answer_part(&text("Hola, soy"), Some("FIRST")).unwrap();
        assert_eq!((id.as_str(), part.conversation.as_deref()), ("FIRST", Some("Hola, soy")));
        let mut key = wa::MessageKey::default();
        key.id = Some("FIRST".into());
        let mut notice = wa::message::ProtocolMessage::default();
        notice.key = key.into();
        notice.r#type = Some(wa::message::protocol_message::Type::MESSAGE_EDIT);
        notice.edited_message = text("Hola, soy Meta AI").into();
        let mut edit = wa::Message::default();
        edit.protocol_message = notice.into();
        let (id, part) = bot_answer_part(&edit, None).unwrap();
        assert_eq!((id.as_str(), part.conversation.as_deref()), ("FIRST", Some("Hola, soy Meta AI")));
    }
}
