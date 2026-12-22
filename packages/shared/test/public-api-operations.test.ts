import { describe, expect, it } from 'vitest';
import { opOf, PUBLIC_API_OPERATIONS } from '../src/index.ts';

describe('public API operations table', () => {
  const ops = Object.entries(PUBLIC_API_OPERATIONS);

  it('keys every row by its own id', () => {
    for (const [id, op] of ops) expect(op.id).toBe(id);
  });

  it('declares each method and path once, so no route gets two handlers', () => {
    const routes = ops.map(([, op]) => `${op.method} ${op.path}`);
    expect(new Set(routes).size).toBe(routes.length);
  });

  it('lists the Ada chat reads and writes once, under their own ids', () => {
    const chat = ops.filter(([, op]) => op.path === '/api/v1/ada/messages').map(([id]) => id);
    expect(chat.sort()).toEqual(['ada.message.post', 'ada.messages.list']);
    expect(() => opOf('ada.messages')).toThrow(/unknown public API operation/);
  });

  it('gives the read rows GET, the read rate class and the operation name authenticateOrgKey takes', () => {
    for (const id of [
      'projects.list',
      'board.get',
      'cards.thread',
      'desk.history',
      'deploy.runs',
      'ada.report',
    ]) {
      expect(opOf(id)).toMatchObject({ id, operation: id, method: 'GET', rateClass: 'read' });
    }
  });
});
