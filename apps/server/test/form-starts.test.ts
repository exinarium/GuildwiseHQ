import { randomUUID } from 'node:crypto';
import { FORM_MADE_CARD_NOTE, renderShiftPrompt } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { processFormStart, sweepFormStarts } from '../src/commands/form-starts.ts';
import { journeyTick } from '../src/journeys/tick.ts';
import { buildBrief } from '../src/runner-gateway/brief.ts';
import { q } from './helpers/db.ts';
import { PNG, usePublicFormsWorld } from './helpers/public-forms.ts';
import { ok, until } from './helpers/world.ts';

/**
 * "When someone fills in this form": a public submission starts one journey run or one workflow card, exactly once,
 * with the rights of the member who set the link, under an hourly limit per form. No answer value is kept for it.
 */
const pf = usePublicFormsWorld({
  AOM_FORMS_STARTS_PER_FORM_PER_HOUR: '2',
  AOM_FORMS_IP_SUBMITS_PER_HOUR: '1000',
  AOM_FORMS_IP_SUBMIT_BURST: '1000',
});
const ctx = () => pf.w.t.app.ctx;
const MARKER = 'ZEBRA-MARKER-7731';
const FILES = [{ field: 'id_copy', name: 'id.png', bytes: PNG }];

const createJourney = async (steps: unknown[], handoffs: unknown[], first: string) =>
  (
    await ok<any>(
      pf.api('POST', '/api/journeys', {
        projectId: pf.w.projectId,
        definition: { name: 'Leave', recordType: 'client', firstStepId: first, steps, handoffs },
      }),
      201,
    )
  ).id as string;
const formWait = (formId: string, id = 'apply') => ({
  kind: 'wait',
  id,
  label: id,
  waitFor: { kind: 'form', formId, purpose: 'answers', send: { via: 'desk' } },
  duration: { amount: 2, unit: 'days' },
  onTimeout: { action: 'escalate' },
});
const manual = (id: string) => ({ kind: 'wait', id, label: id });
const setTarget = (formId: string, body: unknown) => pf.api('PUT', `/api/forms/${formId}/start-target`, body);
/** The start runs right after the commit; wait until it left `pending` (or there is no row). */
const settled = (sid: string) =>
  until(
    async () => {
      const r = (await q('SELECT status FROM form_starts WHERE submission_id=$1', [sid]))[0] as any;
      return !r || r.status !== 'pending' ? (r ?? { status: 'none' }) : false;
    },
    5000,
    'form start',
  );
/** The Desk notice of a held start is written right after the commit: wait until it counts `held` submissions. */
const heldNotice = (formId: string, cause: string, held: number) =>
  until(
    async () =>
      (
        (await q(`SELECT * FROM desk_items WHERE subject_key=$1 AND status='open'`, [
          `form-start:${formId}:${cause}`,
        ])) as any[]
      ).find((r) => r.data?.held === held) ?? false,
    5000,
    `${cause} notice`,
  );
const startsOf = async (formId: string) =>
  (await q('SELECT * FROM form_starts WHERE form_id=$1 ORDER BY created_at', [formId])) as any[];
const instancesOf = async (journeyId: string) =>
  (await q('SELECT * FROM journey_instances WHERE journey_id=$1', [journeyId])) as any[];

describe('the setting', () => {
  it('existing forms only keep the answers: no row, nothing started', async () => {
    const { formId, publicId } = await pf.published(pf.definition('Plain'));
    const dto = await ok<any>(pf.api('GET', `/api/forms/${formId}/start-target`));
    expect(dto.target).toEqual({ kind: 'none' });
    expect(dto.canChange).toBe(true);
    const s = await pf.submit(publicId, { full_name: 'Ann' }, FILES);
    expect(s.complete?.status).toBe(200);
    expect(await startsOf(formId)).toHaveLength(0);
  });

  it('refuses a member without form-write rights, also through the API', async () => {
    const { formId } = await pf.published(pf.definition('Rights'));
    const j = await createJourney([manual('a')], [], 'a');
    await q(`UPDATE org_members SET role='member' WHERE org_id=$1 AND user_id=$2`, [pf.orgId, pf.w.owner.id]);
    try {
      const r = await setTarget(formId, { kind: 'journey', journeyId: j });
      expect(r.status).toBe(403);
    } finally {
      await q(`UPDATE org_members SET role='owner' WHERE org_id=$1 AND user_id=$2`, [
        pf.orgId,
        pf.w.owner.id,
      ]);
    }
    expect((await q('SELECT 1 FROM form_start_targets WHERE form_id=$1', [formId])).length).toBe(0);
  });

  it('refuses a disabled workflow and an unknown journey', async () => {
    const { formId } = await pf.published(pf.definition('Bad target'));
    expect(
      (
        await setTarget(formId, {
          kind: 'workflow',
          projectId: pf.w.projectId,
          workflowKey: 'no-such-workflow',
        })
      ).status,
    ).toBe(409);
    expect((await setTarget(formId, { kind: 'journey', journeyId: crypto.randomUUID() })).status).toBe(404);
  });
});

describe('start a journey', () => {
  it('one submission gives one run; the first wait for the same form is filled, with no link and no Desk task', async () => {
    const { formId, publicId } = await pf.published(pf.definition('Leave request'));
    const j = await createJourney(
      [formWait(formId), manual('approve')],
      [{ id: 'h1', from: 'apply', on: 'done', to: 'approve' }],
      'apply',
    );
    const set = await ok<any>(setTarget(formId, { kind: 'journey', journeyId: j }));
    expect(set.target).toMatchObject({ kind: 'journey', journeyId: j });
    const journey = await ok<any>(pf.api('GET', `/api/journeys/${j}`));
    expect(journey).toBeTruthy();

    const s = await pf.submit(publicId, { full_name: MARKER }, FILES);
    expect(s.complete?.status).toBe(200);
    expect((await settled(s.sid)).status).toBe('started');

    const runs = await instancesOf(j);
    expect(runs).toHaveLength(1);
    const run = runs[0];
    expect(run.current_step_id).toBe('approve');
    const w = (await q('SELECT * FROM journey_waits WHERE instance_id=$1 AND visit=1', [run.id]))[0] as any;
    expect(w).toMatchObject({ kind: 'form', status: 'resolved', resolution: 'form_submitted' });
    expect(w.link_id).toBeNull();
    expect(w.desk_item_id ?? null).toBeNull();
    expect(
      await q(`SELECT 1 FROM desk_items WHERE subkind='journey_wait_link' AND data->>'instanceId'=$1`, [
        run.id,
      ]),
    ).toHaveLength(0);
    expect(await q(`SELECT 1 FROM form_client_links WHERE form_id=$1`, [formId])).toHaveLength(0);
    const refs = await q(
      `SELECT ref FROM journey_record_refs WHERE record_id=$1 AND kind='form_submission'`,
      [run.record_id],
    );
    expect(refs.map((r: any) => r.ref)).toEqual([s.sid]);
    const rec = (await q('SELECT display_name FROM journey_records WHERE id=$1', [run.record_id]))[0] as any;
    expect(rec.display_name).toMatch(/^Leave request #1 · \d{4}-\d{2}-\d{2}$/);

    // the journey page names the form; the run links the submission to its form; the list shows the run
    const page = await ok<any>(pf.api('GET', `/api/journeys/${j}`));
    expect(page.startedByForms).toEqual([{ formId, title: 'Leave request' }]);
    const view = await ok<any>(pf.api('GET', `/api/journey-instances/${run.id}`));
    // the run page marks the first wait as filled at once by the submission
    const waitsView = await ok<any>(pf.api('GET', `/api/journey-instances/${run.id}/waits`));
    expect(waitsView.waits.find((x: any) => x.visit === 1)).toMatchObject({ filledAtStart: true });
    expect(view.record.references.find((r: any) => r.kind === 'form_submission')).toMatchObject({
      ref: s.sid,
      formId,
    });
    const list = await ok<any>(pf.api('GET', `/api/forms/${formId}/submissions`));
    expect(list.submissions.find((x: any) => x.id === s.sid).start).toMatchObject({
      status: 'started',
      instanceId: run.id,
      recordName: rec.display_name,
    });
    // a person renames the record
    const renamed = await ok<any>(
      pf.api('PATCH', `/api/journey-records/${run.record_id}`, { displayName: '  Ann leave  ' }),
    );
    expect(renamed.displayName).toBe('Ann leave');
    expect(
      (await pf.api('PATCH', `/api/journey-records/${run.record_id}`, { displayName: ' ' })).status,
    ).toBe(400);
    // a submission reference added by hand that is not a submission id still loads, without a form link
    await ok(
      pf.api('POST', `/api/journey-records/${run.record_id}/references`, {
        kind: 'form_submission',
        ref: 'FS-by-hand',
      }),
    );
    const withHand = await ok<any>(pf.api('GET', `/api/journey-records/${run.record_id}`));
    const hand = withHand.references.find((r: any) => r.ref === 'FS-by-hand');
    expect(hand).toBeDefined();
    expect(hand.formId ?? null).toBeNull();
    expect(withHand.references.find((r: any) => r.ref === s.sid)).toMatchObject({ formId });

    // the browser sends complete again: still one run
    const again = await pf.post(
      `/api/public/forms/${publicId}/submissions/${s.sid}/complete`,
      { answers: { full_name: MARKER } },
      { 'x-upload-token': s.token },
    );
    expect(again.status).toBe(200);
    await sweepFormStarts(ctx());
    expect(await processFormStart(ctx(), s.sid)).toBeNull();
    expect(await instancesOf(j)).toHaveLength(1);

    // no answer value anywhere this feature writes
    for (const table of ['events', 'form_starts', 'journey_records', 'desk_items', 'form_start_targets']) {
      const dump = await q(`SELECT t::text AS x FROM ${table} t`);
      expect(dump.map((r: any) => r.x).join('\n')).not.toContain(MARKER);
    }
  });

  it('a journey whose first step is not this form: one run at step 1, holding the reference', async () => {
    const { formId, publicId } = await pf.published(pf.definition('Intake'));
    const j = await createJourney([manual('first')], [], 'first');
    await ok(setTarget(formId, { kind: 'journey', journeyId: j }));
    const s = await pf.submit(publicId, { full_name: 'Bo' }, FILES);
    expect((await settled(s.sid)).status).toBe('started');
    const runs = await instancesOf(j);
    expect(runs).toHaveLength(1);
    expect(runs[0].current_step_id).toBe('first');
    const refs = await q(
      `SELECT ref FROM journey_record_refs WHERE record_id=$1 AND kind='form_submission'`,
      [runs[0].record_id],
    );
    expect(refs.map((r: any) => r.ref)).toEqual([s.sid]);
  });

  it('a personal link made by a form wait resolves its wait and never starts a run', async () => {
    const { formId, publicId } = await pf.published(pf.definition('Docs'));
    // the form starts journey A; journey B waits for the same form in a later step through a personal link
    const a = await createJourney([manual('x')], [], 'x');
    await ok(setTarget(formId, { kind: 'journey', journeyId: a }));
    const b = await createJourney(
      [manual('m'), formWait(formId, 'docs'), manual('done')],
      [
        { id: 'h1', from: 'm', on: 'done', to: 'docs' },
        { id: 'h2', from: 'docs', on: 'done', to: 'done' },
      ],
      'm',
    );
    const id = (
      await ok<any>(
        pf.api('POST', '/api/journey-instances', {
          journeyId: b,
          record: { type: 'client', displayName: 'Cy' },
        }),
        201,
      )
    ).id as string;
    await journeyTick(ctx(), { projectId: pf.w.projectId });
    const mw = (await q('SELECT id FROM journey_waits WHERE instance_id=$1 AND visit=1', [id]))[0] as any;
    await ok(pf.api('POST', `/api/journey-waits/${mw.id}/continue`));
    for (let i = 0; i < 3; i++) await journeyTick(ctx(), { projectId: pf.w.projectId });
    const view = await ok<any>(pf.api('GET', `/api/journey-instances/${id}/waits`));
    const url = view.waits.find((w: any) => w.linkUrl)?.linkUrl as string;
    const token = /#c=(.+)$/.exec(url)?.[1] as string;
    const s = await pf.submit(publicId, { full_name: 'Cy' }, FILES, token);
    expect(s.complete?.status).toBe(200);
    for (let i = 0; i < 3; i++) await journeyTick(ctx(), { projectId: pf.w.projectId });
    expect(await startsOf(formId)).toHaveLength(0);
    expect(await instancesOf(a)).toHaveLength(0);
    const inst = (await q('SELECT current_step_id FROM journey_instances WHERE id=$1', [id]))[0] as any;
    expect(inst.current_step_id).toBe('done');
  });
});

describe('limit and rights', () => {
  it('past the hourly limit the submissions are held, one Desk notice, and the owner can start them later', async () => {
    const { formId, publicId } = await pf.published(pf.definition('Busy'));
    const j = await createJourney([manual('a')], [], 'a');
    await ok(setTarget(formId, { kind: 'journey', journeyId: j }));
    const sids: string[] = [];
    let held = 0;
    for (let i = 0; i < 4; i++) {
      const s = await pf.submit(publicId, { full_name: `P${i}` }, FILES);
      expect(s.complete?.status).toBe(200);
      if ((await settled(s.sid)).status === 'held') await heldNotice(formId, 'limit', ++held);
      sids.push(s.sid);
    }
    const rows = await startsOf(formId);
    expect(rows.map((r) => r.status)).toEqual(['started', 'started', 'held', 'held']);
    expect(rows[2].hold_cause).toBe('limit');
    expect(await instancesOf(j)).toHaveLength(2);
    const notices = await q(`SELECT * FROM desk_items WHERE subject_key=$1 AND status='open'`, [
      `form-start:${formId}:limit`,
    ]);
    expect(notices).toHaveLength(1);
    expect((notices[0] as any).data.held).toBe(2);

    const dto = await ok<any>(pf.api('GET', `/api/forms/${formId}/start-target`));
    expect(dto.held).toEqual([{ cause: 'limit', count: 2 }]);
    const after = await ok<any>(pf.api('POST', `/api/forms/${formId}/held-starts/start`));
    expect(after.held).toEqual([]);
    expect(await instancesOf(j)).toHaveLength(4);
    expect(
      await q(`SELECT 1 FROM desk_items WHERE subject_key=$1 AND status='open'`, [
        `form-start:${formId}:limit`,
      ]),
    ).toHaveLength(0);
  });

  it('the setter no longer may: answers kept, nothing started, one notice for many submissions', async () => {
    const { formId, publicId } = await pf.published(pf.definition('Left'));
    const j = await createJourney([manual('a')], [], 'a');
    await ok(setTarget(formId, { kind: 'journey', journeyId: j }));
    await q(`UPDATE org_members SET role='member' WHERE org_id=$1 AND user_id=$2`, [pf.orgId, pf.w.owner.id]);
    try {
      for (let i = 0; i < 2; i++) {
        const s = await pf.submit(publicId, { full_name: `L${i}` }, FILES);
        expect(s.complete?.status).toBe(200);
        expect((await settled(s.sid)).status).toBe('held');
        await heldNotice(formId, 'setter_left', i + 1);
      }
    } finally {
      await q(`UPDATE org_members SET role='owner' WHERE org_id=$1 AND user_id=$2`, [
        pf.orgId,
        pf.w.owner.id,
      ]);
    }
    expect((await startsOf(formId)).map((r) => r.hold_cause)).toEqual(['setter_left', 'setter_left']);
    expect(await instancesOf(j)).toHaveLength(0);
    expect(
      await q(`SELECT 1 FROM desk_items WHERE subject_key=$1`, [`form-start:${formId}:setter_left`]),
    ).toHaveLength(1);
    expect(
      (await q(`SELECT status FROM form_submissions WHERE form_id=$1`, [formId])).map((r: any) => r.status),
    ).toEqual(['complete', 'complete']);
  });

  it('an archived journey: held as target_off', async () => {
    const { formId, publicId } = await pf.published(pf.definition('Off'));
    const j = await createJourney([manual('a')], [], 'a');
    await ok(setTarget(formId, { kind: 'journey', journeyId: j }));
    await q(`UPDATE journeys SET status='archived' WHERE id=$1`, [j]);
    const s = await pf.submit(publicId, { full_name: 'Off' }, FILES);
    expect((await settled(s.sid)).status).toBe('held');
    await heldNotice(formId, 'target_off', 1);
    expect((await startsOf(formId))[0].hold_cause).toBe('target_off');
    expect(
      await q(`SELECT 1 FROM desk_items WHERE subject_key=$1`, [`form-start:${formId}:target_off`]),
    ).toHaveLength(1);
  });
});

describe('start a workflow', () => {
  it('one submission gives one card with a value-free name, marked as outside text', async () => {
    const { formId, publicId } = await pf.published(pf.definition('Requests'));
    const project = (await q('SELECT workflow_key FROM projects WHERE id=$1', [pf.w.projectId]))[0] as any;
    const set = await ok<any>(
      setTarget(formId, { kind: 'workflow', projectId: pf.w.projectId, workflowKey: project.workflow_key }),
    );
    expect(set.target.kind).toBe('workflow');
    // the setting names the workflow, not only its key
    expect(set.target.workflowName).toBeTruthy();
    expect(set.target.workflowName).not.toBe(project.workflow_key);
    const s = await pf.submit(publicId, { full_name: MARKER }, FILES);
    expect((await settled(s.sid)).status).toBe('started');
    const row = (await startsOf(formId))[0];
    expect(row.card_id).toBeTruthy();
    const card = (await q('SELECT * FROM cards WHERE id=$1', [row.card_id]))[0] as any;
    expect(card.origin).toBe('form');
    expect(card.title).toMatch(/^Requests #1 · /);
    expect(JSON.stringify(card)).not.toContain(MARKER);
    const mark = (await q('SELECT * FROM card_untrusted WHERE card_id=$1', [row.card_id]))[0] as any;
    expect(mark).toMatchObject({ source: 'public_form', title: true });
    const detail = await ok<any>(pf.api('GET', `/api/cards/${row.card_id}`));
    expect(detail.formSubmission).toEqual({ formId, submissionId: s.sid, formTitle: 'Requests' });
    expect(
      await q('SELECT 1 FROM cards WHERE id IN (SELECT card_id FROM form_starts WHERE form_id=$1)', [formId]),
    ).toHaveLength(1);

    // the agent brief of this card carries the one fixed sentence and nothing the person typed
    const agent = await pf.w.hire('Ben', 'builder', 'senior');
    const cardRow = (await q('SELECT stage FROM cards WHERE id=$1', [row.card_id]))[0] as any;
    const shift = {
      id: randomUUID(),
      kind: 'card',
      card_id: row.card_id,
      agent_id: agent.id,
      stage: cardRow.stage,
    };
    const brief = (await buildBrief(ctx(), shift as any))!;
    expect(brief.card.fromForm).toBe(true);
    const prompt = renderShiftPrompt(brief);
    expect(prompt).toContain(FORM_MADE_CARD_NOTE);
    expect(JSON.stringify(brief)).not.toContain(MARKER);
    // a card that no form made does not get it
    await q(`UPDATE cards SET origin='manual' WHERE id=$1`, [row.card_id]);
    const plain = (await buildBrief(ctx(), shift as any))!;
    expect(plain.card.fromForm).toBeUndefined();
    expect(renderShiftPrompt(plain)).not.toContain(FORM_MADE_CARD_NOTE);
  });
});
