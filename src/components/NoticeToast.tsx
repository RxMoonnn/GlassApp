import { Info } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

/** Short messages shown with `notify`, such as a change WhatsApp did not accept. */
export function NoticeToast() {
  const [message, setMessage] = useState<string | null>(null);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    const onNotice = (e: Event) => {
      setMessage((e as CustomEvent<string>).detail);
      if (timerRef.current) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setMessage(null), 7000);
    };
    window.addEventListener("glassapp:notice", onNotice);
    return () => {
      window.removeEventListener("glassapp:notice", onNotice);
      if (timerRef.current) window.clearTimeout(timerRef.current);
    };
  }, []);

  if (!message) return null;
  return createPortal(
    <div className="pointer-events-none fixed right-0 bottom-24 left-0 z-[300] flex justify-center px-6">
      <div
        role="alert"
        onClick={() => setMessage(null)}
        className="liquid-glass-panel pointer-events-auto flex max-w-[560px] cursor-pointer items-center gap-3 rounded-2xl px-4 py-2.5 shadow-xl"
      >
        <Info className="h-4 w-4 shrink-0" style={{ color: "var(--accent-blue)" }} />
        <p className="text-[13px] font-medium" style={{ color: "var(--text-primary)" }}>
          {message}
        </p>
      </div>
    </div>,
    document.body
  );
}
