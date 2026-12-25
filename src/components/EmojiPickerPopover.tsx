// Lucian UX/UI Prompt #477 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#477

import { Smile, Sticker, Volume2, X } from "lucide-react";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type RefObject,
} from "react";
import type { SavedSticker } from "../types";
import { StickerImage } from "./StickerImage";

interface EmojiEntry {
  e: string;
  c: number;
  k: string;
}

const STORAGE_RECENT_EMOJIS = "glassapp.recentEmojis";

const CATEGORY_TABS = [
  { id: "recent", label: "Recientes", icon: "🕒" },
  { id: "faces", label: "Caras", icon: "😀" },
  { id: "gestures", label: "Gestos", icon: "👍" },
  { id: "hearts", label: "Corazones", icon: "❤️" },
  { id: "animals", label: "Animales", icon: "🐶" },
  { id: "food", label: "Comida", icon: "🍕" },
  { id: "objects", label: "Objetos", icon: "🎉" },
] as const;

// 6 non-recent categories (indices 1..6), 55+ emojis each = 330+ total emojis
const EMOJI_GROUPS: Record<number, string> = {
  // 1: Caras (64)
  1: "😀 😃 😄 😁 😆 😅 😂 🤣 😊 😇 🙂 🙃 😉 😌 😍 🥰 😘 😗 😙 😚 😋 😛 😝 😜 🤪 🤨 🧐 🤓 😎 🥸 🤩 🥳 😏 😒 😞 😔 😟 😕 🙁 ☹️ 😣 😖 😫 😩 🥺 😢 😭 😤 😠 😡 🤬 🤯 😳 🥵 🥶 😱 😨 😰 😥 😓 🤗 🤔 🤭 🤫 🤥 😶 😐 😑 😬 🙄 😯 😦 😧 😮 😲 🥱 😴 🤤 😪 😵 🤐 🥴 🤢 🤮 🤧 😷 🤒 🤕 🤑 🤠 😈 👿 👻 💀 ☠️ 👽 🤖 💩 🤡",
  // 2: Gestos (52)
  2: "👋 🤚 🖐️ ✋ 🖖 👌 🤌 🤏 ✌️ 🤞 🤟 🤘 🤙 👈 👉 👆 🖕 👇 ☝️ 👍 👎 ✊ 👊 🤛 🤜 👏 🙌 👐 🤲 🤝 🙏 ✍️ 💅 🤳 💪 🦾 🦵 🦶 👂 👃 🧠 🦷 🦴 👀 👁️ 👅 👄 💋 🙋 🙆 🙅 🤷 🤦 💁 🙇 💃 🕺 🏃 🚶 🧘",
  // 3: Corazones y Símbolos (54)
  3: "❤️ 🧡 💛 💚 💙 💜 🖤 🤍 🤎 💔 ❣️ 💕 💞 💓 💗 💖 💘 💝 💟 ☮️ ✝️ ☪️ 🕉️ ☸️ ✡️ 🔯 🕎 ☯️ ☦️ ✨ 🔥 ⭐ 🌟 💫 ⚡ 💥 💢 💦 💨 🕳️ 💣 💬 👁️‍🗨️ 🗨️ 🗯️ 💭 💤 💯 ✅ ❌ ⭕ ❗ ❓ ‼️ ⁉️ 🔴 🟠 🟡 🟢 🔵 🟣 🎵 🎶",
  // 4: Animales y Naturaleza (56)
  4: "🐶 🐱 🐭 🐹 🐰 🦊 🐻 🐼 🐻‍❄️ 🐨 🐯 🦁 🐮 🐷 🐽 🐸 🐵 🙈 🙉 🙊 🐒 🐔 🐧 🐦 🐤 🐣 🐥 🦆 🦅 🦉 🦇 🐺 🐗 🐴 🦄 🐝 🐛 🦋 🐌 🐞 🐜 🦟 🐢 🐍 🦎 🦖 🦕 🐙 🦑 🦐 🦞 🦀 🐡 🐠 🐟 🐬 🐳 🐋 🦈 🐊 🐘 🦒 🦓 🦍 🦧 🐕 🐈 🦚 🦜 🦢 🦩 🌸 🌺 🌻 🌹 🌷 🌼 💐 🌵 🌴 🌳 🌲 🍀 🍁 🍂 🍃 🌈 ☀️ 🌙 ⭐ 🌊",
  // 5: Comida y Bebida (56)
  5: "🍏 🍎 🍐 🍊 🍋 🍌 🍉 🍇 🍓 🫐 🍈 🍒 🍑 🥭 🍍 🥥 🥝 🍅 🍆 🥑 🥦 🥬 🥒 🌶️ 🫑 🌽 🥕 🧄 🧅 🥔 🍠 🥐 🥯 🍞 🥖 🥨 🧀 🥚 🍳 🧈 🥞 🧇 🥓 🥩 🍗 🍖 🌭 🍔 🍟 🍕 🫓 🥪 🥙 🧆 🌮 🌯 🫔 🥗 🥘 🍝 🍜 🍲 🍛 🍣 🍱 🥟 🍤 🍙 🍚 🍘 🍥 🍧 🍨 🍦 🥧 🧁 🍰 🎂 🍮 🍭 🍬 🍫 🍿 🍩 🍪 ☕ 🍵 🧃 🥤 🧋 🍺 🍻 🥂 🍷 🥃 🍸 🍹 🍾",
  // 6: Objetos y Actividades (60)
  6: "🎉 🎊 🎈 🎁 🎀 🎂 🎃 🎄 🎆 🎇 🧨 ✨ 🏆 🥇 🥈 🥉 🏅 🎖️ ⚽ 🏀 🏈 ⚾ 🥎 🎾 🏐 🏉 🥏 🎱 🪀 🏓 🏸 🏒 🥊 🥋 🎯 🪁 🎮 🕹️ 🎰 🎲 🧩 🧸 🎨 🎬 🎤 🎧 🎼 🎹 🥁 🎷 🎺 🎸 🎻 📱 📲 💻 ⌨️ 🖥️ 🖨️ 🖱️ 📷 📸 📹 🎥 📺 📻 ⏰ ⏱️ 🧭 ⌚ 💡 🔦 🕯️ 💸 💵 💴 💶 💷 💰 💳 💎 ⚖️ 🔧 🔨 ⚒️ 🛠️ 🔑 🗝️ 🔒 🔓 📦 📫 ✏️ ✒️ 📝 📁 📂 📅 📆 📈 📉 📊 📋 📌 📍 📎 ✂️ 📚 📖 🔖 🔗 ✈️ 🚀 🚗 🚕 🚙 🚌 🏎️ 🚓 🚑 🚒 🚲 🛵 🏍️ 🚂 🚢 🏖️ 🏝️ 🏔️ ⛺ 🏠 🏡 🏢 🏥 🏦 🏨 🗽 🗼",
};

const CATEGORY_KEYWORDS: Record<number, string> = {
  1: "cara caras sonrisa feliz risa llorar amor beso enojo sorprendido dormir gafas fiesta pensar guiño smile laugh cry love kiss angry cool party think",
  2: "gesto gestos mano manos pulgar arriba abajo aplauso hola paz fuerza ojos ok gracias por favor thumbs up down clap wave pray peace muscle",
  3: "corazon corazones amor fuego estrella brillo cien check musica simbolo heart love fire star sparkle music check hundred",
  4: "animal animales perro gato oso panda leon tigre mono flor arbol naturaleza sol luna mar dog cat bear lion flower nature sun moon ocean",
  5: "comida bebida fruta pizza hamburguesa taco sushi cafe cerveza vino pastel helado dulce food drink fruit burger coffee beer wine cake ice cream",
  6: "objeto objetos fiesta regalo trofeo deporte juego musica foto camara computador telefono viaje avion carro casa libro party gift trophy game phone laptop travel car house book",
};

const ALL_EMOJIS: EmojiEntry[] = Object.entries(EMOJI_GROUPS).flatMap(([catStr, row]) => {
  const c = Number(catStr);
  const baseKw = CATEGORY_KEYWORDS[c] ?? "";
  return row
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((e) => ({ e, c, k: `${e} ${baseKw}` }));
});

const DEFAULT_RECENT = ["👍", "😂", "❤️", "🎉", "🙏", "🔥", "😍", "😊", "✨", "👏", "🥰", "😎"];

function readInitialRecent(): string[] {
  try {
    const raw = localStorage.getItem(STORAGE_RECENT_EMOJIS);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed.filter((x): x is string => typeof x === "string").slice(0, 24);
      }
    }
  } catch {
    // ignore storage errors
  }
  return DEFAULT_RECENT;
}

interface EmojiPickerPopoverProps {
  open: boolean;
  onSelectEmoji: (emoji: string) => void;
  onClose: () => void;
  anchorRef?: RefObject<HTMLElement | null>;
  savedStickers?: SavedSticker[];
  onSelectSticker?: (sticker: SavedSticker) => void;
  onDeleteSticker?: (id: string) => void;
  onRefreshStickers?: () => void;
}

export function EmojiPickerPopover({
  open,
  onSelectEmoji,
  onClose,
  anchorRef,
  savedStickers = [],
  onSelectSticker,
  onDeleteSticker,
  onRefreshStickers,
}: EmojiPickerPopoverProps) {
  const popRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const gridRef = useRef<HTMLDivElement | null>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const [mode, setMode] = useState<"emojis" | "stickers">("emojis");
  const [query, setQuery] = useState("");
  const [activeTab, setActiveTab] = useState(1); // Start on Caras
  const [recent, setRecent] = useState<string[]>(readInitialRecent);
  const [animKey, setAnimKey] = useState(0);
  const [focusedIndex, setFocusedIndex] = useState(0);
  const [sounding, setSounding] = useState<string | null>(null);
  const soundRef = useRef<HTMLAudioElement | null>(null);
  useEffect(() => {
    if (open) return;
    soundRef.current?.pause();
    setSounding(null);
  }, [open]);

  // Close on outside pointerdown or Escape key
  useEffect(() => {
    if (!open) return;

    const handlePointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (popRef.current?.contains(target)) return;
      if (anchorRef?.current?.contains(target)) return;
      onClose();
    };

    const handleKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };

    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [open, onClose, anchorRef]);

  // Focus search input when popover opens and refresh stickers
  useEffect(() => {
    if (open) {
      setQuery("");
      setFocusedIndex(0);
      onRefreshStickers?.();
      if (mode === "emojis") {
        const id = window.setTimeout(() => searchRef.current?.focus(), 20);
        return () => window.clearTimeout(id);
      }
    }
  }, [open]);

  useEffect(() => {
    if (open && mode === "stickers") {
      onRefreshStickers?.();
    }
  }, [open, mode]);

  const trimmedQuery = query.trim().toLowerCase();

  const displayedEmojis = useMemo(() => {
    if (!trimmedQuery) {
      if (activeTab === 0) {
        return recent.map((e) => ({ e, c: 0, k: e }));
      }
      return ALL_EMOJIS.filter((item) => item.c === activeTab);
    }
    return ALL_EMOJIS.filter(
      (item) =>
        item.k.toLowerCase().includes(trimmedQuery) ||
        CATEGORY_TABS[item.c]?.label.toLowerCase().includes(trimmedQuery)
    ).slice(0, 96);
  }, [trimmedQuery, activeTab, recent]);

  if (!open) return null;

  const handlePick = (emoji: string) => {
    setRecent((prev) => {
      const next = [emoji, ...prev.filter((x) => x !== emoji)].slice(0, 24);
      try {
        localStorage.setItem(STORAGE_RECENT_EMOJIS, JSON.stringify(next));
      } catch {
        // ignore storage errors
      }
      return next;
    });
    onSelectEmoji(emoji);
  };

  const handleTabSelect = (idx: number) => {
    setQuery("");
    setActiveTab(idx);
    setFocusedIndex(0);
    setAnimKey((k) => k + 1);
    if (gridRef.current) gridRef.current.scrollTop = 0;
  };

  const handleTabsKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const dir = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    if (!dir) return;
    e.preventDefault();
    const next = (activeTab + dir + CATEGORY_TABS.length) % CATEGORY_TABS.length;
    handleTabSelect(next);
    tabRefs.current[next]?.focus();
  };

  const handleSearchKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown" || (e.key === "Enter" && !e.nativeEvent.isComposing)) {
      if (!displayedEmojis.length) return;
      e.preventDefault();
      if (e.key === "Enter") {
        handlePick(displayedEmojis[0].e);
      } else {
        const firstBtn = gridRef.current?.querySelector<HTMLButtonElement>(".u477-e");
        firstBtn?.focus();
      }
    }
  };

  const handleGridKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const cells = Array.from(
      gridRef.current?.querySelectorAll<HTMLButtonElement>(".u477-e") ?? []
    );
    const current = cells.indexOf(document.activeElement as HTMLButtonElement);
    if (current < 0) return;

    const map: Record<string, number> = {
      ArrowRight: current + 1,
      ArrowLeft: current - 1,
      ArrowDown: current + 8,
      ArrowUp: current - 8,
      Home: 0,
      End: cells.length - 1,
    };
    const next = map[e.key];
    if (next == null) return;
    e.preventDefault();
    if (next < 0 && e.key === "ArrowUp") {
      tabRefs.current[activeTab]?.focus();
      return;
    }
    const clamped = Math.max(0, Math.min(cells.length - 1, next));
    setFocusedIndex(clamped);
    cells[clamped]?.focus();
  };

  // Sticker sections, by where each one came from: starred on the phone, used recently,
  // or saved by hand from a chat.
  const favoriteStickers = savedStickers.filter((s) => s.id.startsWith("fav:"));
  const recentStickers = savedStickers.filter((s) => s.id.startsWith("rec:"));
  const ownStickers = savedStickers.filter(
    (s) => !s.id.startsWith("fav:") && !s.id.startsWith("rec:")
  );
  const stickerSections = [
    { id: "fav", label: "Favoritos", items: favoriteStickers },
    { id: "own", label: "Guardados", items: ownStickers },
    { id: "rec", label: "Recientes", items: recentStickers },
  ].filter((sec) => sec.items.length > 0);

  const toggleSound = (stk: SavedSticker) => {
    soundRef.current?.pause();
    if (sounding === stk.id || !stk.audio_data_url) return setSounding(null);
    const sound = new Audio(stk.audio_data_url);
    soundRef.current = sound;
    sound.onended = () => setSounding(null);
    setSounding(stk.id);
    void sound.play().catch(() => setSounding(null));
  };

  const renderSticker = (stk: SavedSticker) => (
    <div key={stk.id} className="pk-sticker group relative aspect-square">
      <button
        type="button"
        onClick={() => {
          onSelectSticker?.(stk);
          onClose();
        }}
        title="Enviar sticker"
        className="flex h-full w-full cursor-pointer items-center justify-center p-1"
      >
        <StickerImage
          src={stk.media_data_url}
          alt="Sticker"
          className="h-full w-full object-contain transition-transform duration-150 group-hover:scale-[1.06]"
        />
      </button>
      {(stk.has_audio || stk.audio_data_url) && (
        <button
          type="button"
          className="sticker-sound"
          data-playing={sounding === stk.id || undefined}
          disabled={!stk.audio_data_url}
          title={stk.audio_data_url ? "Con audio. Clic para escucharlo" : "Con audio"}
          aria-label={stk.audio_data_url ? "Escuchar el audio del sticker" : "Sticker con audio"}
          onClick={() => toggleSound(stk)}
        >
          <Volume2 className="h-3.5 w-3.5" />
        </button>
      )}
      {onDeleteSticker && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onDeleteSticker(stk.id);
          }}
          title="Quitar de la bandeja"
          aria-label="Quitar sticker"
          className="absolute top-0.5 right-0.5 flex h-5 w-5 cursor-pointer items-center justify-center rounded-full bg-black/55 text-white opacity-0 transition-opacity duration-150 hover:bg-black/75 group-hover:opacity-100"
        >
          <X className="h-3 w-3" />
        </button>
      )}
    </div>
  );

  return (
    <div ref={popRef} className="ux u477-pop" role="dialog" aria-label="Selector de emojis y stickers">
      <div className="u477-pk pk-panel" role="group" aria-label="Selector de emojis y stickers">
        <div className="pk-body">
          {mode === "stickers" ? (
            <div className="glass-scroll h-full overflow-y-auto pr-1">
              {stickerSections.length === 0 ? (
                <div
                  className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center"
                  style={{ color: "var(--ux-ink-2)" }}
                >
                  <Sticker className="h-6 w-6 opacity-60" />
                  <p className="text-[12px] leading-relaxed">
                    Aún no hay stickers. Los favoritos de tu teléfono aparecen aquí al
                    sincronizar; también puedes guardar cualquiera del chat con el botón que
                    sale al pasar el cursor por encima.
                  </p>
                </div>
              ) : (
                stickerSections.map((sec) => (
                  <section key={sec.id} className="mb-2">
                    <div className="pk-section-label">{sec.label}</div>
                    <div className="grid grid-cols-4 gap-1">{sec.items.map(renderSticker)}</div>
                  </section>
                ))
              )}
            </div>
          ) : (
            <div className="flex h-full flex-col">
              <label className="u477-sr">
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <circle cx="10.5" cy="10.5" r="6.5" />
                  <path d="m15.5 15.5 4.5 4.5" />
                </svg>
                <input
                  ref={searchRef}
                  className="u477-q"
                  type="search"
                  value={query}
                  onChange={(e) => {
                    setQuery(e.target.value);
                    setFocusedIndex(0);
                  }}
                  onKeyDown={handleSearchKeyDown}
                  placeholder="Buscar emoji"
                  aria-label="Buscar emoji"
                  autoComplete="off"
                  spellCheck={false}
                />
              </label>

              <div
                className="pk-cats"
                role="tablist"
                aria-label="Categorías de emojis"
                onKeyDown={handleTabsKeyDown}
              >
                {CATEGORY_TABS.map((tab, idx) => {
                  const selected = !trimmedQuery && activeTab === idx;
                  return (
                    <button
                      key={tab.id}
                      ref={(el) => {
                        tabRefs.current[idx] = el;
                      }}
                      type="button"
                      role="tab"
                      title={tab.label}
                      aria-label={tab.label}
                      aria-selected={selected}
                      tabIndex={selected ? 0 : -1}
                      onClick={() => handleTabSelect(idx)}
                      className={`pk-cat ${selected ? "is-active" : ""}`}
                    >
                      <span aria-hidden="true">{tab.icon}</span>
                    </button>
                  );
                })}
              </div>

              <div className="pk-section-label">
                {trimmedQuery
                  ? `Resultados (${displayedEmojis.length})`
                  : CATEGORY_TABS[activeTab]?.label}
              </div>

              <div
                key={`${activeTab}-${animKey}-${trimmedQuery ? "search" : "cat"}`}
                ref={gridRef}
                className={`u477-g pk-grid glass-scroll overflow-y-auto pr-1 ${
                  !trimmedQuery && animKey > 0 ? "is-in" : ""
                }`}
                role="tabpanel"
                aria-label={
                  trimmedQuery ? "Resultados de búsqueda" : CATEGORY_TABS[activeTab]?.label
                }
                onKeyDown={handleGridKeyDown}
              >
                {displayedEmojis.length === 0 ? (
                  <p className="u477-no">No se encontraron emojis</p>
                ) : (
                  displayedEmojis.map((item, idx) => (
                    <button
                      key={`${item.c}-${item.e}-${idx}`}
                      type="button"
                      className="u477-e"
                      aria-label={item.e}
                      tabIndex={idx === focusedIndex ? 0 : -1}
                      style={{ "--u477-d": Math.min(idx, 24) } as CSSProperties}
                      onClick={() => handlePick(item.e)}
                    >
                      <span aria-hidden="true">{item.e}</span>
                    </button>
                  ))
                )}
              </div>
            </div>
          )}
        </div>

        {/* Bottom switch, like WhatsApp: quiet icons with a thin indicator. */}
        <div className="pk-modes" role="tablist" aria-label="Modo del selector">
          <button
            type="button"
            role="tab"
            aria-selected={mode === "emojis"}
            onClick={() => setMode("emojis")}
            className={`pk-mode ${mode === "emojis" ? "is-active" : ""}`}
            title="Emojis"
          >
            <Smile className="h-[18px] w-[18px]" />
            <span>Emojis</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === "stickers"}
            onClick={() => {
              setMode("stickers");
              onRefreshStickers?.();
            }}
            className={`pk-mode ${mode === "stickers" ? "is-active" : ""}`}
            title="Stickers"
          >
            <Sticker className="h-[18px] w-[18px]" />
            <span>Stickers</span>
            {savedStickers.length > 0 && (
              <span className="pk-count">{savedStickers.length}</span>
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
