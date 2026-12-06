import { z } from 'zod';

/** Removes one leading "TITLE:" (any case, whitespace around it); text later in the title is never touched. */
export const stripTitlePrefix = (t: string): string => t.replace(/^\s*title\s*:\s*/i, '').trim();

/** A title written by intake: the prefix stripped, then 1-300 characters (empty after the strip is refused). */
export const IntakeTitleSchema = z.string().transform(stripTitlePrefix).pipe(z.string().min(1).max(300));
