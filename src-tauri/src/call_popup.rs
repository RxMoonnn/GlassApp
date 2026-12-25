//! Small always-on-top window for a call: to answer it while GlassApp is not in front, and to
//! control it while GlassApp is minimized or the person took the call out of the app.

use crate::{AppState, db::DataStore, desktop, models::IncomingCallPayload};
use log::warn;
use serde::{Deserialize, Serialize};
use std::sync::{Mutex, MutexGuard};
use tauri::{
    AppHandle, Emitter, Listener, LogicalSize, Manager, PhysicalPosition, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder,
};

const LABEL: &str = "call";
const WIDTH: f64 = 372.0;
const HEIGHT: f64 = 164.0;
const MARGIN: f64 = 16.0;

#[derive(Clone, Serialize, Deserialize)]
pub struct CallWindow {
    #[serde(flatten)]
    call: IncomingCallPayload,
    /// Answered or placed by us, not just ringing.
    ongoing: bool,
    muted: bool,
    /// When it connected, in milliseconds.
    connected_at: Option<i64>,
    /// Kept outside even with GlassApp in front.
    detached: bool,
    /// Someone else calling meanwhile.
    #[serde(default)]
    waiting: Option<IncomingCallPayload>,
}

static CURRENT: Mutex<Option<CallWindow>> = Mutex::new(None);
/// One change of the window at a time. Never taken on the main thread.
static WINDOW: Mutex<()> = Mutex::new(());

fn current() -> MutexGuard<'static, Option<CallWindow>> {
    CURRENT.lock().unwrap_or_else(|e| e.into_inner())
}

/// Whoever ends the call, here or on another device, also ends the window.
pub fn install(app: &AppHandle) {
    let handle = app.clone();
    app.listen_any("wa:call_ended", move |event| {
        if let Ok(id) = serde_json::from_str::<String>(event.payload()) {
            close(&handle, &id);
        }
    });
}

pub fn enabled(db: &DataStore) -> bool {
    db.get_meta("call_popup").as_deref() != Some("0")
}

/// The password screen covers the main window, calls included.
fn locked(app: &AppHandle) -> bool {
    app.try_state::<crate::vault::Vault>().is_some_and(|v| v.is_locked())
}

/// A call starts ringing.
pub fn show(app: &AppHandle, db: &DataStore, call: &IncomingCallPayload) {
    if !enabled(db) {
        return;
    }
    // The main window already shows the call when it is the one in use.
    if !locked(app) && app.get_webview_window("main").is_some_and(|w| {
        w.is_visible().unwrap_or(false) && w.is_focused().unwrap_or(false)
    }) {
        return;
    }
    {
        let mut slot = current();
        // A second call does not take the controls of the one in progress.
        if slot.as_ref().is_some_and(|c| c.ongoing) {
            return;
        }
        *slot = Some(CallWindow {
            call: call.clone(),
            ongoing: false,
            muted: false,
            connected_at: None,
            detached: false,
            waiting: None,
        });
    }
    refresh(app);
}

/// Shows, updates or hides the window for the call there is now.
pub fn refresh(app: &AppHandle) {
    if current().is_none() {
        return;
    }
    let app = app.clone();
    // Creating a window from the main thread would block it on Windows.
    tauri::async_runtime::spawn_blocking(move || {
        let _one = WINDOW.lock().unwrap_or_else(|e| e.into_inner());
        let Some(call) = current().clone() else { return };
        let away = locked(&app) || app.get_webview_window("main").is_none_or(|w| {
            !w.is_visible().unwrap_or(true) || w.is_minimized().unwrap_or(false)
        });
        let allowed = app.try_state::<AppState>().is_some_and(|s| enabled(&s.db));
        // Someone calling has to be seen, even behind other windows.
        let calling = !call.ongoing || call.waiting.is_some();
        let behind = away
            || calling
                && app.get_webview_window("main").is_some_and(|w| !w.is_focused().unwrap_or(false));
        let open = app.get_webview_window(LABEL);
        // One already ringing stays until it is answered or put away.
        let wanted = call.detached || (behind && allowed) || (!call.ongoing && open.is_some());
        let result = match (open, wanted) {
            (Some(window), true) => {
                let _ = app.emit_to(LABEL, "wa:call_window", &call);
                window.show()
            }
            (Some(window), false) => window.hide(),
            (None, true) => build(&app),
            (None, false) => Ok(()),
        };
        if let Err(e) = result {
            warn!("Could not show the call window: {e}");
        }
        // The call may have ended meanwhile.
        if current().is_none() {
            destroy(&app);
        }
    });
}

fn build(app: &AppHandle) -> tauri::Result<()> {
    let size = LogicalSize::new(WIDTH, HEIGHT);
    // It never takes the keyboard from what the person is doing.
    let window = WebviewWindowBuilder::new(app, LABEL, WebviewUrl::App("index.html".into()))
        .title("Llamada")
        .inner_size(size.width, size.height)
        .resizable(false)
        .maximizable(false)
        .minimizable(false)
        .decorations(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .focused(false)
        .focusable(false)
        .visible(false)
        .build()?;
    place(&window, size)?;
    window.show()
}

/// Bottom right of the main screen.
fn place(window: &WebviewWindow, size: LogicalSize<f64>) -> tauri::Result<()> {
    let Some(screen) = window.primary_monitor()? else { return Ok(()) };
    let area = screen.work_area();
    let pixels = |v: f64| (v * screen.scale_factor()) as i32;
    window.set_position(PhysicalPosition::new(
        area.position.x + area.size.width as i32 - pixels(size.width + MARGIN),
        area.position.y + area.size.height as i32 - pixels(size.height + MARGIN),
    ))
}

fn destroy(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(LABEL) {
        let _ = window.destroy();
    }
}

fn close_if(app: &AppHandle, matches: impl Fn(&CallWindow) -> bool) {
    {
        let mut slot = current();
        if !slot.as_ref().is_some_and(matches) {
            return;
        }
        *slot = None;
    }
    destroy(app);
}

pub fn close(app: &AppHandle, call_id: &str) {
    close_if(app, |c| c.call.call_id == call_id);
}

/// Answered in the main window: the ringing window is no longer needed.
pub fn close_ringing(app: &AppHandle, call_id: &str) {
    close_if(app, |c| c.call.call_id == call_id && !c.ongoing);
}

#[tauri::command]
pub fn call_popup_info() -> Option<CallWindow> {
    current().clone()
}

/// `accept` is empty when the person only wants the window out of the way.
#[tauri::command]
pub async fn answer_call_popup(
    app: AppHandle,
    call_id: String,
    accept: Option<bool>,
) -> Result<(), String> {
    let Some(call) = current().clone().filter(|c| c.call.call_id == call_id && !c.ongoing) else {
        return Err("La llamada ya terminó".into());
    };
    if let Some(accept) = accept {
        app.emit_to("main", "wa:call_answer", serde_json::json!({ "call_id": call_id, "accept": accept }))
            .map_err(|e| e.to_string())?;
        // A voice call goes on in this window; a video call needs the big one.
        if accept && !call.call.is_video {
            if let Some(c) = current().as_mut().filter(|c| c.call.call_id == call_id) {
                c.ongoing = true;
                c.detached = true;
            }
            refresh(&app);
            return Ok(());
        }
        if accept {
            desktop::restore(&app);
        }
    }
    close(&app, &call_id);
    Ok(())
}

/// The main window reports here the call in progress, or the one that was waiting for it to end.
/// `None` when there is no call in progress.
#[tauri::command]
pub async fn set_call_window(app: AppHandle, call: Option<CallWindow>) {
    match call {
        Some(call) => {
            *current() = Some(call);
            refresh(&app);
        }
        None => close_if(&app, |c| c.ongoing),
    }
}

/// A button of the small window. The main window runs it: `swap` hangs up to answer the call
/// waiting, and `decline` rejects that one.
#[tauri::command]
pub async fn call_window_action(app: AppHandle, action: String) -> Result<(), String> {
    if !matches!(action.as_str(), "mute" | "hangup" | "open" | "swap" | "decline") {
        return Err("Acción desconocida".into());
    }
    // A video call needs the big window.
    let video = current().as_ref().and_then(|c| c.waiting.as_ref()).is_some_and(|w| w.is_video);
    if action == "open" || (action == "swap" && video) {
        desktop::restore(&app);
    }
    app.emit_to("main", "wa:call_action", action).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn set_call_popup(state: tauri::State<'_, AppState>, enabled: bool) -> Result<(), String> {
    state
        .db
        .set_meta("call_popup", if enabled { "1" } else { "0" })
        .map_err(|e| e.to_string())
}
