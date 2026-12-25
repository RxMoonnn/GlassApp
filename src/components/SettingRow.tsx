import type { ReactNode } from "react";

interface SettingRowProps {
  title: string;
  detail?: string;
  children?: ReactNode;
}

export function SettingRow({ title, detail, children }: SettingRowProps) {
  return (
    <div
      className="flex items-center gap-6 border-t py-3.5"
      style={{ borderColor: "var(--divider-color)" }}
    >
      <div className="min-w-0 flex-1">
        <h3 className="text-[15px] font-medium" style={{ color: "var(--text-primary)" }}>
          {title}
        </h3>
        {detail && (
          <p className="mt-0.5 text-[13px]" style={{ color: "var(--text-secondary)" }}>
            {detail}
          </p>
        )}
      </div>
      {children}
    </div>
  );
}
