//! Carries a call's picture between the interface, which owns the camera and the H.264 codec, and
//! the call engine, which only moves encoded frames.

use crate::AppState;
use std::{
    sync::{Arc, Mutex, MutexGuard},
    time::Duration,
};
use tauri::{
    State,
    ipc::{Channel, InvokeBody, InvokeResponseBody, Request},
};
use whatsapp_rust::types::call::VideoState;
use whatsapp_rust::CallError;
use whatsapp_rust::voip::{
    CallHandle, KeyframeUrgency, TimedVideoFrame, VideoFrame, VideoSink, VideoSource,
    VideoUpgradeToken,
};

/// Late pictures are worse than missing ones, so both queues are short.
const CAMERA_QUEUE: usize = 4;
const PEER_QUEUE: usize = 8;
/// Enough for a 720p keyframe many times over.
const MAX_FRAME: usize = 2 * 1024 * 1024;

pub struct VideoLink {
    camera_tx: async_channel::Sender<TimedVideoFrame>,
    camera_rx: async_channel::Receiver<TimedVideoFrame>,
    peer_tx: async_channel::Sender<VideoFrame>,
    viewer: Mutex<Option<Channel<InvokeResponseBody>>>,
    /// The other person's unanswered request to switch to video.
    request: Mutex<Option<VideoUpgradeToken>>,
}

fn held<T>(slot: &Mutex<T>) -> MutexGuard<'_, T> {
    slot.lock().unwrap_or_else(|e| e.into_inner())
}

impl VideoLink {
    pub fn new() -> Arc<Self> {
        let (camera_tx, camera_rx) = async_channel::bounded(CAMERA_QUEUE);
        let (peer_tx, peer_rx) = async_channel::bounded(PEER_QUEUE);
        let link = Arc::new(Self {
            camera_tx,
            camera_rx,
            peer_tx,
            viewer: Mutex::new(None),
            request: Mutex::new(None),
        });
        let weak = Arc::downgrade(&link);
        tokio::spawn(async move {
            while let Ok(frame) = peer_rx.recv().await {
                let Some(link) = weak.upgrade() else { break };
                link.show(&frame);
            }
        });
        link
    }

    pub fn camera(&self) -> Camera {
        // Pictures from before the camera was last turned off must not go out now.
        while self.camera_rx.try_recv().is_ok() {}
        Camera(self.camera_rx.clone())
    }

    pub fn screen(&self) -> Screen {
        Screen(self.peer_tx.clone())
    }

    fn show(&self, frame: &VideoFrame) {
        let mut viewer = held(&self.viewer);
        if let Some(channel) = viewer.as_ref() {
            if channel.send(InvokeResponseBody::Raw(pack(frame))).is_err() {
                *viewer = None;
            }
        }
    }

    /// `false` when the picture was dropped and the next one must be a keyframe.
    fn send(&self, data: Vec<u8>, micros: u64) -> bool {
        let frame = TimedVideoFrame::builder()
            .data(data)
            .timestamp(rtp_time(micros))
            .build();
        self.camera_tx.try_send(frame).is_ok()
    }

    /// Remembers what the other side did with its video, in the interface's words.
    pub fn peer_changed(
        &self,
        state: VideoState,
        token: Option<VideoUpgradeToken>,
    ) -> Option<&'static str> {
        let word = match state {
            VideoState::UpgradeRequest | VideoState::UpgradeRequestV2 => {
                *held(&self.request) = token;
                return token.map(|_| "request");
            }
            VideoState::Enabled | VideoState::UpgradeAccept => "on",
            VideoState::Stopped | VideoState::Paused | VideoState::Disabled => "off",
            VideoState::UpgradeCancel | VideoState::UpgradeCancelByTimeout => "cancelled",
            VideoState::UpgradeReject
            | VideoState::UpgradeRejectByTimeout
            | VideoState::UnknownPeer
            | VideoState::Error => "declined",
            _ => return None,
        };
        *held(&self.request) = None;
        Some(word)
    }
}

/// The camera's microseconds on the 90 kHz clock video calls use. It wraps, as that clock does.
fn rtp_time(micros: u64) -> u32 {
    (micros * 9 / 100) as u32
}

/// Keyframe mark, rotation and time in front of the encoded picture.
fn pack(frame: &VideoFrame) -> Vec<u8> {
    let mut out = Vec::with_capacity(6 + frame.data.len());
    out.push(u8::from(frame.keyframe));
    out.push(frame.orientation);
    out.extend_from_slice(&frame.timestamp.to_le_bytes());
    out.extend_from_slice(&frame.data);
    out
}

pub struct Camera(async_channel::Receiver<TimedVideoFrame>);
impl VideoSource for Camera {
    fn frames(&self) -> async_channel::Receiver<Vec<u8>> {
        async_channel::bounded(1).1
    }

    fn timed_frames(&self) -> Option<async_channel::Receiver<TimedVideoFrame>> {
        Some(self.0.clone())
    }
}

pub struct Screen(async_channel::Sender<VideoFrame>);
impl VideoSink for Screen {
    fn playout(&self) -> async_channel::Sender<VideoFrame> {
        self.0.clone()
    }
}

async fn call(state: &AppState, call_id: &str) -> Result<(CallHandle, Arc<VideoLink>), String> {
    let handle = state.wa.call_handle(call_id).await;
    let link = state.wa.call_video(call_id);
    handle.zip(link).ok_or_else(|| "La llamada ya terminó".into())
}

/// Sends the other person's pictures to the interface.
#[tauri::command]
pub async fn watch_call_video(
    state: State<'_, AppState>,
    call_id: String,
    viewer: Channel<InvokeResponseBody>,
) -> Result<(), String> {
    let (handle, link) = call(&state, &call_id).await?;
    *held(&link.viewer) = Some(viewer);
    handle.request_peer_keyframe(KeyframeUrgency::Immediate);
    Ok(())
}

/// The interface could not draw a picture and needs a complete one.
#[tauri::command]
pub async fn refresh_call_video(state: State<'_, AppState>, call_id: String) -> Result<(), String> {
    let (handle, _) = call(&state, &call_id).await?;
    handle.request_peer_keyframe(KeyframeUrgency::Coalesced);
    Ok(())
}

/// WhatsApp drops an unanswered question after five seconds, which is little time to find the
/// phone: ask again a few times. It stops by itself once the question is settled.
async fn ask(handle: &CallHandle, link: &VideoLink) -> Result<(), CallError> {
    handle.start_video(link.camera(), link.screen()).await?;
    let handle = handle.clone();
    tokio::spawn(async move {
        for _ in 0..3 {
            tokio::time::sleep(Duration::from_secs(4)).await;
            if handle.re_request_video_upgrade().await.is_err() {
                break;
            }
        }
    });
    Ok(())
}

/// Turns our picture on: answers a request, returns to a video call, or asks for one.
#[tauri::command]
pub async fn start_call_video(state: State<'_, AppState>, call_id: String) -> Result<(), String> {
    let (handle, link) = call(&state, &call_id).await?;
    let request = held(&link.request).take();
    let (camera, screen) = (link.camera(), link.screen());
    let result = match (request, handle.video_states()) {
        (Some(request), _) => match handle.accept_video(request, camera, screen).await {
            // They stopped waiting for us, so now we ask.
            Err(CallError::VideoUpgradeExpired) => ask(&handle, &link).await,
            other => other,
        },
        (None, Some((VideoState::Enabled, _))) => Ok(()),
        (None, Some((_, peer))) if !peer.is_inactive_for_call_mode() => {
            handle.resume_video(camera, screen).await
        }
        _ => ask(&handle, &link).await,
    };
    result.map_err(|e| {
        log::warn!("Call {call_id}: video did not start: {e}");
        "No se pudo activar el video".into()
    })
}

#[tauri::command]
pub async fn stop_call_video(state: State<'_, AppState>, call_id: String) -> Result<(), String> {
    let (handle, _) = call(&state, &call_id).await?;
    handle.stop_video().await.map_err(|e| e.to_string())
}

/// One encoded picture, as the raw body. The interface waits for each before sending the next.
#[tauri::command(async)]
pub fn send_call_video(state: State<'_, AppState>, request: Request<'_>) -> Result<bool, String> {
    let InvokeBody::Raw(data) = request.body() else {
        return Err("Se esperaba una imagen".into());
    };
    if data.is_empty() || data.len() > MAX_FRAME {
        return Err("Imagen no válida".into());
    }
    let header = |name: &str| request.headers().get(name).and_then(|v| v.to_str().ok());
    let time = header("x-time").and_then(|v| v.parse().ok()).ok_or("Falta la hora")?;
    let link = header("x-call")
        .and_then(|id| state.wa.call_video(id))
        .ok_or("La llamada ya terminó")?;
    Ok(link.send(data.clone(), time))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn camera_pictures_reach_the_call_and_old_ones_do_not() {
        let link = VideoLink::new();
        assert!(link.send(vec![1], 0));
        let frames = link.camera().timed_frames().unwrap();
        assert!(frames.try_recv().is_err());
        assert!(link.send(vec![2], 1_000_000));
        let frame = frames.try_recv().unwrap();
        assert_eq!((frame.data, frame.timestamp), (vec![2], 90_000));
        for _ in 0..CAMERA_QUEUE {
            assert!(link.send(vec![3], 0));
        }
        assert!(!link.send(vec![4], 0));
    }

    #[test]
    fn peer_pictures_carry_their_header() {
        let frame = VideoFrame::builder()
            .data(vec![0, 0, 0, 1])
            .keyframe(true)
            .orientation(3)
            .timestamp(258)
            .generation(1)
            .build();
        assert_eq!(pack(&frame), [1, 3, 2, 1, 0, 0, 0, 0, 0, 1]);
    }

    #[tokio::test]
    async fn peer_states_become_simple_words() {
        let link = VideoLink::new();
        assert_eq!(link.peer_changed(VideoState::Enabled, None), Some("on"));
        assert_eq!(link.peer_changed(VideoState::Stopped, None), Some("off"));
        assert_eq!(link.peer_changed(VideoState::UpgradeReject, None), Some("declined"));
        // Both asked at once: the library already settled it.
        assert_eq!(link.peer_changed(VideoState::UpgradeRequestV2, None), None);
    }
}
