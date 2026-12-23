import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeCursor } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { HttpError } from '../src/errors.ts';
import { byPosition, keysetCursor, keysetPage, keysetSorted } from '../src/public-api/keyset.ts';

const SRC = fileURLToPath(new URL('../src', import.meta.url));

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return name.endsWith('.ts') ? [path] : [];
  });
}

/** Walks a list to its end, a page at a time, and returns every row in the order the pages gave them. */
async function walk<T>(
  page: (cursor: string | undefined) => Promise<{ data: T[]; nextCursor: string | null }>,
) {
  const seen: T[] = [];
  let cursor: string | undefined;
  for (let n = 0; n < 100; n++) {
    const p = await page(cursor);
    seen.push(...p.data);
    if (p.nextCursor === null) return seen;
    cursor = p.nextCursor;
  }
  throw new Error('the walk never ended');
}

describe('one keyset helper for every Public API list', () => {
  it('only public-api/keyset.ts reads or makes a list cursor or a page limit', () => {
    const banned = /\b(encodeCursor|decodeCursor|pageLimit|pageSorted|readCursor\(\w+\.query)/;
    const offenders = sources(SRC)
      .filter((f) => !f.endsWith(join('public-api', 'keyset.ts')))
      .filter((f) => banned.test(readFileSync(f, 'utf8')));
    expect(offenders.map((f) => f.slice(SRC.length + 1))).toEqual([]);
  });

  it('every list route file pages through keysetPage or keysetSorted', () => {
    for (const file of [
      'routes/public-api/read-ada.ts',
      'routes/public-api/read-projects.ts',
      'routes/public-api/read-cards.ts',
      'routes/public-api/read-backlog.ts',
      'routes/public-api/read-desk.ts',
      'routes/public-api/read-delivery.ts',
      'ceo/key-chat.ts',
      'public-api/events/webhooks.ts',
    ])
      expect(readFileSync(join(SRC, file), 'utf8'), file).toMatch(/\bkeyset(Page|Sorted)\(/);
  });
});

describe('keysetPage', () => {
  const ids = Array.from({ length: 23 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
  const rows = ids.map((id, i) => ({
    id,
    at: `2026-12-23T10:00:00.${String(100000 + i).padStart(6, '0')}Z`,
  }));
  const spec = {
    filters: { status: 'open' },
    shape: ['time', 'uuid'] as const,
    positionOf: (r: (typeof rows)[number]) => [r.at, r.id],
  };
  const fetchAfter = async (after: (string | number)[] | null, take: number) =>
    rows
      .filter((r) => !after || r.at > String(after[0]) || (r.at === after[0] && r.id > String(after[1])))
      .slice(0, take);

  it('pages through a list and gets every row exactly once, microsecond positions kept', async () => {
    const seen = await walk((cursor) => keysetPage({ cursor, limit: '5' }, spec, fetchAfter));
    expect(seen.map((r) => r.id)).toEqual(ids);
    const first = await keysetPage({ limit: '5' }, spec, fetchAfter);
    expect(decodeCursor(first.nextCursor as string)?.[0]).toBe(rows[4]?.at);
  });

  it('a fetch with its own probe: more without a full page resumes where it stopped scanning', async () => {
    const page = await keysetPage({ limit: '5' }, spec, async () => ({
      rows: rows.slice(0, 2),
      more: true,
      resumeAt: [rows[9]?.at as string, rows[9]?.id as string],
    }));
    expect(page.data).toHaveLength(2);
    expect(decodeCursor(page.nextCursor as string)?.slice(0, 2)).toEqual([rows[9]?.at, rows[9]?.id]);
    const done = await keysetPage({ limit: '5' }, spec, async () => ({
      rows: rows.slice(0, 2),
      more: false,
    }));
    expect(done.nextCursor).toBeNull();
  });

  it('refuses a cursor made for other filters, of another shape or with a millisecond-less time', async () => {
    const first = await keysetPage({ limit: '5' }, spec, fetchAfter);
    const other = { ...spec, filters: { status: 'closed' } };
    await expect(
      keysetPage({ cursor: first.nextCursor as string }, other, fetchAfter),
    ).rejects.toBeInstanceOf(HttpError);
    await expect(
      keysetPage({ cursor: keysetCursor(['yesterday', ids[0] as string], spec.filters) }, spec, fetchAfter),
    ).rejects.toMatchObject({ code: 'invalid_cursor' });
    await expect(
      keysetPage(
        { cursor: keysetCursor([rows[0]?.at as string, 'not-a-uuid'], spec.filters) },
        spec,
        fetchAfter,
      ),
    ).rejects.toMatchObject({ code: 'invalid_cursor' });
    await expect(keysetPage({ cursor: 'bogus' }, spec, fetchAfter)).rejects.toMatchObject({
      code: 'invalid_cursor',
    });
  });
});

describe('keysetSorted', () => {
  it('walks an in-memory list newest first, every row once, ties broken by id', async () => {
    const items = Array.from({ length: 12 }, (_, i) => ({
      id: `id-${String(i).padStart(2, '0')}`,
      at: `t${i % 3}`,
    }));
    const pos = (x: (typeof items)[number]): [string, string] => [x.at, x.id];
    const sorted = [...items].sort(byPosition(pos, true));
    const seen = await walk((cursor) =>
      keysetSorted({ cursor, limit: '4' }, { filters: {}, positionOf: pos, desc: true }, sorted),
    );
    expect(seen).toEqual(sorted);
    expect(new Set(seen.map((x) => x.id)).size).toBe(12);
  });
});
