import { describe, expect, it } from 'vitest';
import {
  type BaTaskShift,
  type DevopsShift,
  devopsBriefOutcomes,
  type MailDraftTask,
  ReleasePrepShiftSchema,
  renderBaTaskInstructions,
  renderBaTaskPrompt,
  renderCeoInstructions,
  renderDevopsInstructions,
  renderReleasePrepInstructions,
  type ShiftBrief,
  type ShiftNote,
  type SpecCardTask,
  splitShiftInstructions,
  writableFilesFor,
} from '../src/index.ts';
import { buildBrief, TS, U } from './fixtures.ts';

// APP-12 AC1/AC2 for the shift kinds other than a card shift: two agents of one role on two different requests get a
// byte-identical instruction block once the renderer puts its per-shift values into notes (as the runner does), and
// every per-shift value is in a note, not in the block.

const id = (n: number) => `0192f3a0-0000-7000-8000-${String(n).padStart(12, '0')}`;

/** The runner's pipeline: render with a note sink, then split the generic per-shift lines off. */
function split(render: (notes: ShiftNote[]) => string, prompt = ''): { block: string; notes: string } {
  const notes: ShiftNote[] = [];
  const md = render(notes);
  const s = splitShiftInstructions(md, prompt);
  return { block: s.instructions, notes: [...s.notes, ...notes].map((n) => n.text).join('\n\n') };
}

const briefOf = (n: 1 | 2, over: Partial<ShiftBrief['shift']> = {}): ShiftBrief => {
  const b = buildBrief();
  return {
    ...b,
    agent:
      n === 1
        ? { id: U.b, name: 'Ada', seniority: 'junior' }
        : { id: U.e, name: 'Grace', seniority: 'senior' },
    shift: { ...b.shift, maxShiftMinutes: n === 1 ? 30 : 45, ...over },
  };
};

function expectSameBlock(
  a: { block: string; notes: string },
  b: { block: string; notes: string },
  perShift: [string[], string[]],
): void {
  expect(a.block).toBe(b.block);
  perShift.forEach((values, i) => {
    const side = i === 0 ? a : b;
    for (const v of values) {
      expect(side.block, v).not.toContain(v);
      expect(side.notes, v).toContain(v);
    }
  });
}

describe('BA task shifts: one block for every agent of the role', () => {
  const baBrief = (n: 1 | 2) =>
    briefOf(n, {
      kind: 'ba_task',
      outcomes: [
        { id: 'spec_card_done', label: 'Done', kind: 'success', data: 'none' },
        { id: 'spec_card_fail', label: 'Cannot', kind: 'failure', data: 'none' },
      ],
    } as never);
  const spec = (n: 1 | 2, over: Partial<SpecCardTask> = {}): SpecCardTask => ({
    cardId: id(n),
    ref: n === 1 ? 'TOY-7' : 'TOY-88',
    title: n === 1 ? 'Reset link is blank' : 'Menu is slow',
    cardType: 'bug',
    projectKey: 'TOY',
    fields: { context: 'x' },
    missing: n === 1 ? ['testPlan'] : ['affectedAreas', 'constraints'],
    listFields: [],
    by: 'ba',
    ...over,
  });
  const run = (n: 1 | 2, task: SpecCardTask) =>
    split((notes) =>
      renderBaTaskInstructions(baBrief(n), { specCard: task } as unknown as BaTaskShift, { notes }),
    );

  it('spec card (fields missing)', () => {
    expectSameBlock(run(1, spec(1)), run(2, spec(2)), [
      ['TOY-7', 'testPlan', 'Ada'],
      ['TOY-88', 'affectedAreas, constraints', 'Grace'],
    ]);
  });

  it('spec card (review of an outside draft)', () => {
    expectSameBlock(run(1, spec(1, { review: true } as never)), run(2, spec(2, { review: true } as never)), [
      ['TOY-7'],
      ['TOY-88'],
    ]);
  });

  it('spec card (repository scoping)', () => {
    const repos = [
      { repoId: id(20), name: 'api', graphKey: 'aaaaaaaaaaaa', indexed: true },
      { repoId: id(21), name: 'web', graphKey: 'bbbbbbbbbbbb', indexed: false },
    ];
    expectSameBlock(
      run(1, spec(1, { chooseRepo: true, repos })),
      run(2, spec(2, { chooseRepo: true, repos })),
      [
        ['TOY-7', 'testPlan'],
        ['TOY-88', 'affectedAreas, constraints'],
      ],
    );
  });

  it('spec card (needs split): the proposal is a note', () => {
    const ns = (n: 1 | 2) => ({
      proposal: {
        reason: n === 1 ? 'Estimated 1400 lines' : 'Estimated 900 lines',
        folderScope: [n === 1 ? 'apps/server/src/commands' : 'apps/web/src/menu'],
        seams: [{ title: n === 1 ? 'Server transition' : 'Menu cache', folders: ['a'] }],
      },
      round: 1,
      repos: [{ name: 'toy' }, { name: 'web' }],
      defaultRepo: n === 1 ? 'toy' : 'web',
    });
    expectSameBlock(
      run(1, spec(1, { missing: [], needsSplit: ns(1) } as never)),
      run(2, spec(2, { missing: [], needsSplit: ns(2) } as never)),
      [
        ['TOY-7', 'Estimated 1400 lines', 'Server transition', 'default: toy'],
        ['TOY-88', 'Estimated 900 lines', 'Menu cache', 'default: web'],
      ],
    );
  });

  it('spec card (current priority and docs values)', () => {
    const scale = {
      levels: [
        { value: 1, label: 'Low' },
        { value: 2, label: 'High' },
      ],
    };
    const a = run(1, spec(1, { priorityScale: scale, priority: 1, docsNeeded: true } as never));
    const b = run(2, spec(2, { priorityScale: scale, priority: 2, docsNeeded: false } as never));
    expect(a.block).toBe(b.block);
    expect(a.block).not.toContain('The card has');
    expect(a.notes).toContain('Docs needed yes');
    expect(b.notes).toContain('Docs needed no');
  });

  it('mail draft: the sender is a note, the no-AI and no-invention rules stay in the block', () => {
    const mail = (n: 1 | 2): MailDraftTask => ({
      draftId: id(n),
      orgName: 'Acme Ltd',
      senderName: n === 1 ? 'Pat Jones' : 'Sam Rivera',
      to: 'ana@customer.test',
      subject: 'Invoice',
      messages: [],
    });
    const r = (n: 1 | 2) =>
      split((notes) =>
        renderBaTaskInstructions(baBrief(n), { mailDraft: mail(n) } as unknown as BaTaskShift, { notes }),
      );
    const a = r(1);
    expectSameBlock(a, r(2), [
      ['Pat Jones', "Pat's first name"],
      ['Sam Rivera', "Sam's first name"],
    ]);
    expect(a.block).toContain('Never mention agents, AI, assistants');
    expect(a.block).toContain('Do not invent facts');
  });

  it('phase tasks and the prompt are unchanged by the note sink', () => {
    const task = {
      kind: 'phase_report',
      phase: { ref: 'PH-1', name: 'One', projectKey: 'TOY' },
      followups: [],
    } as unknown as BaTaskShift;
    const a = split((notes) => renderBaTaskInstructions(baBrief(1), task, { notes }));
    const b = split((notes) => renderBaTaskInstructions(baBrief(2), task, { notes }));
    expect(a.block).toBe(b.block);
    expect(renderBaTaskInstructions(baBrief(1), task)).toContain('PH-1');
    expect(a.block).not.toContain('PH-1');
    expect(typeof renderBaTaskPrompt).toBe('function');
  });
});

describe('DevOps shifts: one block per security profile', () => {
  const devops = (n: 1 | 2, over: Partial<DevopsShift> = {}): DevopsShift => ({
    requestId: id(n),
    threadId: id(n + 10),
    summary: n === 1 ? 'start the app' : 'install dotnet',
    requestedBy: { kind: 'agent', id: U.d, name: n === 1 ? 'Ada' : 'Bo' },
    card: { ref: n === 1 ? 'WEB-12' : 'WEB-90', title: n === 1 ? 'Add login page' : 'Fix menu' },
    workstationName: 'Desk',
    access: { allowInstall: true, allowDocker: false, allowedPaths: ['/srv/apps'], sudo: false },
    history: [],
    ...over,
  });
  const brief = (n: 1 | 2) =>
    ({
      ...briefOf(n),
      shift: { ...briefOf(n).shift, kind: 'devops', outcomes: devopsBriefOutcomes() },
    }) as ShiftBrief;
  const r = (n: 1 | 2, d: DevopsShift) => split((notes) => renderDevopsInstructions(brief(n), d, { notes }));

  it('a request filed for a card: the card ref is a note, the one-card rule stays in the block', () => {
    const a = r(1, devops(1));
    expectSameBlock(a, r(2, devops(2)), [
      ['WEB-12', 'Ada', '30 minutes'],
      ['WEB-90', 'Grace', '45 minutes'],
    ]);
    expect(a.block).toContain('You can read and update that one card (no other card)');
    expect(a.block).toContain('aom card update <REF>');
    expect(a.notes).toContain('aom card update WEB-12');
  });

  it('a requested repair is a fenced note; the repair rules stay in the block', () => {
    const card = (n: 1 | 2) =>
      ({
        ref: n === 1 ? 'WEB-12' : 'WEB-90',
        title: 't',
        worktreePath: n === 1 ? '/w/WEB-12' : '/w/WEB-90',
        comments: [{ authorName: 'Ada', kind: 'comment', body: 'x', at: TS }],
      }) as DevopsShift['card'];
    const a = r(
      1,
      devops(1, { card: card(1), repair: { action: 'remove-stale-lock', params: { lock: 'index' } } }),
    );
    const b = r(2, devops(2, { card: card(2), repair: { action: 'worktree-reattach', params: {} } }));
    expectSameBlock(a, b, [['"action": "remove-stale-lock"'], ['"action": "worktree-reattach"']]);
    expect(a.block).toContain('# Repair actions');
    expect(a.block).toContain('Never repair a card worktree or move a card branch with git yourself');
  });

  it('a request with no card and a scan get their own stable block', () => {
    expect(r(1, devops(1, { card: undefined })).block).toBe(r(2, devops(2, { card: undefined })).block);
    const scan = { scan: { repos: [], kind: 'setup' } } as unknown as Partial<DevopsShift>;
    const s1 = r(1, devops(1, { card: undefined, ...scan }));
    const s2 = r(2, devops(2, { card: undefined, ...scan }));
    expect(s1.block).toBe(s2.block);
  });

  it('without a note sink the text is as before (other callers)', () => {
    const md = renderDevopsInstructions(brief(1), devops(1));
    expect(md).toContain('This request was filed for card WEB-12.');
    expect(md).toContain('aom card update WEB-12');
  });
});

describe('CEO and release prep shifts', () => {
  it('CEO wake and review: one block per purpose', () => {
    for (const purpose of ['wake', 'review'] as const) {
      const a = split(() => renderCeoInstructions(briefOf(1), { purpose } as never));
      const b = split(() => renderCeoInstructions(briefOf(2), { purpose } as never));
      expect(a.block).toBe(b.block);
      expect(a.notes).toContain('Ada');
      expect(b.notes).toContain('Grace');
    }
  });

  it('release prep: the agent and its file list are a note, the one-list-only rule stays', () => {
    const rp = (slug: string) => {
      const task = { kind: 'new_video' as const, slug, title: slug, pages: ['p.tsx'], cards: ['GWP-1'] };
      return ReleasePrepShiftSchema.parse({
        taskId: id(1),
        runId: id(2),
        repoId: id(3),
        step: 'videos',
        phase: 'author',
        remoteUrlNormalized: 'github.com/acme/app',
        workRef: 'refs/guildwise/docs-prep/r/work',
        startSha: 'a'.repeat(40),
        task,
        writable: writableFilesFor(task),
      });
    };
    const project = { key: 'GWP', name: 'Platform' };
    const a = split((notes) =>
      renderReleasePrepInstructions({ name: 'Bea' }, project, rp('timesheets'), { notes }),
    );
    const b = split((notes) =>
      renderReleasePrepInstructions({ name: 'Cy' }, project, rp('invoices'), { notes }),
    );
    expectSameBlock(a, b, [
      ['Bea', 'e2e/video/timesheets.spec.ts'],
      ['Cy', 'e2e/video/invoices.spec.ts'],
    ]);
    expect(a.block).toContain('any other change refuses your work');
    expect(renderReleasePrepInstructions({ name: 'Bea' }, project, rp('timesheets'))).toContain(
      'e2e/video/timesheets.spec.ts',
    );
  });
});
