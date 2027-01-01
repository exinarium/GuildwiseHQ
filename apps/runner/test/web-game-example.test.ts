import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CAPACITOR_WEB_GAME_FILES, matchStarters } from '@aom/shared';
import { describe, expect, it } from 'vitest';
// @ts-expect-error: a plain script of the fixture, without types
import { moonPng, popWav } from './fixtures/web-game-example/make-assets.mjs';

const dir = join(import.meta.dirname, 'fixtures', 'web-game-example');
const read = (p: string) => readFileSync(join(dir, p));

describe('the invented example game used as the proof of the web-game starter', () => {
  it('has pictures, a sound, saved progress and one library loaded from the internet', () => {
    const page = read('game/index.html').toString();
    const game = read('game/game.js').toString();
    expect(page).toContain('src="img/moon.png"');
    expect(read('game/style.css').toString()).toMatch(/img\/pond\.svg[\s\S]*img\/star\.svg/);
    expect(game).toContain("fetch('sounds/pop.wav')");
    expect(game).toContain("localStorage.setItem('starpond.best'");
    const vendor = JSON.parse(read('vendor.json').toString());
    expect(vendor).toHaveLength(1);
    expect(page).toContain(`<script src="${vendor[0].url}"></script>`);
    expect(vendor[0]).toMatchObject({ package: 'canvas-confetti', version: '1.9.4', licence: 'ISC' });
  });

  it('ships its own picture and sound, made by the committed script', () => {
    expect(read('game/img/moon.png').equals(moonPng())).toBe(true);
    expect(read('game/sounds/pop.wav').equals(popWav())).toBe(true);
    expect(read('game/img/moon.png').subarray(1, 4).toString()).toBe('PNG');
    expect(read('game/sounds/pop.wav').subarray(8, 12).toString()).toBe('WAVE');
  });

  it('is recognised as the web-game starter once placed in a project made from it', () => {
    const files: Record<string, string> = {
      ...CAPACITOR_WEB_GAME_FILES,
      'game/index.html': read('game/index.html').toString(),
    };
    const view = { files: Object.keys(files), read: (rel: string) => files[rel] ?? null };
    expect(matchStarters(view)).toEqual(['capacitor-web-game']);
  });

  it('replaces the placeholder game test, and only that one', () => {
    const spec = read('game.spec.ts.txt').toString();
    expect(CAPACITOR_WEB_GAME_FILES['tests/e2e/game.spec.ts']).toBeTruthy();
    for (const s of ['Star Pond', '#best', 'body > canvas', 'outside', 'page.reload()'])
      expect(spec).toContain(s);
  });
});
