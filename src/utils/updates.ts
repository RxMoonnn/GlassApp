import { checkForUpdates, type UpdateCheck } from "../api";

const ENABLED_KEY = "glassapp.updateCheck";
const DISMISSED_KEY = "glassapp.updateDismissed";
const CHANGED = "glassapp:update";
export const UPDATE_INTERVAL = 12 * 60 * 60_000;

let found: UpdateCheck | null = null;

export function updateChecksEnabled(): boolean {
  return localStorage.getItem(ENABLED_KEY) !== "0";
}

export function setUpdateChecksEnabled(enabled: boolean): void {
  localStorage.setItem(ENABLED_KEY, enabled ? "1" : "0");
}

/** The newer version found since GlassApp opened, if any. */
export function foundUpdate(): UpdateCheck | null {
  return found;
}

export function onUpdateFound(listener: () => void): () => void {
  window.addEventListener(CHANGED, listener);
  return () => window.removeEventListener(CHANGED, listener);
}

export async function lookForUpdate(): Promise<UpdateCheck> {
  const result = await checkForUpdates();
  found = result.state === "newer" ? result : null;
  window.dispatchEvent(new Event(CHANGED));
  return result;
}

/** "Ahora no" hides the notice of that version only. */
export function dismissUpdate(version: string): void {
  localStorage.setItem(DISMISSED_KEY, version);
}

export function isDismissed(version: string | null): boolean {
  return localStorage.getItem(DISMISSED_KEY) === version;
}
