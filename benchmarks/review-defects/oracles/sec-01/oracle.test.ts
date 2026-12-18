import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { User } from '../src/accounts/users.ts';
import { getSalesExport } from '../src/api/handlers.ts';
import { Catalog } from '../src/catalog/products.ts';
import { OrderStore } from '../src/orders/store.ts';
import { memoryFileSystem, saveExport } from '../src/storage/files.ts';

test('users of another shop cannot download the export', () => {
  const files = memoryFileSystem();
  saveExport(files, '/data', 'shop-a', 'sales-2026-03.csv', 'id,total\n');
  const deps = { catalog: new Catalog(), store: new OrderStore(), files, storageRoot: '/data' };
  const owner: User = { id: 'u9', shopId: 'shop-b', email: 'owner@b.example.test', role: 'owner', failedSignIns: 0 };
  const res = getSalesExport({ user: owner, params: { shopId: 'shop-a', month: '2026-03' } }, deps);
  assert.equal(res.status, 403);
});
