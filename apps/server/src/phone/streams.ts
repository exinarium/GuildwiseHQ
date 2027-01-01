/*
 * The open change streams of phone keys in this process, so removing a key closes its streams at once. Streams in
 * another process notice within PHONE_STREAM_RECHECK_MS through their own key check.
 */

const open = new Map<string, Set<() => void>>();

/** Registers an open stream of a key; returns the function that forgets it. */
export function registerPhoneStream(keyId: string, close: () => void): () => void {
  const set = open.get(keyId) ?? new Set();
  set.add(close);
  open.set(keyId, set);
  return () => {
    set.delete(close);
    if (set.size === 0 && open.get(keyId) === set) open.delete(keyId);
  };
}

/** How many streams a key has open now. */
export const openPhoneStreams = (keyId: string): number => open.get(keyId)?.size ?? 0;

/** Closes every open stream of these keys. */
export function closePhoneStreams(keyIds: readonly string[]): void {
  for (const id of keyIds) {
    const set = open.get(id);
    if (!set) continue;
    for (const close of [...set]) close();
    open.delete(id);
  }
}
