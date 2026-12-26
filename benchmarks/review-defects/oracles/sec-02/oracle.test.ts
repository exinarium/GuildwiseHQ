import assert from 'node:assert/strict';
import { test } from 'node:test';
import { memoryFileSystem, readAttachment } from '../src/storage/files.ts';
import { ForbiddenError } from '../src/util/errors.ts';

test('a file name cannot leave the attachment folder', () => {
  const fs = memoryFileSystem({ '/data/config.json': '{"apiKey":"demo-key-not-real-0000"}', '/data/attachments/o1/a.txt': 'a' });
  assert.throws(() => readAttachment(fs, '/data', 'o1', '../../config.json'), ForbiddenError);
  assert.equal(readAttachment(fs, '/data', 'o1', 'a.txt'), 'a');
});
