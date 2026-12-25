import { Check, CheckCheck } from "lucide-react";
import type { ReceiptStatus } from "../types";

export function MessageStatusTicks({
  status,
  fromMe,
}: {
  status?: ReceiptStatus;
  fromMe: boolean;
}) {
  if (!fromMe) return null;
  if (status === "read") {
    return (
      <CheckCheck
        aria-label="Leído"
        className="h-3.5 w-3.5 shrink-0 text-[var(--accent-blue)]"
      />
    );
  }
  if (status === "delivered") {
    return (
      <CheckCheck
        aria-label="Entregado"
        className="h-3.5 w-3.5 shrink-0 opacity-80"
      />
    );
  }
  return <Check aria-label="Enviado" className="h-3.5 w-3.5 shrink-0 opacity-75" />;
}
