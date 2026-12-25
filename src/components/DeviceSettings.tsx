import { invoke } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";
import { isTauriEnv } from "../api";
import { PasswordSettings } from "./PasswordSettings";
import { SettingRow } from "./SettingRow";
import { Switch } from "./Switch";
import {
  type AudioDevices,
  type Device,
  chooseAudioDevice,
  getAudioDevices,
  getCameras,
  saveCamera,
  savedCamera,
} from "../utils/devices";
import { areNotificationsEnabled, setNotificationsEnabled } from "../utils/notifications";

export type DeviceSection = "notifications" | "privacy" | "audio" | "device";

type DesktopOptions = { tray: boolean; call_popup: boolean; startup: boolean | null; storage: number };

export function DeviceSettings({ section }: { section: DeviceSection }) {
  const [desktop, setDesktop] = useState<DesktopOptions>();
  const [audio, setAudio] = useState<AudioDevices>();
  const [cameras, setCameras] = useState<Device[] | null>(null);
  const [camera, setCamera] = useState(savedCamera);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [privacy, setPrivacy] = useState(() => localStorage.getItem("glassapp.privacy") === "1");
  const [notifications, setNotifications] = useState(areNotificationsEnabled);

  useEffect(() => {
    if (section === "audio") void getCameras().then(setCameras).catch(() => setCameras([]));
  }, [section]);

  useEffect(() => {
    if (!isTauriEnv()) return;
    void invoke<DesktopOptions>("desktop_options").then(setDesktop)
      .catch(() => setError("No se pudieron consultar las opciones del equipo."));
    void getAudioDevices().then(setAudio)
      .catch(() => setError("No se pudieron consultar los dispositivos de audio."));
  }, []);

  async function changeDesktop(option: "tray" | "startup", enabled: boolean) {
    setBusy(true);
    setError("");
    try {
      await invoke("set_desktop_option", { option, enabled });
      setDesktop(prev => prev && { ...prev, [option]: enabled });
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  }

  async function toggleCallPopup(enabled: boolean) {
    setBusy(true);
    setError("");
    try {
      await invoke("set_call_popup", { enabled });
      setDesktop(prev => prev && { ...prev, call_popup: enabled });
    } catch {
      setError("No se pudo guardar el cambio.");
    } finally {
      setBusy(false);
    }
  }

  async function choose(key: "input" | "output", id: string) {
    setBusy(true);
    setError("");
    try {
      await chooseAudioDevice(key, id);
      setAudio(prev => prev && { ...prev, [key]: id });
    } catch {
      setError("No se pudo usar ese dispositivo.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      {section === "notifications" && (
        <SettingRow title="Notificaciones de Windows" detail="Avisan de cada mensaje nuevo. Un clic abre el chat.">
          <Switch
            label="Notificaciones de Windows"
            checked={notifications}
            onChange={() => {
              setNotificationsEnabled(!notifications);
              setNotifications(!notifications);
            }}
          />
        </SettingRow>
      )}
      {section === "notifications" && desktop && (
        <SettingRow
          title="Ventana emergente de llamadas"
          detail="Una ventana pequeña para contestar o rechazar cuando GlassApp no está al frente."
        >
          <Switch
            label="Ventana emergente de llamadas"
            checked={desktop.call_popup}
            disabled={busy}
            onChange={() => void toggleCallPopup(!desktop.call_popup)}
          />
        </SettingRow>
      )}
      {section === "privacy" && (
        <SettingRow
          title="Ocultar al perder el foco"
          detail="Tapa la ventana cuando cambias de aplicación y oculta el contenido de las notificaciones."
        >
          <Switch
            label="Ocultar al perder el foco"
            checked={privacy}
            onChange={() => {
              localStorage.setItem("glassapp.privacy", privacy ? "0" : "1");
              setPrivacy(!privacy);
            }}
          />
        </SettingRow>
      )}
      {section === "privacy" && <PasswordSettings />}
      {section === "audio" && audio && (
        <>
          {(["input", "output"] as const).map((key) => {
            const devices = key === "input" ? audio.inputs : audio.outputs;
            const selected = audio[key] ?? "";
            const label = key === "input" ? "Micrófono" : "Altavoz";
            return (
              <SettingRow key={key} title={label} detail="También cambia la llamada en curso.">
                <select
                  aria-label={label}
                  disabled={busy}
                  className="h-11 w-64 rounded-xl px-3 text-sm"
                  style={{ background: "var(--input-bg)", color: "var(--text-primary)" }}
                  value={selected}
                  onChange={(e) => void choose(key, e.target.value)}
                >
                  <option className="text-black" value="">Predeterminado del sistema</option>
                  {selected && !devices.some(([id]) => id === selected) && (
                    <option className="text-black" value={selected}>Dispositivo desconectado</option>
                  )}
                  {devices.map(([id, name]) => (
                    <option className="text-black" key={id} value={id}>{name}</option>
                  ))}
                </select>
              </SettingRow>
            );
          })}
        </>
      )}
      {section === "audio" && cameras && (
        <SettingRow title="Cámara" detail={cameras.length ? "Se usa al activar el video de una llamada." : "No se encontró ninguna cámara."}>
          <select
            aria-label="Cámara"
            className="h-11 w-64 rounded-xl px-3 text-sm"
            style={{ background: "var(--input-bg)", color: "var(--text-primary)" }}
            value={camera}
            onChange={(e) => {
              saveCamera(e.target.value);
              setCamera(e.target.value);
            }}
          >
            <option className="text-black" value="">Predeterminada del sistema</option>
            {camera && !cameras.some(([id]) => id === camera) && (
              <option className="text-black" value={camera}>Cámara desconectada</option>
            )}
            {cameras.map(([id, name]) => (
              <option className="text-black" key={id} value={id}>{name}</option>
            ))}
          </select>
        </SettingRow>
      )}
      {section === "device" && desktop && (
        <>
          <SettingRow title="Seguir en la bandeja" detail="Al cerrar la ventana, la aplicación sigue abierta en segundo plano.">
            <Switch
              label="Seguir en la bandeja"
              checked={desktop.tray}
              disabled={busy}
              onChange={() => void changeDesktop("tray", !desktop.tray)}
            />
          </SettingRow>
          {desktop.startup !== null && (
            <SettingRow title="Abrir al iniciar Windows">
              <Switch
                label="Abrir al iniciar Windows"
                checked={desktop.startup}
                disabled={busy}
                onChange={() => void changeDesktop("startup", !desktop.startup)}
              />
            </SettingRow>
          )}
          <SettingRow title="Historial local" detail="Se guarda solo en este equipo.">
            <span className="text-sm" style={{ color: "var(--text-secondary)" }}>
              {(desktop.storage / 1048576).toLocaleString("es", { maximumFractionDigits: 1 })} MiB
            </span>
          </SettingRow>
        </>
      )}
      {(section === "audio" ? !audio : section === "device" && !desktop) && !error && (
        <p className="border-t py-3.5 text-[13px]" style={{ borderColor: "var(--divider-color)", color: "var(--text-secondary)" }}>
          Estas opciones aparecen en la aplicación instalada.
        </p>
      )}
      {error && <p role="alert" className="py-3 text-[13px]" style={{ color: "var(--danger)" }}>{error}</p>}
    </>
  );
}
