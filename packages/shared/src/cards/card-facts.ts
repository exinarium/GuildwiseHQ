/** `aom card facts`: another open card of the project whose last build changes some of the same files. */
export interface CardFactsOverlap {
  ref: string;
  title: string;
  /** The shared files, sorted, at most CARD_FACTS_OVERLAP_PATHS_MAX. */
  paths: string[];
}

/** At most this many overlapping cards are listed (most shared files first, then card number). */
export const CARD_FACTS_OVERLAP_CARDS_MAX = 5;
/** At most this many shared files per overlapping card. */
export const CARD_FACTS_OVERLAP_PATHS_MAX = 10;
