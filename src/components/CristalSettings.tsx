import { ImagePlus } from "lucide-react";
import { useRef, useState } from "react";
import type { ThemeChoice } from "../types";
import { type CristalSettings as Settings, type CristalWall, saveCristalImage } from "../utils/cristal";
import { SettingRow } from "./SettingRow";
import { Switch } from "./Switch";

interface CristalSettingsProps {
  value: Settings;
  image: string | null;
  theme: ThemeChoice;
  onChange: (value: Settings) => void;
  onChangeImage: (image: string) => void;
  onChangeTheme: (theme: ThemeChoice) => void;
}

const WALLS: { id: CristalWall; label: string }[] = [
  { id: "flower", label: "Flor" },
  { id: "dawn", label: "Amanecer" },
  { id: "lagoon", label: "Laguna" },
  { id: "custom", label: "Tu imagen" },
];
const TONES: { id: ThemeChoice; label: string }[] = [
  { id: "light", label: "Claro" },
  { id: "dark", label: "Oscuro" },
  { id: "system", label: "Como Windows" },
];

/** Options that only apply to the Cristal theme. */
export function CristalSettings({ value, image, theme, onChange, onChangeImage, onChangeTheme }: CristalSettingsProps) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [error, setError] = useState("");

  const pickImage = async (file: File | undefined) => {
    if (!file) return;
    setError("");
    try {
      onChangeImage(await saveCristalImage(file));
      onChange({ ...value, wall: "custom" });
    } catch {
      setError("No se pudo usar esa imagen. Prueba con otra en JPG o PNG.");
    }
  };

  return (
    <>
      <h3 className="mb-2 text-[17px] font-semibold">Fondo</h3>
      <div className="-mx-[7px] mb-4 grid grid-cols-4 gap-2">
        {WALLS.map(({ id, label }) => (
          <button
            key={id}
            type="button"
            aria-pressed={value.wall === id}
            onClick={() => {
              if (id === "custom" && (!image || value.wall === "custom")) fileRef.current?.click();
              else onChange({ ...value, wall: id });
            }}
            className="theme-tile"
          >
            <span
              className="cristal-swatch"
              data-wall={id}
              style={id === "custom" && image ? { backgroundImage: `url("${image}")` } : undefined}
            >
              {id === "custom" && !image && <ImagePlus className="h-5 w-5" strokeWidth={1.75} />}
            </span>
            <span className="px-1 pb-1">{id === "custom" && value.wall === "custom" ? "Cambiar imagen" : label}</span>
          </button>
        ))}
      </div>
      <input
        ref={fileRef}
        type="file"
        accept="image/png,image/jpeg,image/webp"
        aria-label="Imagen de fondo"
        className="hidden"
        onChange={(e) => {
          void pickImage(e.target.files?.[0]);
          e.target.value = "";
        }}
      />
      {error && <p role="alert" className="mb-3 text-sm" style={{ color: "var(--danger)" }}>{error}</p>}
      <SettingRow title="Tono" detail="La flor se aclara o se oscurece con él.">
        <div role="group" aria-label="Tono" className="cristal-tones">
          {TONES.map(({ id, label }) => (
            <button key={id} type="button" aria-pressed={theme === id} onClick={() => onChangeTheme(id)}>
              {label}
            </button>
          ))}
        </div>
      </SettingRow>
      <SettingRow title="Transparencia" detail="Cuánto se ve el fondo a través de los paneles.">
        <input
          type="range"
          min={0}
          max={100}
          step={5}
          value={value.clarity}
          aria-label="Transparencia"
          onChange={(e) => onChange({ ...value, clarity: Number(e.target.value) })}
          className="h-11 w-[200px] cursor-pointer"
          style={{ accentColor: "var(--accent-blue)" }}
        />
      </SettingRow>
      <SettingRow title="Bordes que doblan la luz" detail="En la caja de escribir. Apágalo si la aplicación va lenta.">
        <Switch
          label="Bordes que doblan la luz"
          checked={value.lens}
          onChange={() => onChange({ ...value, lens: !value.lens })}
        />
      </SettingRow>
    </>
  );
}
