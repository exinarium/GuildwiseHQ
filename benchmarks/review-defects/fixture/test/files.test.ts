import assert from 'node:assert/strict';
import { test } from 'node:test';
import { memoryFileSystem, readExport, safeJoin, saveExport } from '../src/storage/files.ts';
import { ForbiddenError, NotFoundError } from '../src/util/errors.ts';

test('joins paths inside the base folder', () => {
  assert.equal(safeJoin('/data', 'exports', 'a.csv'), '/data/exports/a.csv');
  assert.equal(safeJoin('/data', 'exports/../a.csv'), '/data/a.csv');
});

test('refuses paths that leave the base folder', () => {
  assert.throws(() => safeJoin('/data', '..', 'etc'), ForbiddenError);
  assert.throws(() => safeJoin('/data', '/etc/hosts'), ForbiddenError);
  assert.throws(() => safeJoin('/data', '../data-other/x'), ForbiddenError);
});

test('saves and reads an export', () => {
  const fs = memoryFileSystem();
  assert.equal(saveExport(fs, '/data', 'shop-a', 'sales-2026-03.csv', 'id,total\n'), '/data/exports/shop-a/sales-2026-03.csv');
  assert.equal(readExport(fs, '/data', 'shop-a', 'sales-2026-03.csv'), 'id,total\n');
  assert.throws(() => readExport(fs, '/data', 'shop-a', 'missing.csv'), NotFoundError);
  assert.throws(() => readExport(fs, '/data', 'shop-a', '../../../secret.txt'), ForbiddenError);
});
