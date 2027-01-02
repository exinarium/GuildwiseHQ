/** What a screen calls the DevOps engineer when the computer has none yet, or the name is not known. */
export const DEVOPS_FALLBACK = 'the DevOps engineer';

/** The DevOps engineer's own name, or "the DevOps engineer" when there is none or it is not known. */
export const devopsNameOr = (name?: string | null): string => name?.trim() || DEVOPS_FALLBACK;

/** The text with its first letter in capitals, for a name or "the DevOps engineer" at the start of a sentence. */
export const sentenceStart = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);
