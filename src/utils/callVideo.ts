import { savedCamera } from "./devices";
import { refreshCallVideo, sendCallVideo } from "../api";

// H.264 Constrained Baseline first, as phones send it; plain Baseline where the encoder lacks it.
const CODECS = ["avc1.42E01F", "avc1.42001F"];
const BITRATE = 1_200_000;
const FPS = 20;
const KEYFRAME_EVERY_MS = 3000;
const MAX_FAILURES = 3;

type FrameReader = ReadableStreamDefaultReader<VideoFrame>;
type TrackProcessor = new (init: { track: MediaStreamTrack }) => { readable: ReadableStream<VideoFrame> };

function trackProcessor(): TrackProcessor | undefined {
  return (globalThis as unknown as { MediaStreamTrackProcessor?: TrackProcessor }).MediaStreamTrackProcessor;
}

async function encoderConfig(width: number, height: number): Promise<VideoEncoderConfig> {
  for (const codec of CODECS) {
    const config: VideoEncoderConfig = {
      codec,
      width,
      height,
      bitrate: BITRATE,
      framerate: FPS,
      latencyMode: "realtime",
      avc: { format: "annexb" },
    };
    if ((await VideoEncoder.isConfigSupported(config)).supported) return config;
  }
  throw new Error("Este equipo no puede preparar el video de la llamada.");
}

/** The camera of a call: a preview for us and, once `send` is called, H.264 for the other person. */
export class CallCamera {
  private reader: FrameReader | null = null;
  private encoder: VideoEncoder | null = null;
  private size = "";
  private callId = "";
  private needKeyframe = true;
  private lastKeyframe = 0;
  private waiting = 0;
  private failures = 0;
  private stopped = false;
  /** From the camera's own clock to one that goes on when the camera changes. */
  private clock: number | null = null;
  private uploads: Promise<void> = Promise.resolve();

  private constructor(readonly stream: MediaStream, private readonly onFail: () => void) {}

  /** The camera saved in Settings, or the system's when that one is not connected. */
  static async open(onFail: () => void, deviceId = savedCamera()): Promise<CallCamera> {
    if (typeof VideoEncoder === "undefined" || !trackProcessor()) {
      throw new Error("Este equipo no puede enviar video en llamadas.");
    }
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          ...(deviceId && { deviceId: { ideal: deviceId } }),
          width: { ideal: 1280 },
          height: { ideal: 720 },
          frameRate: { ideal: FPS, max: 30 },
        },
      });
    } catch (err) {
      const name = err instanceof DOMException ? err.name : "";
      throw new Error(
        name === "NotAllowedError"
          ? "Windows o GlassApp no tienen permiso para usar la cámara."
          : name === "NotReadableError"
            ? "Otra aplicación está usando la cámara."
            : "No se encontró una cámara."
      );
    }
    const camera = new CallCamera(stream, onFail);
    stream.getVideoTracks()[0]?.addEventListener("ended", () => camera.fail());
    return camera;
  }

  send(callId: string): void {
    if (this.reader || this.stopped) return;
    this.callId = callId;
    const Processor = trackProcessor()!;
    this.reader = new Processor({ track: this.stream.getVideoTracks()[0] }).readable.getReader();
    void this.run(this.reader).catch(() => this.fail());
  }

  /** Follows in the place of `previous`, which stops. */
  replace(previous: CallCamera): void {
    const { callId } = previous;
    previous.stop();
    if (callId) this.send(callId);
  }

  keyframe(): void {
    this.needKeyframe = true;
  }

  stop(): void {
    this.stopped = true;
    void this.reader?.cancel().catch(() => {});
    for (const track of this.stream.getTracks()) track.stop();
    if (this.encoder && this.encoder.state !== "closed") this.encoder.close();
    this.encoder = null;
  }

  private fail(): void {
    if (this.stopped) return;
    this.stop();
    this.onFail();
  }

  private async run(reader: FrameReader): Promise<void> {
    while (!this.stopped) {
      const { value: frame, done } = await reader.read();
      if (done) break;
      try {
        // Falling behind: skip the picture before encoding it, so nothing sent depends on it.
        if (this.waiting > 2 || (this.encoder?.encodeQueueSize ?? 0) > 2) continue;
        await this.encode(frame);
      } finally {
        frame.close();
      }
    }
  }

  private async encode(frame: VideoFrame): Promise<void> {
    const width = frame.displayWidth & ~1;
    const height = frame.displayHeight & ~1;
    if (!this.encoder || this.encoder.state === "closed" || this.size !== `${width}x${height}`) {
      const config = await encoderConfig(width, height);
      if (this.stopped) return;
      if (this.encoder && this.encoder.state !== "closed") this.encoder.close();
      this.encoder = new VideoEncoder({
        output: (chunk) => this.upload(chunk),
        error: () => {
          this.encoder = null;
          if (++this.failures >= MAX_FAILURES) this.fail();
        },
      });
      this.encoder.configure(config);
      this.size = `${width}x${height}`;
      this.needKeyframe = true;
    }
    const now = performance.now();
    const keyFrame = this.needKeyframe || now - this.lastKeyframe > KEYFRAME_EVERY_MS;
    this.encoder.encode(frame, { keyFrame });
    if (keyFrame) {
      this.needKeyframe = false;
      this.lastKeyframe = now;
    }
  }

  private upload(chunk: EncodedVideoChunk): void {
    const data = new Uint8Array(chunk.byteLength);
    chunk.copyTo(data);
    // Windows encoders leave out that their Baseline is the constrained one phones expect.
    if ((data[4] & 31) === 7 && data[5] === 0x42) data[6] |= 0xe0;
    this.clock ??= performance.now() * 1000 - chunk.timestamp;
    const time = Math.max(0, Math.round(chunk.timestamp + this.clock));
    this.waiting++;
    // One after another: the call needs the pictures in order.
    this.uploads = this.uploads
      .then(async () => {
        if (this.stopped) return;
        if (!(await sendCallVideo(this.callId, data, time))) this.needKeyframe = true;
      })
      .catch(() => {
        this.needKeyframe = true;
      })
      .finally(() => {
        this.waiting--;
      });
  }
}

/** Decodes the other person's pictures. Each arrives as: keyframe, rotation, time, H.264. */
export class CallScreen {
  private decoder: VideoDecoder | null = null;
  private waitingKeyframe = true;
  private rotation = 0;
  private count = 0;
  private lastAsk = 0;
  private closed = false;
  canvas: HTMLCanvasElement | null = null;

  constructor(private readonly callId: string, private readonly onPicture: () => void) {}

  push(packet: ArrayBuffer): void {
    if (this.closed || packet.byteLength <= 6 || typeof VideoDecoder === "undefined") return;
    const head = new Uint8Array(packet, 0, 2);
    const keyframe = head[0] === 1;
    if (this.waitingKeyframe && !keyframe) return this.ask();
    this.rotation = head[1] & 3;
    try {
      if (!this.decoder || this.decoder.state === "closed") this.decoder = this.create();
      if (this.decoder.decodeQueueSize > 15) return this.restart();
      this.decoder.decode(
        new EncodedVideoChunk({
          type: keyframe ? "key" : "delta",
          timestamp: this.count++,
          data: new Uint8Array(packet, 6),
        })
      );
      this.waitingKeyframe = false;
    } catch {
      this.restart();
    }
  }

  close(): void {
    this.closed = true;
    this.canvas = null;
    if (this.decoder && this.decoder.state !== "closed") this.decoder.close();
    this.decoder = null;
  }

  private create(): VideoDecoder {
    const decoder = new VideoDecoder({
      output: (frame) => {
        this.draw(frame);
        frame.close();
        this.onPicture();
      },
      error: () => this.restart(),
    });
    decoder.configure({ codec: CODECS[0], optimizeForLatency: true });
    return decoder;
  }

  private restart(): void {
    if (this.closed) return;
    if (this.decoder && this.decoder.state !== "closed") this.decoder.close();
    this.decoder = null;
    this.waitingKeyframe = true;
    this.ask();
  }

  private ask(): void {
    const now = performance.now();
    if (this.lastAsk && now - this.lastAsk < 500) return;
    this.lastAsk = now;
    void refreshCallVideo(this.callId).catch(() => {});
  }

  private draw(frame: VideoFrame): void {
    const canvas = this.canvas;
    const context = canvas?.getContext("2d");
    if (!canvas || !context) return;
    const { displayWidth: w, displayHeight: h } = frame;
    const sideways = this.rotation % 2 === 1;
    const width = sideways ? h : w;
    const height = sideways ? w : h;
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    context.setTransform(1, 0, 0, 1, width / 2, height / 2);
    // It says how far the phone is turned, so the picture turns back by as much.
    context.rotate((-this.rotation * Math.PI) / 2);
    context.drawImage(frame, -w / 2, -h / 2, w, h);
  }
}
