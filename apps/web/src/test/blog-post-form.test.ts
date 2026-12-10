import { describe, expect, it } from 'vitest';
import { changedFields, isFormDirty, mergeForm, type PostForm } from '../pages/platform/blogPostForm.ts';

const form = (over: Partial<PostForm> = {}): PostForm => ({
  title: 'Title',
  summary: 'Summary',
  body: 'Body',
  tags: ['ai-agents', 'automation'],
  cover: 'ai-agents',
  alt: 'An abstract picture',
  sources: '',
  metaTitle: '',
  metaDesc: '',
  noindex: false,
  social: {},
  ...over,
});

describe('blog post form helpers', () => {
  it('tags in another order and empty social captions do not count as changes', () => {
    const base = form();
    expect(isFormDirty(form({ tags: ['automation', 'ai-agents'] }), base)).toBe(false);
    expect(isFormDirty(form({ social: { xText: '', hashtags: { x: [] } } }), base)).toBe(false);
    expect(changedFields(form({ body: 'Edited', noindex: true }), base)).toEqual(['body', 'noindex']);
  });

  it('ignored fields never make the form dirty', () => {
    expect(isFormDirty(form({ cover: 'how-to' }), form(), ['cover'])).toBe(false);
    expect(isFormDirty(form({ cover: 'how-to' }), form())).toBe(true);
  });

  it('untouched fields take the newer copy, edited fields keep the form value', () => {
    const base = form();
    const cur = form({ body: 'Typed', social: { xText: 'Mine' } });
    const next = form({ body: 'Server body', summary: 'Server summary', social: { xText: 'Theirs' } });
    const { form: merged, kept } = mergeForm(cur, base, next);
    expect(merged.body).toBe('Typed');
    expect(merged.social).toEqual({ xText: 'Mine' });
    expect(merged.summary).toBe('Server summary');
    expect(kept).toEqual(['body', 'social']);
  });

  it('a clean form merges to the newer copy', () => {
    const next = form({ title: 'New' });
    expect(mergeForm(form(), form(), next)).toEqual({ form: next, kept: [] });
  });
});
