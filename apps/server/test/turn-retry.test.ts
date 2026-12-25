import { describe, expect, it } from 'vitest';
import { cutOffDecision, rpcChangesState, toolChangesState } from '../src/chat/turn-retry.ts';

const base = { ownerTurn: true, isRetry: false, acted: false, localTools: false, observedAll: true };

describe('cutOffDecision', () => {
  it('retries an owner turn that did nothing', () => {
    expect(cutOffDecision(base)).toBe('retry');
    expect(cutOffDecision({ ...base, observedAll: false })).toBe('retry');
    expect(cutOffDecision({ ...base, localTools: true, observedAll: true })).toBe('retry');
  });
  it('never retries after an action, a retry, or a turn that is not the owner’s', () => {
    expect(cutOffDecision({ ...base, acted: true })).toBe('not_answered');
    expect(cutOffDecision({ ...base, isRetry: true })).toBe('not_answered');
    expect(cutOffDecision({ ...base, ownerTurn: false })).toBe('not_answered');
  });
  it('counts a local-tool turn the server did not watch whole as acted', () => {
    expect(cutOffDecision({ ...base, localTools: true, observedAll: false })).toBe('not_answered');
  });
});

describe('rpcChangesState', () => {
  it.each([
    'card.get',
    'thread.read',
    'ledger.search',
    'card.facts',
    'question.status',
    'test.files.status',
    'deploy.status',
    'env.suites',
    'consult.show',
    'phase.list',
    'org.catalogue',
    'org.validate',
    'skill.show',
    'skill.list',
    'session.show',
    'board.show',
    'runner.status',
    'runner.logs',
    'source.read',
    'card.attachments',
    'graph.query',
    'graph.impact',
  ])('%s only reads', (m) => {
    expect(rpcChangesState(m, {})).toBe(false);
  });
  it('treats writes and unknown methods as changes', () => {
    for (const m of [
      'card.comment',
      'card.create',
      'thread.post',
      'devops.request',
      'runner.restart',
      'nope',
    ])
      expect(rpcChangesState(m, {})).toBe(true);
  });
  it('reads the aom ceo op and its sub-command', () => {
    for (const op of ['snapshot', 'show', 'search', 'route', 'costs', 'backlog', 'devops_status', 'diag'])
      expect(rpcChangesState('ceo', { op })).toBe(false);
    expect(rpcChangesState('ceo', { op: 'task', sub: 'list' })).toBe(false);
    expect(rpcChangesState('ceo', { op: 'task', sub: 'create' })).toBe(true);
    expect(rpcChangesState('ceo', { op: 'topic', sub: 'list' })).toBe(false);
    expect(rpcChangesState('ceo', { op: 'job', sub: 'repeats' })).toBe(false);
    expect(rpcChangesState('ceo', { op: 'job', sub: 'start' })).toBe(true);
    expect(rpcChangesState('ceo', { op: 'permission', sub: 'poll' })).toBe(false);
    expect(rpcChangesState('ceo', { op: 'permission', sub: 'ask' })).toBe(true);
    expect(rpcChangesState('ceo', { op: 'act', dryRun: true })).toBe(false);
    expect(rpcChangesState('ceo', { op: 'act' })).toBe(true);
    expect(rpcChangesState('ceo', { op: 'delegate', dryRun: true })).toBe(false);
    expect(rpcChangesState('ceo', { op: 'restart' })).toBe(true);
    expect(rpcChangesState('ceo', undefined)).toBe(true);
  });
  it('counts every Desk chat step as an action, so a turn that showed or decided Desk items is never run again', () => {
    for (const sub of ['waiting', 'decide', 'clarify', 'leave'])
      expect(rpcChangesState('ceo', { op: 'desk_chat', sub })).toBe(true);
  });
});

describe('toolChangesState', () => {
  it('reads only the read tools as safe', () => {
    for (const t of ['Read', 'Grep', 'Glob', 'LS', 'WebSearch', 'WebFetch', 'TodoWrite', 'NotebookRead'])
      expect(toolChangesState(t)).toBe(false);
    for (const t of [
      'Bash',
      'Edit',
      'Write',
      'MultiEdit',
      'mcp__github__create',
      'exec_command',
      'apply_patch',
      'x',
    ])
      expect(toolChangesState(t)).toBe(true);
  });
});
