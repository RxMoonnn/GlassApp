/** Text the backend gave for a failure, or `fallback` when it gave none. */
export function errorText(err: unknown, fallback: string): string {
  const text = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  return text.trim() || fallback;
}

/** Shows a short message to the user from anywhere (see NoticeToast). */
export function notify(message: string) {
  window.dispatchEvent(new CustomEvent("glassapp:notice", { detail: message }));
}
