import { getCurrentWindow } from "@tauri-apps/api/window";
import { useEffect, useState } from "react";
import { isTauriEnv } from "../api";

const run = (action: (win: ReturnType<typeof getCurrentWindow>) => Promise<void>) => {
  if (isTauriEnv()) void action(getCurrentWindow()).catch((err) => console.error("Window action failed:", err));
};

/** Replaces the Windows title bar: an empty strip to drag, with three quiet buttons. */
export function TitleBar() {
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    if (!isTauriEnv()) return;
    const win = getCurrentWindow();
    let stop: (() => void) | null = null;
    let gone = false;
    const sync = () => void win.isMaximized().then((v) => !gone && setMaximized(v)).catch(() => {});
    sync();
    void win.onResized(sync).then((unlisten) => {
      if (gone) unlisten();
      else stop = unlisten;
    }).catch(() => {});
    return () => {
      gone = true;
      stop?.();
    };
  }, []);

  return (
    <header className="title-bar" data-tauri-drag-region>
      <button type="button" aria-label="Minimizar" title="Minimizar" onClick={() => run((w) => w.minimize())}>
        <svg viewBox="0 0 10 10" aria-hidden="true"><path d="M0.5 5H9.5" /></svg>
      </button>
      <button
        type="button"
        aria-label={maximized ? "Restaurar" : "Maximizar"}
        title={maximized ? "Restaurar" : "Maximizar"}
        onClick={() => run((w) => w.toggleMaximize())}
      >
        <svg viewBox="0 0 10 10" aria-hidden="true">
          {maximized ? (
            <path d="M2.5 2.5V2A1.5 1.5 0 0 1 4 .5H8A1.5 1.5 0 0 1 9.5 2V6A1.5 1.5 0 0 1 8 7.5H7.5M2 2.5H6A1.5 1.5 0 0 1 7.5 4V8A1.5 1.5 0 0 1 6 9.5H2A1.5 1.5 0 0 1 .5 8V4A1.5 1.5 0 0 1 2 2.5Z" />
          ) : (
            <rect x="0.5" y="0.5" width="9" height="9" rx="1.8" />
          )}
        </svg>
      </button>
      <button type="button" className="close" aria-label="Cerrar" title="Cerrar" onClick={() => run((w) => w.close())}>
        <svg viewBox="0 0 10 10" aria-hidden="true"><path d="M0.8 0.8L9.2 9.2M9.2 0.8L0.8 9.2" /></svg>
      </button>
    </header>
  );
}
