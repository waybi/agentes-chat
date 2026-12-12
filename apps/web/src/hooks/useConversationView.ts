import { useCallback, useEffect, useState } from "react";
import { STORAGE_KEYS, storage } from "@/lib/storage";

/** Which of a conversation's two views is showing: its messages or its topics. */
export type ConversationView = "messages" | "topics";

const read = (key: string): ConversationView => (storage.get(key) === "topics" ? "topics" : "messages");

/**
 * A conversation's view, kept per conversation on this browser. Every conversation starts on its messages (the ones
 * in no topic live only there); one switched to its topics opens on them next time, until it is switched back.
 */
export function useConversationView(channelId: string): [ConversationView, (view: ConversationView) => void] {
  const key = `${STORAGE_KEYS.conversationView}.${channelId}`;
  const [view, setView] = useState<ConversationView>(() => read(key));
  useEffect(() => setView(read(key)), [key]);
  const set = useCallback(
    (next: ConversationView) => {
      setView(next);
      storage.set(key, next);
    },
    [key],
  );
  return [view, set];
}
