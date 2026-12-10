import type { BlogPost, SocialCaptions } from '@aom/shared';

export const sourcesToText = (p: BlogPost) => p.sources.map((s) => `${s.title} | ${s.url}`).join('\n');
export const textToSources = (t: string) =>
  t
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const i = l.lastIndexOf('|');
      return i > 0 ? { title: l.slice(0, i).trim(), url: l.slice(i + 1).trim() } : { title: l, url: l };
    });

/** Empty captions and empty hashtag lists are left out of the saved post. */
export function cleanSocial(c: SocialCaptions): SocialCaptions {
  const hashtags = Object.fromEntries(Object.entries(c.hashtags ?? {}).filter(([, v]) => v?.length));
  return {
    ...(c.facebookText ? { facebookText: c.facebookText } : {}),
    ...(c.linkedinText ? { linkedinText: c.linkedinText } : {}),
    ...(c.xText ? { xText: c.xText } : {}),
    ...(c.blueskyText ? { blueskyText: c.blueskyText } : {}),
    ...(Object.keys(hashtags).length ? { hashtags } : {}),
  };
}

/** The fields of the post editor the writer can change. */
export type PostForm = {
  title: string;
  summary: string;
  body: string;
  tags: string[];
  /** the stock cover key (`coverImage.defaultKey`) */
  cover: string;
  alt: string;
  sources: string;
  metaTitle: string;
  metaDesc: string;
  noindex: boolean;
  social: SocialCaptions;
};

export const formFromPost = (p: BlogPost): PostForm => ({
  title: p.title,
  summary: p.summary,
  body: p.bodyMarkdown,
  tags: p.tags,
  cover: p.coverImage.defaultKey,
  alt: p.coverImage.alt,
  sources: sourcesToText(p),
  metaTitle: p.seo.metaTitle ?? '',
  metaDesc: p.seo.metaDescription ?? '',
  noindex: !!p.seo.noindex,
  social: p.social,
});

const FIELDS = [
  'title',
  'summary',
  'body',
  'tags',
  'cover',
  'alt',
  'sources',
  'metaTitle',
  'metaDesc',
  'noindex',
  'social',
] as const satisfies readonly (keyof PostForm)[];

const norm = (k: keyof PostForm, v: PostForm[keyof PostForm]) =>
  k === 'tags' ? [...(v as string[])].sort() : k === 'social' ? cleanSocial(v as SocialCaptions) : v;

/** Two values of one field are the same (tags in any order, empty social captions count as absent). */
export const sameField = <K extends keyof PostForm>(k: K, a: PostForm[K], b: PostForm[K]) =>
  JSON.stringify(norm(k, a)) === JSON.stringify(norm(k, b));

/** The fields of `form` that differ from `base`; `ignore` leaves fields out of the comparison. */
export const changedFields = (form: PostForm, base: PostForm, ignore: readonly (keyof PostForm)[] = []) =>
  FIELDS.filter((k) => !ignore.includes(k) && !sameField(k, form[k], base[k]));

export const isFormDirty = (form: PostForm, base: PostForm, ignore: readonly (keyof PostForm)[] = []) =>
  changedFields(form, base, ignore).length > 0;

/**
 * Three-way merge of the form with a newer server copy: fields the writer left as they were in `base` take
 * `next`, fields the writer changed keep the form value (`kept` names them).
 */
export function mergeForm(
  form: PostForm,
  base: PostForm,
  next: PostForm,
): { form: PostForm; kept: (keyof PostForm)[] } {
  const kept = changedFields(form, base);
  const out: PostForm = { ...next };
  for (const k of kept) (out as Record<keyof PostForm, unknown>)[k] = form[k];
  return { form: out, kept };
}
