import {
  DEFAULT_FLAKY_RETRY,
  DEFAULT_KEEP_ON_FAILURE_MIN,
  formatCommandLine,
  HANDOFF_BUDGET_CAP_DEFAULT_MIN,
  HANDOFF_BUDGET_CAP_MAX_MIN,
  HANDOFF_BUDGET_CAP_MIN_MIN,
  handoffBudget,
  handoffBudgetLine,
  type IntegrationSuite,
  type IntegrationTests,
  PostMergeImageSchema,
  parseCommandLine,
  UNIT_HANDOFF_TIMEOUT_MIN,
  validateIntegrationTests,
} from '@aom/shared';
import { Plus, Trash2 } from 'lucide-react';
import { type FormEvent, useEffect, useState } from 'react';
import { useConfirmSuite, useIntegrationTests, useSaveIntegrationTests } from '../../api/queries/runs.ts';
import { Badge, Button, Callout, ErrorBox, Panel, Select, TextInput, useToast } from '../ui.tsx';

interface Row {
  key: number;
  name: string;
  repoId: string;
  cwd: string;
  cmd: string;
  kind: 'integration' | 'e2e' | 'check' | 'unit';
  timeoutMin: number;
  destructive: boolean;
  junit: string;
  /** A check only: the formatter or import sorter that repairs what the check reports. */
  fix: string;
  /** A unit suite only: the command that runs the tests of given files at a builder's handoff (contains `{files}`). */
  handoffCmd: string;
  handoffTimeoutMin: number;
  /** A unit suite only: names of what its handoff run must not share with another run at the same time (comma separated). */
  exclusive: string;
  confirmed: boolean;
}

const toRow = (s: IntegrationSuite, key: number): Row => ({
  key,
  name: s.name,
  repoId: s.repoId,
  cwd: s.cwd,
  cmd: formatCommandLine(s.cmd),
  kind: s.kind,
  timeoutMin: s.timeoutMin,
  destructive: s.destructive,
  junit: s.junit ?? '',
  fix: s.fix ? formatCommandLine(s.fix) : '',
  handoffCmd: s.handoffCmd ? formatCommandLine(s.handoffCmd) : '',
  handoffTimeoutMin: s.handoffTimeoutMin ?? UNIT_HANDOFF_TIMEOUT_MIN,
  exclusive: (s.exclusive ?? []).join(', '),
  confirmed: s.confirmed,
});

/** The names in a comma separated list, for the field `exclusive`; a name the schema would refuse is an error here too. */
export function exclusiveNames(text: string): string[] {
  const names = [
    ...new Set(
      text
        .split(',')
        .map((n) => n.trim())
        .filter(Boolean),
    ),
  ];
  for (const n of names)
    if (n.length > 40 || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(n))
      throw new Error(`"${n}" is not a valid name: use letters, digits and "_ . -" (40 characters at most)`);
  if (names.length > 5) throw new Error('at most 5 names');
  return names;
}

function fromRow(r: Row): IntegrationSuite {
  const what = r.kind === 'check' ? 'Check' : r.kind === 'unit' ? 'Unit suite' : 'Suite';
  const where = `${what} "${r.name || '(no name)'}"`;
  if (!r.name.trim()) throw new Error(`Every ${what.toLowerCase()} needs a name`);
  if (!r.cmd.trim()) throw new Error(`${where}: the command is empty`);
  try {
    return {
      name: r.name.trim(),
      repoId: r.repoId,
      cwd: r.cwd.trim() || '.',
      cmd: parseCommandLine(r.cmd),
      kind: r.kind,
      timeoutMin: r.timeoutMin,
      destructive: r.destructive,
      ...(r.junit.trim() ? { junit: r.junit.trim() } : {}),
      ...(r.kind === 'check' && r.fix.trim() ? { fix: parseCommandLine(r.fix) } : {}),
      ...(r.kind === 'unit' && r.handoffCmd.trim()
        ? { handoffCmd: parseCommandLine(r.handoffCmd), handoffTimeoutMin: r.handoffTimeoutMin }
        : {}),
      ...(r.kind === 'unit' && exclusiveNames(r.exclusive).length
        ? { exclusive: exclusiveNames(r.exclusive) }
        : {}),
      confirmed: r.confirmed,
    };
  } catch (err) {
    throw new Error(`${where}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

const clampCap = (n: number): number =>
  Math.min(
    HANDOFF_BUDGET_CAP_MAX_MIN,
    Math.max(HANDOFF_BUDGET_CAP_MIN_MIN, Math.round(n) || HANDOFF_BUDGET_CAP_DEFAULT_MIN),
  );

/**
 * Environments > Test copies > Tests that run on a test copy (backlog #59): whether the tester runs integration and E2E tests
 * against a running copy of the branch, which suites it runs, and what happens after a failure. Every project starts
 * with this off; the owner switches it on.
 */
export function IntegrationTestsSettings({ projectId, canEdit }: { projectId: string; canEdit: boolean }) {
  const q = useIntegrationTests(projectId);
  const save = useSaveIntegrationTests(projectId);
  const confirm = useConfirmSuite(projectId);
  const toast = useToast();
  const [mode, setMode] = useState<IntegrationTests['mode']>('off');
  const [services, setServices] = useState('');
  const [imagesText, setImagesText] = useState('[]');
  const [keep, setKeep] = useState(DEFAULT_KEEP_ON_FAILURE_MIN);
  const [retry, setRetry] = useState(DEFAULT_FLAKY_RETRY);
  const [capText, setCapText] = useState(String(HANDOFF_BUDGET_CAP_DEFAULT_MIN));
  const [target, setTarget] = useState('');
  const [rows, setRows] = useState<Row[]>([]);
  const [problem, setProblem] = useState<string | undefined>();

  const data = q.data;
  useEffect(() => {
    if (!data) return;
    const s = data.settings;
    setMode(s.mode);
    setServices(s.services.join(' '));
    setKeep(s.keepOnFailureMin);
    setRetry(s.flakyRetry);
    setCapText(String(s.handoffBudgetCapMin));
    setTarget(s.deployTargetId ?? '');
    setRows(s.suites.map((x, i) => toRow(x, i)));
    setImagesText(JSON.stringify(s.images ?? [], null, 2));
  }, [data]);

  if (q.isPending) return <Panel title="Integration tests">Loading...</Panel>;
  if (q.isError)
    return (
      <Panel title="Integration tests">
        <ErrorBox error={q.error} onRetry={() => q.refetch()} />
      </Panel>
    );
  const { repos, targets, canProvision, canRunChecks } = q.data;
  const capNow = clampCap(Number(capText));
  const budgetOf = (repoId: string) =>
    handoffBudget(
      {
        checks: rows.filter((r) => r.kind === 'check' && r.confirmed && r.repoId === repoId),
        units: rows
          .filter((r) => r.kind === 'unit' && r.confirmed && r.repoId === repoId && r.handoffCmd.trim())
          .map((r) => ({ handoffCmd: ['x'], handoffTimeoutMin: r.handoffTimeoutMin })),
      },
      capNow,
    );
  const withSuites = repos.filter((x) => !budgetOf(x.repoId).fallback);
  const budgetLines =
    withSuites.length === 0
      ? [
          `${handoffBudgetLine(handoffBudget({ checks: [], units: [] }, capNow))} (no confirmed check or unit suite with a handoff command)`,
        ]
      : withSuites.map(
          (x) => `${withSuites.length > 1 ? `${x.name}: ` : ''}${handoffBudgetLine(budgetOf(x.repoId))}`,
        );
  const patchRow = (key: number, over: Partial<Row>) =>
    setRows((cur) => cur.map((r) => (r.key === key ? { ...r, ...over } : r)));

  const submit = (e: FormEvent) => {
    e.preventDefault();
    setProblem(undefined);
    let suites: IntegrationSuite[];
    let images: IntegrationTests['images'];
    try {
      suites = rows.map(fromRow);
      const parsed: unknown = JSON.parse(imagesText.trim() || '[]');
      if (!Array.isArray(parsed)) throw new Error('Images after a merge: expected a list');
      images = PostMergeImageSchema.array().parse(parsed);
    } catch (err) {
      setProblem(err instanceof Error ? err.message : String(err));
      return;
    }
    const settings: IntegrationTests = {
      mode,
      ...(mode === 'remote' && target ? { deployTargetId: target } : {}),
      services: services.split(/[\s,]+/).filter(Boolean),
      suites,
      images,
      keepOnFailureMin: keep,
      flakyRetry: retry,
      envWaitAlertMin: q.data.settings.envWaitAlertMin,
      handoffBudgetCapMin: clampCap(Number(capText)),
      checkDetection: q.data.settings.checkDetection,
      unitDetection: q.data.settings.unitDetection,
    };
    const issues = validateIntegrationTests(
      settings,
      repos.map((r) => r.repoId),
    );
    if (issues.length) {
      setProblem(issues.join('; '));
      return;
    }
    save.mutate({ settings }, { onSuccess: () => toast.success('Integration test settings saved') });
  };

  return (
    <Panel title="Integration tests">
      <form
        onSubmit={submit}
        className="flex flex-col gap-4"
        aria-label="Integration test settings"
        data-testid="integration-settings"
      >
        <p className="text-sm text-muted">
          The tester can run integration and end-to-end tests against a running copy of each card's branch.
          When this is on, a card waits in Test while the Guildwise app starts its commit on the card's
          computer (from the saved run plan above), the tester runs the suites against it, and the copy is
          stopped when the tester gives its verdict. It is off until you switch it on; with it off, cards skip
          the Test step. Builders and reviewers still run unit tests only.
        </p>
        <Select
          label="Run integration tests"
          value={mode}
          disabled={!canEdit}
          data-testid="integration-mode"
          onChange={(e) => setMode(e.target.value as IntegrationTests['mode'])}
        >
          <option value="off">Off</option>
          <option value="local">Yes, on the computer that has the card</option>
          <option value="remote" disabled={targets.length === 0}>
            Yes, against a deployed target
          </option>
        </Select>
        {mode === 'local' && !canProvision && (
          <Callout tone="warning">
            None of the project's computers has a Guildwise app that can start test environments yet. Update
            the Guildwise app on the computer that has a tester; until then the tester works as before.
          </Callout>
        )}
        {mode === 'remote' && (
          <Select
            label="Deploy target"
            value={target}
            disabled={!canEdit}
            data-testid="integration-target"
            onChange={(e) => setTarget(e.target.value)}
          >
            <option value="">Choose a target</option>
            {targets.map((t) => (
              <option key={t.id} value={t.id} disabled={!t.testEnabled || t.production}>
                {t.name} ({t.url})
                {t.production ? ' - production, never tested' : t.testEnabled ? '' : ' - testing is off'}
              </option>
            ))}
          </Select>
        )}
        {mode !== 'off' && (
          <>
            {mode === 'local' && (
              <TextInput
                label="Services to start (optional)"
                value={services}
                disabled={!canEdit}
                placeholder="all of the plan"
                hint="Names from the run plan, separated by spaces. Their dependencies start with them."
                onChange={(e) => setServices(e.target.value)}
              />
            )}
            <div className="grid gap-3 sm:grid-cols-2">
              <TextInput
                label="Keep a failed card's copy for (minutes)"
                type="number"
                min={0}
                max={1440}
                value={keep}
                disabled={!canEdit}
                data-testid="integration-keep"
                hint="So you can open it and look. 0 stops it at once."
                onChange={(e) => setKeep(Math.max(0, Number(e.target.value) || 0))}
              />
              <TextInput
                label="Run a failing suite again (times)"
                type="number"
                min={0}
                max={3}
                value={retry}
                disabled={!canEdit}
                data-testid="integration-retry"
                hint="A pass on a retry counts as flaky and is shown on the card."
                onChange={(e) => setRetry(Math.min(3, Math.max(0, Number(e.target.value) || 0)))}
              />
            </div>

            <fieldset className="flex flex-col gap-3">
              <legend className="text-sm font-medium">Suites</legend>
              <p className="text-xs text-subtle">
                The tester runs every confirmed suite and needs a passing result for each before it can pass a
                card. With none listed, the tester reads TESTING.md, BUILD.md and the test config, runs what
                it finds and proposes it here for you to confirm.
              </p>
              {rows
                .filter((r) => r.kind !== 'check' && r.kind !== 'unit')
                .map((r) => (
                  <div
                    key={r.key}
                    className="flex flex-col gap-2 rounded-control border border-line p-3"
                    data-testid={`suite-row-${r.name || r.key}`}
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      {!r.confirmed && <Badge tone="warning">Proposed by a tester</Badge>}
                      {!r.confirmed && canEdit && (
                        <Button
                          size="sm"
                          data-testid={`confirm-suite-${r.name}`}
                          loading={confirm.isPending}
                          onClick={() => confirm.mutate({ name: r.name, confirmed: true })}
                        >
                          Confirm {r.name}
                        </Button>
                      )}
                    </div>
                    <div className="grid gap-2 sm:grid-cols-3">
                      <TextInput
                        label="Name"
                        value={r.name}
                        disabled={!canEdit}
                        onChange={(e) => patchRow(r.key, { name: e.target.value })}
                      />
                      <Select
                        label="Kind"
                        value={r.kind}
                        disabled={!canEdit}
                        onChange={(e) => patchRow(r.key, { kind: e.target.value as Row['kind'] })}
                      >
                        <option value="integration">Integration</option>
                        <option value="e2e">End-to-end</option>
                      </Select>
                      <Select
                        label="Repository"
                        value={r.repoId}
                        disabled={!canEdit}
                        onChange={(e) => patchRow(r.key, { repoId: e.target.value })}
                      >
                        {repos.map((x) => (
                          <option key={x.repoId} value={x.repoId}>
                            {x.name}
                          </option>
                        ))}
                      </Select>
                    </div>
                    <TextInput
                      label="Command"
                      value={r.cmd}
                      disabled={!canEdit}
                      placeholder="npx playwright test"
                      onChange={(e) => patchRow(r.key, { cmd: e.target.value })}
                    />
                    <div className="grid gap-2 sm:grid-cols-3">
                      <TextInput
                        label="Folder"
                        value={r.cwd}
                        disabled={!canEdit}
                        onChange={(e) => patchRow(r.key, { cwd: e.target.value })}
                      />
                      <TextInput
                        label="JUnit report (optional)"
                        value={r.junit}
                        disabled={!canEdit}
                        placeholder="results/*.xml"
                        onChange={(e) => patchRow(r.key, { junit: e.target.value })}
                      />
                      <TextInput
                        label="Longest run (minutes)"
                        type="number"
                        min={1}
                        max={120}
                        value={r.timeoutMin}
                        disabled={!canEdit}
                        onChange={(e) =>
                          patchRow(r.key, { timeoutMin: Math.max(1, Number(e.target.value) || 1) })
                        }
                      />
                    </div>
                    <label className="flex min-h-9 items-center gap-2 text-sm">
                      <input
                        type="checkbox"
                        checked={r.destructive}
                        disabled={!canEdit}
                        onChange={(e) => patchRow(r.key, { destructive: e.target.checked })}
                      />
                      Writes or deletes data (only runs against a target that allows it)
                    </label>
                    {canEdit && (
                      <div>
                        <Button
                          size="sm"
                          variant="danger-ghost"
                          onClick={() => setRows((cur) => cur.filter((x) => x.key !== r.key))}
                        >
                          <Trash2 aria-hidden="true" className="size-4" />
                          Remove {r.name || 'suite'}
                        </Button>
                      </div>
                    )}
                  </div>
                ))}
              {canEdit && repos.length > 0 && (
                <div>
                  <Button
                    data-testid="add-suite"
                    onClick={() =>
                      setRows((cur) => [
                        ...cur,
                        {
                          key: Math.max(-1, ...cur.map((x) => x.key)) + 1,
                          name: '',
                          repoId: repos[0]?.repoId ?? '',
                          cwd: '.',
                          cmd: '',
                          kind: 'integration',
                          timeoutMin: 20,
                          destructive: false,
                          junit: '',
                          fix: '',
                          handoffCmd: '',
                          handoffTimeoutMin: UNIT_HANDOFF_TIMEOUT_MIN,
                          exclusive: '',
                          confirmed: true,
                        },
                      ])
                    }
                  >
                    <Plus aria-hidden="true" className="size-4" />
                    Add a suite
                  </Button>
                </div>
              )}
            </fieldset>
          </>
        )}

        <fieldset className="flex flex-col gap-3" data-testid="checks-settings">
          <legend className="text-sm font-medium">Checks</legend>
          <p className="text-xs text-subtle">
            The Guildwise app runs every confirmed check over the whole repository at each handoff of a
            builder, a tester and a writer, and refuses the handoff while a check finds a problem in any file,
            or cannot run (an error or a timeout). Proposed checks do not run until you confirm them.
          </p>
          {!canRunChecks && (
            <Callout tone="warning">
              None of the project's computers has a Guildwise app that runs checks at the handoff yet. Update
              the Guildwise app on the computer that has a builder; until then handoffs are not checked.
            </Callout>
          )}
          {rows
            .filter((r) => r.kind === 'check')
            .map((r) => (
              <div
                key={r.key}
                className="flex flex-col gap-2 rounded-control border border-line p-3"
                data-testid={`check-row-${r.name || r.key}`}
              >
                <div className="flex flex-wrap items-center gap-2">
                  {!r.confirmed && <Badge tone="warning">Proposed from the repository</Badge>}
                  {!r.confirmed && canEdit && (
                    <Button
                      size="sm"
                      data-testid={`confirm-suite-${r.name}`}
                      loading={confirm.isPending}
                      onClick={() => confirm.mutate({ name: r.name, confirmed: true })}
                    >
                      Confirm {r.name}
                    </Button>
                  )}
                </div>
                <div className="grid gap-2 sm:grid-cols-2">
                  <TextInput
                    label="Name"
                    value={r.name}
                    disabled={!canEdit}
                    onChange={(e) => patchRow(r.key, { name: e.target.value })}
                  />
                  <Select
                    label="Repository"
                    value={r.repoId}
                    disabled={!canEdit}
                    onChange={(e) => patchRow(r.key, { repoId: e.target.value })}
                  >
                    {repos.map((x) => (
                      <option key={x.repoId} value={x.repoId}>
                        {x.name}
                      </option>
                    ))}
                  </Select>
                </div>
                <TextInput
                  label="Command"
                  value={r.cmd}
                  disabled={!canEdit}
                  placeholder="pnpm lint"
                  onChange={(e) => patchRow(r.key, { cmd: e.target.value })}
                />
                <div className="grid gap-2 sm:grid-cols-3">
                  <TextInput
                    label="Folder"
                    value={r.cwd}
                    disabled={!canEdit}
                    onChange={(e) => patchRow(r.key, { cwd: e.target.value })}
                  />
                  <TextInput
                    label="Fix command (optional)"
                    value={r.fix}
                    disabled={!canEdit}
                    placeholder="pnpm format"
                    hint="A formatter or import sorter only. The builder may run it; the Guildwise app never does."
                    onChange={(e) => patchRow(r.key, { fix: e.target.value })}
                  />
                  <TextInput
                    label="Longest run (minutes)"
                    type="number"
                    min={1}
                    max={10}
                    value={r.timeoutMin}
                    disabled={!canEdit}
                    onChange={(e) =>
                      patchRow(r.key, { timeoutMin: Math.min(10, Math.max(1, Number(e.target.value) || 1)) })
                    }
                  />
                </div>
                {canEdit && (
                  <div>
                    <Button
                      size="sm"
                      variant="danger-ghost"
                      onClick={() => setRows((cur) => cur.filter((x) => x.key !== r.key))}
                    >
                      <Trash2 aria-hidden="true" className="size-4" />
                      Remove {r.name || 'check'}
                    </Button>
                  </div>
                )}
              </div>
            ))}
          {canEdit && repos.length > 0 && (
            <div>
              <Button
                data-testid="add-check"
                onClick={() =>
                  setRows((cur) => [
                    ...cur,
                    {
                      key: Math.max(-1, ...cur.map((x) => x.key)) + 1,
                      name: '',
                      repoId: repos[0]?.repoId ?? '',
                      cwd: '.',
                      cmd: '',
                      kind: 'check',
                      timeoutMin: 5,
                      destructive: false,
                      junit: '',
                      fix: '',
                      handoffCmd: '',
                      handoffTimeoutMin: UNIT_HANDOFF_TIMEOUT_MIN,
                      exclusive: '',
                      confirmed: true,
                    },
                  ])
                }
              >
                <Plus aria-hidden="true" className="size-4" />
                Add a check
              </Button>
            </div>
          )}
        </fieldset>

        <fieldset className="flex flex-col gap-3" data-testid="unit-settings">
          <legend className="text-sm font-medium">Unit tests</legend>
          <p className="text-xs text-subtle">
            At a builder's handoff the Guildwise app runs the unit tests of the files the card changed, with
            the handoff command ({'{files}'} is replaced by those files), and refuses the handoff while one
            fails or cannot run. A suite without a handoff command is not run at handoff: it runs at
            regression. On regression and full suite cards the Guildwise app runs every confirmed unit suite
            whole. Proposed suites do not run until you confirm them.
          </p>
          {rows
            .filter((r) => r.kind === 'unit')
            .map((r) => (
              <div
                key={r.key}
                className="flex flex-col gap-2 rounded-control border border-line p-3"
                data-testid={`unit-row-${r.name || r.key}`}
              >
                <div className="flex flex-wrap items-center gap-2">
                  {!r.confirmed && <Badge tone="warning">Proposed from the repository</Badge>}
                  {!r.confirmed && canEdit && (
                    <Button
                      size="sm"
                      data-testid={`confirm-suite-${r.name}`}
                      loading={confirm.isPending}
                      onClick={() => confirm.mutate({ name: r.name, confirmed: true })}
                    >
                      Confirm {r.name}
                    </Button>
                  )}
                  {!r.handoffCmd.trim() && <Badge>Not run at handoff: runs at regression</Badge>}
                </div>
                <div className="grid gap-2 sm:grid-cols-3">
                  <TextInput
                    label="Name"
                    value={r.name}
                    disabled={!canEdit}
                    onChange={(e) => patchRow(r.key, { name: e.target.value })}
                  />
                  <Select
                    label="Repository"
                    value={r.repoId}
                    disabled={!canEdit}
                    onChange={(e) => patchRow(r.key, { repoId: e.target.value })}
                  >
                    {repos.map((x) => (
                      <option key={x.repoId} value={x.repoId}>
                        {x.name}
                      </option>
                    ))}
                  </Select>
                  <TextInput
                    label="Folder"
                    value={r.cwd}
                    disabled={!canEdit}
                    onChange={(e) => patchRow(r.key, { cwd: e.target.value })}
                  />
                </div>
                <TextInput
                  label="Whole suite (regression)"
                  value={r.cmd}
                  disabled={!canEdit}
                  placeholder="pnpm test"
                  onChange={(e) => patchRow(r.key, { cmd: e.target.value })}
                />
                <TextInput
                  label="Handoff command (optional)"
                  value={r.handoffCmd}
                  disabled={!canEdit}
                  placeholder="npx vitest related --run --passWithNoTests {files}"
                  hint="Runs the tests of the changed files at a builder's handoff; must contain {files}."
                  onChange={(e) => patchRow(r.key, { handoffCmd: e.target.value })}
                />
                <TextInput
                  label="Never at the same time as (optional)"
                  value={r.exclusive}
                  disabled={!canEdit}
                  placeholder="postgres"
                  hint="Unit runs of one handoff run in parallel. Runs that name the same resource here (for example a test service without its own database per run) run one after another."
                  onChange={(e) => patchRow(r.key, { exclusive: e.target.value })}
                />
                <div className="grid gap-2 sm:grid-cols-2">
                  <TextInput
                    label="Longest handoff run (minutes)"
                    type="number"
                    min={1}
                    max={10}
                    value={r.handoffTimeoutMin}
                    disabled={!canEdit}
                    onChange={(e) =>
                      patchRow(r.key, {
                        handoffTimeoutMin: Math.min(10, Math.max(1, Number(e.target.value) || 1)),
                      })
                    }
                  />
                  <TextInput
                    label="Longest whole run (minutes)"
                    type="number"
                    min={1}
                    max={120}
                    value={r.timeoutMin}
                    disabled={!canEdit}
                    onChange={(e) =>
                      patchRow(r.key, { timeoutMin: Math.min(120, Math.max(1, Number(e.target.value) || 1)) })
                    }
                  />
                </div>
                {canEdit && (
                  <div>
                    <Button
                      size="sm"
                      variant="danger-ghost"
                      onClick={() => setRows((cur) => cur.filter((x) => x.key !== r.key))}
                    >
                      <Trash2 aria-hidden="true" className="size-4" />
                      Remove {r.name || 'unit suite'}
                    </Button>
                  </div>
                )}
              </div>
            ))}
          {canEdit && repos.length > 0 && (
            <div>
              <Button
                data-testid="add-unit"
                onClick={() =>
                  setRows((cur) => [
                    ...cur,
                    {
                      key: Math.max(-1, ...cur.map((x) => x.key)) + 1,
                      name: '',
                      repoId: repos[0]?.repoId ?? '',
                      cwd: '.',
                      cmd: '',
                      kind: 'unit',
                      timeoutMin: 30,
                      destructive: false,
                      junit: '',
                      fix: '',
                      handoffCmd: '',
                      handoffTimeoutMin: UNIT_HANDOFF_TIMEOUT_MIN,
                      exclusive: '',
                      confirmed: true,
                    },
                  ])
                }
              >
                <Plus aria-hidden="true" className="size-4" />
                Add a unit suite
              </Button>
            </div>
          )}
        </fieldset>

        <fieldset className="flex flex-col gap-3" data-testid="post-merge-images">
          <legend className="text-sm font-medium">Images built after a merge</legend>
          <p className="text-sm text-muted">
            After a merge that touches an image (its Dockerfile, a compose build section or a file it copies
            in), the post-merge run builds it locally (no push, no tag), applies the size limit and runs the
            listed checks inside it, then removes it. It builds only when "Branch code may use Docker" is on
            and the computer allows Docker. Image names must differ from suite names. One JSON list; each
            entry has name, repoId, source (from: dockerfile with dockerfile, context, target, buildArgs,
            buildContexts; or from: compose with file and service), optional paths, maxSizeMb, minFreeGb,
            timeoutMin and checks.
          </p>
          <textarea
            className="min-h-24 rounded border border-border bg-surface p-2 font-mono text-xs"
            aria-label="Images built after a merge"
            value={imagesText}
            disabled={!canEdit}
            data-testid="post-merge-images-json"
            onChange={(e) => setImagesText(e.target.value)}
          />
        </fieldset>

        <fieldset className="flex flex-col gap-3" data-testid="handoff-budget">
          <legend className="text-sm font-medium">Handoff budget</legend>
          <p className="text-sm text-muted">
            A handoff runs the confirmed checks, then the unit tests of the changed files. Each has its own
            limit; together they get the sum of those limits, at most this cap. A builder's `aom handoff`
            keeps waiting for longer runs. A cap above 20 minutes is for large suites only: it comes out of
            the card's shift.
          </p>
          <TextInput
            label="Handoff budget cap (minutes)"
            type="number"
            min={HANDOFF_BUDGET_CAP_MIN_MIN}
            max={HANDOFF_BUDGET_CAP_MAX_MIN}
            value={capText}
            disabled={!canEdit}
            data-testid="handoff-budget-cap"
            onChange={(e) => setCapText(e.target.value)}
            onBlur={() => setCapText(String(clampCap(Number(capText))))}
          />
          <ul className="flex flex-col gap-1 text-sm" data-testid="handoff-budget-total">
            {budgetLines.map((l) => (
              <li key={l}>{l}</li>
            ))}
          </ul>
        </fieldset>

        {problem && (
          <p role="alert" className="text-sm font-medium text-danger" data-testid="integration-problem">
            {problem}
          </p>
        )}
        <ErrorBox error={save.error} />
        {canEdit ? (
          <div>
            <Button type="submit" variant="primary" loading={save.isPending} data-testid="integration-save">
              Save integration test settings
            </Button>
          </div>
        ) : (
          <p className="text-xs text-subtle">Only the project owner changes these.</p>
        )}
      </form>
    </Panel>
  );
}
