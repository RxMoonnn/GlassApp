import { useEffect, useState } from "react";
import { getMessageExtras } from "../api";
import type { MessageExtras } from "../types";

const known = new Map<string, Promise<MessageExtras>>();

/** Details of a message's file (pages, length, waveform), asked for once per message. */
export function useMessageExtras(chatJid: string, messageId: string): MessageExtras {
  const [extras, setExtras] = useState<MessageExtras>({});
  useEffect(() => {
    let gone = false;
    const key = `${chatJid}:${messageId}`;
    let request = known.get(key);
    if (!request) {
      if (known.size > 400) known.clear();
      request = getMessageExtras(chatJid, messageId).catch(() => {
        known.delete(key);
        return {};
      });
      known.set(key, request);
    }
    void request.then((value) => !gone && setExtras(value));
    return () => {
      gone = true;
    };
  }, [chatJid, messageId]);
  return extras;
}
