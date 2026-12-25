export type CristalWall = "flower" | "dawn" | "lagoon" | "custom";

export interface CristalSettings {
  on: boolean;
  wall: CristalWall;
  /** 0 keeps the panels almost solid, 100 shows the most backdrop that still reads well. */
  clarity: number;
  /** Bend the backdrop at the edges of the message bar. */
  lens: boolean;
}

const STORAGE_CRISTAL = "glassapp.cristal";
const STORAGE_IMAGE = "glassapp.cristalImage";
const WALLS: CristalWall[] = ["flower", "dawn", "lagoon", "custom"];

export const DEFAULT_CRISTAL: CristalSettings = { on: false, wall: "flower", clarity: 80, lens: true };

/** Stored values can be missing or damaged, so every field falls back on its own. */
export function parseCristal(raw: string | null): CristalSettings {
  try {
    const value = JSON.parse(raw ?? "null");
    if (!value || typeof value !== "object") return DEFAULT_CRISTAL;
    return {
      on: value.on === true,
      wall: WALLS.includes(value.wall) ? value.wall : DEFAULT_CRISTAL.wall,
      clarity: Number.isFinite(value.clarity)
        ? Math.min(100, Math.max(0, value.clarity))
        : DEFAULT_CRISTAL.clarity,
      lens: value.lens !== false,
    };
  } catch {
    return DEFAULT_CRISTAL;
  }
}

/** Opacity of the panels. The floor keeps grey text readable over any backdrop. */
export function panelAlpha(clarity: number): number {
  return Math.round((0.95 - (clarity / 100) * 0.4) * 1000) / 1000;
}

export function readCristal(): CristalSettings {
  try {
    return parseCristal(localStorage.getItem(STORAGE_CRISTAL));
  } catch {
    return DEFAULT_CRISTAL;
  }
}

export function saveCristal(settings: CristalSettings): void {
  try {
    localStorage.setItem(STORAGE_CRISTAL, JSON.stringify(settings));
  } catch {
    // ignore storage errors
  }
}

export function readCristalImage(): string | null {
  try {
    const raw = localStorage.getItem(STORAGE_IMAGE);
    return raw?.startsWith("data:image/jpeg;base64,") ? raw : null;
  } catch {
    return null;
  }
}

/** Shrinks the picture so it fits in local storage, saves it and returns it. */
export async function saveCristalImage(file: File): Promise<string> {
  const bitmap = await createImageBitmap(file);
  try {
    const scale = Math.min(1, 1920 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("canvas");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const url = canvas.toDataURL("image/jpeg", 0.82);
    localStorage.setItem(STORAGE_IMAGE, url);
    return url;
  } finally {
    bitmap.close();
  }
}
