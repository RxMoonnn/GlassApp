use crate::AppState;
use tauri::{
    AppHandle, Manager, State,
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
};

pub fn restore(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

pub fn install_tray(app: &AppHandle) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, "show", "Abrir GlassApp", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Salir de GlassApp", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &quit])?;
    let mut tray = TrayIconBuilder::new()
        .tooltip("GlassApp")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => restore(app),
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if matches!(
                event,
                TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                }
            ) {
                restore(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;
    Ok(())
}

#[cfg(windows)]
fn startup(change: Option<bool>) -> std::io::Result<bool> {
    use winreg::{
        RegKey,
        enums::{HKEY_CURRENT_USER, KEY_READ, KEY_SET_VALUE},
    };
    let executable = std::env::current_exe()?;
    let command = format!("\"{}\"", executable.display());
    let permissions = if change.is_some() {
        KEY_READ | KEY_SET_VALUE
    } else {
        KEY_READ
    };
    let key = RegKey::predef(HKEY_CURRENT_USER).open_subkey_with_flags(
        r"Software\Microsoft\Windows\CurrentVersion\Run",
        permissions,
    )?;
    let existing: Option<String> = match key.get_value("GlassApp") {
        Ok(value) => Some(value),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(e),
    };
    if let Some(enabled) = change {
        if existing.as_ref().is_some_and(|v| v != &command) {
            return Err(std::io::Error::other(
                "Otra instalación controla el inicio de GlassApp",
            ));
        }
        if enabled {
            key.set_value("GlassApp", &command)?;
        } else if existing.is_some() {
            key.delete_value("GlassApp")?;
        }
        return Ok(enabled);
    }
    Ok(existing.as_ref() == Some(&command))
}

#[cfg(not(windows))]
fn startup(_: Option<bool>) -> std::io::Result<bool> {
    Err(std::io::Error::other("Solo disponible en Windows"))
}

#[derive(serde::Serialize)]
pub struct DesktopOptions {
    tray: bool,
    call_popup: bool,
    startup: Option<bool>,
    storage: u64,
}

#[tauri::command]
pub fn desktop_options(state: State<'_, AppState>) -> DesktopOptions {
    let storage = ["", "-wal", "-shm"]
        .iter()
        .filter_map(|suffix| {
            let mut path = state.db.path().as_os_str().to_os_string();
            path.push(suffix);
            std::fs::metadata(path).ok().map(|v| v.len())
        })
        .sum();
    DesktopOptions {
        tray: state.db.get_meta("close_to_tray").as_deref() == Some("1"),
        call_popup: crate::call_popup::enabled(&state.db),
        startup: startup(None).ok(),
        storage,
    }
}

#[tauri::command]
pub fn set_desktop_option(
    state: State<'_, AppState>,
    option: String,
    enabled: bool,
) -> Result<(), String> {
    match option.as_str() {
        "tray" => state
            .db
            .set_meta("close_to_tray", if enabled { "1" } else { "0" })
            .map_err(|e| e.to_string()),
        "startup" => startup(Some(enabled))
            .map(|_| ())
            .map_err(|e| e.to_string()),
        _ => Err("Opción desconocida".into()),
    }
}
