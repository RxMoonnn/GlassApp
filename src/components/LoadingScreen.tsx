import { Lock } from "lucide-react";
import { useEffect, useState } from "react";
import type { CatchUpPayload } from "../types";
import { Logo } from "./Logo";

interface LoadingScreenProps {
  connected: boolean;
  catchUp: CatchUpPayload | null;
  onEnter: () => void;
}

/** Shown on opening while WhatsApp hands over what arrived when GlassApp was closed. */
export function LoadingScreen({ connected, catchUp, onEnter }: LoadingScreenProps) {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    setSlow(false);
    const timer = window.setTimeout(() => setSlow(true), 7000);
    return () => window.clearTimeout(timer);
  }, [connected]);

  const known = connected && catchUp && catchUp.total > 0;
  const percent = known ? Math.min(100, Math.round((catchUp.handled / catchUp.total) * 100)) : null;

  return (
    <main className="loading-screen" role="status">
      <div className="loading-card">
        <Logo size={76} />
        <h1>{connected ? "Cargando tus chats" : "Conectando con WhatsApp"}</h1>
        <div
          className="loading-track"
          data-moving={percent === null || undefined}
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent ?? undefined}
        >
          <span style={percent === null ? undefined : { width: `${percent}%` }} />
        </div>
        <p className="loading-detail">
          {known
            ? `${percent} % · ${Math.min(catchUp.handled, catchUp.total).toLocaleString("es")} de ${catchUp.total.toLocaleString("es")} novedades`
            : slow && !connected
              ? "Está tardando más de lo normal. Revisa tu conexión a internet."
              : "Un momento"}
        </p>
        {slow && connected && (
          <button type="button" className="btn-text" onClick={onEnter}>Entrar ya</button>
        )}
      </div>
      <p className="loading-lock"><Lock className="h-3 w-3" /> Cifrado de extremo a extremo</p>
    </main>
  );
}
