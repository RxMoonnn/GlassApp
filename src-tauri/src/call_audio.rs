//! Native audio bridge for voice/video calls.
//!
//! The WhatsApp VoIP engine speaks 16 kHz mono PCM in frames of exactly 960 samples (60 ms):
//! it pulls microphone frames from a channel and pushes decoded speaker frames into another.
//! This module connects those two channels to the system's default input and output devices
//! through `cpal`, converting sample format, channel count and sample rate on the fly.
//!
//! The cpal streams live on a dedicated thread for the whole call so that nothing about them
//! has to cross threads; dropping [`CallAudio`] stops that thread and releases the devices.

use anyhow::{Context, Result, anyhow};
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{FromSample, SampleFormat, SizedSample, StreamConfig};
use log::{info, warn};
use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

/// Sample rate the call engine works at.
const ENGINE_RATE: u32 = 16_000;
/// Samples per engine frame (60 ms at 16 kHz).
const FRAME_SAMPLES: usize = 960;
/// Upper bound for buffered playout audio (~240 ms). Older audio is dropped beyond this so
/// latency cannot keep growing when the network delivers bursts.
const MAX_PLAYOUT_BACKLOG: usize = (ENGINE_RATE as usize) * 240 / 1000;

/// Channels handed to the call builder: microphone frames out, speaker frames in.
pub struct CallAudioPorts {
    pub mic: async_channel::Receiver<Vec<i16>>,
    pub speaker: async_channel::Sender<Vec<i16>>,
}

#[derive(serde::Serialize)]
pub struct AudioOptions {
    inputs: Vec<(String, String)>,
    outputs: Vec<(String, String)>,
    input: Option<String>,
    output: Option<String>,
}

fn describe(device: cpal::Device) -> Option<(String, String)> {
    Some((
        device.id().ok()?.to_string(),
        device.description().ok()?.name().to_string(),
    ))
}

#[tauri::command]
pub async fn audio_options(
    state: tauri::State<'_, crate::AppState>,
) -> Result<AudioOptions, String> {
    let host = cpal::default_host();
    Ok(AudioOptions {
        inputs: host
            .input_devices()
            .map_err(|e| e.to_string())?
            .filter_map(describe)
            .collect(),
        outputs: host
            .output_devices()
            .map_err(|e| e.to_string())?
            .filter_map(describe)
            .collect(),
        input: state.db.get_meta("audio_input"),
        output: state.db.get_meta("audio_output"),
    })
}

/// Saves the choice and moves the call in progress to it.
#[tauri::command]
pub async fn select_audio_device(
    state: tauri::State<'_, crate::AppState>,
    input: bool,
    id: String,
) -> Result<(), String> {
    if id.len() > 1024 {
        return Err("Identificador de audio no válido".into());
    }
    for answer in state.wa.switch_call_audio(input, &id) {
        match tokio::time::timeout(Duration::from_secs(4), answer.recv()).await {
            Ok(Ok(Err(e))) => return Err(e),
            Err(_) => return Err("El dispositivo no respondió".into()),
            // The call ended meanwhile: there is nothing left to move.
            Ok(_) => {}
        }
    }
    state
        .db
        .set_meta(if input { "audio_input" } else { "audio_output" }, &id)
        .map_err(|e| e.to_string())
}

/// Moves a running call to another microphone or speaker.
struct Switch {
    input: bool,
    id: String,
    done: async_channel::Sender<Result<(), String>>,
}

/// How long a device may go without asking for or giving sound before it is opened again.
const STALLED: Duration = Duration::from_secs(2);

/// Counts the turns of a stream. Windows ends a stream for good when its device changes format or
/// disconnects, which only shows in that the turns stop.
struct Pulse {
    turns: Arc<AtomicU32>,
    seen: u32,
    since: Instant,
}

impl Pulse {
    fn new() -> Self {
        Self { turns: Arc::default(), seen: 0, since: Instant::now() }
    }

    fn stalled(&mut self, now: Instant) -> bool {
        let turns = self.turns.load(Ordering::Relaxed);
        if turns != self.seen {
            self.seen = turns;
            self.since = now;
        }
        now.duration_since(self.since) >= STALLED
    }

    fn restart(&mut self, now: Instant) {
        self.since = now;
    }
}

/// A running audio session. Dropping it closes the devices.
pub struct CallAudio {
    stop: Arc<AtomicBool>,
    mic_muted: Arc<AtomicBool>,
    level: Arc<AtomicU32>,
    switches: std::sync::mpsc::Sender<Switch>,
    thread: Option<JoinHandle<()>>,
}

impl CallAudio {
    /// Never substitute a different microphone without the caller's knowledge.
    pub fn start(db: &crate::db::DataStore) -> Result<(Self, CallAudioPorts)> {
        let devices = (db.get_meta("audio_input"), db.get_meta("audio_output"));
        let (mic_tx, mic_rx) = async_channel::bounded::<Vec<i16>>(8);
        let (speaker_tx, speaker_rx) = async_channel::bounded::<Vec<i16>>(16);

        let stop = Arc::new(AtomicBool::new(false));
        let mic_muted = Arc::new(AtomicBool::new(false));
        let level = Arc::new(AtomicU32::new(0));

        let (switches, switch_rx) = std::sync::mpsc::channel();
        let (ready_tx, ready_rx) = std::sync::mpsc::channel::<Result<()>>();
        let thread = {
            let stop = Arc::clone(&stop);
            let mic_muted = Arc::clone(&mic_muted);
            let level = Arc::clone(&level);
            std::thread::Builder::new()
                .name("glassapp-call-audio".into())
                .spawn(move || {
                    run_audio_thread(
                        stop,
                        mic_muted,
                        level,
                        mic_tx,
                        speaker_rx,
                        ready_tx,
                        devices,
                        switch_rx,
                    )
                })
                .context("No se pudo crear el hilo de audio de la llamada")?
        };

        match ready_rx.recv_timeout(Duration::from_secs(5)) {
            Ok(Ok(())) => {}
            Ok(Err(e)) => {
                stop.store(true, Ordering::Relaxed);
                return Err(anyhow!("Revisa los dispositivos de audio en Ajustes. {e}"));
            }
            Err(_) => {
                stop.store(true, Ordering::Relaxed);
                return Err(anyhow!("No se pudieron iniciar los dispositivos de audio"));
            }
        }

        Ok((
            Self {
                stop,
                mic_muted,
                level,
                switches,
                thread: Some(thread),
            },
            CallAudioPorts {
                mic: mic_rx,
                speaker: speaker_tx,
            },
        ))
    }

    pub fn set_mic_muted(&self, muted: bool) {
        self.mic_muted.store(muted, Ordering::Relaxed);
    }

    pub fn mic_muted(&self) -> bool {
        self.mic_muted.load(Ordering::Relaxed)
    }

    /// The answer arrives once the device is open. A failure keeps the one in use.
    pub fn switch(&self, input: bool, id: String) -> async_channel::Receiver<Result<(), String>> {
        let (done, answer) = async_channel::bounded(1);
        let _ = self.switches.send(Switch { input, id, done });
        answer
    }

    /// How loud the other person is right now, from 0 to 1.
    pub fn level(&self) -> f32 {
        f32::from_bits(self.level.load(Ordering::Relaxed))
    }
}

impl Drop for CallAudio {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

fn run_audio_thread(
    stop: Arc<AtomicBool>,
    mic_muted: Arc<AtomicBool>,
    level: Arc<AtomicU32>,
    mic_tx: async_channel::Sender<Vec<i16>>,
    speaker_rx: async_channel::Receiver<Vec<i16>>,
    ready: std::sync::mpsc::Sender<Result<()>>,
    mut devices: (Option<String>, Option<String>),
    switches: std::sync::mpsc::Receiver<Switch>,
) {
    let host = cpal::default_host();
    let mut problems: Vec<String> = Vec::new();

    let (mut mic_pulse, mut speaker_pulse) = (Pulse::new(), Pulse::new());
    let open_mic = |id: Option<&str>, pulse: &Pulse| {
        let (tx, muted) = (mic_tx.clone(), Arc::clone(&mic_muted));
        open_input(&host, id, tx, muted, Arc::clone(&pulse.turns))
    };
    let open_speaker = |id: Option<&str>, pulse: &Pulse| {
        let (rx, level) = (speaker_rx.clone(), Arc::clone(&level));
        open_output(&host, id, rx, level, Arc::clone(&pulse.turns))
    };

    let mut input = open_mic(devices.0.as_deref(), &mic_pulse)
        .map_err(|e| problems.push(format!("micrófono: {e:#}")))
        .ok();
    let mut output = open_speaker(devices.1.as_deref(), &speaker_pulse)
        .map_err(|e| problems.push(format!("altavoz: {e:#}")))
        .ok();

    if !problems.is_empty() {
        let _ = ready.send(Err(anyhow!(problems.join(", "))));
        return;
    }
    let _ = ready.send(Ok(()));

    while !stop.load(Ordering::Relaxed) {
        if let Ok(Switch { input: is_mic, id, done }) =
            switches.recv_timeout(Duration::from_millis(50))
        {
            // The new one opens before the old one closes, so a failure leaves the call as it was.
            let result = if is_mic {
                let pulse = Pulse::new();
                open_mic(Some(&id), &pulse).map(|stream| {
                    (input, mic_pulse, devices.0) = (Some(stream), pulse, Some(id));
                })
            } else {
                let pulse = Pulse::new();
                open_speaker(Some(&id), &pulse).map(|stream| {
                    (output, speaker_pulse, devices.1) = (Some(stream), pulse, Some(id));
                })
            };
            let _ = done.try_send(result.map_err(|e| format!("{e:#}")));
        }
        let now = Instant::now();
        if mic_pulse.stalled(now) {
            warn!("Call mic stopped: opening it again");
            drop(input.take());
            input = open_mic(devices.0.as_deref(), &mic_pulse)
                .map_err(|e| warn!("Call mic is still unavailable: {e:#}"))
                .ok();
            mic_pulse.restart(now);
        }
        if speaker_pulse.stalled(now) {
            warn!("Call speaker stopped: opening it again");
            drop(output.take());
            output = open_speaker(devices.1.as_deref(), &speaker_pulse)
                .map_err(|e| warn!("Call speaker is still unavailable: {e:#}"))
                .ok();
            speaker_pulse.restart(now);
        }
    }

    drop(input);
    drop(output);
    mic_tx.close();
    info!("Call audio devices released");
}

// ---------------------------------------------------------------------------------------------
// Streaming linear resampler
// ---------------------------------------------------------------------------------------------

/// Converts a mono stream between two sample rates by linear interpolation. Samples are pushed
/// one at a time and every output sample they complete is handed to a callback, so the same
/// type works for both capture (device rate -> 16 kHz) and playout (16 kHz -> device rate).
struct LinearResampler {
    /// Input samples advanced per output sample.
    step: f64,
    /// Position of the next output sample, measured from `prev` towards the incoming sample.
    pos: f64,
    prev: Option<f32>,
}

impl LinearResampler {
    fn new(from_rate: u32, to_rate: u32) -> Self {
        Self {
            step: from_rate as f64 / to_rate as f64,
            pos: 0.0,
            prev: None,
        }
    }

    fn push(&mut self, sample: f32, mut emit: impl FnMut(f32)) {
        let Some(prev) = self.prev else {
            self.prev = Some(sample);
            return;
        };
        while self.pos < 1.0 {
            let t = self.pos as f32;
            emit(prev + (sample - prev) * t);
            self.pos += self.step;
        }
        self.pos -= 1.0;
        self.prev = Some(sample);
    }
}

/// Single-pole low-pass filter applied before decimation to tame aliasing on the microphone path.
struct OnePoleLowPass {
    alpha: f32,
    state: f32,
}

impl OnePoleLowPass {
    fn new(sample_rate: u32, cutoff_hz: f32) -> Self {
        let dt = 1.0 / sample_rate as f32;
        let rc = 1.0 / (2.0 * std::f32::consts::PI * cutoff_hz);
        Self {
            alpha: dt / (rc + dt),
            state: 0.0,
        }
    }

    fn process(&mut self, x: f32) -> f32 {
        self.state += self.alpha * (x - self.state);
        self.state
    }
}

fn to_i16(x: f32) -> i16 {
    (x.clamp(-1.0, 1.0) * i16::MAX as f32) as i16
}

// ---------------------------------------------------------------------------------------------
// Microphone
// ---------------------------------------------------------------------------------------------

fn open_input(
    host: &cpal::Host,
    selected: Option<&str>,
    tx: async_channel::Sender<Vec<i16>>,
    muted: Arc<AtomicBool>,
    turns: Arc<AtomicU32>,
) -> Result<cpal::Stream> {
    let device = match selected.filter(|id| !id.is_empty()) {
        Some(id) => host
            .input_devices()?
            .find(|d| d.id().is_ok_and(|v| v.to_string() == id)),
        None => host.default_input_device(),
    }
    .ok_or_else(|| anyhow!("no hay dispositivo de entrada"))?;
    let supported = device
        .default_input_config()
        .context("sin configuración de entrada")?;
    let format = supported.sample_format();
    let config = supported.config();
    info!(
        "Call mic: {} Hz, {} ch, {:?}",
        config.sample_rate, config.channels, format
    );

    let stream = match format {
        SampleFormat::F32 => build_input::<f32>(&device, config, tx, muted, turns)?,
        SampleFormat::I16 => build_input::<i16>(&device, config, tx, muted, turns)?,
        SampleFormat::U16 => build_input::<u16>(&device, config, tx, muted, turns)?,
        SampleFormat::I32 => build_input::<i32>(&device, config, tx, muted, turns)?,
        SampleFormat::U8 => build_input::<u8>(&device, config, tx, muted, turns)?,
        other => return Err(anyhow!("formato de micrófono no soportado: {other:?}")),
    };
    stream.play().context("no se pudo iniciar el micrófono")?;
    Ok(stream)
}

fn build_input<T>(
    device: &cpal::Device,
    config: StreamConfig,
    tx: async_channel::Sender<Vec<i16>>,
    muted: Arc<AtomicBool>,
    turns: Arc<AtomicU32>,
) -> Result<cpal::Stream>
where
    T: SizedSample,
    f32: FromSample<T>,
{
    let channels = config.channels.max(1) as usize;
    let device_rate = config.sample_rate;
    let mut resampler = LinearResampler::new(device_rate, ENGINE_RATE);
    let mut low_pass = OnePoleLowPass::new(device_rate, 7_000.0);
    let filter_needed = device_rate > ENGINE_RATE;
    let mut frame: Vec<i16> = Vec::with_capacity(FRAME_SAMPLES);

    let stream = device.build_input_stream::<T, _, _>(
        config,
        move |data: &[T], _| {
            turns.fetch_add(1, Ordering::Relaxed);
            let silent = muted.load(Ordering::Relaxed);
            for chunk in data.chunks(channels) {
                let mut mono = 0.0f32;
                for s in chunk {
                    mono += (*s).to_sample::<f32>();
                }
                mono /= chunk.len() as f32;
                if silent {
                    mono = 0.0;
                }
                if filter_needed {
                    mono = low_pass.process(mono);
                }
                resampler.push(mono, |out| {
                    frame.push(to_i16(out));
                    if frame.len() == FRAME_SAMPLES {
                        let full = std::mem::replace(&mut frame, Vec::with_capacity(FRAME_SAMPLES));
                        // Dropping a frame when the engine lags is better than blocking the
                        // realtime audio thread.
                        let _ = tx.try_send(full);
                    }
                });
            }
        },
        |err| warn!("Call mic stream error: {err}"),
        None,
    )?;
    Ok(stream)
}

// ---------------------------------------------------------------------------------------------
// Speaker
// ---------------------------------------------------------------------------------------------

/// Playout state shared by the output callback: queued 16 kHz samples plus the resampler that
/// turns them into device-rate samples.
struct Playout {
    queue: VecDeque<i16>,
    resampled: VecDeque<f32>,
    resampler: LinearResampler,
}

fn open_output(
    host: &cpal::Host,
    selected: Option<&str>,
    rx: async_channel::Receiver<Vec<i16>>,
    level: Arc<AtomicU32>,
    turns: Arc<AtomicU32>,
) -> Result<cpal::Stream> {
    let device = match selected.filter(|id| !id.is_empty()) {
        Some(id) => host
            .output_devices()?
            .find(|d| d.id().is_ok_and(|v| v.to_string() == id)),
        None => host.default_output_device(),
    }
    .ok_or_else(|| anyhow!("no hay dispositivo de salida"))?;
    let supported = device
        .default_output_config()
        .context("sin configuración de salida")?;
    let format = supported.sample_format();
    let config = supported.config();
    info!(
        "Call speaker: {} Hz, {} ch, {:?}",
        config.sample_rate, config.channels, format
    );

    let stream = match format {
        SampleFormat::F32 => build_output::<f32>(&device, config, rx, level, turns)?,
        SampleFormat::I16 => build_output::<i16>(&device, config, rx, level, turns)?,
        SampleFormat::U16 => build_output::<u16>(&device, config, rx, level, turns)?,
        SampleFormat::I32 => build_output::<i32>(&device, config, rx, level, turns)?,
        SampleFormat::U8 => build_output::<u8>(&device, config, rx, level, turns)?,
        other => return Err(anyhow!("formato de altavoz no soportado: {other:?}")),
    };
    stream.play().context("no se pudo iniciar el altavoz")?;
    Ok(stream)
}

fn build_output<T>(
    device: &cpal::Device,
    config: StreamConfig,
    rx: async_channel::Receiver<Vec<i16>>,
    level: Arc<AtomicU32>,
    turns: Arc<AtomicU32>,
) -> Result<cpal::Stream>
where
    T: SizedSample + FromSample<f32>,
{
    let channels = config.channels.max(1) as usize;
    let state = Mutex::new(Playout {
        queue: VecDeque::with_capacity(MAX_PLAYOUT_BACKLOG * 2),
        resampled: VecDeque::new(),
        resampler: LinearResampler::new(ENGINE_RATE, config.sample_rate),
    });

    let stream = device.build_output_stream::<T, _, _>(
        config,
        move |out: &mut [T], _| {
            turns.fetch_add(1, Ordering::Relaxed);
            let Ok(mut st) = state.lock() else {
                return;
            };
            // Pull whatever the engine decoded since the last callback.
            while let Ok(frame) = rx.try_recv() {
                st.queue.extend(frame);
            }
            while st.queue.len() > MAX_PLAYOUT_BACKLOG {
                st.queue.pop_front();
            }

            let frames_needed = out.len() / channels;
            let Playout {
                queue,
                resampled,
                resampler,
            } = &mut *st;
            while resampled.len() < frames_needed {
                let Some(sample) = queue.pop_front() else {
                    break;
                };
                resampler.push(sample as f32 / i16::MAX as f32, |y| resampled.push_back(y));
            }

            // Falls slowly, so the picture it moves does not flicker between words.
            let mut peak = f32::from_bits(level.load(Ordering::Relaxed)) * 0.85;
            for frame in out.chunks_mut(channels) {
                let value = resampled.pop_front().unwrap_or(0.0);
                peak = peak.max(value.abs());
                let sample = T::from_sample(value);
                for slot in frame.iter_mut() {
                    *slot = sample;
                }
            }
            level.store(peak.min(1.0).to_bits(), Ordering::Relaxed);
        },
        |err| warn!("Call speaker stream error: {err}"),
        None,
    )?;
    Ok(stream)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resampler_downsamples_48k_to_16k() {
        let mut r = LinearResampler::new(48_000, ENGINE_RATE);
        let mut out = Vec::new();
        for i in 0..48_000 {
            r.push((i as f32 / 100.0).sin(), |y| out.push(y));
        }
        // One second in, one second out (give or take the interpolation edge).
        assert!((out.len() as i64 - 16_000).abs() <= 2, "got {}", out.len());
    }

    #[test]
    fn resampler_upsamples_16k_to_48k() {
        let mut r = LinearResampler::new(ENGINE_RATE, 48_000);
        let mut out = Vec::new();
        for _ in 0..16_000 {
            r.push(0.5, |y| out.push(y));
        }
        assert!((out.len() as i64 - 48_000).abs() <= 4, "got {}", out.len());
        assert!(out.iter().all(|v| (*v - 0.5).abs() < 1e-6));
    }

    #[test]
    fn a_stream_that_stops_is_noticed() {
        let mut pulse = Pulse::new();
        let start = Instant::now();
        pulse.turns.fetch_add(1, Ordering::Relaxed);
        assert!(!pulse.stalled(start));
        assert!(!pulse.stalled(start + STALLED / 2));
        assert!(pulse.stalled(start + STALLED));
        pulse.turns.fetch_add(1, Ordering::Relaxed);
        assert!(!pulse.stalled(start + STALLED));
        assert!(pulse.stalled(start + STALLED * 2));
        pulse.restart(start + STALLED * 2);
        assert!(!pulse.stalled(start + STALLED * 2));
    }

    #[test]
    fn to_i16_clamps() {
        assert_eq!(to_i16(2.0), i16::MAX);
        assert_eq!(to_i16(-2.0), -i16::MAX);
        assert_eq!(to_i16(0.0), 0);
    }
}

#[cfg(test)]
mod relay_tests {
    use std::sync::Arc;
    use std::time::Duration;
    use wacore::voip::transport::RelayTransportFactory;
    use whatsapp_rust::voip::transport::RelayMediaChannelFactory;

    /// Answering a call opens an encrypted channel to WhatsApp's relay. A certificate the channel
    /// cannot use made every call end right there, after the other phone had been told it was
    /// answered, so this checks that the opening greeting does leave this computer.
    #[tokio::test]
    async fn the_encrypted_call_channel_starts() {
        let relay = tokio::net::UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let factory = RelayMediaChannelFactory::new(
            relay.local_addr().unwrap(),
            Arc::new(whatsapp_rust::TokioRuntime),
        );
        let mut buf = [0u8; 2048];
        tokio::select! {
            result = factory.connect() => panic!("the channel closed: {:?}", result.err()),
            hello = relay.recv_from(&mut buf) => assert_eq!(buf[..hello.unwrap().0][0], 22),
            _ = tokio::time::sleep(Duration::from_secs(5)) => panic!("nothing was sent"),
        }
    }
}
