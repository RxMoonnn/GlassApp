const KEY = "glassapp.look";

/** The call window has no settings of its own: it copies the look the main window last showed. */
export function saveLook(): void {
  const { theme, ui, accent, motion, look } = document.documentElement.dataset;
  try {
    localStorage.setItem(KEY, JSON.stringify({ theme, ui, accent, motion, look }));
  } catch {
    // A full storage only leaves the call window with its previous look.
  }
}

export function applySavedLook(): void {
  const el = document.documentElement;
  let saved: Record<string, unknown> = {};
  try {
    saved = JSON.parse(localStorage.getItem(KEY) ?? "{}") ?? {};
  } catch {
    // fall back to the defaults below
  }
  const defaults = { theme: "dark", ui: "flat", accent: "ink", motion: "full", look: "renglones" };
  for (const [name, fallback] of Object.entries(defaults)) {
    const value = saved[name];
    el.dataset[name] = typeof value === "string" ? value : fallback;
  }
}
