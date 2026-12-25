import { Eye, EyeOff } from "lucide-react";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { type VaultState, resetVault, unlockVault } from "../api";
import { errorText } from "../utils/notice";
import { Logo } from "./Logo";
import { TitleBar } from "./TitleBar";

/** What is on screen until the saved chats are open: the password, a wait or a failure. */
export function LockScreen({ state }: { state: VaultState }) {
  const [password, setPassword] = useState("");
  const [shown, setShown] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [forgot, setForgot] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const screen = useRef<HTMLDivElement>(null);
  const locked = state.phase === "locked";

  useEffect(() => {
    if (locked && !busy && !forgot) input.current?.focus();
  }, [locked, busy, forgot]);

  // The shortcuts of the app behind must not run from here.
  useEffect(() => {
    const el = screen.current;
    const stop = (e: Event) => e.stopPropagation();
    el?.addEventListener("keydown", stop);
    return () => el?.removeEventListener("keydown", stop);
  }, []);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || !password) return;
    setBusy(true);
    setError("");
    try {
      await unlockVault(password);
    } catch (err) {
      setError(errorText(err, "No se pudo abrir GlassApp."));
    } finally {
      setPassword("");
      setBusy(false);
    }
  };

  const reset = async () => {
    setBusy(true);
    try {
      await resetVault();
    } catch (err) {
      setError(errorText(err, "No se pudo borrar el historial."));
      setBusy(false);
    }
  };

  const erase = (
    <div className="lock-form" role="group" aria-label="Empezar de cero">
      <p>
        Se borran de este equipo los chats guardados y la sesión, y no se pueden recuperar. En tu
        teléfono no se borra nada. Después vuelves a vincular con el código QR.
      </p>
      <button type="button" className="btn-danger" disabled={busy} onClick={() => void reset()}>
        Borrar y empezar de cero
      </button>
      <button type="button" className="btn-text" disabled={busy} onClick={() => setForgot(false)}>Volver</button>
    </div>
  );

  return (
    <div ref={screen} className="lock-screen">
      <TitleBar />
      <main className="loading-screen">
        <div className="loading-card">
          <Logo size={76} />
          {locked ? (
            <>
              <h1>{forgot ? "¿Olvidaste la contraseña?" : "GlassApp está bloqueada"}</h1>
              {forgot ? erase : (
                <form className="lock-form" onSubmit={(e) => void submit(e)}>
                  <div className="lock-field">
                    <input
                      ref={input}
                      type={shown ? "text" : "password"}
                      aria-label="Contraseña"
                      placeholder="Contraseña"
                      autoComplete="off"
                      spellCheck={false}
                      value={password}
                      disabled={busy}
                      onChange={(e) => setPassword(e.target.value)}
                    />
                    <button type="button" aria-label={shown ? "Ocultar contraseña" : "Mostrar contraseña"} onClick={() => setShown(!shown)}>
                      {shown ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                    </button>
                  </div>
                  <button type="submit" className="btn-primary" disabled={busy || !password}>
                    {busy ? "Abriendo..." : "Desbloquear"}
                  </button>
                  <button type="button" className="btn-text" disabled={busy} onClick={() => { setError(""); setForgot(true); }}>
                    Olvidé la contraseña
                  </button>
                </form>
              )}
            </>
          ) : state.phase === "failed" ? (
            <>
              <h1>No se pudo abrir tu historial</h1>
              {forgot ? erase : (
                <div className="lock-form">
                  <p>{state.error}</p>
                  <p>Cierra GlassApp y vuelve a abrirla. Tus archivos siguen en este equipo.</p>
                  <button type="button" className="btn-text" onClick={() => setForgot(true)}>Empezar de cero</button>
                </div>
              )}
            </>
          ) : (
            <div role="status" className="flex flex-col items-center">
              <h1>{state.phase === "encrypting" ? "Cifrando tu historial" : "Abriendo GlassApp"}</h1>
              <div className="loading-track" data-moving><span /></div>
              <p className="loading-detail">
                {state.phase === "encrypting" ? "Solo pasa una vez. No cierres la aplicación." : "Un momento"}
              </p>
            </div>
          )}
          {error && <p role="alert" className="lock-error">{error}</p>}
        </div>
      </main>
    </div>
  );
}
