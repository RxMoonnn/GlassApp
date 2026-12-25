import { type ReactNode, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { type VaultState, followVault, lockVault } from "../api";
import { autoLockMinutes, markLocked } from "../utils/lock";
import { applySavedLook } from "../utils/look";
import { LockScreen } from "./LockScreen";

const ACTIVITY = ["pointerdown", "pointermove", "keydown", "wheel"] as const;

/** Keeps the app out until the saved chats are open, and covers it while it is locked. */
export function Gate({ children }: { children: ReactNode }) {
  const [state, setState] = useState<VaultState | null>(null);
  const opened = useRef(false);
  if (state?.phase === "ready") opened.current = true;

  useEffect(() => {
    applySavedLook();
    let stop: (() => void) | undefined;
    let gone = false;
    let locked = false;
    void followVault((next) => {
      if (gone) return;
      markLocked(next);
      if (next.phase === "locked") {
        // Nothing keeps playing behind the password.
        document.querySelectorAll<HTMLMediaElement>("audio, video").forEach((el) => {
          if (!el.srcObject) el.pause();
        });
      }
      setState(next);
      // The open chat is up to date again, as when coming back to the window.
      if (locked && next.phase === "ready") window.dispatchEvent(new Event("focus"));
      locked = next.phase === "locked";
    })
      .then((unlisten) => (gone ? unlisten() : (stop = unlisten)))
      .catch((err) => setState({ phase: "failed", error: String(err), has_password: false, encrypted: false }));
    return () => {
      gone = true;
      stop?.();
    };
  }, []);

  const canLock = state?.phase === "ready" && state.has_password;
  useEffect(() => {
    if (!canLock) return;
    let last = Date.now();
    const lock = () => void lockVault().catch((err) => console.error("Could not lock:", err));
    const touch = () => { last = Date.now(); };
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "l") {
        e.preventDefault();
        lock();
      }
    };
    const timer = window.setInterval(() => {
      const minutes = autoLockMinutes();
      if (minutes && Date.now() - last >= minutes * 60_000) lock();
    }, 10_000);
    for (const name of ACTIVITY) window.addEventListener(name, touch, { capture: true, passive: true });
    window.addEventListener("keydown", onKey);
    return () => {
      window.clearInterval(timer);
      for (const name of ACTIVITY) window.removeEventListener(name, touch, { capture: true });
      window.removeEventListener("keydown", onKey);
    };
  }, [canLock]);

  if (!state) return null;
  return (
    <>
      {opened.current && children}
      {state.phase !== "ready" && createPortal(<LockScreen state={state} />, document.body)}
    </>
  );
}
