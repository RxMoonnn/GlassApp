import { Download } from "lucide-react";
import { useEffect, useState } from "react";
import {
  UPDATE_INTERVAL, dismissUpdate, foundUpdate, isDismissed, lookForUpdate, onUpdateFound, updateChecksEnabled,
} from "../utils/updates";

/** Looks for a new version shortly after opening and twice a day, and says so once per version. */
export function UpdateNotice() {
  const [update, setUpdate] = useState(foundUpdate);
  const [closed, setClosed] = useState(false);

  useEffect(() => {
    const look = () => {
      // Without internet or published versions there is nothing to say.
      if (updateChecksEnabled()) void lookForUpdate().catch(() => {});
    };
    const stop = onUpdateFound(() => setUpdate(foundUpdate()));
    const first = window.setTimeout(look, 8000);
    const timer = window.setInterval(look, UPDATE_INTERVAL);
    return () => {
      stop();
      window.clearTimeout(first);
      window.clearInterval(timer);
    };
  }, []);

  if (!update?.latest || closed || isDismissed(update.latest)) return null;
  const version = update.latest;
  return (
    <aside role="status" aria-label="Actualización disponible" className="update-notice">
      <Download className="h-5 w-5 shrink-0" style={{ color: "var(--accent-blue)" }} aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <h2>GlassApp {version} está disponible</h2>
        <p>Descarga el instalador y ábrelo. Tus chats se conservan.</p>
        <div className="update-notice-actions">
          <a href={update.url} target="_blank" rel="noopener noreferrer" className="btn-quiet" onClick={() => setClosed(true)}>
            Descargar
          </a>
          <button
            type="button"
            className="btn-text"
            onClick={() => {
              dismissUpdate(version);
              setClosed(true);
            }}
          >
            Ahora no
          </button>
        </div>
      </div>
    </aside>
  );
}
