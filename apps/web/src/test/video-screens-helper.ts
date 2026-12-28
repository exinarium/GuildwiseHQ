import { afterEach, beforeEach } from 'vitest';
import { CURRENT_SCREENS, SECTION_VIDEOS } from '../lib/videos.ts';

type Mutable = { screens: number };

/** Marks videos as recorded on the current screens (all of them when no slug is given), as a new recording would. */
export const markCurrent = (...slugs: string[]) => {
  for (const s of slugs.length ? slugs : Object.keys(SECTION_VIDEOS))
    (SECTION_VIDEOS[s] as Mutable).screens = CURRENT_SCREENS;
};

/** Marks videos as recordings of older screens, hidden (all of them when no slug is given), as the registry has them now. */
export const markOld = (...slugs: string[]) => {
  for (const s of slugs.length ? slugs : Object.keys(SECTION_VIDEOS))
    (SECTION_VIDEOS[s] as Mutable).screens = CURRENT_SCREENS - 1;
};

/**
 * For the tests of the video paths themselves: every video is shown, as if all were recorded on the current screens;
 * the registry is put back after each test.
 */
export function withCurrentVideos() {
  let before: Record<string, number> = {};
  beforeEach(() => {
    before = Object.fromEntries(Object.entries(SECTION_VIDEOS).map(([k, v]) => [k, v.screens]));
    markCurrent();
  });
  afterEach(() => {
    for (const [k, v] of Object.entries(before)) (SECTION_VIDEOS[k] as Mutable).screens = v;
  });
}
