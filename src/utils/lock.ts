import type { VaultState } from "../api";

const AUTO_KEY = "glassapp.autoLock";
export const AUTO_LOCK_MINUTES = [5, 15, 60];

/** Whether the password screen covers the app. The app stays loaded behind it so calls and
 *  notifications keep working. */
export function isLocked(): boolean {
  return document.documentElement.hasAttribute("data-locked");
}

export function markLocked(state: VaultState): void {
  document.documentElement.toggleAttribute("data-locked", state.phase === "locked");
}

/** Minutes without use before locking. 0 means never. */
export function autoLockMinutes(): number {
  const saved = Number(localStorage.getItem(AUTO_KEY));
  return AUTO_LOCK_MINUTES.includes(saved) ? saved : 0;
}

export function saveAutoLock(minutes: number): void {
  localStorage.setItem(AUTO_KEY, String(minutes));
}
