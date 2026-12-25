import { useEffect, useState, type RefObject } from "react";
import { refreshAvatar } from "../api";

const DAY = 86_400;
/** What WhatsApp answered this session; `null` means the person shows no photo. */
const answers = new Map<string, string | null>();
/** Photos that keep failing are not asked for endlessly. */
const MAX_ASKS = 3;
const asks = new Map<string, number>();
const pending = new Map<string, Promise<string | null>>();

/** WhatsApp's photo links carry their expiry date (`oe`, hexadecimal seconds). */
export function isStaleAvatar(url: string, now = Date.now() / 1000): boolean {
  if (!url) return true;
  const expires = /[?&]oe=([0-9a-f]+)/i.exec(url)?.[1];
  return expires !== undefined && parseInt(expires, 16) < now + DAY;
}

function ask(jid: string, known: string): Promise<string | null> {
  let request = pending.get(jid);
  if (!request) {
    request = refreshAvatar(jid, known)
      .then((url) => {
        answers.set(jid, url);
        asks.set(jid, (asks.get(jid) ?? 0) + 1);
        return url;
      })
      .finally(() => pending.delete(jid));
    pending.set(jid, request);
  }
  return request;
}

/** The photo to show for `jid`. When its link is missing, expired or failed, a new one is asked
 *  for as soon as the photo is on screen. */
export function useFreshAvatar(
  box: RefObject<HTMLElement | null>,
  jid: string | undefined,
  given: string,
  failed: string
): string {
  const [, redraw] = useState(0);
  const askable = Boolean(jid && /@(s\.whatsapp\.net|lid|g\.us)$/.test(jid));
  const answer = askable ? answers.get(jid!) : undefined;
  const usable = (url: string) => url !== failed && !isStaleAvatar(url);
  const url = usable(given) || !answer ? given : answer;
  const needed =
    askable && !usable(url) && answer !== null && (asks.get(jid!) ?? 0) < MAX_ASKS;

  useEffect(() => {
    if (!needed || !box.current) return;
    let timer = 0;
    let tries = 0;
    let gone = false;
    const run = () => {
      ask(jid!, url).then(
        () => !gone && redraw((n) => n + 1),
        // No connection yet: try again a few times, further apart.
        () => {
          if (!gone && ++tries < 6) timer = window.setTimeout(run, 5000 * 2 ** (tries - 1));
        }
      );
    };
    const seen = new IntersectionObserver((entries) => {
      if (!entries.some((e) => e.isIntersecting)) return;
      seen.disconnect();
      run();
    });
    seen.observe(box.current);
    return () => {
      gone = true;
      seen.disconnect();
      window.clearTimeout(timer);
    };
  }, [needed, jid, url]);

  return url;
}
