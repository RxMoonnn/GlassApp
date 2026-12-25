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

/// How long a picture stays on disk: enough for the notification to be seen.
#[cfg(windows)]
const PICTURE_LIFE: std::time::Duration = std::time::Duration::from_secs(120);
#[cfg(windows)]
const MAX_PICTURES: usize = 64;

fn picture_folder() -> std::path::PathBuf {
    std::env::temp_dir().join("GlassApp").join("avisos")
}

/// Removes the pictures an earlier run left behind, such as after a crash. Signing out and
/// starting over restart the app, so their pictures go here too.
pub fn clear_pictures() {
    clear(&picture_folder());
}

fn clear(folder: &std::path::Path) {
    match std::fs::remove_dir_all(folder) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
            warn!("Could not remove the pictures of old notifications: {e}");
        }
        _ => {}
    }
}

/// Windows only takes pictures that are on disk, and nothing there is encrypted: each one is
/// written for a single notification and removed shortly after. Copies wait in memory.
#[cfg(windows)]
fn picture(url: &str) -> Option<std::path::PathBuf> {
    use std::{
        collections::HashMap,
        sync::{LazyLock, Mutex},
    };
    static SEEN: LazyLock<Mutex<HashMap<String, Vec<u8>>>> = LazyLock::new(Default::default);

    let parsed = url::Url::parse(url).ok()?;
    if parsed.scheme() != "https" || !parsed.host_str()?.ends_with(".whatsapp.net") {
        return None;
    }
    // The rest of the link changes each time it is renewed.
    let key = parsed.path().to_owned();
    let known = SEEN.lock().ok()?.get(&key).cloned();
    let bytes = match known {
        Some(bytes) => bytes,
        None => {
            let bytes = download(url)?;
            let mut seen = SEEN.lock().ok()?;
            if seen.len() >= MAX_PICTURES {
                seen.clear();
            }
            seen.insert(key, bytes.clone());
            bytes
        }
    };
    let file = write_picture(&picture_folder(), &bytes)?;
    let old = file.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(PICTURE_LIFE).await;
        let _ = tokio::fs::remove_file(old).await;
    });
    Some(file)
}

/// Every notification gets its own file, so removing one never takes the picture of another.
#[cfg(windows)]
fn write_picture(folder: &std::path::Path, bytes: &[u8]) -> Option<std::path::PathBuf> {
    use std::sync::atomic::{AtomicU64, Ordering};
    static NEXT: AtomicU64 = AtomicU64::new(0);

    std::fs::create_dir_all(folder).ok()?;
    let file = folder.join(format!("{}.jpg", NEXT.fetch_add(1, Ordering::Relaxed)));
    std::fs::write(&file, bytes).ok()?;
    Some(file)
}

#[cfg(windows)]
fn download(url: &str) -> Option<Vec<u8>> {
    ureq::get(url)
        .config()
        .timeout_global(Some(std::time::Duration::from_secs(3)))
        .build()
        .call()
        .ok()?
        .body_mut()
        .with_config()
        .limit(1024 * 1024)
        .read_to_vec()
        .ok()
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn pictures_are_separate_files_and_leave_nothing_behind() {
        let folder = std::env::temp_dir().join(format!("glassapp-avisos-{}", std::process::id()));
        let first = write_picture(&folder, b"una").unwrap();
        let second = write_picture(&folder, b"una").unwrap();
        assert_ne!(first, second);
        std::fs::remove_file(&first).unwrap();
        assert_eq!(std::fs::read(&second).unwrap(), b"una");
        clear(&folder);
        assert!(!folder.exists());
        // Nothing to remove is not a problem.
        clear(&folder);
    }

    #[test]
    fn only_pictures_from_whatsapp_are_fetched() {
        for url in ["http://pps.whatsapp.net/a.jpg", "https://example.com/a.jpg", "https://whatsapp.net.example.com/a.jpg", "no"] {
            assert!(picture(url).is_none(), "{url}");
        }
    }
}
