import { invoke } from "@tauri-apps/api/core";
import { isTauriEnv } from "../api";

const STORAGE_KEY = "glassapp.savedFiles";

function readMap(): Record<string, string> {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}") as Record<string, string>;
  } catch {
    return {};
  }
}

function writeMap(map: Record<string, string>) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Storage full: the file is still saved, only the "already downloaded" mark is lost.
  }
}

/** Where a message's file was saved on this PC, if it was. */
export function getSavedPath(key: string): string | null {
  return readMap()[key] ?? null;
}

export function forgetSavedPath(key: string) {
  const map = readMap();
  delete map[key];
  writeMap(map);
}

/** Folder and file name of a saved path, for showing to the user. */
export function describeSavedPath(path: string): { folder: string; name: string } {
  const parts = path.split(/[\\/]/);
  const name = parts.pop() || path;
  return { folder: parts.pop() || "", name };
}

/**
 * Asks where to save a file and returns its full path, or null when the user cancels. `key`
 * (usually the message id) remembers it so the message can show it was already saved.
 */
export async function saveFileAs(
  dataUrl: string,
  fileName: string,
  key?: string
): Promise<string | null> {
  if (!isTauriEnv()) {
    const link = document.createElement("a");
    link.href = dataUrl;
    link.download = fileName;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    return fileName;
  }
  const path = await invoke<string | null>("save_file_as", { dataUrl, fileName });
  if (!path) return null;
  if (key) {
    const map = readMap();
    map[key] = path;
    writeMap(map);
  }
  window.dispatchEvent(new CustomEvent("glassapp:file-saved", { detail: { key, path } }));
  return path;
}

export async function savedFileExists(path: string): Promise<boolean> {
  if (!isTauriEnv()) return false;
  return invoke<boolean>("path_exists", { path });
}

/** Opens the file with its default app, or shows it selected in its folder. */
export async function openSavedFile(path: string, reveal = false): Promise<void> {
  await invoke("open_saved_file", { path, reveal });
}
