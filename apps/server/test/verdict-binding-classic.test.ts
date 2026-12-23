import { VERDICT_HEAD_MISSING } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { classicBound, landingBinding } from '../src/commands/verdict-binding.ts';
import { closeAdminPool, inRolledBackTransaction, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { leanPipeline, SHA1, SHA2 } from './helpers/lean.ts';
import {
  approve,
  cardRow,
  changes,
  DIFF_SMALL,
  eventsOfType,
  handoff,
  hireTeam,
  testFail,
  testPass,
} from './helpers/pipeline.ts';
import { freshState } from './helpers/shifts.ts';
import { createWorld, ok, until, type World } from './helpers/world.ts';

/** Classic workflows (code v1 to v5): review and test verdicts bound to the commit they were given for. */
let w: World;
let r: FakeRunner;
let p: ReturnType<typeof leanPipeline>;
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  r = await w.connectRunner();
  p = leanPipeline(w, r);
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

const finalize = (id: string) =>
  ok<any>(w.t.req('POST', `/api/cards/${id}/finalize`, { cookie: w.owner.cookie, body: {} }));
const executes = (cardId: string, from = 0) =>
  r
    .of('command')
    .filter((c) => c.command === 'finalize.execute' && c.payload.cardId === cardId)
    .slice(from);
const thread = async (cardId: string) =>
  (await q('SELECT body FROM thread_messages WHERE thread_id=$1 ORDER BY created_at', [cardId]))
    .map((m) => String(m.body))
    .join('\n');
const diff = (paths: string[], from = SHA1, to = SHA2) => ({ from, to, paths, truncated: false });
const versionId = async (version: number) =>
  (
    await q(`SELECT id FROM workflow_versions WHERE org_id IS NULL AND key='code' AND version=$1`, [version])
  )[0]!.id as string;

/** A classic card built and reviewed at SHA1: it waits in Test. */
async function reviewedAtSha1(over: Record<string, unknown> = {}) {
  await freshState();
  await hireTeam(w);
  const card = await w.card(over);
  await p.runAt('Bea', handoff(), DIFF_SMALL, SHA1);
  await p.runAt('Rex', approve(), {}, SHA1);
  expect(await cardRow(card.id)).toMatchObject({ stage: 'test', head_sha: SHA1, reviewed_sha: SHA1 });
  return card;
}

/** A classic card reviewed and tested at SHA1: it waits in Finalize. */
async function testedAtSha1(over: Record<string, unknown> = {}) {
  const card = await reviewedAtSha1(over);
  await p.runAt('Tess', testPass(), {}, SHA1);
  expect(await cardRow(card.id)).toMatchObject({
    stage: 'finalize',
    head_sha: SHA1,
    reviewed_sha: SHA1,
    tested_sha: SHA1,
  });
  return card;
}

describe('classic workflows: verdicts bound to the commit', () => {
  it('runs on classic code v5', async () => {
    const card = await testedAtSha1();
    expect(await versionId(5)).toBe((await cardRow(card.id)).workflow_version_id);
  });

  describe('a verdict without a head is refused (verdict_head_missing)', () => {
    const NO_HEAD = { headSha: undefined };
    const verdictEvents = async (cardId: string) =>
      (
        await q(`SELECT type FROM events WHERE type = ANY($1) AND payload->>'cardId' = $2 ORDER BY seq`, [
          ['ReviewApproved', 'ChangesRequested', 'TestPassed', 'TestFailed'],
          cardId,
        ])
      ).map((e) => String(e.type));

    it('a review approval and a change request: refused, nothing stored, the card stays in Review', async () => {
      await freshState();
      await hireTeam(w);
      const card = await w.card();
      // the builder's handoff carries no head: a build is no verdict
      const build = await p.runAt('Bea', handoff(), { ...DIFF_SMALL, headSha: undefined }, SHA1);
      expect(build.res).toMatchObject({ accepted: true });
      expect((await cardRow(card.id)).stage).toBe('review');
      for (const report of [approve(), changes()]) {
        const { res } = await p.runAt('Rex', report, NO_HEAD, SHA1);
        expect(res).toMatchObject({ accepted: false, code: VERDICT_HEAD_MISSING });
        expect(String(res.error)).toContain(
          `the review verdict for ${card.ref} arrived without the head commit`,
        );
      }
      expect(await verdictEvents(card.id)).toEqual([]);
      expect(await cardRow(card.id)).toMatchObject({ stage: 'review', reviewed_sha: null });
      // with the head, the same approval is accepted
      const { res } = await p.runAt('Rex', approve(), { headSha: SHA1 }, SHA1);
      expect(res).toMatchObject({ accepted: true });
      expect(await cardRow(card.id)).toMatchObject({ stage: 'test', reviewed_sha: SHA1 });
    });

    it('a test pass and a test failure: refused, nothing stored, the card stays in Test', async () => {
      const card = await reviewedAtSha1();
      for (const report of [testPass(), testFail()]) {
        const { res } = await p.runAt('Tess', report, NO_HEAD, SHA1);
        expect(res).toMatchObject({ accepted: false, code: VERDICT_HEAD_MISSING });
        expect(String(res.error)).toContain(
          `the test verdict for ${card.ref} arrived without the head commit`,
        );
      }
      expect(await verdictEvents(card.id)).toEqual(['ReviewApproved']);
      expect(await cardRow(card.id)).toMatchObject({ stage: 'test', reviewed_sha: SHA1, tested_sha: null });
      const { res } = await p.runAt('Tess', testPass(), { headSha: SHA1 }, SHA1);
      expect(res).toMatchObject({ accepted: true });
      expect(await cardRow(card.id)).toMatchObject({ stage: 'finalize', tested_sha: SHA1 });
    });
  });

  it('a code change after the review lapses it at the next shift start: back to Build, with a thread message', async () => {
    const card = await reviewedAtSha1();
    const { start } = await p.startOnly('Tess', SHA2, { verdictDiffs: [diff(['src/feature.ts'])] });
    // after the review, the classic Test stage is not rebased: the reviewed commit is the tested one
    expect(start.prepare?.rebase).toBe(false);
    expect(await cardRow(card.id)).toMatchObject({ stage: 'build', reviewed_sha: null, head_sha: SHA2 });
    expect((await eventsOfType('EvidenceLapsed')).filter((e) => e.cardId === card.id)).toMatchObject([
      { verdict: 'review', expectedSha: SHA1, actualSha: SHA2, codePaths: ['src/feature.ts'] },
    ]);
    expect(await thread(card.id)).toContain(`The review approved ${SHA1.slice(0, 10)}`);
  });

  it('a code change after the review makes finalize refuse: verdict_lapsed, back to Build, nothing landed', async () => {
    const card = await testedAtSha1();
    await q('UPDATE cards SET head_sha=$2 WHERE id=$1', [card.id, SHA2]);
    const out = await finalize(card.id);
    expect(out).toMatchObject({ state: 'awaiting_approval', gate: 'verdict_lapsed' });
    expect(executes(card.id)).toHaveLength(0);
    expect(await cardRow(card.id)).toMatchObject({ stage: 'build', reviewed_sha: null, tested_sha: null });
    expect((await eventsOfType('EvidenceLapsed')).filter((e) => e.cardId === card.id)).toMatchObject([
      { verdict: 'review', expectedSha: SHA1, actualSha: SHA2 },
    ]);
    expect(await thread(card.id)).toContain('the code changed after the review');
  });

  it('a docs-only move keeps the review: re-pinned to the new head, and finalize lands exactly that commit', async () => {
    const card = await reviewedAtSha1();
    await p.runAt('Tess', testPass(), {}, SHA2, { verdictDiffs: [diff(['docs/guide.md'])] });
    expect(await cardRow(card.id)).toMatchObject({
      stage: 'finalize',
      head_sha: SHA2,
      reviewed_sha: SHA2,
      tested_sha: SHA2,
    });
    expect(await thread(card.id)).toContain('Review verdict kept');
    const out = await finalize(card.id);
    expect(out.gate).toBeUndefined();
    await until(async () => executes(card.id).length > 0, 3000, 'finalize.execute');
    expect(executes(card.id)[0]!.payload).toMatchObject({ expectedSha: SHA2 });
  });

  it('a test pass at an older commit is lapsed by a code move, and finalize refuses it', async () => {
    const card = await testedAtSha1();
    // the review was carried to SHA2 (a test-only move) but the test pass was not
    await q('UPDATE cards SET head_sha=$2, reviewed_sha=$2 WHERE id=$1', [card.id, SHA2]);
    const out = await finalize(card.id);
    expect(out).toMatchObject({ gate: 'verdict_lapsed' });
    expect(executes(card.id)).toHaveLength(0);
    expect(await cardRow(card.id)).toMatchObject({ stage: 'test', tested_sha: null, reviewed_sha: SHA2 });
    expect((await eventsOfType('TestPassLapsed')).filter((e) => e.cardId === card.id)).toMatchObject([
      { testedSha: SHA1, actualSha: SHA2, toStage: 'test' },
    ]);
  });

  describe('no recorded head (no shift since head tracking)', () => {
    it('a review that recorded no commit: refused, back to Build, nothing queued', async () => {
      const card = await testedAtSha1();
      await q('UPDATE cards SET head_sha=NULL, reviewed_sha=NULL WHERE id=$1', [card.id]);
      const out = await finalize(card.id);
      expect(out).toMatchObject({ gate: 'verdict_lapsed' });
      expect(executes(card.id)).toHaveLength(0);
      expect(await cardRow(card.id)).toMatchObject({ stage: 'build' });
      expect(await thread(card.id)).toContain('recorded no commit');
    });

    it('no verdict commit at all: refused, the card stays, a thread message says why', async () => {
      const card = await testedAtSha1();
      await q('UPDATE cards SET head_sha=NULL, reviewed_sha=NULL, tested_sha=NULL WHERE id=$1', [card.id]);
      const out = await finalize(card.id);
      expect(out).toMatchObject({ gate: 'verdict_unbound' });
      expect(executes(card.id)).toHaveLength(0);
      expect(await cardRow(card.id)).toMatchObject({ stage: 'finalize', status: 'queued' });
      expect(await thread(card.id)).toContain('Move the card back to Review');
    });

    it('tests at another commit than the review: the review lapsed', async () => {
      const card = await testedAtSha1();
      await q('UPDATE cards SET head_sha=NULL, tested_sha=$2 WHERE id=$1', [card.id, SHA2]);
      const out = await finalize(card.id);
      expect(out).toMatchObject({ gate: 'verdict_lapsed' });
      expect(executes(card.id)).toHaveLength(0);
      expect((await eventsOfType('EvidenceLapsed')).filter((e) => e.cardId === card.id)).toMatchObject([
        { verdict: 'review', expectedSha: SHA1, actualSha: SHA2 },
      ]);
    });

    it('reviewed and tested at one commit: lands only that commit; another tip sends the card to Build', async () => {
      const card = await testedAtSha1();
      await q('UPDATE cards SET head_sha=NULL WHERE id=$1', [card.id]);
      const out = await finalize(card.id);
      expect(out.gate).toBeUndefined();
      await until(async () => executes(card.id).length > 0, 3000, 'finalize.execute');
      const cmd = executes(card.id)[0]!;
      expect(cmd.payload).toMatchObject({ expectedSha: SHA1 });
      r.send('command.result', {
        commandId: cmd.commandId,
        ok: true,
        result: { ok: false, action: 'merge', error: 'moved', headMoved: true, headSha: SHA2 },
      });
      await until(async () => (await cardRow(card.id)).stage === 'build', 3000, 'back to build');
    });

    it('the first observation of an in-flight card at the reviewed commit records the head without noise', async () => {
      const card = await reviewedAtSha1();
      await q('UPDATE cards SET head_sha=NULL WHERE id=$1', [card.id]);
      const before = await thread(card.id);
      await p.runAt('Tess', testPass(), {}, SHA1);
      expect(await cardRow(card.id)).toMatchObject({
        stage: 'finalize',
        head_sha: SHA1,
        reviewed_sha: SHA1,
        tested_sha: SHA1,
      });
      const after = (await thread(card.id)).slice(before.length);
      expect(after).not.toContain('kept');
      expect(after).not.toContain('lapsed');
      const observed = (await eventsOfType('CardHeadObserved')).filter((e) => e.cardId === card.id);
      expect(observed.at(-1)).toMatchObject({ sha: SHA1 });
      expect(observed.at(-1)).not.toHaveProperty('from');
    });
  });

  it('build and review still rebase where the definition says so; the stages after the review do not', async () => {
    await freshState();
    await hireTeam(w);
    const card = await w.card();
    const build = await p.runAt('Bea', handoff(), DIFF_SMALL, SHA1);
    const review = await p.runAt('Rex', approve(), {}, SHA1);
    const test = await p.runAt('Tess', testPass(), {}, SHA1);
    expect((await cardRow(card.id)).stage).toBe('finalize');
    const v5 = (await q('SELECT definition FROM workflow_versions WHERE id=$1', [await versionId(5)]))[0]!
      .definition as { stages: { id: string; rebaseBefore?: boolean }[] };
    const defined = (id: string) => v5.stages.find((s) => s.id === id)?.rebaseBefore ?? false;
    expect(build.start.prepare?.rebase).toBe(defined('build'));
    expect(review.start.prepare?.rebase).toBe(defined('review'));
    expect(defined('test')).toBe(true);
    expect(test.start.prepare?.rebase).toBe(false);
  });

  it('an investigation-only card is not bound to a commit: it has a report, never a review commit', async () => {
    await freshState();
    const card = await w.card({ investigationOnly: true, fields: { context: 'why', requirements: 'what' } });
    const row = await cardRow(card.id);
    expect(row.workflow_version_id).toBeTruthy();
    await inRolledBackTransaction(async (db) => {
      expect(await classicBound(db, { ...row, investigation_only: true })).toBe(false);
      expect(await classicBound(db, { ...row, investigation_only: false })).toBe(true);
    });
  });

  it('landingBinding: classic for v1 to v5, lean for the lean team code, none without verdicts to bind to', async () => {
    await freshState();
    const card = await w.card({ investigationOnly: true, fields: { context: 'why', requirements: 'what' } });
    const row = await cardRow(card.id);
    await inRolledBackTransaction(async (db) => {
      expect(await landingBinding(db, { ...row, investigation_only: false })).toBe('classic');
      expect(await landingBinding(db, { ...row, investigation_only: false, workflow_version_id: await versionId(3) })).toBe(
        'classic',
      );
      expect(await landingBinding(db, { ...row, investigation_only: false, workflow_version_id: await versionId(6) })).toBe(
        'lean',
      );
      expect(await landingBinding(db, { ...row, investigation_only: true })).toBe('none');
      expect(await landingBinding(db, { ...row, workflow_version_id: null })).toBe('none');
    });
  });

  it('an in-flight card pinned to classic code v3 is gated the same way', async () => {
    const card = await reviewedAtSha1();
    await q('UPDATE cards SET workflow_version_id=$2 WHERE id=$1', [card.id, await versionId(3)]);
    await p.startOnly('Tess', SHA2, { verdictDiffs: [diff(['src/feature.ts'])] });
    expect(await cardRow(card.id)).toMatchObject({ stage: 'build', reviewed_sha: null });
    expect((await eventsOfType('EvidenceLapsed')).filter((e) => e.cardId === card.id)).toMatchObject([
      { verdict: 'review', expectedSha: SHA1, actualSha: SHA2 },
    ]);
  });
});
