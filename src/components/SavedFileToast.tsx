import { Check, FolderOpen } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { describeSavedPath, openSavedFile } from "../utils/savedFiles";

/**
 * Tells the user where a downloaded file was saved, wherever the download started
 * (chat, contact info or image viewer), with a button to show it in its folder.
 */
export function SavedFileToast() {
  const [path, setPath] = useState<string | null>(null);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    const onSaved = (e: Event) => {
      const detail = (e as CustomEvent<{ path?: string }>).detail;
      if (!detail?.path) return;
      setPath(detail.path);
      if (timerRef.current) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setPath(null), 7000);
    };
    window.addEventListener("glassapp:file-saved", onSaved);
    return () => {
      window.removeEventListener("glassapp:file-saved", onSaved);
      if (timerRef.current) window.clearTimeout(timerRef.current);
    };
  }, []);

  if (!path) return null;
  const { folder, name } = describeSavedPath(path);

  return createPortal(
    <div className="pointer-events-none fixed right-0 bottom-24 left-0 z-[300] flex justify-center px-6">
      <div
        role="status"
        className="liquid-glass-panel pointer-events-auto flex max-w-[560px] items-center gap-3 rounded-2xl px-4 py-2.5 shadow-xl"
      >
        <Check className="h-4 w-4 shrink-0" style={{ color: "var(--accent-green)" }} />
        <div className="min-w-0">
          <p className="truncate text-[13px] font-semibold" style={{ color: "var(--text-primary)" }}>
            {folder ? `Guardado en ${folder}` : "Guardado"}
          </p>
          <p className="truncate text-[11.5px]" style={{ color: "var(--text-secondary)" }} title={path}>
            {name}
          </p>
        </div>
        <button
          type="button"
          onClick={() => {
            void openSavedFile(path, true).catch(() => {});
            setPath(null);
          }}
          className="flex shrink-0 cursor-pointer items-center gap-1.5 rounded-full px-3 py-1.5 text-[12px] font-semibold"
          style={{ background: "var(--surface-active)", color: "var(--text-primary)" }}
        >
          <FolderOpen className="h-3.5 w-3.5" />
          Mostrar en carpeta
        </button>
      </div>
    </div>,
    document.body
  );
}
