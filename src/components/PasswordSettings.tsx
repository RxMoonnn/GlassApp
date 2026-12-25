import { type FormEvent, useEffect, useState } from "react";
import { type VaultState, followVault, lockVault, setVaultPassword } from "../api";
import { AUTO_LOCK_MINUTES, autoLockMinutes, saveAutoLock } from "../utils/lock";
import { errorText, notify } from "../utils/notice";
import { SettingRow } from "./SettingRow";

type Form = "create" | "change" | "remove";
const MIN_LENGTH = 6;

export function PasswordSettings() {
  const [vault, setVault] = useState<VaultState | null>(null);
  const [form, setForm] = useState<Form | null>(null);
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [repeat, setRepeat] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [minutes, setMinutes] = useState(autoLockMinutes);

  useEffect(() => {
    let stop: (() => void) | undefined;
    let gone = false;
    void followVault((state) => !gone && setVault(state))
      .then((unlisten) => (gone ? unlisten() : (stop = unlisten)))
      .catch(() => setError("No se pudo consultar el bloqueo."));
    return () => {
      gone = true;
      stop?.();
    };
  }, []);

  const show = (which: Form | null) => {
    setForm(which);
    setCurrent("");
    setNext("");
    setRepeat("");
    setError("");
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (form !== "remove") {
      if ([...next].length < MIN_LENGTH) return setError(`Usa al menos ${MIN_LENGTH} caracteres.`);
      if (next !== repeat) return setError("Las dos contraseñas no coinciden.");
    }
    setBusy(true);
    setError("");
    try {
      await setVaultPassword(form === "create" ? null : current, form === "remove" ? null : next);
      notify(form === "create" ? "Contraseña creada" : form === "change" ? "Contraseña cambiada" : "Contraseña quitada");
      show(null);
    } catch (err) {
      setError(errorText(err, "No se pudo guardar la contraseña."));
    } finally {
      setBusy(false);
    }
  };

  const field = (label: string, value: string, change: (text: string) => void, focus = false) => (
    <input
      type="password"
      aria-label={label}
      placeholder={label}
      autoComplete="off"
      autoFocus={focus}
      className="h-11 w-full max-w-[340px] rounded-xl px-3 text-sm"
      style={{ background: "var(--input-bg)", color: "var(--text-primary)" }}
      value={value}
      disabled={busy}
      onChange={(e) => change(e.target.value)}
    />
  );

  const has = vault?.has_password ?? false;
  return (
    <>
      <SettingRow
        title="Contraseña de GlassApp"
        detail={has ? "Se pide al abrir la aplicación y al bloquearla." : "Protege tus chats en este equipo. Sin ella no se pueden abrir."}
      >
        {vault && !form && (
          <div className="flex shrink-0 gap-2">
            {has ? (
              <>
                <button type="button" className="btn-quiet" onClick={() => show("change")}>Cambiar</button>
                <button type="button" className="btn-quiet" onClick={() => show("remove")}>Quitar</button>
              </>
            ) : (
              <button type="button" className="btn-quiet" onClick={() => show("create")}>Crear</button>
            )}
          </div>
        )}
      </SettingRow>
      {form && (
        <form className="flex flex-col gap-2.5 pb-4" onSubmit={(e) => void submit(e)}>
          {form !== "create" && field("Contraseña actual", current, setCurrent, true)}
          {form !== "remove" && field("Contraseña nueva", next, setNext, form === "create")}
          {form !== "remove" && field("Repite la contraseña nueva", repeat, setRepeat)}
          {form !== "remove" && (
            <p className="text-[13px]" style={{ color: "var(--text-secondary)" }}>
              Nadie puede recuperarla por ti. Si la olvidas, tendrás que borrar los chats de este equipo y vincularlo otra vez.
            </p>
          )}
          <div className="flex gap-2">
            <button type="submit" className="btn-quiet" disabled={busy}>
              {busy ? "Guardando..." : form === "remove" ? "Quitar contraseña" : "Guardar"}
            </button>
            <button type="button" className="btn-text" disabled={busy} onClick={() => show(null)}>Cancelar</button>
          </div>
        </form>
      )}
      {error && <p role="alert" className="pb-3 text-[13px]" style={{ color: "var(--danger)" }}>{error}</p>}
      {has && (
        <>
          <SettingRow title="Bloquear automáticamente" detail="Cuando pasa un tiempo sin usar la ventana.">
            <select
              aria-label="Bloquear automáticamente"
              className="h-11 w-44 rounded-xl px-3 text-sm"
              style={{ background: "var(--input-bg)", color: "var(--text-primary)" }}
              value={minutes}
              onChange={(e) => {
                saveAutoLock(Number(e.target.value));
                setMinutes(Number(e.target.value));
              }}
            >
              <option className="text-black" value={0}>Nunca</option>
              {AUTO_LOCK_MINUTES.map((m) => (
                <option className="text-black" key={m} value={m}>{m === 60 ? "Tras 1 hora" : `Tras ${m} minutos`}</option>
              ))}
            </select>
          </SettingRow>
          <SettingRow title="Bloquear ahora" detail="También con Ctrl+L. Los avisos siguen llegando, sin mostrar el contenido.">
            <button type="button" className="btn-quiet" onClick={() => void lockVault().catch((err) => setError(String(err)))}>
              Bloquear
            </button>
          </SettingRow>
        </>
      )}
      {vault && (
        <SettingRow
          title="Cifrado del historial"
          detail={vault.encrypted
            ? "Los chats y la sesión están cifrados en este equipo."
            : "Falta cifrar tus chats. Libera espacio en el disco y vuelve a abrir GlassApp."}
        >
          <span className="text-sm" style={{ color: "var(--text-secondary)" }}>{vault.encrypted ? "Activado" : "Pendiente"}</span>
        </SettingRow>
      )}
    </>
  );
}
