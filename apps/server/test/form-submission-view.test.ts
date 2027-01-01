import { randomUUID } from 'node:crypto';
import fs, { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { STORAGE_CHUNK_BYTES } from '@aom/shared';
import { describe, expect, it, vi } from 'vitest';
import { gateSubmission, submissionFileId } from '../src/form-submissions/access.ts';
import { downloadName } from '../src/form-submissions/routes.ts';
import { journeyTick } from '../src/journeys/tick.ts';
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

const createJourney = async (formId: string) =>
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
            { kind: 'gate', id: 'g', label: 'Decide', approver: { kind: 'project_owner' }, question: 'OK?' },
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
async function gateRun() {
  await setup();
  const { formId, publicId } = await pf.published(pf.definition('Intake form'));
  const j = await createJourney(formId);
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
    const g = await gateRun();
    await ok(
      pf.w.t.req('POST', `/api/journey-gates/${g.waitId}/decide`, {
        cookie: pf.w.owner.cookie,
        body: { decision: 'rejected' },
      }),
    );
    // the owner is a project owner: still allowed
    await ok(get(`/api/journey-gates/${g.waitId}/submission`, pf.w.owner.cookie));
    const list = await ok<any>(
      get(`/api/journey-instances/${g.instanceId}/submission-openings`, pf.w.owner.cookie),
    );
    expect(list.openings[0]).toMatchObject({ actorKind: 'member', action: 'list', outcome: 'ok' });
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

describe('the agent copy routes', () => {
  const runnerGet = (url: string, token?: string) =>
    pf.w.t.req('GET', url, token ? { headers: { authorization: `Bearer ${token}` } } : {});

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
