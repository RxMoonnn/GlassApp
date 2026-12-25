import {
  ChevronDown,
  ExternalLink,
  Lock,
  Maximize2,
  Mic,
  MicOff,
  Minimize2,
  Phone,
  PhoneOff,
  Video,
  VideoOff,
} from "lucide-react";
import {
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import {
  callWindowAction,
  getCallLevel,
  setCallMuted,
  setCallWindow,
  startCallVideo,
  stopCallVideo,
  watchCallVideo,
} from "../api";
import type { CallVideoState, IncomingCallPayload } from "../types";
import { saveCamera } from "../utils/devices";
import { formatCallTime, useCallSeconds } from "../utils/callTime";
import { CallCamera, CallScreen } from "../utils/callVideo";
import { errorText } from "../utils/notice";
import { isRingtoneEnabled, startRingtone } from "../utils/ringtone";
import { Avatar } from "./Avatar";
import { CallDevices } from "./CallDevices";

export interface ActiveCallSession {
  callId?: string;
  mode: "incoming" | "outgoing" | "active";
  peerJid: string;
  peerName: string;
  peerAvatarUrl?: string | null;
  avatarHue?: number;
  isVideo: boolean;
  /** When the call's media started to flow, in milliseconds. */
  connectedAt?: number;
  /** Set when the call could not be placed or its media failed. */
  failure?: string | null;
  /** Shown in its own window instead of inside GlassApp. */
  detached?: boolean;
}

interface CallOverlayProps {
  session: ActiveCallSession | null;
  onAcceptIncoming: () => void | Promise<void>;
  onRejectIncoming: () => Promise<void>;
  onEndCall: (durationSecs: number) => Promise<void>;
  onDetach: (detached: boolean) => void;
  /** Someone else calling during this call. */
  waiting?: ActiveCallSession | null;
  /** Ends this call and answers the one waiting. */
  onSwap: () => void | Promise<void>;
  onDecline: () => void | Promise<void>;
}

const MARGIN = 12;
const POSITION_KEY = "glassapp.callPosition";
/** A little longer than the other phone waits before it drops the question. */
const VIDEO_ANSWER_MS = 18_000;

function savedPosition(): { x: number; y: number } | null {
  try {
    const value = JSON.parse(localStorage.getItem(POSITION_KEY) ?? "null");
    return Number.isFinite(value?.x) && Number.isFinite(value?.y) ? value : null;
  } catch {
    return null;
  }
}

/** What the small window needs to know of a call. */
export function callPayload(call: ActiveCallSession): IncomingCallPayload {
  return {
    call_id: call.callId ?? "",
    peer_jid: call.peerJid,
    peer_name: call.peerName,
    peer_avatar_url: call.peerAvatarUrl ?? null,
    is_video: call.isVideo,
  };
}

/** One per call, so nothing of a call reaches the next one. */
export function CallOverlay(props: CallOverlayProps) {
  const { session } = props;
  const lastId = useRef<string | undefined>(undefined);
  const serial = useRef(0);
  const id = session ? session.callId ?? `${session.peerJid}` : undefined;
  // An outgoing call gets its id a moment after it appears: it is still the same call.
  if (id !== lastId.current) {
    if (!(session?.callId && lastId.current === session.peerJid)) serial.current++;
    lastId.current = id;
  }
  useEffect(() => {
    if (!session) void setCallWindow(null).catch(() => {});
  }, [session]);
  return session ? <CallCard key={serial.current} {...props} session={session} /> : null;
}

function CallCard({
  session,
  onAcceptIncoming,
  onRejectIncoming,
  onEndCall,
  onDetach,
  waiting,
  onSwap,
  onDecline,
}: CallOverlayProps & { session: ActiveCallSession }) {
  const { callId, connectedAt, failure } = session;
  const incoming = session.mode === "incoming";
  const connected = Boolean(connectedAt) && !incoming && !failure;
  const live = !incoming && !failure;

  const [muted, setMuted] = useState(false);
  const [camera, setCamera] = useState<CallCamera | null>(null);
  const [cameraBusy, setCameraBusy] = useState(false);
  const [peerMuted, setPeerMuted] = useState(false);
  const [devices, setDevices] = useState<"audio" | "camera" | null>(null);
  const [peerVideo, setPeerVideo] = useState(false);
  const [videoRequest, setVideoRequest] = useState(false);
  const [asking, setAsking] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [large, setLarge] = useState(false);
  const [busy, setBusy] = useState(false);
  const [position, setPosition] = useState(savedPosition);

  const card = useRef<HTMLDivElement | null>(null);
  const halo = useRef<HTMLDivElement | null>(null);
  const screen = useRef<CallScreen | null>(null);
  const canvas = useRef<HTMLCanvasElement | null>(null);
  const cameraRef = useRef<CallCamera | null>(null);
  const gone = useRef(false);
  const now = useRef({ session, muted, connected });
  now.current = { session, muted, connected };

  const seconds = useCallSeconds(connected ? connectedAt : undefined);

  // ---- Sound -------------------------------------------------------------------------------
  const ringing = failure ? null : incoming ? "incoming" : connectedAt || session.mode === "active" ? null : "outgoing";
  useEffect(() => {
    if (!ringing || (ringing === "incoming" && !isRingtoneEnabled())) return;
    return startRingtone(ringing);
  }, [ringing]);
  const beeping = Boolean(waiting) && ringing !== "incoming";
  useEffect(() => {
    if (beeping && isRingtoneEnabled()) return startRingtone("waiting");
  }, [beeping, waiting?.callId]);

  const toggleMute = useCallback(async () => {
    const { session, muted } = now.current;
    if (!session.callId) return;
    const next = !muted;
    setMuted(next);
    try {
      await setCallMuted(session.callId, next);
    } catch {
      // Unmuting only happens once the other phone knows; muting already happened here.
      if (!next) setMuted(true);
      setNotice(next ? "Estás en silencio, pero el otro teléfono no lo muestra." : "No se pudo activar el micrófono.");
    }
  }, []);

  // The halo around the photo follows the other person's voice.
  useEffect(() => {
    if (!connected || !callId || peerVideo) return;
    const timer = window.setInterval(() => {
      if (!halo.current) return;
      void getCallLevel(callId)
        .then((level) => halo.current?.style.setProperty("--level", Math.min(1, level * 1.6).toFixed(2)))
        .catch(() => {});
    }, 100);
    return () => window.clearInterval(timer);
  }, [connected, callId, peerVideo]);

  // ---- Video -------------------------------------------------------------------------------
  const cameraOff = useCallback(async (tell = true) => {
    cameraRef.current?.stop();
    cameraRef.current = null;
    setCamera(null);
    setAsking(false);
    const { session, connected } = now.current;
    if (tell && connected && session.callId) await stopCallVideo(session.callId).catch(() => {});
  }, []);

  const cameraOn = useCallback(
    async (question: boolean) => {
      if (cameraRef.current) return;
      setCameraBusy(true);
      setNotice(null);
      try {
        const opened = await CallCamera.open(() => {
          setNotice("La cámara se desconectó.");
          void cameraOff();
        });
        if (gone.current || cameraRef.current) return opened.stop();
        cameraRef.current = opened;
        const { session, connected } = now.current;
        if (connected && session.callId) {
          await startCallVideo(session.callId);
          opened.send(session.callId);
          setAsking(question);
        }
        if (!gone.current) setCamera(opened);
      } catch (err) {
        cameraRef.current?.stop();
        cameraRef.current = null;
        setNotice(errorText(err, "No se pudo activar el video."));
        // A video call without camera: say so to the other phone.
        const { session, connected } = now.current;
        if (session.isVideo && connected && session.callId) void stopCallVideo(session.callId).catch(() => {});
      } finally {
        setCameraBusy(false);
      }
    },
    [cameraOff]
  );

  const changeCamera = useCallback(async (id: string) => {
    const current = cameraRef.current;
    if (current) {
      const opened = await CallCamera.open(() => {
        setNotice("La cámara se desconectó.");
        void cameraOff();
      }, id);
      // Turned off or hung up while the other one was opening.
      if (gone.current || cameraRef.current !== current) return opened.stop();
      opened.replace(current);
      cameraRef.current = opened;
      setCamera(opened);
    }
    saveCamera(id);
  }, [cameraOff]);

  // A video call opens the camera when it is placed or answered.
  const opensCamera = session.isVideo && live;
  useEffect(() => {
    if (opensCamera) void cameraOn(false);
  }, [opensCamera, cameraOn]);

  // The camera may be ready before the other person answers.
  useEffect(() => {
    if (!connected || !callId || !session.isVideo) return;
    if (cameraRef.current) {
      const ready = cameraRef.current;
      void startCallVideo(callId).then(() => ready.send(callId)).catch(() => {});
    } else if (!cameraBusy) void stopCallVideo(callId).catch(() => {});
    // Only when the call connects.
  }, [connected]);

  useEffect(() => {
    gone.current = false;
    return () => {
      gone.current = true;
      cameraRef.current?.stop();
      cameraRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (failure) void cameraOff(false);
  }, [failure, cameraOff]);

  useEffect(() => {
    if (!connected || !callId) return;
    const receiver = new CallScreen(callId, () => setPeerVideo(true));
    receiver.canvas = canvas.current;
    screen.current = receiver;
    void watchCallVideo(callId, (packet) => receiver.push(packet)).catch(() => {});
    return () => {
      receiver.close();
      screen.current = null;
    };
  }, [connected, callId]);

  useEffect(() => {
    if (!asking) return;
    const timer = window.setTimeout(() => {
      setNotice("La otra persona no respondió al video.");
      void cameraOff();
    }, VIDEO_ANSWER_MS);
    return () => window.clearTimeout(timer);
  }, [asking, cameraOff]);

  const hangUp = useCallback(async () => {
    if (busy) return;
    setBusy(true);
    cameraRef.current?.stop();
    const start = now.current.session.connectedAt;
    try {
      await onEndCall(start ? Math.round((Date.now() - start) / 1000) : 0);
    } finally {
      setBusy(false);
    }
  }, [busy, onEndCall]);

  // What the other phone does with its video, and the buttons of the small window.
  useEffect(() => {
    const onVideo = (event: Event) => {
      const { call_id, state } = (event as CustomEvent<{ call_id: string; state: CallVideoState }>).detail;
      if (call_id !== callId) return;
      if (state === "keyframe") return cameraRef.current?.keyframe();
      if (state === "muted" || state === "unmuted") return setPeerMuted(state === "muted");
      setVideoRequest(state === "request");
      if (state === "on") setAsking(false);
      if (state === "off") setPeerVideo(false);
      if (state === "declined") {
        setNotice("La otra persona no aceptó el video.");
        void cameraOff();
      }
    };
    const onAction = (event: Event) => {
      const action = (event as CustomEvent<string>).detail;
      if (action === "mute") void toggleMute();
      if (action === "hangup") void hangUp();
      if (action === "open") onDetach(false);
    };
    window.addEventListener("glassapp:call-video", onVideo);
    window.addEventListener("glassapp:call-action", onAction);
    return () => {
      window.removeEventListener("glassapp:call-video", onVideo);
      window.removeEventListener("glassapp:call-action", onAction);
    };
  }, [callId, toggleMute, hangUp, cameraOff, onDetach]);

  // ---- The window outside GlassApp ---------------------------------------------------------
  const detached = Boolean(session.detached);
  useEffect(() => {
    if (incoming) return;
    if (!callId || failure) {
      void setCallWindow(null).catch(() => {});
      // It failed where only the small window was in sight.
      if (failure && detached) void callWindowAction("open").catch(() => {});
      return;
    }
    void setCallWindow({
      ...callPayload(session),
      ongoing: true,
      muted,
      connected_at: connectedAt ?? null,
      detached,
      waiting: waiting ? callPayload(waiting) : null,
    }).catch(() => {});
  }, [waiting, incoming, callId, failure, detached, muted, connectedAt, session.peerJid, session.peerName, session.peerAvatarUrl, session.isVideo]);

  // ---- Place on screen ---------------------------------------------------------------------
  const inside = useCallback((x: number, y: number) => {
    const box = card.current;
    const maxX = window.innerWidth - (box?.offsetWidth ?? 0) - MARGIN;
    const maxY = window.innerHeight - (box?.offsetHeight ?? 0) - MARGIN;
    return { x: Math.max(MARGIN, Math.min(x, maxX)), y: Math.max(MARGIN, Math.min(y, maxY)) };
  }, []);

  const showVideo = live && (peerVideo || Boolean(camera));
  useLayoutEffect(() => {
    const settle = () => setPosition((p) => {
      if (!p) return p;
      const next = inside(p.x, p.y);
      return next.x === p.x && next.y === p.y ? p : next;
    });
    settle();
    window.addEventListener("resize", settle);
    // The card also grows by itself, as when its list of devices arrives.
    const size = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(settle);
    if (card.current) size?.observe(card.current);
    return () => {
      window.removeEventListener("resize", settle);
      size?.disconnect();
    };
  }, [inside, showVideo, large, videoRequest, waiting, detached]);

  const startDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || (event.target as Element).closest("button")) return;
    const box = card.current!.getBoundingClientRect();
    const grab = { x: event.clientX - box.left, y: event.clientY - box.top };
    const target = event.currentTarget;
    target.setPointerCapture(event.pointerId);
    let latest = inside(box.left, box.top);
    const move = (e: PointerEvent) => {
      latest = inside(e.clientX - grab.x, e.clientY - grab.y);
      setPosition(latest);
    };
    const end = () => {
      target.removeEventListener("pointermove", move);
      target.removeEventListener("pointerup", end);
      target.removeEventListener("pointercancel", end);
      localStorage.setItem(POSITION_KEY, JSON.stringify(latest));
    };
    target.addEventListener("pointermove", move);
    target.addEventListener("pointerup", end);
    target.addEventListener("pointercancel", end);
  };

  if (typeof document === "undefined" || detached) return null;

  const status = incoming
    ? session.isVideo
      ? "Videollamada entrante"
      : "Llamada entrante"
    : failure
      ? "Llamada finalizada"
      : connected
        ? formatCallTime(seconds)
        : session.mode === "active"
          ? "Conectando..."
          : "Llamando...";
  const detail = failure || notice || (asking ? "Esperando a que acepte el video..." : null);

  const control = (label: string, icon: ReactNode, run: () => void, extra?: { off?: boolean; disabled?: boolean }) => (
    <button
      type="button"
      className="call-control"
      title={label}
      aria-label={label}
      data-off={extra?.off || undefined}
      disabled={extra?.disabled}
      onClick={run}
    >
      {icon}
    </button>
  );
  const arrow = (kind: "audio" | "camera", label: string) => (
    <button
      type="button"
      className="call-arrow"
      title={label}
      aria-label={label}
      aria-expanded={devices === kind}
      onClick={() => setDevices(devices === kind ? null : kind)}
    >
      <ChevronDown className="h-4 w-4" />
    </button>
  );
  const act = async (run: () => void | Promise<void>) => {
    if (busy) return;
    setBusy(true);
    try {
      await run();
    } finally {
      setBusy(false);
    }
  };

  const photo = (sizeClass: string) => (
    <div
      ref={halo}
      className="call-photo"
      data-state={failure ? "ended" : connected ? "talking" : "ringing"}
    >
      <Avatar
        name={session.peerName}
        seed={session.peerJid || session.peerName}
        hue={session.avatarHue ?? 205}
        avatarUrl={session.peerAvatarUrl}
        sizeClass={sizeClass}
      />
    </div>
  );

  return createPortal(
    <div
      ref={card}
      role="dialog"
      aria-label={`${session.isVideo ? "Videollamada" : "Llamada"} con ${session.peerName}`}
      className="call-card animate-modal-pop"
      data-large={(showVideo && large) || undefined}
      style={position ? { left: position.x, top: position.y } : { right: 20, top: 116 }}
      onContextMenu={(e) => e.preventDefault()}
    >
      <div className="call-head" onPointerDown={startDrag} title="Arrastra para mover">
        {!showVideo && photo("h-14 w-14")}
        <div className="min-w-0 flex-1">
          <h2>{session.peerName}</h2>
          <p className="call-status" role="status">
            {connected && <Lock className="h-3 w-3" aria-label="Cifrada de extremo a extremo" />}
            {status}
          </p>
          {live && (muted || peerMuted) && (
            <p className="call-muted">
              <MicOff className="h-3 w-3 flex-none" />
              {muted && peerMuted ? "Los dos en silencio" : muted ? "Tu micrófono está en silencio" : "La otra persona está en silencio"}
            </p>
          )}
        </div>
        {showVideo && control(large ? "Reducir" : "Ampliar", large ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />, () => setLarge(!large))}
        {live && callId && control("Sacar a una ventana aparte", <ExternalLink className="h-4 w-4" />, () => onDetach(true))}
      </div>

      {showVideo && (
        <div className="call-stage">
          <canvas
            ref={(node) => {
              canvas.current = node;
              if (screen.current) screen.current.canvas = node;
            }}
            hidden={!peerVideo}
            aria-label={`Video de ${session.peerName}`}
          />
          {!peerVideo && photo("h-20 w-20")}
          {camera && (
            <video
              className="call-self"
              ref={(node) => {
                if (node && node.srcObject !== camera.stream) {
                  node.srcObject = camera.stream;
                  void node.play().catch(() => {});
                }
              }}
              muted
              playsInline
              aria-label="Tu cámara"
            />
          )}
        </div>
      )}

      {detail && <p className="call-detail" role="alert">{detail}</p>}

      {waiting && (
        <div className="call-request" role="alertdialog" aria-label={`Otra llamada de ${waiting.peerName}`}>
          <p><strong>{waiting.peerName}</strong> te {waiting.isVideo ? "hace una videollamada" : "está llamando"}</p>
          <button type="button" disabled={busy} onClick={() => void act(onDecline)}>Rechazar</button>
          <button type="button" className="accept" disabled={busy} onClick={() => void act(onSwap)}>
            {incoming ? "Contestar esta" : "Colgar y contestar"}
          </button>
        </div>
      )}

      {videoRequest && live && (
        <div className="call-request">
          <p>Quiere pasar a videollamada</p>
          <button type="button" onClick={() => setVideoRequest(false)}>Ahora no</button>
          <button
            type="button"
            className="accept"
            disabled={cameraBusy}
            onClick={() => {
              setVideoRequest(false);
              void cameraOn(false);
            }}
          >
            Activar cámara
          </button>
        </div>
      )}

      {devices && live && <CallDevices key={devices} kind={devices} onCamera={changeCamera} onError={setNotice} />}

      {incoming ? (
        <div className="call-answers">
          <button type="button" className="reject" disabled={busy} aria-label="Rechazar llamada" onClick={() => void act(onRejectIncoming)}>
            <PhoneOff className="h-4 w-4" /> Rechazar
          </button>
          <button type="button" className="accept" disabled={busy} aria-label="Contestar llamada" onClick={() => void act(onAcceptIncoming)}>
            {session.isVideo ? <Video className="h-4 w-4" /> : <Phone className="h-4 w-4" />} Contestar
          </button>
        </div>
      ) : (
        <div className="call-controls">
          {live && (
            <>
              <div className="call-split">{control(
                muted ? "Activar micrófono" : "Silenciar micrófono",
                muted ? <MicOff className="h-5 w-5" /> : <Mic className="h-5 w-5" />,
                () => void toggleMute(),
                { off: muted, disabled: !callId }
              )}{arrow("audio", "Elegir micrófono y altavoz")}</div>
              <div className="call-split">{control(
                camera ? "Apagar cámara" : connected && !session.isVideo && !peerVideo ? "Pasar a videollamada" : "Activar cámara",
                camera ? <Video className="h-5 w-5" /> : <VideoOff className="h-5 w-5" />,
                () => void (camera ? cameraOff() : cameraOn(!session.isVideo && !peerVideo)),
                { disabled: cameraBusy || !connected }
              )}{arrow("camera", "Elegir cámara")}</div>
            </>
          )}
          <button type="button" className="call-hangup" disabled={busy} title={failure ? "Cerrar" : "Colgar"} aria-label={failure ? "Cerrar" : "Colgar"} onClick={() => void hangUp()}>
            <PhoneOff className="h-5 w-5" />
          </button>
        </div>
      )}
    </div>,
    document.body
  );
}
