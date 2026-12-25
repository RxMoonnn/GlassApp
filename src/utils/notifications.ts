const KEY = "glassapp.notifications";

export function areNotificationsEnabled(): boolean {
  return localStorage.getItem(KEY) !== "0";
}

export function setNotificationsEnabled(enabled: boolean): void {
  localStorage.setItem(KEY, enabled ? "1" : "0");
}
