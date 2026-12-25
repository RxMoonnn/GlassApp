import { Check } from "lucide-react";
import { useEffect, useState } from "react";
import {
  type AudioDevices,
  type Device,
  chooseAudioDevice,
  getAudioDevices,
  getCameras,
  savedCamera,
} from "../utils/devices";
import { errorText } from "../utils/notice";

interface Props {
  kind: "audio" | "camera";
  onCamera: (id: string) => Promise<void>;
  onError: (message: string) => void;
}

/** The devices of the call in progress. A choice takes effect at once and is kept for the next. */
export function CallDevices({ kind, onCamera, onError }: Props) {
  const [audio, setAudio] = useState<AudioDevices | null>(null);
  const [cameras, setCameras] = useState<Device[] | null>(null);
  const [camera, setCamera] = useState(savedCamera);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let gone = false;
    const load = kind === "audio"
      ? getAudioDevices().then((v) => { if (!gone) setAudio(v); })
      : getCameras().then((v) => { if (!gone) setCameras(v); });
    load.catch(() => { if (!gone) onError("No se pudieron consultar los dispositivos."); });
    return () => {
      gone = true;
    };
    // Read once each time it opens.
  }, [kind]);

  const pick = async (run: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    try {
      await run();
    } catch (err) {
      onError(errorText(err, "No se pudo usar ese dispositivo."));
    } finally {
      setBusy(false);
    }
  };

  const list = (title: string, devices: Device[], selected: string, choose: (id: string) => Promise<void>) => (
    <div role="radiogroup" aria-label={title}>
      <h3>{title}</h3>
      {[["", "Predeterminado del sistema"] as Device, ...devices].map(([id, name]) => (
        <button
          key={id}
          type="button"
          role="radio"
          aria-checked={selected === id}
          disabled={busy}
          title={name}
          onClick={() => void pick(() => choose(id))}
        >
          <span>{name}</span>
          {selected === id && <Check className="h-4 w-4 flex-none" />}
        </button>
      ))}
    </div>
  );

  const chooseAudio = (key: "input" | "output") => async (id: string) => {
    await chooseAudioDevice(key, id);
    setAudio((prev) => prev && { ...prev, [key]: id });
  };

  return (
    <div className="call-devices">
      {kind === "audio" && audio && (
        <>
          {list("Micrófono", audio.inputs, audio.input ?? "", chooseAudio("input"))}
          {list("Altavoz", audio.outputs, audio.output ?? "", chooseAudio("output"))}
        </>
      )}
      {kind === "camera" && cameras &&
        list("Cámara", cameras, camera, async (id) => {
          await onCamera(id);
          setCamera(id);
        })}
      {!(kind === "audio" ? audio : cameras) && <p>Buscando dispositivos...</p>}
    </div>
  );
}
