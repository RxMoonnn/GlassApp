import type { PDFDocumentProxy } from "pdfjs-dist";

export type DocumentKind = "pdf" | "image" | "audio" | "video" | "table" | "text" | "other";

export interface DocumentType {
  ext: string;
  label: string;
  color: string;
  kind: DocumentKind;
}

const TYPES: { exts: string[]; label: string; color: string; kind?: DocumentKind }[] = [
  { exts: ["PDF"], label: "PDF", color: "#c8334b", kind: "pdf" },
  { exts: ["DOC", "DOCX", "ODT", "RTF"], label: "Documento de texto", color: "#2f63c9" },
  { exts: ["CSV", "TSV"], label: "Tabla", color: "#0f7b56", kind: "table" },
  { exts: ["XLS", "XLSX", "ODS"], label: "Hoja de cálculo", color: "#0f7b56" },
  { exts: ["PPT", "PPTX", "ODP"], label: "Presentación", color: "#c2571b" },
  { exts: ["ZIP", "RAR", "7Z", "TAR", "GZ"], label: "Archivo comprimido", color: "#93650e" },
  { exts: ["JPG", "JPEG", "PNG", "GIF", "WEBP", "BMP", "AVIF"], label: "Imagen", color: "#7a45b8", kind: "image" },
  { exts: ["MP3", "OGG", "OPUS", "WAV", "M4A", "AAC", "FLAC"], label: "Audio", color: "#7a45b8", kind: "audio" },
  { exts: ["MP4", "WEBM", "MOV", "M4V"], label: "Video", color: "#7a45b8", kind: "video" },
  { exts: ["TXT", "MD", "LOG", "JSON", "XML", "YML", "YAML", "INI", "SRT"], label: "Texto", color: "#4d5768", kind: "text" },
];

const BY_MIME: [RegExp, string][] = [
  [/pdf/, "PDF"], [/csv/, "CSV"], [/spreadsheet|excel/, "XLSX"], [/presentation|powerpoint/, "PPTX"],
  [/word/, "DOCX"], [/zip|rar|compressed/, "ZIP"], [/^image\/(\w+)/, ""], [/^audio\/mpeg/, "MP3"],
  [/^text\/plain/, "TXT"], [/json/, "JSON"],
];

export function documentType(fileName?: string | null, mime?: string | null): DocumentType {
  const fromName = fileName?.includes(".") ? fileName.split(".").pop()!.trim().toUpperCase() : "";
  let ext = /^[A-Z0-9]{1,5}$/.test(fromName) ? fromName : "";
  if (!ext && mime) {
    for (const [pattern, value] of BY_MIME) {
      const match = mime.toLowerCase().match(pattern);
      if (match) {
        ext = value || match[1].toUpperCase();
        break;
      }
    }
  }
  const type = TYPES.find((t) => t.exts.includes(ext));
  return { ext: ext || "DOC", label: type?.label ?? "Archivo", color: type?.color ?? "#4d5768", kind: type?.kind ?? "other" };
}

export function formatSize(bytes?: number | null): string | null {
  if (!bytes || bytes < 0) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toLocaleString("es", { maximumFractionDigits: 1 })} MB`;
}

export function dataUrlBytes(src: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(src.slice(src.indexOf(",") + 1)), (c) => c.charCodeAt(0));
}

/** Size of the file inside a data URL, without unpacking it. */
export function dataUrlSize(src?: string | null): number | null {
  if (!src?.startsWith("data:")) return null;
  const body = src.length - src.indexOf(",") - 1;
  return Math.floor((body * 3) / 4) - (src.endsWith("==") ? 2 : src.endsWith("=") ? 1 : 0);
}

/** Text of a file, also when an old program saved it in the Windows alphabet. */
export function readText(src: string): string {
  const bytes = dataUrlBytes(src);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("windows-1252").decode(bytes);
  }
}

/** Rows of a CSV file, whichever separator it uses. */
export function readTable(text: string, maxRows: number): string[][] {
  const firstLine = text.slice(0, text.search(/[\r\n]|$/));
  const separator = [";", "\t", ","].reduce((best, s) =>
    firstLine.split(s).length > firstLine.split(best).length ? s : best, ",");
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  const endRow = () => {
    row.push(cell);
    if (row.length > 1 || cell) rows.push(row);
    row = [];
    cell = "";
  };
  for (let i = 0; i < text.length && rows.length < maxRows; i += 1) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') cell += c;
      else if (text[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else quoted = false;
    } else if (c === '"' && !cell) quoted = true;
    else if (c === separator) {
      row.push(cell);
      cell = "";
    } else if (c === "\n") endRow();
    else if (c !== "\r") cell += c;
  }
  if (rows.length < maxRows && (cell || row.length)) endRow();
  return rows;
}

export async function loadPdfjs() {
  const [pdfjs, { default: workerUrl }] = await Promise.all([
    import("pdfjs-dist"),
    import("pdfjs-dist/build/pdf.worker.min.mjs?url"),
  ]);
  pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
  return pdfjs;
}

/** Opens a PDF. Whoever opens it must close it with `loadingTask.destroy()`. */
export async function openPdf(src: string): Promise<PDFDocumentProxy> {
  const pdfjs = await loadPdfjs();
  return pdfjs.getDocument({
    data: dataUrlBytes(src),
    cMapUrl: "/pdf/cmaps/",
    standardFontDataUrl: "/pdf/standard_fonts/",
    wasmUrl: "/pdf/wasm/",
    iccUrl: "/pdf/iccs/",
  }).promise;
}

export interface FirstPage {
  image: string;
  pages: number;
}

const firstPages = new Map<string, Promise<FirstPage | null>>();
// Drawing many first pages at once would freeze the chat while scrolling.
let queue: Promise<unknown> = Promise.resolve();

/** Picture of a PDF's first page, drawn once per message. */
export function pdfFirstPage(id: string, src: string): Promise<FirstPage | null> {
  let page = firstPages.get(id);
  if (!page) {
    if (firstPages.size > 60) firstPages.clear();
    page = queue.then(() => drawFirstPage(src)).catch(() => null);
    queue = page;
    firstPages.set(id, page);
  }
  return page;
}

async function drawFirstPage(src: string): Promise<FirstPage> {
  const pdf = await openPdf(src);
  try {
    const page = await pdf.getPage(1);
    const viewport = page.getViewport({ scale: 660 / page.getViewport({ scale: 1 }).width });
    const canvas = document.createElement("canvas");
    canvas.width = viewport.width;
    // Only the top of the page is shown.
    canvas.height = Math.min(viewport.height, 420);
    await page.render({ canvas, viewport, background: "#ffffff" }).promise;
    return { image: canvas.toDataURL("image/jpeg", 0.85), pages: pdf.numPages };
  } finally {
    void pdf.loadingTask.destroy();
  }
}
