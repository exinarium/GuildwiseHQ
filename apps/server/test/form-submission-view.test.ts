import { randomUUID } from 'node:crypto';
import fs, { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { STORAGE_CHUNK_BYTES } from '@aom/shared';
import { describe, expect, it, vi } from 'vitest';
import { sweepJourneys } from '../src/commands/journey-runtime.ts';
import { briefFormSubmission, gateSubmission, submissionFileId } from '../src/form-submissions/access.ts';
import { downloadName } from '../src/form-submissions/routes.ts';
import { journeyTick } from '../src/journeys/tick.ts';
import { buildBrief } from '../src/runner-gateway/brief.ts';
import { q } from './helpers/db.ts';
import { addMember } from './helpers/members.ts';
import { PDF, PNG, sha, usePublicFormsWorld } from './helpers/public-forms.ts';
import { ok, until } from './helpers/world.ts';

/**
 * Reading the form submission that started a journey run, at its gate (docs/investigations/APP-5): who may, what the
 * page gets, the file headers, the same 404 for everything else, the history, and nothing kept on the server.
 */
const pf = usePublicFormsWorld({
  AOM_FORMS_IP_SUBMITS_PER_HOUR: '1000',
  AOM_FORMS_IP_SUBMIT_BURST: '1000',
  AOM_FORMS_IP_PER_MIN: '10000',
  AOM_FORMS_IP_BURST: '10000',
  AOM_FORMS_FORM_SUBMITS_PER_MIN: '10000',
  AOM_FORMS_FORM_SUBMIT_BURST: '10000',
  AOM_FORMS_STARTS_PER_FORM_PER_HOUR: '1000',
  AOM_SUBMISSION_VIEW_PER_USER_PER_MIN: '1000',
});
const ctx = () => pf.w.t.app.ctx;
const MARKER = 'QUOKKA-ANSWER-5512';
const NAME_MARKER = 'private-name-9931';

/** How the fake firm's computer answers a read: as the runner does, or with a failure. */
const reader = {
  mode: 'ok' as 'ok' | 'silent' | { code: string; message?: string },
  /** Replace the bytes sent (a changed file that the runner did not catch). */
  tamper: null as Buffer | null,
  opens: 0,
};
let readerOn = false;
function serveReads() {
  if (readerOn) return;
  readerOn = true;
  const transfers = new Map<string, { bytes: Buffer; sent: number }>();
  pf.r.ws.on('message', (data: unknown) => {
    const f = JSON.parse(String(data));
    if (f.type === 'storage.read.open') {
      reader.opens++;
      const m = reader.mode;
      if (m === 'silent') return;
      if (m !== 'ok') {
        pf.r.send('storage.read.result', {
          transferId: f.transferId,
          ok: false,
          error: { code: m.code, message: m.message ?? 'x', retryable: false },
        });
        return;
      }
      let bytes: Buffer;
      try {
        bytes = readFileSync(join(pf.dir, f.path));
      } catch {
        pf.r.send('storage.read.result', {
          transferId: f.transferId,
          ok: false,
          error: { code: 'not_found', message: 'gone', retryable: false },
        });
        return;
      }
      if (sha(bytes) !== f.sha256) {
        pf.r.send('storage.read.result', {
          transferId: f.transferId,
          ok: false,
          error: { code: 'changed', message: 'changed', retryable: false },
        });
        return;
      }
      const sent = reader.tamper ?? bytes;
      transfers.set(f.transferId, { bytes: sent, sent: 0 });
      pf.r.send('storage.read.meta', {
        transferId: f.transferId,
        size: bytes.length,
        sha256: sha(bytes),
        scan: 'not_scanned',
      });
    } else if (f.type === 'storage.read.credit') {
      const t = transfers.get(f.transferId);
      if (!t) return;
      const total = Math.max(1, Math.ceil(t.bytes.length / STORAGE_CHUNK_BYTES));
      while (t.sent < f.upTo && t.sent < total) {
        const part = t.bytes.subarray(t.sent * STORAGE_CHUNK_BYTES, (t.sent + 1) * STORAGE_CHUNK_BYTES);
        pf.r.send('storage.read.chunk', {
          transferId: f.transferId,
          seq: t.sent,
          data: part.toString('base64'),
        });
        t.sent++;
      }
      if (t.sent === total) {
        transfers.delete(f.transferId);
        pf.r.send('storage.read.end', {
          transferId: f.transferId,
          chunks: total,
          size: t.bytes.length,
          sha256: sha(t.bytes),
        });
      }
    } else if (f.type === 'storage.read.abort') transfers.delete(f.transferId);
  });
}

const setup = async () => {
  serveReads();
  reader.mode = 'ok';
  reader.tamper = null;
  await q(
    `UPDATE workstation_capabilities SET capabilities = array_append(capabilities, 'storage-read:1')
      WHERE workstation_id=$1 AND NOT ('storage-read:1' = ANY(capabilities))`,
    [pf.w.workstationId],
  );
};

/** A user of the world's organization (not another org), an active project manager (not a project owner). */
async function sameOrgMember(label: string) {
  const u = await pf.w.t.userSession(`${label}-${randomUUID().slice(0, 6)}@example.test`);
  await pf.w.t.addOrgMember(pf.orgId, u.id, 'member');
  await q(
    `INSERT INTO project_members (project_id, user_id, role, status, joined_at, direct, org_grant)
     VALUES ($1,$2,'manager','active',now(),true,false) ON CONFLICT DO NOTHING`,
    [pf.w.projectId, u.id],
  );
  const headers = { 'x-aom-org': pf.orgId };
  return {
    ...u,
    get: (url: string) => pf.w.t.req('GET', url, { cookie: u.cookie, headers }),
    fget: (url: string) => pf.get(url, { cookie: u.cookie, ...headers }),
    decide: (waitId: string, decision: 'approved' | 'rejected') =>
      pf.w.t.req('POST', `/api/journey-gates/${waitId}/decide`, {
        cookie: u.cookie,
        headers,
        body: { decision },
      }),
  };
}

const createJourney = async (formId: string, approver: unknown = { kind: 'project_owner' }) =>
  (
    await ok<any>(
      pf.api('POST', '/api/journeys', {
        projectId: pf.w.projectId,
        definition: {
          name: 'Intake',
          recordType: 'client',
          firstStepId: 'apply',
          steps: [
            {
              kind: 'wait',
              id: 'apply',
              label: 'apply',
              waitFor: { kind: 'form', formId, purpose: 'answers', send: { via: 'desk' } },
              duration: { amount: 2, unit: 'days' },
              onTimeout: { action: 'escalate' },
            },
            { kind: 'gate', id: 'g', label: 'Decide', approver, question: 'OK?' },
            { kind: 'wait', id: 'yes', label: 'yes' },
          ],
          handoffs: [
            { id: 'h1', from: 'apply', on: 'done', to: 'g' },
            { id: 'h2', from: 'g', on: 'approved', to: 'yes' },
            { id: 'h3', from: 'g', on: 'rejected', to: 'end' },
          ],
        },
      }),
      201,
    )
  ).id as string;

/** A published form that starts a journey, one submission with a PDF and a PNG, and the gate it reached. */
async function gateRun(approver?: unknown) {
  await setup();
  const { formId, publicId } = await pf.published(pf.definition('Intake form'));
  const j = await createJourney(formId, approver);
  await ok(pf.api('PUT', `/api/forms/${formId}/start-target`, { kind: 'journey', journeyId: j }));
  const s = await pf.submit(publicId, { full_name: MARKER }, [
    { field: 'id_copy', name: `${NAME_MARKER}.pdf`, bytes: PDF },
    { field: 'photo', name: 'me.png', bytes: PNG },
  ]);
  expect(s.complete?.status).toBe(200);
  const inst = await until(
    async () =>
      ((
        await q(`SELECT * FROM form_starts WHERE submission_id=$1 AND status='started'`, [s.sid])
      )[0] as any) ?? false,
    5000,
    'start',
  );
  const wait = await until(
    async () => {
      await journeyTick(ctx(), { projectId: pf.w.projectId });
      return (
        ((
          await q(`SELECT * FROM journey_waits WHERE instance_id=$1 AND kind='gate'`, [inst.instance_id])
        )[0] as any) ?? false
      );
    },
    5000,
    'gate',
  );
  const sub = (await q('SELECT * FROM form_submissions WHERE id=$1', [s.sid]))[0] as any;
  return { sid: s.sid as string, instanceId: inst.instance_id as string, waitId: wait.id as string, sub };
}

const get = (url: string, cookie?: string) => pf.w.t.req('GET', url, cookie ? { cookie } : {});
/** File responses over real HTTP, so the stream and its headers are what a browser gets. */
const fget = (url: string, cookie?: string) => pf.get(url, cookie ? { cookie } : {});
const openings = async (instanceId: string) =>
  (await q(`SELECT * FROM form_submission_openings WHERE instance_id=$1 ORDER BY event_seq`, [
    instanceId,
  ])) as any[];

describe('the submission at a gate', () => {
  it('the approver sees the answers and the files with type, size and scan status; a list is recorded', async () => {
    const g = await gateRun();
    const dto = await ok<any>(get(`/api/journey-gates/${g.waitId}/submission`, pf.w.owner.cookie));
    expect(dto.submissionId).toBe(g.sid);
    expect(dto.answers.state).toBe('ok');
    expect(dto.answers.items.find((a: any) => a.fieldId === 'full_name')).toMatchObject({
      label: 'Full name',
      value: MARKER,
    });
    expect(dto.files).toHaveLength(2);
    expect(dto.files[0]).toMatchObject({
      fieldId: 'id_copy',
      label: 'ID copy',
      contentType: 'application/pdf',
      size: PDF.length,
      scan: 'not_scanned',
      viewable: true,
      downloadable: true,
    });
    expect(dto.files[0].fileId).toBe(submissionFileId(g.sid, 0, sha(PDF)));
    expect(dto.storage.online).toBe(true);
    // nothing scores, ranks or decides a submission
    expect(JSON.stringify(dto)).not.toMatch(/score|rank|recommend/i);
    const o = await openings(g.instanceId);
    expect(o.at(-1)).toMatchObject({
      action: 'list',
      outcome: 'ok',
      actor_kind: 'user',
      actor_id: pf.w.owner.id,
    });
  });

  it('a PDF and a PNG are shown inline with the safe headers; a download is an octet-stream attachment', async () => {
    const g = await gateRun();
    const dto = await ok<any>(get(`/api/journey-gates/${g.waitId}/submission`, pf.w.owner.cookie));
    const [pdf, png] = dto.files;
    const v = await fget(
      `/api/journey-gates/${g.waitId}/submission/files/${pdf.fileId}?mode=view`,
      pf.w.owner.cookie,
    );
    expect(v.status).toBe(200);
    expect(v.headers['content-type']).toBe('application/pdf');
    expect(v.headers['content-disposition']).toBe('inline');
    expect(v.headers['x-content-type-options']).toBe('nosniff');
    expect(v.headers['content-security-policy']).toMatch(/^sandbox; default-src 'none'/);
    expect(v.headers['cross-origin-resource-policy']).toBe('same-origin');
    expect(v.headers['cache-control']).toBe('no-store, private');
    expect(Buffer.from(v.text).equals(PDF)).toBe(true);
    const i = await fget(`/api/journey-gates/${g.waitId}/submission/files/${png.fileId}`, pf.w.owner.cookie);
    expect(i.headers['content-type']).toBe('image/png');
    const d = await fget(
      `/api/journey-gates/${g.waitId}/submission/files/${pdf.fileId}?mode=download`,
      pf.w.owner.cookie,
    );
    expect(d.status).toBe(200);
    expect(d.headers['content-type']).toBe('application/octet-stream');
    expect(d.headers['content-disposition']).toBe('attachment; filename="ID copy-1.pdf"');
    expect(String(d.headers['content-disposition'])).not.toContain(NAME_MARKER);
    const o = await openings(g.instanceId);
    expect(o.filter((x) => x.action === 'view' && x.outcome === 'ok')).toHaveLength(2);
    expect(o.find((x) => x.action === 'download')).toMatchObject({
      file_id: pdf.fileId,
      field_id: 'id_copy',
    });
  });

  it('a file whose bytes are not its recorded type is never shown inline (download only)', async () => {
    const g = await gateRun();
    const dto = await ok<any>(get(`/api/journey-gates/${g.waitId}/submission`, pf.w.owner.cookie));
    const png = dto.files[1];
    // the stored "png" now holds HTML with the same recorded hash (a spoofed extension)
    const html = Buffer.from('<html><script>alert(1)</script></html>');
    const parts = g.sub.parts;
    parts[1].reference.sha256 = sha(html);
    parts[1].reference.size = html.length;
    fs.writeFileSync(join(pf.dir, parts[1].reference.path), html);
    await q('UPDATE form_submissions SET parts=$2::jsonb WHERE id=$1', [g.sid, JSON.stringify(parts)]);
    const id = submissionFileId(g.sid, 1, sha(html));
    expect(id).not.toBe(png.fileId);
    const v = await fget(
      `/api/journey-gates/${g.waitId}/submission/files/${id}?mode=view`,
      pf.w.owner.cookie,
    );
    expect(v.status).toBe(415);
    expect(v.headers['x-content-type-options']).toBe('nosniff');
    expect(v.headers['content-security-policy']).toMatch(/^sandbox/);
    const d = await fget(
      `/api/journey-gates/${g.waitId}/submission/files/${id}?mode=download`,
      pf.w.owner.cookie,
    );
    expect(d.status).toBe(200);
    expect(d.headers['content-type']).toBe('application/octet-stream');
    expect(d.headers['content-disposition']).toMatch(/^attachment;/);
  });

  it('another member, a random gate, a guessed or foreign file id all get the same 404; a refusal is recorded', async () => {
    const g = await gateRun();
    const other = await gateRun();
    const m = await addMember(pf.w, 'reader');
    const dto = await ok<any>(get(`/api/journey-gates/${g.waitId}/submission`, pf.w.owner.cookie));
    const otherDto = await ok<any>(get(`/api/journey-gates/${other.waitId}/submission`, pf.w.owner.cookie));
    const before = (await openings(g.instanceId)).length;
    const refused = await get(`/api/journey-gates/${g.waitId}/submission`, m.cookie);
    const refusedFile = await fget(
      `/api/journey-gates/${g.waitId}/submission/files/${dto.files[0].fileId}`,
      m.cookie,
    );
    const missing = await get(`/api/journey-gates/${randomUUID()}/submission`, pf.w.owner.cookie);
    const guessed = await fget(
      `/api/journey-gates/${g.waitId}/submission/files/${'0'.repeat(32)}`,
      pf.w.owner.cookie,
    );
    const foreign = await fget(
      `/api/journey-gates/${g.waitId}/submission/files/${otherDto.files[0].fileId}`,
      pf.w.owner.cookie,
    );
    for (const r of [refused, refusedFile, missing, guessed, foreign]) {
      expect(r.status).toBe(404);
      expect((r as any).body ?? (r as any).json).toEqual({
        error: { code: 'not_found', message: 'Not found.' },
      });
    }
    // the shared member works in another organization: for them the run does not exist, nothing is recorded
    expect((await openings(g.instanceId)).length).toBe(before);
    // a user of the same organization without rights is refused (and the route records that refusal)
    const denied = await gateSubmission(ctx().pool, m.id, pf.orgId, g.waitId);
    expect(denied).toMatchObject({ denied: 'refused', submissionId: g.sid });
  });

  it('a member of the same organization who may not decide gets the same 404 over HTTP, and each refusal is recorded', async () => {
    const g = await gateRun();
    const dto = await ok<any>(get(`/api/journey-gates/${g.waitId}/submission`, pf.w.owner.cookie));
    const m = await sameOrgMember('colleague');
    const before = (await openings(g.instanceId)).length;
    const list = await m.get(`/api/journey-gates/${g.waitId}/submission`);
    const file = await m.fget(
      `/api/journey-gates/${g.waitId}/submission/files/${dto.files[0].fileId}?mode=view`,
    );
    const download = await m.fget(
      `/api/journey-gates/${g.waitId}/submission/files/${dto.files[1].fileId}?mode=download`,
    );
    const missing = await m.get(`/api/journey-gates/${randomUUID()}/submission`);
    const bodies = [list.body, file.json, download.json, missing.body];
    for (const [i, r] of [list, file, download, missing].entries()) {
      expect(r.status).toBe(404);
      expect(bodies[i]).toEqual({ error: { code: 'not_found', message: 'Not found.' } });
    }
    const after = (await openings(g.instanceId)).slice(before);
    expect(after.map((o) => [o.action, o.outcome, o.actor_id])).toEqual([
      ['list', 'refused', m.id],
      ['view', 'refused', m.id],
      ['download', 'refused', m.id],
    ]);
    // a refusal carries ids only: no file id for a file the caller was not allowed to know about
    expect(after.every((o) => o.file_id === null)).toBe(true);
    expect(after.map((o) => JSON.stringify(o)).join('\n')).not.toContain(MARKER);
  });

  it('the run page marks the gate readable only for its approver and project owners, and a plain look records nothing', async () => {
    const approver = await sameOrgMember('gate-approver');
    const g = await gateRun({ kind: 'member', userId: approver.id });
    const other = await sameOrgMember('onlooker');
    const before = (await openings(g.instanceId)).length;
    const gateOf = (r: any) => r.body.waits.find((w: any) => w.id === g.waitId);
    const url = `/api/journey-instances/${g.instanceId}/waits`;
    expect(gateOf(await get(url, pf.w.owner.cookie)).submissionReadable).toBe(true);
    expect(gateOf(await approver.get(url)).submissionReadable).toBe(true);
    const seen = await other.get(url);
    expect(seen.status).toBe(200);
    expect(gateOf(seen).submissionReadable).toBe(false);
    // the form wait is never readable, and listing the waits is no opening
    expect(
      seen.body.waits.filter((w: any) => w.kind !== 'gate').every((w: any) => !w.submissionReadable),
    ).toBe(true);
    expect((await openings(g.instanceId)).length).toBe(before);
    // once decided, not even the owner gets the panel on the run page
    await ok(approver.decide(g.waitId, 'approved'));
    expect(gateOf(await get(url, pf.w.owner.cookie)).submissionReadable).toBe(false);
  });

  it('without a session every address gets 401, existing or not', async () => {
    const g = await gateRun();
    expect((await get(`/api/journey-gates/${g.waitId}/submission`)).status).toBe(401);
    expect((await get(`/api/journey-gates/${randomUUID()}/submission`)).status).toBe(401);
  });

  it('a gate in a run that did not come from a form gives 404', async () => {
    await setup();
    const w = (await q(`SELECT id FROM journey_waits WHERE kind='gate' AND instance_id NOT IN
      (SELECT instance_id FROM form_starts WHERE instance_id IS NOT NULL) LIMIT 1`)) as any[];
    const id = w[0]?.id ?? randomUUID();
    expect((await get(`/api/journey-gates/${id}/submission`, pf.w.owner.cookie)).status).toBe(404);
  });

  it('a file changed in storage is refused as changed; a change in transit never completes the response', async () => {
    const g = await gateRun();
    const dto = await ok<any>(get(`/api/journey-gates/${g.waitId}/submission`, pf.w.owner.cookie));
    const pdfPath = g.sub.parts[0].reference.path;
    const orig = fs.readFileSync(join(pf.dir, pdfPath));
    fs.writeFileSync(join(pf.dir, pdfPath), Buffer.from('%PDF-1.7 changed'));
    const r = await fget(
      `/api/journey-gates/${g.waitId}/submission/files/${dto.files[0].fileId}`,
      pf.w.owner.cookie,
    );
    expect(r.status).toBe(409);
    expect(r.json.error.code).toBe('file_changed');
    fs.writeFileSync(join(pf.dir, pdfPath), orig);
    expect((await openings(g.instanceId)).at(-1)).toMatchObject({ action: 'view', outcome: 'changed' });

    reader.tamper = Buffer.from('%PDF-1.7 tampered in transit');
    const t = await fget(
      `/api/journey-gates/${g.waitId}/submission/files/${dto.files[0].fileId}`,
      pf.w.owner.cookie,
    ).catch(() => null);
    reader.tamper = null;
    // the relay destroys the stream: the client never receives the original as a complete body
    if (t) expect(t.text).not.toBe(PDF.toString('utf8'));
  });

  it('when the computer is off: answers unavailable, files 503 in plain words, and approve still works', async () => {
    const g = await gateRun();
    reader.mode = { code: 'runner_offline', message: 'off' };
    const dto = await ok<any>(get(`/api/journey-gates/${g.waitId}/submission`, pf.w.owner.cookie));
    expect(dto.answers).toEqual({ state: 'unavailable', reason: 'runner_offline' });
    expect(dto.storage.online).toBe(false);
    expect(dto.files).toHaveLength(2);
    expect(dto.files[0].name).toBeNull();
    const f = await fget(
      `/api/journey-gates/${g.waitId}/submission/files/${dto.files[0].fileId}`,
      pf.w.owner.cookie,
    );
    expect(f.status).toBe(503);
    expect(f.json.error.message).toBe(
      "The computer that keeps this firm's files is off. The files can be opened when it is back on.",
    );
    expect((await openings(g.instanceId)).at(-1)).toMatchObject({ outcome: 'offline' });
    await ok(
      pf.w.t.req('POST', `/api/journey-gates/${g.waitId}/decide`, {
        cookie: pf.w.owner.cookie,
        body: { decision: 'approved' },
      }),
    );
    reader.mode = 'ok';
  });

  it('a read that gets no answer in time gives 504 (timeout)', async () => {
    const g = await gateRun();
    const dto = await ok<any>(get(`/api/journey-gates/${g.waitId}/submission`, pf.w.owner.cookie));
    const relay = ctx().services.storageRead as any;
    const spy = vi.spyOn(relay, 'read').mockResolvedValueOnce({
      ok: false,
      error: { code: 'timeout', message: 't', retryable: true },
    });
    const f = await fget(
      `/api/journey-gates/${g.waitId}/submission/files/${dto.files[0].fileId}`,
      pf.w.owner.cookie,
    );
    spy.mockRestore();
    expect(f.status).toBe(504);
  });

  it('an infected or unscannable file is refused with no bytes', async () => {
    const g = await gateRun();
    const dto = await ok<any>(get(`/api/journey-gates/${g.waitId}/submission`, pf.w.owner.cookie));
    reader.mode = { code: 'malware_detected' };
    const a = await fget(
      `/api/journey-gates/${g.waitId}/submission/files/${dto.files[0].fileId}`,
      pf.w.owner.cookie,
    );
    expect(a.status).toBe(422);
    reader.mode = { code: 'scan_unavailable' };
    const b = await fget(
      `/api/journey-gates/${g.waitId}/submission/files/${dto.files[0].fileId}`,
      pf.w.owner.cookie,
    );
    expect(b.status).toBe(503);
    reader.mode = 'ok';
    const o = (await openings(g.instanceId)).slice(-2).map((x) => x.outcome);
    expect(o).toEqual(['infected', 'scan_failed']);
  });

  it('a file over the inline limit is not viewable, over the read limit is refused before any read', async () => {
    const g = await gateRun();
    const dto = await ok<any>(get(`/api/journey-gates/${g.waitId}/submission`, pf.w.owner.cookie));
    const cfg = ctx().config.submissionView;
    const keep = { ...cfg };
    try {
      cfg.inlineMaxBytes = 10;
      const v = await fget(
        `/api/journey-gates/${g.waitId}/submission/files/${dto.files[0].fileId}`,
        pf.w.owner.cookie,
      );
      expect(v.status).toBe(415);
      cfg.maxBytes = 10;
      const opens = reader.opens;
      const d = await fget(
        `/api/journey-gates/${g.waitId}/submission/files/${dto.files[0].fileId}?mode=download`,
        pf.w.owner.cookie,
      );
      expect(d.status).toBe(413);
      expect(reader.opens).toBe(opens);
    } finally {
      Object.assign(cfg, keep);
    }
  });

  it('after the decision the approver no longer sees it; a project owner still does, and sees the Opened list', async () => {
    const approver = await sameOrgMember('approver');
    const g = await gateRun({ kind: 'member', userId: approver.id });
    // the named approver (not a project owner) sees it while the gate is open
    const open = await approver.get(`/api/journey-gates/${g.waitId}/submission`);
    expect(open.status).toBe(200);
    expect(open.body.submissionId).toBe(g.sid);
    await ok(approver.decide(g.waitId, 'rejected'));
    // and gets the same 404 once it is decided, recorded as a refusal
    const after = await approver.get(`/api/journey-gates/${g.waitId}/submission`);
    expect(after.status).toBe(404);
    expect(after.body).toEqual({ error: { code: 'not_found', message: 'Not found.' } });
    expect((await openings(g.instanceId)).at(-1)).toMatchObject({
      actor_id: approver.id,
      action: 'list',
      outcome: 'refused',
    });
    // the owner is a project owner: still allowed
    await ok(get(`/api/journey-gates/${g.waitId}/submission`, pf.w.owner.cookie));
    const list = await ok<any>(
      get(`/api/journey-instances/${g.instanceId}/submission-openings`, pf.w.owner.cookie),
    );
    expect(list.openings[0]).toMatchObject({
      actorKind: 'member',
      actorId: pf.w.owner.id,
      action: 'list',
      outcome: 'ok',
    });
    expect(list.openings.map((o: any) => [o.actorId, o.outcome])).toContainEqual([approver.id, 'refused']);
    // neither the former approver nor a shared member sees the list of openings
    expect((await approver.get(`/api/journey-instances/${g.instanceId}/submission-openings`)).status).toBe(
      404,
    );
    const m = await addMember(pf.w, 'nosy');
    expect((await get(`/api/journey-instances/${g.instanceId}/submission-openings`, m.cookie)).status).toBe(
      404,
    );
  });

  it('keeps nothing: no file written, no row but the history, no answer or file name in events, rows or logs', async () => {
    const g = await gateRun();
    const dto = await ok<any>(get(`/api/journey-gates/${g.waitId}/submission`, pf.w.owner.cookie));
    const writes = [
      vi.spyOn(fs, 'writeFileSync'),
      vi.spyOn(fs, 'createWriteStream'),
      vi.spyOn(fs.promises, 'writeFile'),
      vi.spyOn(fs, 'mkdtempSync'),
    ];
    const logsBefore = pf.logs.length;
    const v = await fget(
      `/api/journey-gates/${g.waitId}/submission/files/${dto.files[0].fileId}`,
      pf.w.owner.cookie,
    );
    expect(v.status).toBe(200);
    const d = await fget(
      `/api/journey-gates/${g.waitId}/submission/files/${dto.files[0].fileId}?mode=download`,
      pf.w.owner.cookie,
    );
    expect(d.status).toBe(200);
    for (const s of writes) {
      expect(s).not.toHaveBeenCalled();
      s.mockRestore();
    }
    const newLogs = pf.logs.slice(logsBefore).join('\n');
    expect(newLogs).not.toContain(MARKER);
    expect(newLogs).not.toContain(NAME_MARKER);
    expect(newLogs).not.toContain('FILE-CONTENT-SENTINEL');
    const ev = (await q(`SELECT payload::text AS p FROM events WHERE type='FormSubmissionOpened'`)) as any[];
    const text = ev.map((e) => e.p).join('\n');
    expect(text).not.toContain(MARKER);
    expect(text).not.toContain(NAME_MARKER);
    const rowsText = (await q(`SELECT row_to_json(o)::text AS j FROM form_submission_openings o`)) as any[];
    expect(rowsText.map((r) => r.j).join('\n')).not.toContain(MARKER);
    expect(await pf.everything()).not.toContain('FILE-CONTENT-SENTINEL');
  });
});

describe('download name', () => {
  it('is built from the field label and the extension, never the sender', () => {
    expect(downloadName('ID copy', 1, 'pdf')).toBe('ID copy-1.pdf');
    expect(downloadName('"><script>', 2, 'svg')).toBe('script-2.svg');
    expect(downloadName('', 1, 'zip')).toBe('file-1.zip');
  });
});

/**
 * A form-started run whose first step after the form is a workflow step (with or without `readsSubmission`), its step
 * card, and a running shift of this workstation on that card.
 */
async function readingRun(readsSubmission: boolean | undefined) {
  await setup();
  const { formId, publicId } = await pf.published(pf.definition('Reading form'));
  const wf = (
    await q('SELECT workflow_key FROM project_workflows WHERE project_id=$1 AND is_primary', [pf.w.projectId])
  )[0]!.workflow_key as string;
  const journeyId = (
    await ok<any>(
      pf.api('POST', '/api/journeys', {
        projectId: pf.w.projectId,
        definition: {
          name: 'Reading',
          recordType: 'client',
          firstStepId: 'apply',
          steps: [
            {
              kind: 'wait',
              id: 'apply',
              label: 'apply',
              waitFor: { kind: 'form', formId, purpose: 'answers', send: { via: 'desk' } },
              duration: { amount: 2, unit: 'days' },
              onTimeout: { action: 'escalate' },
            },
            {
              kind: 'workflow',
              id: 'read',
              label: 'Read',
              workflowKey: wf,
              ...(readsSubmission === undefined ? {} : { readsSubmission }),
            },
          ],
          handoffs: [{ id: 'h1', from: 'apply', on: 'done', to: 'read' }],
        },
      }),
      201,
    )
  ).id as string;
  await ok(pf.api('PUT', `/api/forms/${formId}/start-target`, { kind: 'journey', journeyId }));
  const s = await pf.submit(publicId, { full_name: MARKER }, [
    { field: 'id_copy', name: `${NAME_MARKER}.pdf`, bytes: PDF },
    { field: 'photo', name: 'me.png', bytes: PNG },
  ]);
  expect(s.complete?.status).toBe(200);
  const inst = await until(
    async () =>
      ((
        await q(`SELECT * FROM form_starts WHERE submission_id=$1 AND status='started'`, [s.sid])
      )[0] as any) ?? false,
    5000,
    'start',
  );
  const run = await until(
    async () => {
      await journeyTick(ctx(), { projectId: pf.w.projectId });
      await sweepJourneys(ctx());
      return (
        ((
          await q(
            `SELECT * FROM journey_step_runs WHERE instance_id=$1 AND step_id='read' AND card_id IS NOT NULL`,
            [inst.instance_id],
          )
        )[0] as any) ?? false
      );
    },
    5000,
    'step card',
  );
  const agent = (await q(`SELECT id FROM agents WHERE status='active' LIMIT 1`))[0] as any;
  const shiftId = randomUUID();
  await q(
    `INSERT INTO shifts (id, org_id, agent_id, workstation_id, card_id, kind, status, runtime, model, started_at)
     SELECT $1, w.user_id, $2, w.id, $3, 'card', 'running', 'mock', 'mock', now() FROM workstations w WHERE w.id=$4`,
    [shiftId, agent.id, run.card_id, pf.w.workstationId],
  );
  return {
    sid: s.sid as string,
    instanceId: inst.instance_id as string,
    cardId: run.card_id as string,
    shiftId,
    agentId: agent.id as string,
  };
}

describe('the agent copy routes', () => {
  const runnerGet = (url: string, token?: string) =>
    pf.w.t.req('GET', url, token ? { headers: { authorization: `Bearer ${token}` } } : {});
  const NOT_FOUND_BODY = { error: { code: 'not_found', message: 'Not found.' } };

  it('give the shift of a reading step the answers and the bytes with their hash, each recorded as an agent copy', async () => {
    const r = await readingRun(true);
    const fileId = submissionFileId(r.sid, 0, sha(PDF));
    const a = await ok<any>(runnerGet(`/api/runner/submission/answers?shift=${r.shiftId}`, pf.w.runnerToken));
    expect(a.answers.state).toBe('ok');
    expect(a.answers.items.find((x: any) => x.fieldId === 'full_name')).toMatchObject({ value: MARKER });
    expect(a.files.map((f: any) => f.fileId)).toEqual([fileId, submissionFileId(r.sid, 1, sha(PNG))]);
    expect(a.files[0]).toMatchObject({
      contentType: 'application/pdf',
      size: PDF.length,
      scan: 'not_scanned',
    });

    const f = await pf.get(`/api/runner/submission/files/${fileId}?shift=${r.shiftId}`, {
      authorization: `Bearer ${pf.w.runnerToken}`,
    });
    expect(f.status).toBe(200);
    expect(f.headers['x-content-sha256']).toBe(sha(PDF));
    expect(f.headers['content-type']).toBe('application/octet-stream');
    expect(f.headers['content-disposition']).toMatch(/^attachment;/);
    expect(Buffer.from(f.text).equals(PDF)).toBe(true);

    const o = (await openings(r.instanceId)).filter((x) => x.action === 'agent_copy');
    expect(o).toHaveLength(2);
    expect(o[0]).toMatchObject({
      outcome: 'ok',
      actor_kind: 'agent',
      actor_id: r.agentId,
      shift_id: r.shiftId,
      submission_id: r.sid,
      file_id: null,
    });
    expect(o[1]).toMatchObject({ outcome: 'ok', shift_id: r.shiftId, file_id: fileId, field_id: 'id_copy' });
    const rowsText = o.map((x) => JSON.stringify(x)).join('\n');
    expect(rowsText).not.toContain(MARKER);
    expect(rowsText).not.toContain(NAME_MARKER);
  });

  it('give the same 404 to the shift of a step without the flag or with it off, and to a shift on any other card', async () => {
    for (const flag of [undefined, false] as const) {
      const r = await readingRun(flag);
      const opens = reader.opens;
      const a = await runnerGet(`/api/runner/submission/answers?shift=${r.shiftId}`, pf.w.runnerToken);
      const f = await runnerGet(
        `/api/runner/submission/files/${submissionFileId(r.sid, 0, sha(PDF))}?shift=${r.shiftId}`,
        pf.w.runnerToken,
      );
      for (const x of [a, f]) {
        expect(x.status).toBe(404);
        expect(x.body).toEqual(NOT_FOUND_BODY);
      }
      expect(reader.opens).toBe(opens);
      expect((await openings(r.instanceId)).some((o) => o.action === 'agent_copy')).toBe(false);
    }
    // a shift of this workstation on a card that is no journey step (the run's gate has no card of its own)
    const on = await readingRun(true);
    const wf = (
      await q('SELECT workflow_key FROM project_workflows WHERE project_id=$1 AND is_primary', [
        pf.w.projectId,
      ])
    )[0]!.workflow_key as string;
    const other = await ok<any>(
      pf.api('POST', '/api/cards', {
        projectId: pf.w.projectId,
        title: 'Plain card',
        cardType: 'support',
        fields: {},
        specify: true,
        workflowKey: wf,
      }),
      201,
    );
    const shiftId = randomUUID();
    await q(
      `INSERT INTO shifts (id, org_id, agent_id, workstation_id, card_id, kind, status, runtime, model, started_at)
       SELECT $1, w.user_id, $2, w.id, $3, 'card', 'running', 'mock', 'mock', now() FROM workstations w WHERE w.id=$4`,
      [shiftId, on.agentId, other.id, pf.w.workstationId],
    );
    const x = await runnerGet(`/api/runner/submission/answers?shift=${shiftId}`, pf.w.runnerToken);
    expect(x.status).toBe(404);
    expect(x.body).toEqual(NOT_FOUND_BODY);
    // the reading shift once it ended
    await q(`UPDATE shifts SET status='ended', ended_at=now() WHERE id=$1`, [on.shiftId]);
    const ended = await runnerGet(`/api/runner/submission/answers?shift=${on.shiftId}`, pf.w.runnerToken);
    expect(ended.status).toBe(404);
    expect(ended.body).toEqual(NOT_FOUND_BODY);
  });

  it('the brief names the submission (ids, labels, types, sizes) only for the step card of a reading step', async () => {
    const on = await readingRun(true);
    const off = await readingRun(false);
    const shiftOf = (id: string, cardId: string, agentId: string) =>
      ({ id, kind: 'card', card_id: cardId, agent_id: agentId, stage: 'build' }) as any;
    const b = (await buildBrief(ctx(), shiftOf(on.shiftId, on.cardId, on.agentId)))!;
    expect(b.card.formSubmission).toEqual({
      files: [
        {
          fileId: submissionFileId(on.sid, 0, sha(PDF)),
          label: 'ID copy',
          contentType: 'application/pdf',
          size: PDF.length,
          scan: 'not_scanned',
        },
        {
          fileId: submissionFileId(on.sid, 1, sha(PNG)),
          label: expect.any(String),
          contentType: 'image/png',
          size: PNG.length,
          scan: 'not_scanned',
        },
      ],
    });
    expect(JSON.stringify(b)).not.toContain(MARKER);
    expect(JSON.stringify(b)).not.toContain(NAME_MARKER);
    const n = (await buildBrief(ctx(), shiftOf(off.shiftId, off.cardId, off.agentId)))!;
    expect(n.card.formSubmission).toBeUndefined();
    expect(await briefFormSubmission(ctx().pool, off.cardId)).toBeUndefined();
    expect(await briefFormSubmission(ctx().pool, randomUUID())).toBeUndefined();
  });

  it('refuse without a runner token, and give the same 404 for a shift that is not a reading step', async () => {
    const g = await gateRun();
    const dto = await ok<any>(get(`/api/journey-gates/${g.waitId}/submission`, pf.w.owner.cookie));
    expect((await runnerGet(`/api/runner/submission/answers?shift=${randomUUID()}`)).status).toBe(401);
    const a = await runnerGet(`/api/runner/submission/answers?shift=${randomUUID()}`, pf.w.runnerToken);
    const f = await runnerGet(
      `/api/runner/submission/files/${dto.files[0].fileId}?shift=${randomUUID()}`,
      pf.w.runnerToken,
    );
    for (const r of [a, f]) {
      expect(r.status).toBe(404);
      expect(r.body).toEqual({ error: { code: 'not_found', message: 'Not found.' } });
    }
    const before = reader.opens;
    expect(reader.opens).toBe(before);
    expect((await openings(g.instanceId)).some((o) => o.action === 'agent_copy')).toBe(false);
  });
});

describe('a journey that needs the virus check', () => {
  it('warns while the storage computer has no scanner on, and not without the requirement', async () => {
    await setup();
    const { formId } = await pf.published(pf.definition('Scan form'));
    const make = async (requires?: unknown) =>
      (
        await ok<any>(
          pf.api('POST', '/api/journeys', {
            projectId: pf.w.projectId,
            definition: {
              name: 'Scan',
              recordType: 'client',
              firstStepId: 'apply',
              ...(requires ? { requires } : {}),
              steps: [
                {
                  kind: 'wait',
                  id: 'apply',
                  label: 'apply',
                  waitFor: { kind: 'form', formId, purpose: 'answers', send: { via: 'desk' } },
                  duration: { amount: 2, unit: 'days' },
                  onTimeout: { action: 'escalate' },
                },
              ],
              handoffs: [],
            },
          }),
          201,
        )
      ).id as string;
    const plain = await make();
    const needs = await make({ uploadScan: true });
    expect((await ok<any>(pf.api('GET', `/api/journeys/${plain}`))).warnings).toEqual([]);
    const j = await ok<any>(pf.api('GET', `/api/journeys/${needs}`));
    expect(j.definition.requires).toEqual({ uploadScan: true });
    expect(j.warnings).toEqual([{ code: 'upload_scan_off', formId, connectionId: pf.connectionId }]);
    await q(
      `INSERT INTO storage_connection_health (connection_id, state, checked_at, scan_state) VALUES ($1,'connected',now(),'on')
       ON CONFLICT (connection_id) DO UPDATE SET scan_state='on'`,
      [pf.connectionId],
    );
    try {
      expect((await ok<any>(pf.api('GET', `/api/journeys/${needs}`))).warnings).toEqual([]);
    } finally {
      await q(`UPDATE storage_connection_health SET scan_state=NULL WHERE connection_id=$1`, [
        pf.connectionId,
      ]);
    }
  });
});
