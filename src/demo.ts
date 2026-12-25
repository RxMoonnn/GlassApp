import type { CallRecord, ChatMessage, ChatSummary, LinkPreview, MessageExtras, SavedSticker, SessionSnapshot, StatusItem } from "./types";

export function createDemo() {
  // ============================================================================
  // Graceful Browser Preview Fallback (used only when running outside Tauri)
  // ============================================================================
  function createDemoToneWavDataUrl(freqHz = 523.25, durationSec = 0.65): string {
    const sampleRate = 8000;
    const numSamples = Math.floor(sampleRate * durationSec);
    const buffer = new ArrayBuffer(44 + numSamples);
    const view = new DataView(buffer);

    const writeStr = (offset: number, str: string) => {
      for (let i = 0; i < str.length; i++) {
        view.setUint8(offset + i, str.charCodeAt(i));
      }
    };

    writeStr(0, "RIFF");
    view.setUint32(4, 36 + numSamples, true);
    writeStr(8, "WAVE");
    writeStr(12, "fmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate, true);
    view.setUint16(32, 1, true);
    view.setUint16(34, 8, true);
    writeStr(36, "data");
    view.setUint32(40, numSamples, true);

    for (let i = 0; i < numSamples; i++) {
      const t = i / sampleRate;
      const envelope =
        Math.sin(Math.min(1, t / 0.05) * (Math.PI / 2)) * Math.max(0, 1 - t / durationSec);
      const sample = Math.sin(2 * Math.PI * freqHz * t) * 0.45 * envelope;
      view.setUint8(44 + i, Math.max(0, Math.min(255, Math.round(128 + sample * 127))));
    }

    let binary = "";
    const bytes = new Uint8Array(buffer);
    for (let i = 0; i < bytes.length; i++) {
      binary += String.fromCharCode(bytes[i]);
    }
    return `data:audio/wav;base64,${btoa(binary)}`;
  }

  const DEMO_STICKER_SVG =
    "data:image/svg+xml;utf8," +
    encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" width="180" height="180" viewBox="0 0 180 180">
        <defs>
          <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stop-color="#38bdf8"/>
            <stop offset="50%" stop-color="#818cf8"/>
            <stop offset="100%" stop-color="#f472b6"/>
          </linearGradient>
        </defs>
        <rect x="14" y="14" width="152" height="152" rx="44" fill="url(#g)"/>
        <circle cx="65" cy="76" r="11" fill="#fff"/>
        <circle cx="115" cy="76" r="11" fill="#fff"/>
        <path d="M58 112 Q90 142 122 112" stroke="#fff" stroke-width="10" stroke-linecap="round" fill="none"/>
      </svg>`
    );

  const nowSec = () => Math.floor(Date.now() / 1000);

  const demoSession: SessionSnapshot = {
    status: "connected",
    qr_code: null,
    self_jid: "34612345678@s.whatsapp.net",
    self_name: "Alex Rivera",
    error: null,
  };

  const demoChats: ChatSummary[] = [
    {
      jid: "34600111222@s.whatsapp.net",
      name: "Sofía Mendoza",
      last_message: "¡Mira este sticker con audio que acabo de crear! 🎵",
      timestamp: nowSec() - 120,
      unread: 2,
      is_group: false,
      pinned: true,
      muted: false,
      favorite: true,
      avatar_hue: 335,
    },
    {
      jid: "1203630198472@g.us",
      name: "Equipo GlassApp",
      last_message: "Mateo: Ya está lista la versión para Windows ✨",
      timestamp: nowSec() - 940,
      unread: 5,
      is_group: true,
      pinned: false,
      muted: false,
      avatar_hue: 205,
    },
    {
      jid: "34655998877@s.whatsapp.net",
      name: "Carlos Vega",
      last_message: "Tú: Perfecto, a las 10 lo revisamos",
      last_status: "read",
      timestamp: nowSec() - 4200,
      unread: 0,
      is_group: false,
      pinned: false,
      muted: false,
      avatar_hue: 155,
    },
    {
      jid: "1203630992123@g.us",
      name: "Familia 🏡",
      last_message: "Mamá: ¡No olviden la cena del domingo!",
      timestamp: nowSec() - 86400,
      unread: 0,
      is_group: true,
      pinned: false,
      muted: false,
      archived: false,
      avatar_hue: 28,
    },
    {
      jid: "34699000111@s.whatsapp.net",
      name: "Pedidos & Envíos",
      last_message: "Tu paquete ha sido entregado correctamente.",
      timestamp: nowSec() - 172800,
      unread: 0,
      is_group: false,
      pinned: false,
      muted: true,
      archived: true,
      avatar_hue: 245,
    },
    {
      jid: "120363199900001@newsletter",
      name: "GlassApp Novedades",
      last_message: "Nueva actualización: Llamadas, Canales y GIFs ✨",
      timestamp: nowSec() - 300,
      unread: 1,
      is_group: false,
      is_channel: true,
      pinned: false,
      muted: false,
      avatar_hue: 195,
    },
  ];

  const demoMessages: Record<string, ChatMessage[]> = {
    "34600111222@s.whatsapp.net": [
      {
        id: "m-1",
        chat_jid: "34600111222@s.whatsapp.net",
        sender_jid: "34600111222@s.whatsapp.net",
        sender_name: "Sofía Mendoza",
        from_me: false,
        timestamp: nowSec() - 1800,
        kind: "text",
        text: "¡Hola! Ya probé la nueva versión de GlassApp con el Prism Dock.",
        starred: true,
      },
      {
        id: "m-2",
        chat_jid: "34600111222@s.whatsapp.net",
        sender_jid: "34612345678@s.whatsapp.net",
        sender_name: "Alex Rivera",
        from_me: true,
        timestamp: nowSec() - 1500,
        kind: "text",
        text: "¿Qué te pareció el tema claro? También puede cambiar solo, con el de Windows",
        starred: false,
      },
      {
        id: "m-3",
        chat_jid: "34600111222@s.whatsapp.net",
        sender_jid: "34600111222@s.whatsapp.net",
        sender_name: "Sofía Mendoza",
        from_me: false,
        timestamp: nowSec() - 420,
        kind: "audio",
        audio_data_url: createDemoToneWavDataUrl(440, 0.9),
        text: "Nota de voz",
        starred: false,
      },
      {
        id: "m-4",
        chat_jid: "34600111222@s.whatsapp.net",
        sender_jid: "34600111222@s.whatsapp.net",
        sender_name: "Sofía Mendoza",
        from_me: false,
        timestamp: nowSec() - 120,
        kind: "audio_sticker",
        media_data_url: DEMO_STICKER_SVG,
        audio_data_url: createDemoToneWavDataUrl(659.25, 0.7),
        text: "¡Sticker con audio!",
        starred: true,
      },
    ],
    "1203630198472@g.us": [
      {
        id: "g-1",
        chat_jid: "1203630198472@g.us",
        sender_jid: "34611223344@s.whatsapp.net",
        sender_name: "Mateo",
        from_me: false,
        timestamp: nowSec() - 1200,
        kind: "text",
        text: "Ya está lista la versión para Windows ✨",
        starred: false,
      },
      {
        id: "g-2",
        chat_jid: "1203630198472@g.us",
        sender_jid: "34612345678@s.whatsapp.net",
        sender_name: "Alex Rivera",
        from_me: true,
        timestamp: nowSec() - 940,
        kind: "text",
        text: "¡Totalmente! Y los mensajes fluyen suavemente bajo la barra flotante.",
        starred: false,
      },
    ],
    "34655998877@s.whatsapp.net": [
      {
        id: "c-1",
        chat_jid: "34655998877@s.whatsapp.net",
        sender_jid: "34655998877@s.whatsapp.net",
        sender_name: "Carlos Vega",
        from_me: false,
        timestamp: nowSec() - 4200,
        kind: "text",
        text: "¿Quedamos mañana a las 10 para revisar el prototipo?",
        starred: false,
      },
      {
        id: "c-2",
        chat_jid: "34655998877@s.whatsapp.net",
        sender_jid: "34612345678@s.whatsapp.net",
        sender_name: "Alex Rivera",
        from_me: true,
        receipt_status: "read",
        timestamp: nowSec() - 4100,
        kind: "text",
        text: "Perfecto, a las 10 lo revisamos",
        starred: false,
      },
    ],
    "1203630992123@g.us": [
      {
        id: "f-1",
        chat_jid: "1203630992123@g.us",
        sender_jid: "34699887766@s.whatsapp.net",
        sender_name: "Mamá",
        from_me: false,
        timestamp: nowSec() - 86400,
        kind: "text",
        text: "¡No olviden la cena del domingo!",
        starred: false,
      },
    ],
  };

  const SOFIA = "34600111222@s.whatsapp.net";
  const sample = (id: string, ago: number, rest: Partial<ChatMessage>): ChatMessage => ({
    id, chat_jid: SOFIA, sender_jid: SOFIA, sender_name: "Sofía Mendoza", from_me: false,
    timestamp: nowSec() - ago, kind: "text", starred: false, ...rest,
  });
  const picture = (w: number, h: number, a: string, b: string) =>
    `data:image/svg+xml;utf8,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><defs><linearGradient id="g" x2="1" y2="1"><stop stop-color="${a}"/><stop offset="1" stop-color="${b}"/></linearGradient></defs><rect width="100%" height="100%" fill="url(#g)"/><circle cx="70%" cy="34%" r="13%" fill="#fff" opacity=".55"/></svg>`)}#${"x".repeat(30_000)}`;

  /** A real three-page PDF, small enough to write by hand. */
  function samplePdf(): string {
    const objects = ["<</Type/Catalog/Pages 2 0 R>>", "<</Type/Pages/Kids[4 0 R 6 0 R 8 0 R]/Count 3>>", "<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>"];
    for (let page = 1; page <= 3; page += 1) {
      const lines = Array.from({ length: 24 }, (_, i) => `0 -24 Td (Linea ${i + 1} de la pagina ${page}: presupuesto de ejemplo para la terraza.) Tj`);
      const text = `BT /F 24 Tf 60 770 Td (Presupuesto de ejemplo) Tj /F 13 Tf ${lines.join(" ")} ET`;
      objects.push(`<</Type/Page/Parent 2 0 R/MediaBox[0 0 595 842]/Resources<</Font<</F 3 0 R>>>>/Contents ${objects.length + 2} 0 R>>`);
      objects.push(`<</Length ${text.length}>>stream\n${text}\nendstream`);
    }
    let out = "%PDF-1.4\n";
    const offsets = objects.map((body, i) => {
      const at = out.length;
      out += `${i + 1} 0 obj${body}endobj\n`;
      return at;
    });
    const table = out.length;
    out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((n) => `${String(n).padStart(10, "0")} 00000 n \n`).join("")}`;
    out += `trailer<</Size ${objects.length + 1}/Root 1 0 R>>\nstartxref\n${table}\n%%EOF`;
    return `data:application/pdf;base64,${btoa(out)}`;
  }

  demoMessages[SOFIA].push(
    sample("m-5", 110, { kind: "document", file_name: "Presupuesto terraza.pdf", mime: "application/pdf", media_data_url: samplePdf(), text: "Aquí va el presupuesto" }),
    sample("m-6", 100, { kind: "document", file_name: "Gastos.csv", mime: "text/csv", from_me: true, receipt_status: "read", media_data_url: `data:text/csv;base64,${btoa("Concepto;Cantidad;Total\nMadera;12;340\nTornillos;200;18\nBarniz;3;54")}` }),
    sample("m-7", 90, { kind: "document", file_name: "Contrato de obra con un nombre bastante largo.docx", mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", media_data_url: "data:application/octet-stream;base64,UEsDBA==" }),
    sample("m-8", 80, { kind: "image", media_data_url: picture(1200, 900, "#31489f", "#e58f65"), text: "Así quedaría al atardecer" }),
    sample("m-9", 76, { kind: "image", from_me: true, receipt_status: "delivered", media_data_url: picture(900, 1400, "#1c6e5a", "#c6d96b") }),
    sample("m-10", 70, { text: "Mira este video https://www.youtube.com/watch?v=ejemplo", link_url: "https://www.youtube.com/watch?v=ejemplo", link_title: "Cómo montar una terraza de madera" }),
    sample("m-11", 60, { text: "Y esta tienda https://tienda.example/madera", from_me: true, receipt_status: "read" }),
    sample("m-12", 50, { kind: "sticker", mime: "application/was", media_data_url: "data:application/was;base64,UEsDBBQAAAAIAE1hmF2ajxKoIgEAAPUCAAAYAAAAYW5pbWF0aW9uL2FuaW1hdGlvbi5qc29udVLtjoIwEHyX/d2QAoqkr2L4wR14NnpCKLnTEN7d2S0Sa/UHbJmZ/ZilE/2RoW2ySzQpOgxkcq3I9mQQOoQC8Z9MphGPS7z8IqeBvmkaEdbOtaMjs68UnetbO/B5Wml7QUwVjTcymyXdId2hHeAT1BN1/KpFfwKs9awIvGAskoqj8Fxdo5Vl+sofSYlPVJcTEqWYZ7KVyap5VlKDTXGRvNDVzHoYfWq+R3fFD1iYCzmgHpep4xw83Ifcse5bvwf2TT8DHFs0fwBwDxVOcOf304N9KrmNB1taP/biUd6UDaG8ZCyckGVdKCs3jL3KZEk84eGMCb9fbCqd7Aq8MpWum45/W7oWGdnmexvxZj/v9b3tuDt+J9+M8AI7f2++cPE0BHdQSwECFAAUAAAACABNYZhdmo8SqCIBAAD1AgAAGAAAAAAAAAAAAAAAAAAAAAAAYW5pbWF0aW9uL2FuaW1hdGlvbi5qc29uUEsFBgAAAAABAAEARgAAAFgBAAAAAA==" }),
    sample("m-13", 40, { kind: "audio", from_me: true, receipt_status: "read", audio_data_url: createDemoToneWavDataUrl(330, 6) })
  );
  const voice = Array.from({ length: 64 }, (_, i) => Math.round(18 + 80 * Math.abs(Math.sin(i * 0.7) * Math.cos(i * 0.19))));
  const demoExtras: Record<string, MessageExtras> = {
    "m-3": { seconds: 1, waveform: voice },
    "m-13": { seconds: 6, waveform: [...voice].reverse() },
    "m-7": { file_size: 48_300, pages: 4 },
  };
  function demoLinkPreview(url: string, ask: boolean): LinkPreview {
    if (url.includes("youtube.com")) {
      return { state: "ready", title: "Cómo montar una terraza de madera", description: "Paso a paso, con las medidas y las herramientas.", site: "YouTube", image: picture(1280, 720, "#7a2e3e", "#f0b36a"), video: true };
    }
    return ask
      ? { state: "ready", title: "Tarimas y tablones", description: "Madera tratada para exterior.", site: "Tienda de ejemplo", image: picture(1200, 630, "#4b3a2a", "#c49a6c"), video: false }
      : { state: "ask", video: false };
  }

  const demoStatuses: StatusItem[] = [
    {
      id: "st-1",
      author_jid: "34600111222@s.whatsapp.net",
      author_name: "Sofía Mendoza",
      timestamp: nowSec() - 1600,
      kind: "text",
      text: "Diseñando interfaces con cristal líquido y luz natural ✨🌊",
      background_hex: "#1d4ed8",
      viewed: false,
    },
    {
      id: "st-2",
      author_jid: "34600111222@s.whatsapp.net",
      author_name: "Sofía Mendoza",
      timestamp: nowSec() - 1100,
      kind: "text",
      text: "Café recién hecho + código limpio = día perfecto ☕",
      background_hex: "#9d174d",
      viewed: false,
    },
    {
      id: "st-3",
      author_jid: "34655998877@s.whatsapp.net",
      author_name: "Carlos Vega",
      timestamp: nowSec() - 5400,
      kind: "text",
      text: "Atardecer increíble desde la terraza 🌅",
      background_hex: "#c2410c",
      viewed: true,
      muted: false,
    },
  ];

  const demoSavedStickers: SavedSticker[] = [
    {
      id: "stk-demo-1",
      media_data_url: DEMO_STICKER_SVG,
      audio_data_url: createDemoToneWavDataUrl(659.25, 0.7),
      is_animated: false,
      saved_at: nowSec() - 3600,
    },
    { id: "stk-demo-2", media_data_url: demoMessages[SOFIA].find((m) => m.id === "m-12")!.media_data_url!, is_animated: true, saved_at: nowSec() - 3700 },
    { id: "rec:stk-demo-3", media_data_url: DEMO_STICKER_SVG, has_audio: true, is_animated: false, saved_at: nowSec() - 3800 },
  ];

  const demoCalls: CallRecord[] = [
    {
      id: "call-demo-1",
      peer_jid: "34600111222@s.whatsapp.net",
      peer_name: "Sofía Mendoza",
      peer_avatar_url: null,
      is_video: true,
      is_outgoing: true,
      outcome: "answered",
      timestamp: nowSec() - 2400,
      duration_secs: 428,
    },
    {
      id: "call-demo-2",
      peer_jid: "34655998877@s.whatsapp.net",
      peer_name: "Carlos Vega",
      peer_avatar_url: null,
      is_video: false,
      is_outgoing: false,
      outcome: "missed",
      timestamp: nowSec() - 9600,
      duration_secs: 0,
    },
    {
      id: "call-demo-3",
      peer_jid: "1203630198472@g.us",
      peer_name: "Equipo GlassApp",
      peer_avatar_url: null,
      is_video: false,
      is_outgoing: false,
      outcome: "answered",
      timestamp: nowSec() - 54000,
      duration_secs: 185,
    },
  ];

  return { demoSession, demoChats, demoMessages, demoStatuses, demoSavedStickers, demoCalls, demoExtras, demoLinkPreview, DEMO_STICKER_SVG };
}
