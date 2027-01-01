import type { DeskItemDto, JourneyStep, SubmissionViewDto } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JourneyDeskItem } from '../components/JourneyDeskItem.tsx';
import { StepSettings } from '../components/journeys/StepSettings.tsx';
import { openingText } from '../components/journeys/SubmissionOpenings.tsx';
import { OFFLINE_TEXT } from '../components/journeys/SubmissionPanel.tsx';
import { UPLOAD_SCAN_OFF_TEXT, UploadScanWarning } from '../components/journeys/UploadScan.tsx';
import { ToastProvider } from '../components/ui.tsx';
import { updateStep } from '../lib/journeys.ts';

vi.mock('../components/journeys/PdfView.tsx', () => ({
  default: ({ url }: { url: string }) => <canvas data-testid="pdf-page-1" data-url={url} />,
}));

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const W1 = '0192f3a0-0000-7000-8000-0000000000a1';
const I1 = '0192f3a0-0000-7000-8000-0000000000b1';
const F = (n: string) => n.repeat(32);

const view = (over: Partial<SubmissionViewDto> = {}): SubmissionViewDto => ({
  submissionId: 's1',
  formTitle: 'Application',
  submittedAt: '2027-01-01T10:00:00.000Z',
  answers: {
    state: 'ok',
    items: [{ fieldId: 'name', label: 'Full name', type: 'short_text', value: '<b>Ann</b>' }],
  },
  files: [
    {
      fileId: F('a'),
      fieldId: 'cv',
      label: 'CV',
      name: 'ann-cv.pdf',
      contentType: 'application/pdf',
      size: 2048,
      scan: 'not_scanned',
      viewable: true,
      downloadable: true,
    },
    {
      fileId: F('b'),
      fieldId: 'photo',
      label: 'Photo',
      name: 'me.png',
      contentType: 'image/png',
      size: 1024,
      scan: 'clean',
      viewable: true,
      downloadable: true,
    },
    {
      fileId: F('c'),
      fieldId: 'letter',
      label: 'Letter',
      name: 'letter.docx',
      contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      size: 4096,
      scan: 'not_scanned',
      viewable: false,
      downloadable: true,
    },
  ],
  storage: { online: true },
  ...over,
});

let submission: Response | (() => Response);
let posts: string[];
beforeEach(() => {
  posts = [];
  submission = json(view());
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      if (init.method === 'POST') {
        posts.push(url);
        return json({ ok: true });
      }
      if (url.endsWith('/submission')) return typeof submission === 'function' ? submission() : submission;
      return json({});
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

function wrap(ui: React.ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <MemoryRouter>{ui}</MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

const gate = {
  id: 'd1',
  kind: 'question',
  subkind: 'journey_gate',
  status: 'open',
  canAnswer: true,
  data: { waitId: W1, instanceId: I1 },
} as unknown as DeskItemDto;

describe('the submission next to the gate decision', () => {
  it('shows the answers as text and the files with type, size and virus check, above Approve and Reject', async () => {
    wrap(<JourneyDeskItem item={gate} />);
    const panel = await screen.findByTestId('submission-panel');
    expect(screen.getByTestId('submission-answers').textContent).toContain('Full name');
    // a value is text, never HTML
    expect(screen.getByText('<b>Ann</b>')).toBeTruthy();
    expect(panel.querySelector('b')).toBeNull();
    expect(screen.getAllByTestId('submission-file')).toHaveLength(3);
    expect(screen.getAllByText('Not checked for viruses')).toHaveLength(2);
    expect(screen.getByText('Checked for viruses')).toBeTruthy();
    const approve = screen.getByTestId('journey-gate-approve');
    expect(panel.compareDocumentPosition(approve) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // a person decides: nothing scores, ranks or rejects
    expect(document.body.textContent).not.toMatch(/score|rank|recommend/i);
  });

  it('a PDF opens as canvas pages, an image as an img; any other type only downloads', async () => {
    const user = userEvent.setup();
    wrap(<JourneyDeskItem item={gate} />);
    const files = await screen.findAllByTestId('submission-file');
    const [pdf, png, docx] = files as [HTMLElement, HTMLElement, HTMLElement];
    await user.click(pdf.querySelector('[data-testid="submission-file-view"]') as HTMLElement);
    const canvas = await screen.findByTestId('pdf-page-1');
    expect(canvas.tagName).toBe('CANVAS');
    expect(canvas.getAttribute('data-url')).toBe(
      `/api/journey-gates/${W1}/submission/files/${F('a')}?mode=view`,
    );
    await user.click(png.querySelector('[data-testid="submission-file-view"]') as HTMLElement);
    expect(screen.getByTestId('submission-image').getAttribute('src')).toContain('mode=view');
    expect(docx.querySelector('[data-testid="submission-file-view"]')).toBeNull();
    expect(docx.querySelector('[data-testid="submission-file-download"]')?.getAttribute('href')).toBe(
      `/api/journey-gates/${W1}/submission/files/${F('c')}?mode=download`,
    );
  });

  it('when the computer is off it says so plainly, and Approve still works', async () => {
    const user = userEvent.setup();
    submission = json(
      view({ answers: { state: 'unavailable', reason: 'runner_offline' }, storage: { online: false } }),
    );
    wrap(<JourneyDeskItem item={gate} />);
    expect((await screen.findByTestId('submission-offline')).textContent).toBe(OFFLINE_TEXT);
    expect(screen.queryByTestId('submission-file-view')).toBeNull();
    const approve = screen.getByTestId('journey-gate-approve') as HTMLButtonElement;
    expect(approve.disabled).toBe(false);
    await user.click(approve);
    await waitFor(() => expect(posts).toEqual([`/api/journey-gates/${W1}/decide`]));
  });

  it('a refusal or a run not started by a form shows nothing to see, and the decision stays', async () => {
    submission = json({ error: { code: 'not_found', message: 'Not found.' } }, 404);
    wrap(<JourneyDeskItem item={gate} />);
    await waitFor(() => expect(screen.queryByText('Loading the submission…')).toBeNull());
    expect(screen.queryByTestId('submission-panel')).toBeNull();
    expect((screen.getByTestId('journey-gate-reject') as HTMLButtonElement).disabled).toBe(false);
  });

  it('a removed submission says so', async () => {
    submission = json(
      { error: { code: 'submission_removed', message: 'This submission was removed.' } },
      404,
    );
    wrap(<JourneyDeskItem item={gate} />);
    expect((await screen.findByTestId('submission-refused')).textContent).toBe(
      'This submission was removed.',
    );
  });
});

describe('the step option and the virus check warning', () => {
  const step = {
    kind: 'workflow',
    id: 'w',
    label: 'Screen',
    workflowKey: 'code',
    fieldsIn: [],
  } as unknown as JourneyStep;
  const def = { steps: [step] } as never;

  it('a workflow step may read the form: off by default, saved as true, removed when unchecked', async () => {
    const user = userEvent.setup();
    const patches: Array<Record<string, unknown>> = [];
    const { rerender } = wrap(<StepSettings def={def} step={step} onStep={(p) => patches.push(p)} />);
    const box = screen.getByTestId('step-reads-submission') as HTMLInputElement;
    expect(box.checked).toBe(false);
    await user.click(box);
    expect(patches.at(-1)).toEqual({ readsSubmission: true });
    const on = updateStep({ steps: [step] } as never, 'w', { readsSubmission: true }).steps[0] as JourneyStep;
    rerender(
      <QueryClientProvider client={new QueryClient()}>
        <ToastProvider>
          <MemoryRouter>
            <StepSettings def={def} step={on} onStep={(p) => patches.push(p)} />
          </MemoryRouter>
        </ToastProvider>
      </QueryClientProvider>,
    );
    const again = screen.getByTestId('step-reads-submission') as HTMLInputElement;
    expect(again.checked).toBe(true);
    await user.click(again);
    expect(patches.at(-1)).toEqual({ readsSubmission: undefined });
    // saved as JSON the key is gone, so the definition is as before
    const off = updateStep({ steps: [on] } as never, 'w', { readsSubmission: undefined }).steps[0];
    expect(JSON.parse(JSON.stringify(off))).toEqual(JSON.parse(JSON.stringify(step)));
  });

  it('the scan warning shows only for upload_scan_off', () => {
    const { rerender } = wrap(<UploadScanWarning warnings={[]} />);
    expect(screen.queryByTestId('upload-scan-off')).toBeNull();
    rerender(<UploadScanWarning warnings={[{ code: 'upload_scan_off', formId: 'f', connectionId: 'c' }]} />);
    expect(screen.getByTestId('upload-scan-off').textContent).toBe(UPLOAD_SCAN_OFF_TEXT);
  });

  it('an opening line names who, what and how, never a file name', () => {
    expect(
      openingText({
        at: '2027-01-01T10:00:00.000Z',
        actorKind: 'member',
        actorId: 'u',
        actorName: 'Ann',
        shiftId: null,
        action: 'view',
        outcome: 'ok',
        fileId: F('a'),
        fieldId: 'cv',
      }),
    ).toBe('Ann viewed a file (cv)');
    expect(
      openingText({
        at: '2027-01-01T10:00:00.000Z',
        actorKind: 'agent',
        actorId: 'a',
        actorName: null,
        shiftId: 's',
        action: 'agent_copy',
        outcome: 'infected',
        fileId: null,
        fieldId: null,
      }),
    ).toBe('An agent was given a copy: infected');
  });
});
