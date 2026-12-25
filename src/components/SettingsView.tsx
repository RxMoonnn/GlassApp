import { Bell, HardDrive, Headphones, Info, Lock, Palette, User } from "lucide-react";
import { type CSSProperties, useEffect, useRef, useState } from "react";
import { getFullProfilePicture } from "../api";
import { ACCENTS, type AccentId, type SessionSnapshot, type ThemeChoice } from "../types";
import { formatJidAsPhone } from "../utils";
import type { CristalSettings as CristalValue } from "../utils/cristal";
import { isRingtoneEnabled, setRingtoneEnabled, startRingtone } from "../utils/ringtone";
import { isSoundEnabled, playMessageChime, setSoundEnabled } from "../utils/sound";
import { AboutSettings, APP_VERSION } from "./AboutSettings";
import { Avatar } from "./Avatar";
import { CristalSettings } from "./CristalSettings";
import { DeviceSettings } from "./DeviceSettings";
import { SettingRow } from "./SettingRow";
import { Switch } from "./Switch";

interface SettingsViewProps {
  session: SessionSnapshot;
  theme: ThemeChoice;
  accent: AccentId;
  onChangeTheme: (theme: ThemeChoice) => void;
  cristal: CristalValue;
  onChangeCristal: (value: CristalValue) => void;
  cristalImage: string | null;
  onChangeCristalImage: (image: string) => void;
  onChangeAccent: (accent: AccentId) => void;
  largeText: boolean;
  onChangeLargeText: (value: boolean) => void;
  showPreviews: boolean;
  onChangeShowPreviews: (value: boolean) => void;
  reduceMotion: boolean;
  onChangeReduceMotion: (value: boolean) => void;
  onLogout: (erase: boolean) => Promise<void>;
}

const SECTIONS = [
  { id: "account", label: "Cuenta", icon: User },
  { id: "appearance", label: "Apariencia", icon: Palette },
  { id: "notifications", label: "Notificaciones", icon: Bell },
  { id: "privacy", label: "Privacidad", icon: Lock },
  { id: "audio", label: "Audio y llamadas", icon: Headphones },
  { id: "device", label: "Este equipo", icon: HardDrive },
  { id: "about", label: "Acerca de", icon: Info },
] as const;
type SectionId = (typeof SECTIONS)[number]["id"];

const THEMES: { id: ThemeChoice; label: string }[] = [
  { id: "light", label: "Claro" },
  { id: "dark", label: "Oscuro" },
  { id: "system", label: "Como Windows" },
];

function ThemePreview({ id }: { id: ThemeChoice }) {
  const side = id === "light" ? "light" : "dark";
  const body = id === "dark" ? "dark" : "light";
  return (
    <span className="theme-preview" aria-hidden="true">
      <span data-tone={side} className="theme-preview-side" />
      <span data-tone={body} className="theme-preview-body">
        <span />
        <span />
      </span>
    </span>
  );
}

export function SettingsView({
  session,
  theme,
  accent,
  onChangeTheme,
  cristal,
  onChangeCristal,
  cristalImage,
  onChangeCristalImage,
  onChangeAccent,
  largeText,
  onChangeLargeText,
  showPreviews,
  onChangeShowPreviews,
  reduceMotion,
  onChangeReduceMotion,
  onLogout,
}: SettingsViewProps) {
  const [section, setSection] = useState<SectionId>("appearance");
  const [erase, setErase] = useState(false);
  const [logoutError, setLogoutError] = useState("");
  const [confirmLogout, setConfirmLogout] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const [ringtone, setRingtone] = useState(isRingtoneEnabled);
  const stopPreview = useRef(() => {});
  useEffect(() => () => stopPreview.current(), []);
  const previewRingtone = () => {
    stopPreview.current();
    const stop = startRingtone("incoming");
    const timer = window.setTimeout(stop, 3400);
    stopPreview.current = () => {
      window.clearTimeout(timer);
      stop();
    };
  };
  const [soundEnabled, setSoundEnabledState] = useState<boolean>(isSoundEnabled);

  const handleToggleSound = () => {
    const next = !soundEnabled;
    setSoundEnabledState(next);
    setSoundEnabled(next);
    if (next) {
      playMessageChime(true);
    }
  };

  const accountName = session.self_name || "Cuenta de WhatsApp";
  const accountSub = formatJidAsPhone(session.self_jid) || "Sesión vinculada";

  // The account's own profile photo, kept between launches so it shows right away.
  const [selfPhoto, setSelfPhoto] = useState<string | null>(() => {
    try {
      return localStorage.getItem("glassapp.selfPhoto");
    } catch {
      return null;
    }
  });
  useEffect(() => {
    const raw = session.self_jid;
    if (!raw) return;
    const [user, server = "s.whatsapp.net"] = raw.split("@");
    const bare = `${user.split(":")[0]}@${server}`;
    let alive = true;
    void getFullProfilePicture(bare)
      .then((url) => {
        if (!alive || !url) return;
        setSelfPhoto(url);
        try {
          localStorage.setItem("glassapp.selfPhoto", url);
        } catch {
          // ignore
        }
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [session.self_jid]);

  const handleLogoutClick = async () => {
    if (!confirmLogout) {
      setConfirmLogout(true);
      return;
    }
    setLoggingOut(true);
    try {
      setLogoutError("");
      await onLogout(erase);
    } catch (err) {
      setLogoutError(String(err));
    } finally {
      setErase(false);
      setLoggingOut(false);
      setConfirmLogout(false);
    }
  };

  return (
    <section className="flex min-h-0 flex-1">
      <div className="chat-list flex w-80 shrink-0 flex-col gap-0.5 px-3">
        <h1 className="flex h-[68px] shrink-0 items-center px-3 text-xl font-semibold tracking-tight">
          Ajustes
        </h1>
        {SECTIONS.map(({ id, label, icon: Icon }) => {
          const active = id === section;
          return (
            <button
              key={id}
              type="button"
              aria-current={active ? "true" : undefined}
              onClick={() => setSection(id)}
              className="nav-rail-item flex h-11 shrink-0 cursor-pointer items-center gap-3 rounded-xl px-3 text-[15px]"
              style={{
                background: active ? "var(--surface-active)" : undefined,
                color: active ? "var(--text-primary)" : "var(--text-secondary)",
                fontWeight: active ? 600 : 500,
              }}
            >
              <Icon className="h-[18px] w-[18px]" strokeWidth={1.75} />
              {label}
            </button>
          );
        })}
        <p className="mt-auto px-3 py-4 text-[13px]" style={{ color: "var(--text-secondary)" }}>
          GlassApp {APP_VERSION}
        </p>
      </div>

      <div className="glass-scroll min-w-0 flex-1 overflow-y-auto px-12 py-9">
        <div className="max-w-[640px]">
          <h2 className="mb-6 text-[26px] font-semibold tracking-tight">
            {SECTIONS.find((s) => s.id === section)?.label}
          </h2>

          {section === "account" && (
            <>
              <div className="flex items-center gap-4 pb-6">
                <Avatar name={accountName} avatarUrl={selfPhoto} sizeClass="h-16 w-16" textClass="text-xl" />
                <div className="min-w-0">
                  <p className="truncate text-lg font-semibold">{accountName}</p>
                  <p className="text-sm" style={{ color: "var(--text-secondary)" }}>{accountSub}</p>
                </div>
              </div>
              <SettingRow
                title="Cerrar sesión"
                detail="La aplicación se reinicia. El historial se conserva hasta vincular otra cuenta."
              >
                <div className="flex shrink-0 gap-2">
                  {confirmLogout && (
                    <button
                      type="button"
                      disabled={loggingOut}
                      onClick={() => { setErase(false); setConfirmLogout(false); }}
                      className="btn-quiet"
                    >
                      Cancelar
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={loggingOut}
                    onClick={() => void handleLogoutClick()}
                    className="btn-danger"
                  >
                    {loggingOut
                      ? "Cerrando sesión..."
                      : confirmLogout
                        ? (erase ? "Cerrar y borrar historial" : "Confirmar cierre de sesión")
                        : "Cerrar sesión"}
                  </button>
                </div>
              </SettingRow>
              {confirmLogout && (
                <label className="flex items-start gap-3 pb-4 text-[13px]" style={{ color: "var(--text-secondary)" }}>
                  <input
                    type="checkbox"
                    className="mt-0.5"
                    disabled={loggingOut}
                    checked={erase}
                    onChange={(e) => setErase(e.target.checked)}
                  />
                  Borrar también el historial local y las preferencias de la cuenta. Se mantienen los archivos que hayas guardado.
                </label>
              )}
              {logoutError && <p role="alert" className="text-sm" style={{ color: "var(--danger)" }}>{logoutError}</p>}
            </>
          )}

          {section === "appearance" && (
            <>
              <div className="-mx-[7px] mb-6 grid grid-cols-4 gap-2">
                {THEMES.map(({ id, label }) => (
                  <button
                    key={id}
                    type="button"
                    aria-pressed={!cristal.on && theme === id}
                    onClick={() => {
                      onChangeCristal({ ...cristal, on: false });
                      onChangeTheme(id);
                    }}
                    className="theme-tile"
                  >
                    <ThemePreview id={id} />
                    <span className="px-1 pb-1">{label}</span>
                  </button>
                ))}
                <button
                  type="button"
                  aria-pressed={cristal.on}
                  onClick={() => onChangeCristal({ ...cristal, on: true })}
                  className="theme-tile"
                >
                  <span className="theme-preview theme-preview-cristal" aria-hidden="true">
                    <span />
                    <span />
                    <span />
                  </span>
                  <span className="px-1 pb-1">Cristal</span>
                </button>
              </div>
              {cristal.on && (
                <CristalSettings
                  value={cristal}
                  image={cristalImage}
                  theme={theme}
                  onChange={onChangeCristal}
                  onChangeImage={onChangeCristalImage}
                  onChangeTheme={onChangeTheme}
                />
              )}
              <SettingRow title="Color" detail="Tus mensajes, los avisos y los botones.">
                <div className="flex gap-1">
                  {ACCENTS.map((a) => (
                    <button
                      key={a.id}
                      type="button"
                      aria-label={a.label}
                      title={a.label}
                      aria-pressed={accent === a.id}
                      onClick={() => onChangeAccent(a.id)}
                      className="accent-dot"
                      style={{ "--swatch": a.swatch } as CSSProperties}
                    />
                  ))}
                </div>
              </SettingRow>
              <SettingRow title="Vista previa en la lista" detail="Muestra el último mensaje debajo del nombre.">
                <Switch
                  label="Vista previa en la lista"
                  checked={showPreviews}
                  onChange={() => onChangeShowPreviews(!showPreviews)}
                />
              </SettingRow>
              <SettingRow title="Texto grande" detail="Aumenta el tamaño de los mensajes.">
                <Switch label="Texto grande" checked={largeText} onChange={() => onChangeLargeText(!largeText)} />
              </SettingRow>
              <SettingRow title="Quitar animaciones" detail="Desactiva las transiciones en toda la aplicación.">
                <Switch
                  label="Quitar animaciones"
                  checked={reduceMotion}
                  onChange={() => onChangeReduceMotion(!reduceMotion)}
                />
              </SettingRow>
            </>
          )}

          {section === "notifications" && (
            <SettingRow title="Sonido de mensajes" detail="Un tono breve en los chats que no están silenciados.">
              <button type="button" onClick={() => playMessageChime(true)} className="btn-quiet">
                Probar
              </button>
              <Switch label="Sonido de mensajes" checked={soundEnabled} onChange={handleToggleSound} />
            </SettingRow>
          )}
          {section === "notifications" && (
            <SettingRow title="Tono de llamada" detail="Suena mientras alguien te llama.">
              <button type="button" onClick={previewRingtone} className="btn-quiet">
                Probar
              </button>
              <Switch
                label="Tono de llamada"
                checked={ringtone}
                onChange={() => {
                  setRingtoneEnabled(!ringtone);
                  setRingtone(!ringtone);
                }}
              />
            </SettingRow>
          )}

          {section === "about" && <AboutSettings />}
          {section !== "account" && section !== "appearance" && section !== "about" && <DeviceSettings section={section} />}
        </div>
      </div>
    </section>
  );
}
