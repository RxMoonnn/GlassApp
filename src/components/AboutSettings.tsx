import { useState } from "react";
import { version } from "../../package.json";
import { checkForUpdates, type UpdateCheck } from "../api";
import { SettingRow } from "./SettingRow";

export const APP_VERSION = version;

function describe(result: UpdateCheck | null, checking: boolean): string {
  if (checking) return "Buscando en GitHub...";
  if (!result) return "Consulta en GitHub si hay una versión más reciente.";
  if (result.state === "newer") return `Hay una versión nueva: ${result.latest}. Descarga el instalador y ábrelo con GlassApp cerrado.`;
  if (result.state === "current") return "Tienes la versión más reciente.";
  return "GitHub no muestra ninguna versión publicada. Si el repositorio es privado, entra en la página con tu cuenta.";
}

export function AboutSettings() {
  const [result, setResult] = useState<UpdateCheck | null>(null);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState("");

  const check = async () => {
    setChecking(true);
    setError("");
    setResult(null);
    try {
      setResult(await checkForUpdates());
    } catch (err) {
      setError(String(err));
    } finally {
      setChecking(false);
    }
  };

  return (
    <>
      <SettingRow title="Versión">
        <span className="text-sm" style={{ color: "var(--text-secondary)" }}>GlassApp {APP_VERSION}</span>
      </SettingRow>
      <SettingRow title="Actualizaciones" detail={describe(result, checking)}>
        <div className="flex shrink-0 gap-2" aria-live="polite">
          {result && result.state !== "current" && (
            <a href={result.url} target="_blank" rel="noopener noreferrer" className="btn-quiet">
              {result.state === "newer" ? "Descargar" : "Abrir GitHub"}
            </a>
          )}
          <button type="button" disabled={checking} onClick={() => void check()} className="btn-quiet">
            Buscar
          </button>
        </div>
      </SettingRow>
      {error && <p role="alert" className="py-3 text-[13px]" style={{ color: "var(--danger)" }}>{error}</p>}
    </>
  );
}
