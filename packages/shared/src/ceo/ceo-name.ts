/**
 * The CEO's name in screen words. No run-time imports: the involvement words read it, and the involvement schema reads
 * those.
 */

/** The CEO's name when the organization has not given its CEO another name. */
export const DEFAULT_CEO_NAME = 'Ada';

/** The CEO's real name in place of the whole word "Ada" (never inside a word such as "Adapter"). */
export const withCeoName = (s: string, name: string): string => (name ? s.replace(/\bAda\b/g, name) : s);

/** The most characters a CEO's name can have (the same limit as a hired agent's name). */
export const CEO_NAME_MAX = 60;
