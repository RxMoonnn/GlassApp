pub mod call_audio;
mod call_popup;
mod call_video;
mod notifications;
pub mod db;
mod downloads;
mod previews;
mod updates;
mod vault;
mod desktop;
pub mod models;
pub mod wa;

use db::DataStore;
use models::{
    CallRecord, ChatMessage, ChatSummary, CommunitySummary, SavedSticker, SessionSnapshot, StatusItem,
    fallback_name_from_jid,
};
use std::path::PathBuf;
use std::sync::Arc;
use tauri::{Emitter, Manager, State};
use wa::WhatsAppManager;

pub struct AppState {
    _instance: std::fs::File,
    pub db: Arc<DataStore>,
    pub wa: Arc<WhatsAppManager>,
}

fn resolve_data_dir() -> std::io::Result<PathBuf> {
    directories::BaseDirs::new()
        .map(|base| base.data_local_dir().join("GlassApp"))
        .ok_or_else(|| std::io::Error::other("No se encontró el directorio de datos privado"))
}

#[tauri::command]
fn get_session_state(state: State<'_, AppState>) -> Result<SessionSnapshot, String> {
    Ok(state.wa.snapshot())
}

#[tauri::command]
async fn start_whatsapp(state: State<'_, AppState>) -> Result<SessionSnapshot, String> {
    state.wa.start().await.map_err(|e| e.to_string())
}

#[tauri::command]
async fn logout_whatsapp(erase: bool, state: State<'_, AppState>) -> Result<SessionSnapshot, String> {
    state.wa.logout(erase).await.map_err(|e| e.to_string())
}

#[tauri::command(async)]
fn list_chats(state: State<'_, AppState>) -> Result<Vec<ChatSummary>, String> {
    state.db.list_chats().map_err(|e| e.to_string())
}

#[tauri::command(async)]
fn search_messages(
    state: State<'_, AppState>,
    query: String,
    limit: Option<usize>,
) -> Result<Vec<ChatMessage>, String> {
    state
        .db
        .search_messages(&query, limit.unwrap_or(50))
        .map_err(|e| e.to_string())
}

#[tauri::command(async)]
fn get_messages(
    state: State<'_, AppState>,
    chat_jid: String,
    limit: Option<usize>,
    before_timestamp: Option<i64>,
    before_id: Option<String>,
) -> Result<Vec<ChatMessage>, String> {
    state
        .db
        .get_messages(&chat_jid, limit.unwrap_or(100), before_timestamp, before_id.as_deref())
        .map_err(|e| e.to_string())
}

#[tauri::command(async)]
fn get_chat_media_index(
    state: State<'_, AppState>,
    chat_jid: String,
) -> Result<Vec<ChatMessage>, String> {
    state
        .db
        .get_chat_media_index(&chat_jid)
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn refresh_avatar(
    state: State<'_, AppState>,
    jid: String,
    known: Option<String>,
) -> Result<Option<String>, String> {
    state.wa.refresh_avatar(jid, known).await
}

#[tauri::command]
async fn get_full_profile_picture(
    state: State<'_, AppState>,
    jid: String,
) -> Result<Option<String>, String> {
    state.wa.get_full_profile_picture(jid).await
}

#[tauri::command]
async fn send_text_message(
    state: State<'_, AppState>,
    chat_jid: String,
    text: String,
    quoted_id: Option<String>,
) -> Result<ChatMessage, String> {
    state
        .wa
        .send_text(chat_jid, text, quoted_id)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn send_message(
    state: State<'_, AppState>,
    chat_jid: String,
    text: String,
    quoted_id: Option<String>,
) -> Result<ChatMessage, String> {
    state
        .wa
        .send_text(chat_jid, text, quoted_id)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn send_reaction(
    state: State<'_, AppState>,
    chat_jid: String,
    message_id: String,
    emoji: String,
) -> Result<(), String> {
    state
        .wa
        .send_reaction(chat_jid, message_id, emoji)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn edit_message(
    state: State<'_, AppState>,
    chat_jid: String,
    message_id: String,
    new_text: String,
) -> Result<ChatMessage, String> {
    state
        .wa
        .edit_message(chat_jid, message_id, new_text)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn revoke_message(
    state: State<'_, AppState>,
    chat_jid: String,
    message_id: String,
    for_everyone: bool,
) -> Result<(), String> {
    state
        .wa
        .revoke_message(chat_jid, message_id, for_everyone)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn send_voice_note(
    state: State<'_, AppState>,
    chat_jid: String,
    mime: String,
    data_base64: String,
    duration_secs: u32,
) -> Result<ChatMessage, String> {
    state
        .wa
        .send_voice_note(chat_jid, mime, data_base64, duration_secs)
        .await
}

#[tauri::command]
async fn send_file_message(
    state: State<'_, AppState>,
    chat_jid: String,
    file_name: String,
    mime: String,
    data_base64: String,
    caption: Option<String>,
) -> Result<ChatMessage, String> {
    state
        .wa
        .send_file(&chat_jid, &file_name, &mime, &data_base64, caption.as_deref())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command(async)]
fn list_statuses(state: State<'_, AppState>) -> Result<Vec<StatusItem>, String> {
    state.db.list_statuses().map_err(|e| e.to_string())
}

#[tauri::command(async)]
fn mark_status_viewed(state: State<'_, AppState>, status_id: String) -> Result<(), String> {
    let first_time = state.db.mark_status_viewed(&status_id).map_err(|e| e.to_string())?;
    if first_time {
        let wa = Arc::clone(&state.wa);
        tauri::async_runtime::spawn(async move { wa.sync_status_viewed(status_id).await });
    }
    Ok(())
}

#[tauri::command(async)]
fn mark_chat_read(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    chat_jid: String,
) -> Result<(), String> {
    if let Some(updated) = state
        .db
        .mark_chat_read(&chat_jid)
        .map_err(|e| e.to_string())?
    {
        let _ = app.emit("wa:chat_updated", &updated);
    }
    let wa = Arc::clone(&state.wa);
    tauri::async_runtime::spawn(async move {
        wa.sync_mark_chat_read(chat_jid).await;
    });
    Ok(())
}

#[tauri::command]
async fn toggle_star_message(
    state: State<'_, AppState>,
    chat_jid: String,
    message_id: String,
) -> Result<bool, String> {
    let starred = !state
        .db
        .get_message_by_chat_and_id(&chat_jid, &message_id)
        .map_err(|e| e.to_string())?
        .ok_or("El mensaje ya no está en este dispositivo.")?
        .starred;
    state.wa.sync_star_message(&chat_jid, &message_id, starred).await?;
    state
        .db
        .set_message_starred(&chat_jid, &message_id, starred)
        .map_err(|e| e.to_string())?;
    Ok(starred)
}

#[tauri::command(async)]
fn list_starred_messages(state: State<'_, AppState>) -> Result<Vec<ChatMessage>, String> {
    state.db.list_starred().map_err(|e| e.to_string())
}

#[tauri::command]
async fn download_message_media(
    state: State<'_, AppState>,
    chat_jid: String,
    message_id: String,
    allow_reupload: Option<bool>,
) -> Result<ChatMessage, String> {
    state
        .wa
        .download_message_media(&chat_jid, &message_id, allow_reupload.unwrap_or(true))
        .await
        .map_err(|e| e.to_string())
}

/// Preview, pages and waveform a message carries, available before its file is downloaded.
#[tauri::command(async)]
fn get_message_extras(
    state: State<'_, AppState>,
    chat_jid: String,
    message_id: String,
) -> Result<wa::MessageExtras, String> {
    let raw = state.db.get_message_raw(&chat_jid, &message_id).map_err(|e| e.to_string())?;
    Ok(raw.map(|raw| wa::message_extras(&raw)).unwrap_or_default())
}

#[tauri::command]
async fn download_status_media(
    state: State<'_, AppState>,
    status_id: String,
) -> Result<StatusItem, String> {
    // Serve what is already on disk before asking WhatsApp: it also works offline.
    if let Some(cached) = state.db.get_cached_status_media(&status_id).map_err(|e| e.to_string())? {
        return Ok(cached);
    }
    state.wa.download_status_media(status_id).await
}

#[tauri::command]
async fn resync_chat_history(
    state: State<'_, AppState>,
    chat_jid: String,
) -> Result<(), String> {
    state
        .wa
        .resync_chat_history(&chat_jid)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn save_sticker(
    state: State<'_, AppState>,
    message_id: String,
) -> Result<SavedSticker, String> {
    state.wa.save_sticker(message_id).await
}

#[tauri::command(async)]
fn list_saved_stickers(state: State<'_, AppState>) -> Result<Vec<SavedSticker>, String> {
    state.db.list_saved_stickers().map_err(|e| e.to_string())
}

#[tauri::command]
async fn delete_saved_sticker(state: State<'_, AppState>, sticker_id: String) -> Result<(), String> {
    state.wa.remove_saved_sticker(&sticker_id).await
}

/// Changes made on the phone that WhatsApp does not announce.
#[tauri::command]
async fn refresh_phone_state(state: State<'_, AppState>) -> Result<(), String> {
    state.wa.refresh_blocked().await;
    Ok(())
}

#[tauri::command]
async fn send_saved_sticker(
    state: State<'_, AppState>,
    chat_jid: String,
    sticker_id: String,
) -> Result<ChatMessage, String> {
    state.wa.send_saved_sticker(chat_jid, sticker_id).await
}

#[tauri::command]
async fn toggle_pin_chat(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    chat_jid: String,
    pinned: bool,
) -> Result<Vec<ChatSummary>, String> {
    state.wa.sync_pin_chat(&chat_jid, pinned).await?;
    let updated = state
        .db
        .set_chat_pinned(&chat_jid, pinned)
        .map_err(|e| e.to_string())?;
    for chat in &updated {
        let _ = app.emit("wa:chat_updated", chat);
    }
    Ok(updated)
}

#[tauri::command]
async fn toggle_archive_chat(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    chat_jid: String,
    archived: bool,
) -> Result<Vec<ChatSummary>, String> {
    state.wa.sync_archive_chat(&chat_jid, archived).await?;
    let updated = state
        .db
        .set_chat_archived(&chat_jid, archived)
        .map_err(|e| e.to_string())?;
    for chat in &updated {
        let _ = app.emit("wa:chat_updated", chat);
    }
    Ok(updated)
}

#[tauri::command]
async fn toggle_mute_chat(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    chat_jid: String,
    muted: bool,
) -> Result<Vec<ChatSummary>, String> {
    state.wa.sync_mute_chat(&chat_jid, muted).await?;
    let updated = state
        .db
        .set_chat_muted(&chat_jid, muted)
        .map_err(|e| e.to_string())?;
    for chat in &updated {
        let _ = app.emit("wa:chat_updated", chat);
    }
    let _ = app.emit("wa:statuses_updated", ());
    Ok(updated)
}

#[tauri::command]
async fn toggle_mute_status_author(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    author_jid: String,
    muted: bool,
) -> Result<(), String> {
    state.wa.sync_mute_status_author(&author_jid, muted).await?;
    state
        .db
        .set_status_author_muted(&author_jid, muted)
        .map_err(|e| e.to_string())?;
    let _ = app.emit("wa:statuses_updated", ());
    Ok(())
}

#[tauri::command]
async fn subscribe_chat_presence(
    state: State<'_, AppState>,
    chat_jid: String,
) -> Result<(), String> {
    state.wa.subscribe_chat_presence(chat_jid).await
}

#[tauri::command]
async fn list_communities(state: State<'_, AppState>) -> Result<Vec<CommunitySummary>, String> {
    state.wa.list_communities().await.map_err(|e| e.to_string())
}

#[tauri::command(async)]
fn list_calls(state: State<'_, AppState>) -> Result<Vec<CallRecord>, String> {
    state.db.list_calls().map_err(|e| e.to_string())
}

#[tauri::command(async)]
fn log_outgoing_call(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    peer_jid: String,
    is_video: bool,
    duration_secs: Option<i64>,
    call_id: Option<String>,
) -> Result<CallRecord, String> {
    let duration = duration_secs.unwrap_or(0).max(0);

    // A call placed through WhatsApp already has a history row (created when it started):
    // finish that row instead of adding a duplicate entry.
    if let Some(id) = call_id.as_deref().filter(|id| !id.is_empty()) {
        if let Some(mut existing) = state
            .db
            .list_calls()
            .map_err(|e| e.to_string())?
            .into_iter()
            .find(|c| c.id == id)
        {
            let outcome = if duration > 0 {
                existing.outcome.clone()
            } else if existing.outcome == "outgoing" {
                "cancelled".to_string()
            } else {
                existing.outcome.clone()
            };
            state
                .db
                .update_call_outcome(id, &outcome, Some(duration))
                .map_err(|e| e.to_string())?;
            existing.outcome = outcome;
            existing.duration_secs = existing.duration_secs.max(duration);
            let _ = app.emit("wa:calls_updated", ());
            return Ok(existing);
        }
    }

    let canonical = state.db.resolve_canonical_jid(&peer_jid);
    let peer_name = state
        .db
        .resolve_saved_name(&canonical)
        .unwrap_or_else(|| fallback_name_from_jid(&canonical));
    let peer_avatar_url = state.db.resolve_avatar(&canonical);

    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);

    let record = CallRecord {
        id: format!("out-{now_ms}"),
        peer_jid: canonical,
        peer_name,
        peer_avatar_url,
        is_video,
        is_outgoing: true,
        outcome: if duration > 0 { "outgoing" } else { "cancelled" }.to_string(),
        timestamp: now,
        duration_secs: duration,
    };

    state.db.upsert_call(&record).map_err(|e| e.to_string())?;
    let _ = app.emit("wa:calls_updated", ());
    Ok(record)
}

#[tauri::command]
async fn reject_incoming_call(
    state: State<'_, AppState>,
    call_id: String,
    peer_jid: String,
) -> Result<(), String> {
    state
        .wa
        .reject_incoming_call(call_id, peer_jid)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn accept_incoming_call(
    state: State<'_, AppState>,
    call_id: String,
) -> Result<(), String> {
    state
        .wa
        .accept_incoming_call(call_id)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn start_outgoing_call(
    state: State<'_, AppState>,
    peer_jid: String,
    is_video: bool,
) -> Result<String, String> {
    state
        .wa
        .start_outgoing_call(peer_jid, is_video)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn end_active_call(
    state: State<'_, AppState>,
    call_id: String,
    peer_jid: String,
) -> Result<(), String> {
    state
        .wa
        .end_active_call(call_id, peer_jid)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn set_call_muted(
    state: State<'_, AppState>,
    call_id: String,
    muted: bool,
) -> Result<(), String> {
    state
        .wa
        .set_call_muted(&call_id, muted)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn call_level(state: State<'_, AppState>, call_id: String) -> f32 {
    state.wa.call_level(&call_id)
}

#[tauri::command]
async fn forward_message(
    state: State<'_, AppState>,
    source_chat_jid: String,
    message_id: String,
    target_chat_jids: Vec<String>,
) -> Result<Vec<ChatMessage>, String> {
    state
        .wa
        .forward_message(source_chat_jid, message_id, target_chat_jids)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn pin_message_in_chat(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    chat_jid: String,
    message_id: Option<String>,
) -> Result<Option<ChatSummary>, String> {
    match message_id.as_deref() {
        Some(id) => state.wa.sync_pin_message(&chat_jid, id, true).await?,
        None => {
            let pinned = state
                .db
                .ensure_direct_chat(&chat_jid, None)
                .map_err(|e| e.to_string())?
                .pinned_message_id;
            // A message deleted here can no longer be unpinned on the phone.
            if let Some(id) = pinned.filter(|id| state.db.message_exists(&chat_jid, id)) {
                state.wa.sync_pin_message(&chat_jid, &id, false).await?;
            }
        }
    }
    let updated = state
        .db
        .set_chat_pinned_message(&chat_jid, message_id.as_deref())
        .map_err(|e| e.to_string())?;
    if let Some(ref chat) = updated {
        let _ = app.emit("wa:chat_updated", chat);
    }
    Ok(updated)
}

#[tauri::command]
async fn toggle_unread_chat(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    chat_jid: String,
    unread: bool,
) -> Result<Vec<ChatSummary>, String> {
    if unread {
        state.wa.sync_chat_read_flag(&chat_jid, false).await?;
    } else {
        let wa = Arc::clone(&state.wa);
        let jid = chat_jid.clone();
        tauri::async_runtime::spawn(async move { wa.sync_mark_chat_read(jid).await });
    }
    let updated: Vec<ChatSummary> = if unread {
        state.db.mark_chat_unread(&chat_jid)
    } else {
        state.db.mark_chat_read(&chat_jid)
    }
    .map_err(|e| e.to_string())?
    .into_iter()
    .collect();
    for chat in &updated {
        let _ = app.emit("wa:chat_updated", chat);
    }
    Ok(updated)
}

#[tauri::command]
async fn toggle_favorite_chat(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    chat_jid: String,
    favorite: bool,
) -> Result<Vec<ChatSummary>, String> {
    state.wa.sync_favorite_chat(&chat_jid, favorite).await?;
    let updated = state
        .db
        .set_chat_favorite(&chat_jid, favorite)
        .map_err(|e| e.to_string())?;
    for chat in &updated {
        let _ = app.emit("wa:chat_updated", chat);
    }
    Ok(updated)
}

#[tauri::command]
async fn save_contact_name(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    jid: String,
    name: String,
) -> Result<Vec<ChatSummary>, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err("Escribe un nombre para el contacto.".to_string());
    }
    state.wa.sync_save_contact(&jid, trimmed).await?;
    let canonical = state.db.resolve_canonical_jid(&jid);
    let lid_opt = if jid.trim().ends_with("@lid") && jid.trim() != canonical {
        Some(jid.trim().to_string())
    } else {
        state
            .db
            .linked_jids(&canonical)
            .into_iter()
            .find(|l| l.ends_with("@lid"))
    };
    let updated = state
        .db
        .upsert_contact(
            &canonical,
            Some(trimmed),
            lid_opt.as_deref(),
            None,
            "book",
            None,
        )
        .map_err(|e| e.to_string())?;
    for chat in &updated {
        let _ = app.emit("wa:chat_updated", chat);
    }
    Ok(updated)
}

#[tauri::command]
async fn toggle_block_contact(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    jid: String,
    blocked: bool,
) -> Result<Vec<ChatSummary>, String> {
    state.wa.sync_block_contact(&jid, blocked).await?;
    let updated = state
        .db
        .set_chat_blocked(&jid, blocked)
        .map_err(|e| e.to_string())?;
    for chat in &updated {
        let _ = app.emit("wa:chat_updated", chat);
    }
    Ok(updated)
}

#[tauri::command]
async fn clear_chat_messages(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    chat_jid: String,
) -> Result<Option<ChatSummary>, String> {
    state.wa.sync_clear_chat(&chat_jid).await?;
    let updated = state
        .db
        .clear_chat_messages(&chat_jid)
        .map_err(|e| e.to_string())?;
    if let Some(ref chat) = updated {
        let _ = app.emit("wa:chat_updated", chat);
    }
    Ok(updated)
}

#[tauri::command]
async fn delete_chat(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    chat_jid: String,
) -> Result<(), String> {
    state.wa.sync_delete_chat(&chat_jid).await?;
    state
        .db
        .delete_chat(&chat_jid)
        .map_err(|e| e.to_string())?;
    let _ = app.emit("wa:chats_reloaded", ());
    Ok(())
}

#[tauri::command(async)]
fn open_or_create_direct_chat(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    jid: String,
    name: Option<String>,
) -> Result<ChatSummary, String> {
    let chat = state
        .db
        .ensure_direct_chat(&jid, name.as_deref())
        .map_err(|e| e.to_string())?;
    let _ = app.emit("wa:chat_updated", &chat);
    Ok(chat)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let _ = env_logger::Builder::from_env(
        env_logger::Env::default().default_filter_or("error"),
    )
    .try_init();

    tauri::Builder::default()
        .setup(|app| {
            let data_dir = resolve_data_dir()?;
            std::fs::create_dir_all(&data_dir)?;

            let instance = std::fs::File::options().create(true).truncate(false).read(true)
                .write(true).open(data_dir.join("glassapp.lock"))?;
            // During a restart the outgoing process may briefly still hold the lock.
            for attempt in 0..21 {
                match instance.try_lock() {
                    Ok(()) => break,
                    Err(std::fs::TryLockError::WouldBlock) if attempt < 20 =>
                        std::thread::sleep(std::time::Duration::from_millis(100)),
                    Err(_) => return Err(std::io::Error::other("GlassApp ya está abierta").into()),
                }
            }
            // Only once no other copy of the app can be using them.
            notifications::clear_pictures();
            app.manage(vault::Vault::new(data_dir, instance));
            desktop::install_tray(app.handle())?;
            call_popup::install(app.handle());
            let handle = app.handle().clone();
            std::thread::spawn(move || vault::start(&handle));
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() != "main" {
                return;
            }
            // Without the main window nobody could answer, and the small one would keep the app open.
            if let tauri::WindowEvent::Destroyed = event {
                if let Some(popup) = window.get_webview_window("call") {
                    let _ = popup.destroy();
                }
            }
            if matches!(event, tauri::WindowEvent::Resized(_) | tauri::WindowEvent::Focused(_)) {
                call_popup::refresh(window.app_handle());
            }
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if let Some(state) = window.try_state::<AppState>() {
                    if state.wa.snapshot().status == "connected"
                        && state.db.get_meta("close_to_tray").as_deref() == Some("1")
                        && window.hide().is_ok() {
                        api.prevent_close();
                        call_popup::refresh(window.app_handle());
                    }
                }
            }
        })
        .invoke_handler({
            let dispatch: fn(tauri::ipc::Invoke<tauri::Wry>) -> bool = tauri::generate_handler![
                get_session_state,
                desktop::desktop_options,
                desktop::set_desktop_option,
                call_popup::call_popup_info,
                call_popup::answer_call_popup,
                call_popup::set_call_popup,
                notifications::notify_message,
                call_popup::set_call_window,
                call_popup::call_window_action,
                call_audio::audio_options,
                call_audio::select_audio_device,
                downloads::save_file_as,
                downloads::path_exists,
                downloads::open_saved_file,
                previews::get_link_preview,
                updates::check_for_updates,
                vault::vault_state,
                vault::unlock_vault,
                vault::lock_vault,
                vault::set_vault_password,
                vault::reset_vault,
                get_message_extras,
                start_whatsapp,
                logout_whatsapp,
                list_chats,
                search_messages,
                get_messages,
                get_chat_media_index,
                refresh_avatar,
                get_full_profile_picture,
                send_text_message,
                send_message,
                send_reaction,
                edit_message,
                revoke_message,
                send_voice_note,
                send_file_message,
                list_statuses,
                mark_status_viewed,
                mark_chat_read,
                toggle_star_message,
                list_starred_messages,
                download_message_media,
                download_status_media,
                resync_chat_history,
                save_sticker,
                list_saved_stickers,
                delete_saved_sticker,
                refresh_phone_state,
                send_saved_sticker,
                toggle_pin_chat,
                toggle_archive_chat,
                toggle_mute_chat,
                toggle_mute_status_author,
                subscribe_chat_presence,
                list_calls,
                log_outgoing_call,
                reject_incoming_call,
                accept_incoming_call,
                start_outgoing_call,
                end_active_call,
                set_call_muted,
                list_communities,
                call_level,
                call_video::watch_call_video,
                call_video::refresh_call_video,
                call_video::start_call_video,
                call_video::stop_call_video,
                call_video::send_call_video,
                forward_message,
                pin_message_in_chat,
                toggle_unread_chat,
                toggle_favorite_chat,
                save_contact_name,
                toggle_block_contact,
                clear_chat_messages,
                delete_chat,
                open_or_create_direct_chat,
            ];
            move |invoke: tauri::ipc::Invoke<tauri::Wry>| {
                let command = invoke.message.command();
                if !matches!(command, "vault_state" | "unlock_vault" | "lock_vault" | "reset_vault") {
                    let webview = invoke.message.webview();
                    // Nothing else exists until the databases are open.
                    let Some(state) = webview.try_state::<AppState>() else {
                        invoke.resolver.reject("GlassApp está bloqueada");
                        return true;
                    };
                    if !matches!(command, "start_whatsapp" | "get_session_state") && (state.wa.snapshot().status != "connected" || state.db.is_session_invalidated()) {
                        invoke.resolver.reject("Sesión sin verificar");
                        return true;
                    }
                }
                dispatch(invoke)
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running GlassApp");
}
