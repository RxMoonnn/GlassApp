use crate::AppState;
use base64::Engine;
use std::{
    fs,
    path::{Path, PathBuf},
};
use tauri::{Manager, State};

pub fn decode_limited(data: &str, limit: usize) -> Result<Vec<u8>, String> {
    if data.len() > limit.div_ceil(3) * 4 {
        return Err("Archivo demasiado grande".into());
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data)
        .map_err(|_| "Contenido base64 no válido")?;
    if bytes.len() > limit || bytes.is_empty() {
        return Err("Tamaño de archivo no válido".into());
    }
    Ok(bytes)
}

const LAST_FOLDER: &str = "last_save_folder";

fn safe_name(name: &str) -> Result<&str, String> {
    let name = name.trim();
    let stem = name
        .split('.')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_uppercase();
    let reserved = matches!(
        stem.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) || (stem.starts_with("COM") || stem.starts_with("LPT"))
        && stem[3..].chars().count() == 1
        && stem[3..].contains([
            '0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '¹', '²', '³',
        ]);
    if reserved || stem.is_empty() || name.ends_with('.') || name.encode_utf16().count()>230
        || name.chars().any(|c| c.is_control() || matches!(c,'<'|'>'|':'|'"'|'/'|'\\'|'|'|'?'|'*'|'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}')) {
        return Err("Nombre de archivo no válido".into());
    }
    Ok(name)
}

/// Asks where to save a file and writes it there. `None` when the window was closed.
#[tauri::command]
pub async fn save_file_as(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    state: State<'_, AppState>,
    data_url: String,
    file_name: String,
) -> Result<Option<String>, String> {
    let (_, data) = data_url
        .strip_prefix("data:")
        .and_then(|v| v.split_once(";base64,"))
        .ok_or("Formato de archivo no válido")?;
    let bytes = decode_limited(data.trim(), 32 * 1024 * 1024)?;
    let name = safe_name(&file_name).unwrap_or("archivo").to_owned();
    // Opens where the last file was saved.
    let last = state.db.get_meta(LAST_FOLDER).map(PathBuf::from).filter(|dir| dir.is_dir());
    let mut dialog = rfd::AsyncFileDialog::new()
        .set_parent(&window)
        .set_title("Guardar como")
        .set_file_name(&name);
    if let Some(dir) = last.or_else(|| app.path().download_dir().ok()) {
        dialog = dialog.set_directory(dir);
    }
    let ext = Path::new(&name).extension().and_then(|e| e.to_str()).unwrap_or("");
    if !ext.is_empty() {
        dialog = dialog.add_filter(format!("Archivo {}", ext.to_uppercase()), &[ext]);
    }
    let Some(chosen) = dialog.add_filter("Todos los archivos", &["*"]).save_file().await else {
        return Ok(None);
    };
    let path = chosen.path().to_path_buf();
    let target = path.clone();
    tokio::task::spawn_blocking(move || fs::write(&target, &bytes))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| format!("No se pudo guardar ahí. {e}"))?;
    if let Some(dir) = path.parent() {
        let _ = state.db.set_meta(LAST_FOLDER, &dir.to_string_lossy());
    }
    let path = path.to_string_lossy().into_owned();
    state
        .db
        .set_meta(&format!("download:{path}"), "1")
        .map_err(|e| e.to_string())?;
    Ok(Some(path))
}

/// Only files this app saved can be opened, wherever the person put them.
fn verified(state: &AppState, path: &str) -> bool {
    let p = Path::new(path);
    p.is_absolute()
        && state.db.get_meta(&format!("download:{path}")).as_deref() == Some("1")
        && p.symlink_metadata().is_ok_and(|m| m.is_file())
}

#[tauri::command]
pub fn path_exists(state: State<'_, AppState>, path: String) -> bool {
    verified(&state, &path)
}

fn previewable(path: &Path) -> bool {
    matches!(
        path.extension()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_ascii_lowercase()
            .as_str(),
        "jpg"
            | "jpeg"
            | "png"
            | "gif"
            | "webp"
            | "mp3"
            | "wav"
            | "ogg"
            | "mp4"
            | "webm"
            | "pdf"
            | "txt"
    )
}

#[tauri::command]
pub fn open_saved_file(
    state: State<'_, AppState>,
    path: String,
    reveal: bool,
) -> Result<(), String> {
    if !verified(&state, &path) {
        return Err("Descarga no disponible".into());
    }
    #[cfg(target_os = "windows")]
    {
        let mut cmd = std::process::Command::new("explorer.exe");
        if reveal || !previewable(Path::new(&path)) {
            use std::os::windows::process::CommandExt;
            // A path never contains quotes, and explorer needs them only around the path.
            cmd.raw_arg(format!("/select,\"{path}\""));
        } else {
            cmd.arg(path);
        }
        cmd.spawn().map_err(|e| e.to_string())?;
        Ok(())
    }
    #[cfg(not(target_os = "windows"))]
    Err("Abrir descargas solo está disponible en Windows".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_unsafe_names() {
        for name in [
            ".",
            "..",
            "../x",
            "a:b",
            "NUL.txt",
            "com1",
            "a\u{202e}exe.jpg",
            "file.",
        ] {
            assert!(safe_name(name).is_err(), "{name}");
        }
        assert!(safe_name("foto mía.jpg").is_ok());
        assert!(!previewable(Path::new("foto.jpg.exe")));
    }
    #[test]
    fn checks_base64_before_and_after_decode() {
        assert_eq!(decode_limited("YQ==", 1).unwrap(), b"a");
        for input in ["", "YWJj", "YWJjZA==", "!!"] {
            assert!(decode_limited(input, 1).is_err());
        }
    }
}
