//! Windows notifications for new messages.

use crate::desktop;
use log::warn;
use serde::Deserialize;
use tauri::{AppHandle, Emitter};

#[derive(Deserialize)]
pub struct Notice {
    chat_jid: String,
    title: String,
    text: String,
    avatar_url: Option<String>,
}

/// A click brings GlassApp to the front with the chat open.
#[tauri::command]
pub async fn notify_message(app: AppHandle, notice: Notice) {
    // The picture may have to be downloaded, and Windows is asked through blocking calls.
    tauri::async_runtime::spawn_blocking(move || {
        if let Err(e) = show(&app, notice) {
            warn!("Could not show a Windows notification: {e}");
        }
    });
}

#[cfg(windows)]
fn show(app: &AppHandle, notice: Notice) -> Result<(), String> {
    use tauri_winrt_notification::{IconCrop, Toast};

    // Windows only knows the installed app by its own identifier.
    let id = if tauri::is_dev() { Toast::POWERSHELL_APP_ID } else { &app.config().identifier };
    let mut toast = Toast::new(id).title(&notice.title).text1(&notice.text).sound(None);
    if let Some(picture) = notice.avatar_url.as_deref().and_then(picture) {
        toast = toast.icon(&picture, IconCrop::Circular, "");
    }
    let app = app.clone();
    toast
        .on_activated(move |_| {
            desktop::restore(&app);
            let _ = app.emit_to("main", "wa:notice_open", &notice.chat_jid);
            Ok(())
        })
        .show()
        .map_err(|e| e.to_string())
}

#[cfg(not(windows))]
fn show(_app: &AppHandle, _notice: Notice) -> Result<(), String> {
    Ok(())
}

/// Windows only takes pictures that are on disk.
#[cfg(windows)]
fn picture(url: &str) -> Option<std::path::PathBuf> {
    use std::hash::{Hash, Hasher};
    use std::time::Duration;

    let parsed = url::Url::parse(url).ok()?;
    if parsed.scheme() != "https" || !parsed.host_str()?.ends_with(".whatsapp.net") {
        return None;
    }
    let folder = std::env::temp_dir().join("GlassApp").join("avisos");
    // The rest of the link changes each time it is renewed.
    let mut hash = std::collections::hash_map::DefaultHasher::new();
    parsed.path().hash(&mut hash);
    let file = folder.join(format!("{:016x}.jpg", hash.finish()));
    if file.is_file() {
        return Some(file);
    }
    std::fs::create_dir_all(&folder).ok()?;
    let bytes = ureq::get(url)
        .config()
        .timeout_global(Some(Duration::from_secs(3)))
        .build()
        .call()
        .ok()?
        .body_mut()
        .with_config()
        .limit(1024 * 1024)
        .read_to_vec()
        .ok()?;
    std::fs::write(&file, bytes).ok()?;
    Some(file)
}
