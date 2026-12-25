import { Loader2 } from "lucide-react";
import { QRCodeSVG } from "qrcode.react";
import type { SessionSnapshot } from "../types";
import { Logo } from "./Logo";

interface QrLoginProps {
  session: SessionSnapshot;
  onRetry: () => void;
  retrying: boolean;
}

const STEPS = [
  "Abre WhatsApp en tu teléfono.",
  "Entra en Dispositivos vinculados.",
  "Toca Vincular dispositivo y apunta a este código.",
];

export function QrLogin({ session, onRetry, retrying }: QrLoginProps) {
  const hasQr = Boolean(session.qr_code && session.qr_code.trim().length > 0);
  const isConnecting = session.status === "connecting";

  return (
    <main className="flex h-full w-full flex-col overflow-y-auto px-10 py-8" style={{ color: "var(--text-primary)" }}>
      <div className="flex items-center gap-3">
        <Logo size={32} />
        <p className="text-lg font-semibold tracking-tight">GlassApp</p>
      </div>

      <div className="my-auto flex items-center justify-center gap-[88px] py-6">
        <div className="flex w-[400px] flex-col gap-7">
          <h1 className="text-4xl leading-[1.12] font-semibold tracking-tight">
            {isConnecting ? "Conectando tu cuenta" : "Vincula tu teléfono"}
          </h1>
          <ol className="flex flex-col gap-3.5 text-base">
            {STEPS.map((step, i) => (
              <li key={step} className="flex items-baseline gap-3.5">
                <span className="w-3 font-semibold" style={{ color: "var(--accent-blue)" }}>{i + 1}</span>
                <span>{step}</span>
              </li>
            ))}
          </ol>
          {hasQr && (
            <p className="text-[13px] leading-normal" style={{ color: "var(--text-secondary)" }}>
              Si vinculas otra cuenta, se borra de este equipo el historial de la anterior.
            </p>
          )}
          {session.error && (
            <p role="alert" className="text-sm" style={{ color: "var(--danger)" }}>{session.error}</p>
          )}
        </div>

        <div className="flex flex-col items-center gap-4">
          <div
            className="flex h-[274px] w-[274px] items-center justify-center rounded-[20px] border bg-white"
            style={{ borderColor: "var(--divider-color)" }}
          >
            {hasQr && !isConnecting ? (
              <QRCodeSVG value={session.qr_code!} size={224} level="M" bgColor="#ffffff" fgColor="#16181d" />
            ) : (
              <div role="status" className="flex flex-col items-center gap-3 text-[13px] text-[#5c616c]">
                <Loader2 className="h-8 w-8 animate-spin" />
                {isConnecting ? "Sincronizando chats..." : "Preparando el código..."}
              </div>
            )}
          </div>
          <button type="button" onClick={onRetry} disabled={retrying} className="btn-text">
            {retrying ? "Reintentando..." : "Generar otro código"}
          </button>
        </div>
      </div>

      <p className="text-xs" style={{ color: "var(--text-secondary)" }}>
        Cliente independiente, sin relación con WhatsApp ni Meta.
      </p>
    </main>
  );
}
