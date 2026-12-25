interface SwitchProps {
  label: string;
  checked: boolean;
  disabled?: boolean;
  onChange: () => void;
}

export function Switch({ label, checked, disabled, onChange }: SwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={onChange}
      className="flex h-11 w-11 shrink-0 cursor-pointer items-center disabled:opacity-50"
    >
      <span
        className="relative h-[26px] w-11 rounded-full transition-colors"
        style={{ background: checked ? "var(--accent-blue)" : "var(--switch-off)" }}
      >
        <span
          className="absolute top-[3px] h-5 w-5 rounded-full transition-[left]"
          style={{ left: checked ? 21 : 3, background: checked ? "var(--on-accent)" : "#ffffff" }}
        />
      </span>
    </button>
  );
}
