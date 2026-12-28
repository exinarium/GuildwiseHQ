import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { pastedRangesOf } from './Composer.tsx';

const key = (threadId: string) => `aom.chatDraft.${threadId}`;

/** The box text with what was pasted into it. `allPasted`: the marks are unknown, so all of the text counts as pasted. */
interface DraftState {
  text: string;
  pastes: string[];
  allPasted: boolean;
}

/** The paste marks of the box, to keep with a message that is put back in it. */
export interface PasteMarks {
  pastes: string[];
  allPasted: boolean;
}

const EMPTY: DraftState = { text: '', pastes: [], allPasted: false };
const MAX_PASTES = 50;

/** Stored as `{ v: 2, text, pastes, allPasted }`; any other non-empty value (an older draft, an unreadable one) is all pasted. */
function parse(raw: string | null): DraftState {
  if (!raw) return EMPTY;
  try {
    const v = JSON.parse(raw) as Partial<DraftState> & { v?: unknown };
    if (
      v &&
      typeof v === 'object' &&
      v.v === 2 &&
      typeof v.text === 'string' &&
      Array.isArray(v.pastes) &&
      v.pastes.every((p) => typeof p === 'string')
    )
      return v.text
        ? { text: v.text, pastes: v.pastes.slice(-MAX_PASTES), allPasted: v.allPasted === true }
        : EMPTY;
  } catch {
    /* not JSON: an older draft, handled below */
  }
  return { text: raw, pastes: [], allPasted: true };
}

function read(threadId: string): DraftState {
  try {
    return parse(localStorage.getItem(key(threadId)));
  } catch {
    return EMPTY;
  }
}

/** Text the app put in the box (a prefill) is not the owner's own: all of it counts as pasted. */
function prefilled(text: string): DraftState {
  return text ? { text, pastes: [], allPasted: true } : EMPTY;
}

function save(threadId: string, s: DraftState): void {
  try {
    if (s.text) localStorage.setItem(key(threadId), JSON.stringify({ v: 2, ...s }));
    else localStorage.removeItem(key(threadId));
  } catch {
    /* storage full or blocked: the draft just is not saved */
  }
}

/**
 * The composer text, kept per thread in localStorage so leaving the chat does not lose it, with the texts pasted into it
 * (stored together, so a restored draft keeps its paste marks). `initial` wins over a saved draft and counts as pasted.
 * `initialKey` changes when a new `initial` arrives for the same thread (a new prefill while the chat is open).
 */
export function useDraft(threadId: string, initial?: string, initialKey?: string) {
  const [state, setState] = useState<DraftState>(() =>
    initial !== undefined ? prefilled(initial) : read(threadId),
  );
  const ref = useRef(state);
  ref.current = state;
  const commit = useCallback(
    (next: DraftState) => {
      ref.current = next;
      setState(next);
      save(threadId, next);
    },
    [threadId],
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: reload only when the thread or the prefill changes
  useEffect(() => {
    const next = initial !== undefined ? prefilled(initial) : read(threadId);
    ref.current = next;
    setState(next);
  }, [threadId, initialKey]);
  const setDraft = useCallback(
    (v: string | ((d: string) => string)) => {
      const cur = ref.current;
      const text = typeof v === 'function' ? v(cur.text) : v;
      if (text === cur.text) return;
      commit(text ? { ...cur, text } : EMPTY);
    },
    [commit],
  );
  const marks = useMemo(
    () => ({
      /** A text was pasted into the box. */
      add: (text: string) => {
        const cur = ref.current;
        commit({ ...cur, pastes: [...cur.pastes, text].slice(-MAX_PASTES) });
      },
      /** The ranges of `body` that count as pasted. */
      rangesFor: (body: string): Array<{ start: number; end: number }> =>
        ref.current.allPasted ? [{ start: 0, end: body.length }] : pastedRangesOf(body, ref.current.pastes),
      snapshot: (): PasteMarks => ({ pastes: ref.current.pastes, allPasted: ref.current.allPasted }),
      /** Marks of a message put back in the box: added to the current ones. */
      restore: (s: PasteMarks) => {
        const cur = ref.current;
        commit({
          ...cur,
          pastes: [...cur.pastes, ...s.pastes].slice(-MAX_PASTES),
          allPasted: cur.allPasted || s.allPasted,
        });
      },
    }),
    [commit],
  );
  return [state.text, setDraft, marks] as const;
}
