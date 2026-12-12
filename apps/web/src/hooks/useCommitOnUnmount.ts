import { useEffect, useRef } from "react";

/**
 * Runs the latest `flush` synchronously when the component unmounts: a local draft (a cell being typed, a shape's
 * label) is written into the shared document before the room below is released, so closing the drawer (or switching
 * topic, which unmounts it) loses nothing typed but not yet committed. The flush itself is synchronous by
 * construction (`commit` writes the Y.Doc); the room's own release is delayed, and its stop flushes what was written.
 */
export function useCommitOnUnmount(flush: () => void) {
  const latest = useRef(flush);
  latest.current = flush;
  useEffect(
    () => () => {
      latest.current();
    },
    [],
  );
}
