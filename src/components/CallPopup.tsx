import { AppWindow, Mic, MicOff, Phone, PhoneOff, Video, X } from "lucide-react";
import { useEffect, useState } from "react";
import { answerCallPopup, callWindowAction, followCallWindow } from "../api";
import type { CallWindowState } from "../types";
import { formatCallTime, useCallSeconds } from "../utils/callTime";
import { Avatar } from "./Avatar";

/** The small window: answers a call behind other windows, and controls the one in progress. */
export function CallPopup() {
  const [call, setCall] = useState<CallWindowState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const seconds = useCallSeconds(call?.connected_at);
  const hidden = localStorage.getItem("glassapp.privacy") === "1";
  // Someone else calling takes the window until that is settled.
  const waiting = call?.waiting;
  const who = waiting ?? call;
  const name = hidden ? "GlassApp" : who?.peer_name ?? "";

  useEffect(() => {
    let stop: (() => void) | undefined;
    let gone = false;
    void followCallWindow((next) => {
      setCall(next);
      setBusy(false);
      setError("");
    })
      .then((unlisten) => (gone ? unlisten() : (stop = unlisten)))
      .catch(() => {});
    return () => {
      gone = true;
      stop?.();
    };
  }, []);

  const run = async (action: () => Promise<void>, wait = true) => {
    if (busy) return;
    setBusy(wait);
    try {
      await action();
    } catch (err) {
      setError(String(err));
      setBusy(false);
    }
  };

  if (!call) return <main className="call-popup" />;
  const status = waiting
    ? `Te ${waiting.is_video ? "hace una videollamada" : "llama"} durante la otra llamada`
    : !call.ongoing
    ? call.is_video ? "Videollamada entrante" : "Llamada de voz entrante"
    : call.connected_at
      ? `${formatCallTime(seconds)}${call.muted ? " · En silencio" : ""}`
      : "Conectando...";
  return (
    <main
      className="call-popup"
      role={call.ongoing && !waiting ? "group" : "alertdialog"}
      aria-label={call.ongoing && !waiting ? "Llamada en curso" : "Llamada entrante"}
      onContextMenu={(e) => e.preventDefault()}
    >
      <div className="call-popup-who" data-tauri-drag-region="deep">
        <div className="call-photo" data-state={call.connected_at && !waiting ? "talking" : "ringing"}>
          <Avatar
            name={name}
            seed={hidden ? undefined : who?.peer_jid}
            avatarUrl={hidden ? null : who?.peer_avatar_url}
            sizeClass="h-12 w-12"
          />
        </div>
        <div className="min-w-0 flex-1">
          <h1>{name}</h1>
          <p>{error || status}</p>
        </div>
        {call.ongoing ? (
          <button type="button" className="call-popup-close" aria-label="Volver a GlassApp" title="Volver a GlassApp" onClick={() => void run(() => callWindowAction("open"), false)}>
            <AppWindow className="h-4 w-4" />
          </button>
        ) : (
          <button type="button" className="call-popup-close" aria-label="Ocultar este aviso" title="Ocultar este aviso" onClick={() => void run(() => answerCallPopup(call.call_id, null))}>
            <X className="h-4 w-4" />
          </button>
        )}
      </div>
      {waiting ? (
        <div className="call-popup-actions">
          <button type="button" className="reject" disabled={busy} onClick={() => void run(() => callWindowAction("decline"))}>
            <PhoneOff className="h-4 w-4" /> Rechazar
          </button>
          <button type="button" className="accept" disabled={busy} onClick={() => void run(() => callWindowAction("swap"))}>
            <Phone className="h-4 w-4 flex-none" /> Colgar y contestar
          </button>
        </div>
      ) : call.ongoing ? (
        <div className="call-popup-actions">
          <button type="button" className="quiet" aria-pressed={call.muted} onClick={() => void run(() => callWindowAction("mute"), false)}>
            {call.muted ? <MicOff className="h-4 w-4" /> : <Mic className="h-4 w-4" />}
            {call.muted ? "Activar micrófono" : "Silenciar"}
          </button>
          <button type="button" className="reject" disabled={busy} onClick={() => void run(() => callWindowAction("hangup"))}>
            <PhoneOff className="h-4 w-4" /> Colgar
          </button>
        </div>
      ) : (
        <div className="call-popup-actions">
          <button type="button" className="reject" disabled={busy} onClick={() => void run(() => answerCallPopup(call.call_id, false))}>
            <PhoneOff className="h-4 w-4" /> Rechazar
          </button>
          <button type="button" className="accept" disabled={busy} onClick={() => void run(() => answerCallPopup(call.call_id, true))}>
            {call.is_video ? <Video className="h-4 w-4" /> : <Phone className="h-4 w-4" />} Contestar
          </button>
        </div>
      )}
    </main>
  );
}
