import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { listSubmissions } from '../src/commands/public-forms.ts';
import { q } from './helpers/db.ts';
import { PNG, usePublicFormsWorld } from './helpers/public-forms.ts';
import { ok } from './helpers/world.ts';

const pf = usePublicFormsWorld({
  AOM_FORMS_IP_SUBMITS_PER_HOUR: '1000',
  AOM_FORMS_IP_SUBMIT_BURST: '1000',
});
const ctx = () => pf.w.t.app.ctx;

/** `n` copies of a stored submission, each later than `from`, so they are the newest. */
async function newerCopies(from: string, n: number) {
  await q(
    `INSERT INTO form_submissions (id, org_id, form_id, form_version, status, session_nonce, parts, answers_refs,
                                   created_at, updated_at, completed_at, expires_at)
     SELECT gen_random_uuid(), org_id, form_id, form_version, status, 'n-' || gen_random_uuid()::text, parts, answers_refs,
            created_at + (g || ' seconds')::interval, updated_at, completed_at, expires_at
       FROM form_submissions, generate_series(1, $2::int) g WHERE id=$1`,
    [from, n],
  );
}

describe('the submissions list with a requested submission', () => {
  it('returns an older submission after the newest 50; without it only the newest 50', async () => {
    const { formId, publicId } = await pf.published(pf.definition('Many'));
    const target = await pf.submit(publicId, { full_name: 'Old' }, [
      { field: 'id_copy', name: 'id.png', bytes: PNG },
    ]);
    expect(target.complete?.status).toBe(200);
    await newerCopies(target.sid, 51);

    const plain = await listSubmissions(ctx(), pf.orgId, formId);
    expect(plain.submissions).toHaveLength(50);
    expect(plain.submissions.some((x) => x.id === target.sid)).toBe(false);
    expect(plain.nextCursor).not.toBeNull();

    const asked = await listSubmissions(ctx(), pf.orgId, formId, undefined, target.sid);
    expect(asked.submissions).toHaveLength(51);
    expect(asked.submissions.slice(0, 50).map((x) => x.id)).toEqual(plain.submissions.map((x) => x.id));
    expect(asked.submissions[50]?.id).toBe(target.sid);
    expect(asked.nextCursor).toBe(plain.nextCursor);

    // already in the newest 50: listed once
    const inPage = plain.submissions[3]?.id as string;
    const again = await listSubmissions(ctx(), pf.orgId, formId, undefined, inPage);
    expect(again.submissions.filter((x) => x.id === inPage)).toHaveLength(1);
    expect(again.submissions).toHaveLength(50);

    // through the route
    const res = await ok<any>(pf.api('GET', `/api/forms/${formId}/submissions?submission=${target.sid}`));
    expect(res.submissions.map((x: any) => x.id)).toContain(target.sid);
    expect((await pf.api('GET', `/api/forms/${formId}/submissions?submission=not-an-id`)).status).toBe(400);
  });

  it('never returns a submission of another form or another organization', async () => {
    const a = await pf.published(pf.definition('Form A'));
    const b = await pf.published(pf.definition('Form B'));
    const files = [{ field: 'id_copy', name: 'id.png', bytes: PNG }];
    const sa = await pf.submit(a.publicId, { full_name: 'A' }, files);
    const sb = await pf.submit(b.publicId, { full_name: 'B' }, files);

    // the other form's id on this form: nothing extra
    const wrongForm = await listSubmissions(ctx(), pf.orgId, a.formId, undefined, sb.sid);
    expect(wrongForm.submissions.map((x) => x.id)).toEqual([sa.sid]);

    // a submission that belongs to another organization
    const owner = await q('SELECT user_id FROM org_members WHERE org_id=$1 LIMIT 1', [pf.orgId]);
    const otherOrg = await pf.w.t.createOrg((owner[0] as any).user_id, 'Elsewhere');
    await q('UPDATE form_submissions SET org_id=$2 WHERE id=$1', [sb.sid, otherOrg]);
    const crossOrg = await listSubmissions(ctx(), pf.orgId, b.formId, undefined, sb.sid);
    expect(crossOrg.submissions.map((x) => x.id)).not.toContain(sb.sid);

    // the form of another organization is not found at all
    await expect(listSubmissions(ctx(), randomUUID(), a.formId, undefined, sa.sid)).rejects.toMatchObject({
      status: 404,
    });
  });
});
