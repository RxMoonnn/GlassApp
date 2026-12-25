import { invoke } from "@tauri-apps/api/core";
import { isTauriEnv } from "../api";

/** [identifier, name] */
export type Device = [string, string];

export interface AudioDevices {
  inputs: Device[];
  outputs: Device[];
  input: string | null;
  output: string | null;
}

const CAMERA_KEY = "glassapp.camera";

const demo: AudioDevices = {
  inputs: [["mic-1", "Micrófono integrado"], ["mic-2", "Auriculares"]],
  outputs: [["out-1", "Altavoces"], ["out-2", "Auriculares"]],
  input: null,
  output: null,
};

export async function getAudioDevices(): Promise<AudioDevices> {
  return isTauriEnv() ? invoke<AudioDevices>("audio_options") : { ...demo };
}

/** Saves the choice and moves the call in progress to it. "" is the system's default. */
export async function chooseAudioDevice(key: "input" | "output", id: string): Promise<void> {
  if (!isTauriEnv()) {
    demo[key] = id;
    return;
  }
  await invoke("select_audio_device", { input: key === "input", id });
}

export function savedCamera(): string {
  return localStorage.getItem(CAMERA_KEY) ?? "";
}

export function saveCamera(id: string): void {
  localStorage.setItem(CAMERA_KEY, id);
}

/** Cameras have no name until the camera has been allowed once. */
export async function getCameras(): Promise<Device[]> {
  const devices = (await navigator.mediaDevices?.enumerateDevices?.()) ?? [];
  return devices
    .filter((d) => d.kind === "videoinput" && d.deviceId)
    .map((d, i) => [d.deviceId, d.label || `Cámara ${i + 1}`]);
}
