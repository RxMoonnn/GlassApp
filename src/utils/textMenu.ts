import type { MouseEvent } from "react";

/** The browser's own menu only where text is written: it has the spelling suggestions. */
export function keepTextMenu(e: MouseEvent): void {
  if (!(e.target as Element).closest("textarea, input, [contenteditable='true']")) e.preventDefault();
}
