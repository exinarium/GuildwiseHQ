import { describe, expect, it } from 'vitest';
import { libraryMediaUrl, librarySlug } from '../src/video/library.ts';

describe('library markers and media service URLs', () => {
  it('takes the slug of a safe marker only', () => {
    expect(librarySlug('lib:agents')).toBe('agents');
    expect(librarySlug('lib:help-2')).toBe('help-2');
    for (const bad of ['lib:../x', 'lib:', 'lib:A', 'lib:-x', 'agents', 'lib:a/b', 42, null, undefined])
      expect(librarySlug(bad)).toBeNull();
  });

  it('builds <base>/videos/<slug>.<ext>, keeping a path prefix and dropping a query string', () => {
    expect(libraryMediaUrl('http://media:80', 'agents', 'mp4')).toBe('http://media/videos/agents.mp4');
    expect(libraryMediaUrl('http://media:8080/', 'agents', 'vtt')).toBe(
      'http://media:8080/videos/agents.vtt',
    );
    expect(libraryMediaUrl('https://cdn.example/media/?x=1#y', 'agents', 'mp4')).toBe(
      'https://cdn.example/media/videos/agents.mp4',
    );
  });
});
