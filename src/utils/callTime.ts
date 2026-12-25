import { useEffect, useState } from "react";

export function formatCallTime(total: number): string {
  const two = (n: number) => String(n).padStart(2, "0");
  const hours = Math.floor(total / 3600);
  const rest = `${two(Math.floor(total / 60) % 60)}:${two(total % 60)}`;
  return hours ? `${hours}:${rest}` : rest;
}

/** Seconds since `start`, taken from the clock so a hidden window does not fall behind. */
export function useCallSeconds(start?: number | null): number {
  const read = () => (start ? Math.max(0, Math.floor((Date.now() - start) / 1000)) : 0);
  const [seconds, setSeconds] = useState(read);
  useEffect(() => {
    setSeconds(read());
    if (!start) return;
    const timer = window.setInterval(() => setSeconds(read()), 500);
    return () => window.clearInterval(timer);
  }, [start]);
  return seconds;
}
