// biome-ignore-all lint/correctness/useExhaustiveDependencies: the effects follow the chosen place, they are not re-run by every callback
import {
  type DeliverySetup,
  formatCommandLine,
  type ProbeReport,
  parseImageRef,
  planChanges,
  type SetupEnv,
  type SetupStateDto,
} from '@aom/shared';
import { Monitor, Plus, Server, Sparkles, TestTube2 } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router';
import { useCiChecks } from '../../api/queries/ci-checks.ts';
import {
  usePreviewSetup,
  usePublishSetup,
  useSaveSetupDraft,
  useSetupState,
  useStartDeployScan,
} from '../../api/queries/deploy-setup.ts';
import {
  useAddDeployTarget,
  useDeployTargets,
  usePatchDeployTarget,
  useProjectWorkstations,
} from '../../api/queries/phases.ts';
import { useRunPlanOverview } from '../../api/queries/run-plan.ts';
import { PrepareServer } from '../delivery/connect/PrepareServer.tsx';
import { ReachabilityChip } from '../delivery/connect/ReachabilityChip.tsx';
import { TargetTesting } from '../runs/TargetTesting.tsx';
import { Button, Callout, Dialog, Disclosure, ErrorBox, TextInput } from '../ui.tsx';
import { AddServerDialog } from './AddPlaceDialogs.tsx';
import {
  type Answers,
  answersFromEnv,
  buildEnv,
  emptyAnswers,
  firstAnswering,
  guessAppService,
  guessAppUrl,
  guessDbService,
  guessImageName,
  healthCandidates,
  healthProbeUrls,
  healthyUrls,
  imageVarOf,
  missingShared,
  type NativeAnswers,
  nativeFromApp,
  publishedPort,
  type Stack,
  serverAppBase,
  stacksFromReport,
  whenText,
  withEnv,
} from './answers.ts';
import { Choice } from './Choice.tsx';
import { DockerDetails, NativeDetails } from './EnvDetails.tsx';
import { EnvReview } from './EnvReview.tsx';
import { FoundApps, type StartChoice } from './FoundApps.tsx';
import {
  allEnvironments,
  type EnvRole,
  METHOD_TEXT,
  type PlaceVm,
  placesOf,
  roleOf,
  slugName,
} from './model.ts';
import { ProbeWaitNotice, probeNoticeShown } from './ProbeWaitNotice.tsx';
import { useProbeFlow } from './useProbeFlow.ts';

type StepId = 'form' | 'details' | 'review';

/** A computer of the project that is not a place yet: it becomes one when the environment is saved. */
interface VirtualPlace {
  id: string;
  workstationId: string;
  name: string;
}

const ROLE_COPY: Record<EnvRole, { title: string; text: string }> = {
  test: {
    title: 'Test site',
    text: 'An always-on copy for people to try. It updates by itself after each merge.',
  },
  live: {
    title: 'Live site',
    text: 'The real thing customers use. It goes out only when you release it, after the test site is healthy.',
  },
  other: {
    title: 'Something else',
    text: 'Another named copy: a demo, a second live site, a customer’s own.',
  },
};

/**
 * Add an environment, or change one (docs/design/environments-ux.md section 5.2): what it is for, where it runs, how it is
 * started, when it updates, then what was found and the review. Nothing is created before Save: a computer that is not a
 * place yet becomes one at that moment, and a place is only ever listed once.
 */
export function EnvironmentDialog({
  projectId,
  state,
  editing,
  initialRole,
  initialPlaceId,
  onClose,
  onAdvanced,
}: {
  projectId: string;
  state: SetupStateDto;
  editing?: SetupEnv | undefined;
  initialRole?: EnvRole | undefined;
  /** Start with this place chosen (a server just added). */
  initialPlaceId?: string | undefined;
  onClose: () => void;
  onAdvanced: () => void;
}) {
  const live = useSetupState(projectId, true);
  const s = live.data ?? state;
  const baseSetup: DeliverySetup | null = (s.draft?.setup as DeliverySetup | null) ?? s.current.setup ?? null;
  const taken = (baseSetup?.environments ?? []).map((e) => e.name);
  const places = useMemo(() => placesOf(s), [s]);
  const active = places.filter((p) => p.role === 'active' && !p.duplicateOf);
  const usable = s.workstations.filter((w) => w.canProbe);
  const virtual: VirtualPlace[] = usable
    .filter((w) => !places.some((p) => p.kind === 'computer' && p.workstationId === w.id))
    .map((w) => ({ id: `ws:${w.id}`, workstationId: w.id, name: w.name }));
  const editTarget = editing ? places.find((p) => p.key === editing.target) : undefined;

  const [answers, setAnswers] = useState<Answers>(() =>
    editing
      ? {
          ...answersFromEnv(editing, { production: editTarget?.production ?? false }),
          workstationId: editTarget?.workstationId ?? '',
          targetName: editing.target,
        }
      : emptyAnswers(initialRole ?? (taken.length === 0 ? 'test' : 'live'), undefined, taken),
  );
  const set = (patch: Partial<Answers>) => setAnswers((a) => ({ ...a, ...patch }));
  // a new test site waits for CI by default once a repository has approved CI checks
  const ciRepos = useCiChecks(projectId).data?.repos ?? [];
  const anyCi = ciRepos.some((r) => r.status !== 'none' || r.covered);
  const ciCovered = ciRepos.some((r) => r.covered);
  const [ciDefaulted, setCiDefaulted] = useState(!!editing);
  useEffect(() => {
    if (ciDefaulted || !ciCovered) return;
    setCiDefaulted(true);
    setAnswers((a) => (a.role === 'test' ? { ...a, requireCi: true } : a));
  }, [ciDefaulted, ciCovered]);
  const setNative = (patch: Partial<NativeAnswers>) =>
    setAnswers((a) => ({ ...a, native: { ...a.native, ...patch } }));
  const [placeId, setPlaceId] = useState<string>(editTarget?.id ?? initialPlaceId ?? '');
  const [step, setStep] = useState<StepId>('form');
  const [choice, setChoice] = useState<StartChoice | null>(
    editing
      ? editing.app.composeFile && !answers.native.name
        ? { kind: 'stack', path: editing.app.composeFile }
        : { kind: 'typed' }
      : null,
  );
  const [stack, setStack] = useState<Stack | undefined>();
  const [addingServer, setAddingServer] = useState(false);
  const [removeFiles, setRemoveFiles] = useState<string[]>([]);
  const [published, setPublished] = useState<string | null>(null);
  const [finalSetup, setFinal] = useState<{ environments: DeliverySetup['environments'] } | null>(null);
  const [folder, setFolder] = useState('');

  const place: PlaceVm | undefined = places.find((p) => p.id === placeId);
  const vplace = virtual.find((v) => v.id === placeId);
  const hosting: Answers['hosting'] = place
    ? place.kind === 'server'
      ? 'ssh'
      : 'this_computer'
    : vplace
      ? 'this_computer'
      : answers.hosting;
  const wsId =
    place?.workstationId ??
    vplace?.workstationId ??
    (answers.workstationId || usable.find((w) => w.mine && w.connected)?.id || usable[0]?.id || '');
  const ws = s.workstations.find((w) => w.id === wsId);
  const placeName = place?.name ?? vplace?.name ?? 'the place';
  const server = hosting === 'ssh';

  const flow = useProbeFlow(projectId, s.probes, s.workstations);
  // a look with no answer ends in a notice with Try again: under the found apps, or under Check this address
  const checkNotice = probeNoticeShown(flow) ? <ProbeWaitNotice flow={flow} testId="check-wait" /> : null;
  // the start steps that build the app are the first guess for how a new version is built
  const plan = useRunPlanOverview(projectId).data?.projectPlan?.plan;
  const buildHint = (plan?.setup ?? [])
    .filter((x) => /install|build/i.test(`${x.template ?? ''} ${x.name}`))
    .map((x) => formatCommandLine(x.cmd ?? []))
    .join('\n');
  const scan = useStartDeployScan(projectId);
  const addTarget = useAddDeployTarget(projectId);
  const patchTarget = usePatchDeployTarget(projectId);
  const preview = usePreviewSetup(projectId);
  const publish = usePublishSetup(projectId);
  const saveDraft = useSaveSetupDraft(projectId);

  const report = useMemo<ProbeReport | null>(() => {
    if (!wsId) return null;
    if (server)
      return (
        s.probes.find(
          (p) => p.scope === 'ssh_target' && p.workstationId === wsId && p.host === place?.host && p.report,
        )?.report ?? null
      );
    return s.probes.find((p) => p.scope === 'local' && p.workstationId === wsId && p.report)?.report ?? null;
  }, [s.probes, wsId, server, place?.host]);
  const probeRow = s.probes.find((p) =>
    server
      ? p.scope === 'ssh_target' && p.workstationId === wsId && p.host === place?.host
      : p.scope === 'local' && p.workstationId === wsId,
  );
  const homeDir = useMemo(() => {
    const p = report?.composeFiles[0]?.path ?? '';
    return /^(\/home\/[^/]+|\/Users\/[^/]+|\/root)\//.exec(p)?.[1];
  }, [report]);

  // choosing a place starts the look at it
  const askedFor = useRef('');
  const lookAt = (dir?: string) => {
    // a place whose computer was removed has nothing to look at: no probe is sent to it
    if (!wsId || (!place && !vplace) || place?.computerRemoved) return;
    const hints = dir
      ? { dirs: [dir], composeFiles: [`${dir}/docker-compose.yml`, `${dir}/compose.yaml`] }
      : editing
        ? { composeFiles: [editing.app.composeFile] }
        : undefined;
    if (server && place?.host)
      flow.ask({ scope: 'ssh_target', workstationId: wsId, host: place.host, ...(hints ? { hints } : {}) });
    else flow.ask({ scope: 'local', workstationId: wsId, ...(hints ? { hints } : {}) });
  };
  useEffect(() => {
    const key = `${placeId}|${wsId}|${place?.host ?? ''}`;
    if (!placeId || !wsId || askedFor.current === key || place?.computerRemoved) return;
    askedFor.current = key;
    lookAt();
  }, [placeId, wsId, place?.host, place?.computerRemoved]);

  // a server just looked at: the sites it answers on are asked about, once, so the health check can be offered
  const followUp = useRef('');
  useEffect(() => {
    const r = flow.result;
    const key = `${wsId}:${place?.host}`;
    if (!r || r.scope !== 'ssh_target' || !r.report || followUp.current === key) return;
    followUp.current = key;
    const urls = healthProbeUrls(r.report);
    const dirs = [...new Set(r.report.composeFiles.map((c) => c.path.slice(0, c.path.lastIndexOf('/'))))];
    if (urls.length && place?.host)
      flow.ask({ scope: 'ssh_target', workstationId: wsId, host: place.host, hints: { urls, dirs } });
  }, [flow.result, flow.ask, wsId, place?.host]);

  const stacks = useMemo(() => stacksFromReport(report), [report]);
  const chosenStack = stack ?? stacks.find((x) => x.path === answers.stackPath);

  const pickPlace = (id: string) => {
    setPlaceId(id);
    setChoice(null);
    setStack(undefined);
    set({ stackPath: '', runtime: 'docker' });
    askedFor.current = '';
  };
  // what the chosen place says about hosting, address and the computer that deploys (it may arrive a moment after a server is added)
  useEffect(() => {
    if (!place && !vplace) return;
    setAnswers((a) => ({
      ...a,
      hosting: place ? (place.kind === 'server' ? 'ssh' : 'this_computer') : 'this_computer',
      host: place?.host ?? '',
      targetName: place?.key ?? vplace?.name ?? '',
      workstationId: place?.workstationId ?? vplace?.workstationId ?? '',
    }));
  }, [place?.id, place?.host, vplace?.id]);
  // a server added while the dialog is open becomes the chosen place
  useEffect(() => {
    if (initialPlaceId && !placeId) pickPlace(initialPlaceId);
  }, []);

  const defaultMethod = (st: Stack, app: string): Pick<Answers, 'method' | 'registry'> => {
    const svc = st.services.find((x) => x.name === app);
    const img = svc?.image ?? '';
    const host = parseImageRef(img).registry;
    if (img && !img.includes('$') && host) return { method: 'registry', registry: host };
    if (svc?.build) return { method: 'build_on_server', registry: '' };
    return { method: 'ship', registry: '' };
  };

  // the address of a server (not its ssh alias): from the list of ssh hosts, else the alias when it is itself an address
  const serverAddress = useMemo(() => {
    const alias = place?.host ?? '';
    const fromHosts = s.probes
      .find((p) => p.scope === 'ssh_hosts' && p.report)
      ?.report?.sshHosts?.find((h) => h.alias === alias)?.hostname;
    return fromHosts ?? (/^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(alias) ? alias : '');
  }, [s.probes, place?.host]);
  const [healthOptions, setHealthOptions] = useState<string[]>([]);
  const autoHealth = useRef(false);

  const pickStack = (st: Stack) => {
    const app = guessAppService(st);
    const iv = imageVarOf(report, st, app);
    const image = server && iv.value ? parseImageRef(iv.value).name : '';
    const healthy = healthyUrls(report);
    setStack(st);
    setChoice({ kind: 'stack', path: st.path });
    const dir = st.path.slice(0, st.path.lastIndexOf('/'));
    const appUrl = server ? '' : guessAppUrl(st, app);
    // a server: the published port of the app part on the server's address, with the usual health paths. They are asked about
    // from this computer; only an address that answered becomes the default (a wrong guess would roll back a good update).
    const options = server ? healthCandidates(serverAppBase(serverAddress, publishedPort(st, app))) : [];
    setHealthOptions(options);
    autoHealth.current = options.length > 0;
    if (options.length && place?.host)
      flow.ask({
        scope: 'ssh_target',
        workstationId: wsId,
        host: place.host,
        hints: { urls: options, ...(dir ? { dirs: [dir] } : {}) },
      });
    set({
      runtime: 'docker',
      stackPath: st.path,
      composeProject: st.project && /^[a-z0-9][a-z0-9_-]*$/.test(st.project) ? st.project : '',
      appService: app,
      dbService: guessDbService(st),
      imageName: guessImageName(st, app, image || undefined),
      appUrl,
      imageVar: iv.name,
      backupDir: dir ? `${dir}/backups` : '',
      healthUrl:
        (server ? firstAnswering(report, options) : '') ||
        (healthy[0] ?? (server ? '' : appUrl ? `${appUrl}/api/health` : '')),
      ...(server ? defaultMethod(st, app) : {}),
    });
  };
  // the answers of the asked addresses arrive a moment later: the first one that answered becomes the check address
  useEffect(() => {
    if (!autoHealth.current || answers.healthUrl) return;
    const found = firstAnswering(report, healthOptions);
    if (found) {
      autoHealth.current = false;
      set({ healthUrl: found });
    }
  }, [report, healthOptions, answers.healthUrl]);
  // the one app that is running here is chosen for the person; copies that are not running never are, and several
  // candidates with none running are left for the person to pick
  useEffect(() => {
    if (editing || choice) return;
    const running = stacks.filter((x) => x.running && !x.copyOf && !x.unsupported);
    if (running.length === 1 && running[0] && !stacks.some((x) => x.running && x.unsupported))
      pickStack(running[0]);
  }, [stacks, choice, editing]);
  const onSelect = (c: StartChoice) => {
    setChoice(c);
    if (c.kind === 'stack') {
      const st = stacks.find((x) => x.path === c.path);
      if (st) pickStack(st);
    } else if (c.kind === 'native') {
      const n = nativeFromApp(c.app, buildHint);
      set({
        runtime: 'native',
        native: n,
        appUrl: n.port ? `http://${server ? (place?.host ?? 'localhost') : 'localhost'}:${n.port}` : '',
        healthUrl: '',
      });
    } else if (c.kind === 'typed') {
      set({
        runtime: 'native',
        native: { ...answers.native, how: 'typed', build: answers.native.build || buildHint },
      });
    } else set({ runtime: 'docker' });
  };

  const setRole = (role: EnvRole) => {
    const defaults = emptyAnswers(
      role,
      undefined,
      taken.filter((n) => n !== editing?.name),
    );
    const wasDefault = ['Test site', 'Live site', ''].includes(answers.label);
    set({
      role,
      trigger: defaults.trigger,
      production: role === 'live',
      ...(editing || !wasDefault ? {} : { label: defaults.label, name: defaults.name }),
    });
  };

  const testEnvName = useMemo(
    () =>
      answers.role === 'live'
        ? ((baseSetup?.environments ?? []).find((e) => e.name !== answers.name && roleOf(e) === 'test')
            ?.name ?? null)
        : null,
    [answers.role, answers.name, baseSetup],
  );
  // one value for the release-copy checkbox and the environment that is saved, so what is shown is what is saved
  const signedRunner =
    s.targets.find((t) => t.name.toLowerCase() === answers.targetName.toLowerCase())?.signing?.required ===
    true;
  const env = useMemo(
    () =>
      buildEnv({ ...answers, hosting, workstationId: wsId, testEnv: testEnvName }, homeDir, { signedRunner }),
    [answers, hosting, wsId, testEnvName, homeDir, signedRunner],
  );
  const proposed = useMemo(() => withEnv(baseSetup, env), [baseSetup, env]);
  const changes = useMemo(
    () => planChanges({ version: 1, generator: s.generator, environments: [env] }, { [env.name]: report }),
    [env, report, s.generator, answers, hosting],
  );

  const ensurePlace = async (): Promise<string | null> => {
    try {
      if (vplace) {
        const made = await addTarget.mutateAsync({
          name: vplace.name,
          kind: 'local_docker',
          workstationId: vplace.workstationId,
          ...(answers.appUrl ? { appUrl: answers.appUrl } : {}),
          notes: '',
          production: answers.role === 'live',
          reuseExisting: true,
        });
        setPlaceId(made.id ?? placeId);
        return made.name ?? vplace.name;
      }
      if (place) {
        const patch: Record<string, unknown> = {};
        if (answers.role === 'live' && !place.production) patch.production = true;
        if (answers.appUrl && !place.appUrl) patch.appUrl = answers.appUrl;
        if (Object.keys(patch).length) await patchTarget.mutateAsync({ id: place.id, body: patch });
        return place.key;
      }
    } catch {
      return null;
    }
    return null;
  };

  const goReview = async () => {
    // the place must exist for the steps to be checked against it (a computer is made a place now, once)
    const target = await ensurePlace();
    if (!target) return;
    const checked = target === answers.targetName ? proposed : withEnv(baseSetup, { ...env, target });
    setFinal(checked);
    setStep('review');
    preview.mutate({ setup: checked, removeFiles });
    saveDraft.mutate({ setup: checked });
  };
  const save = async () => {
    if (!preview.data?.hash) return;
    publish.mutate(
      {
        setup: finalSetup ?? proposed,
        setupHash: preview.data.hash,
        removeFiles,
        ...(answers.name ? { onlyEnv: answers.name } : {}),
      },
      { onSuccess: (r) => setPublished(r.commandId) },
    );
  };
  const pub = s.publish;
  const written = !!published && pub?.commandId === published && pub.status === 'written';
  const failed = !!published && pub?.commandId === published && pub.status === 'failed';
  // what the computer does with this save (held for an approval, not connected, no answer, refused, ran out)
  const wait = published && pub?.commandId === published ? (pub.wait ?? null) : null;
  const waitShown = wait && wait.state !== 'sending' && wait.state !== 'writing' ? wait : null;

  const blockers = answers.runtime === 'docker' && changes.some((c) => c.group === 'question');
  const formReady =
    !!placeId &&
    !!choice &&
    answers.label.trim().length > 0 &&
    (answers.role !== 'other' || answers.label.trim().length > 0) &&
    !(server && answers.runtime === 'docker' && answers.method === 'registry' && !answers.registry.trim()) &&
    choice.kind !== 'new';
  const detailsReady =
    answers.runtime === 'native'
      ? !!answers.native.name.trim() &&
        /^\//.test(answers.native.appDir) &&
        !!answers.native.restartTarget.trim() &&
        (answers.native.releaseLayout || !answers.native.workingDir || answers.native.adoptFolder) &&
        missingShared(answers.native).length === 0
      : !!answers.appService && !!answers.imageName && !blockers;

  // the computer that writes the setup must be new enough for the way of updating that was chosen (section 13.2)
  const needsNewMethods =
    answers.runtime === 'docker' && server && (!answers.imageVar || answers.method !== 'ship');
  const runnerOld =
    ws &&
    ((needsNewMethods && ws.canNewMethods === false) ||
      (answers.runtime === 'native' && ws.canDirect === false))
      ? `Guildwise on ${ws.name} needs an update for this way of updating.`
      : null;
  const hasTestEnv = !!testEnvName;
  const title = editing ? `Change ${editing.label}` : 'Add an environment';
  const stepNo = step === 'form' ? 1 : step === 'details' ? 2 : 3;

  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={title}
      size="xl"
      footer={
        step === 'form' ? (
          <>
            <Button variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button
              variant="primary"
              disabled={!formReady}
              onClick={() => setStep('details')}
              data-testid="env-next"
            >
              Next: see what we found
            </Button>
          </>
        ) : step === 'details' ? (
          <>
            <Button onClick={() => setStep('form')}>Back</Button>
            <Button
              variant="primary"
              disabled={!detailsReady}
              onClick={() => void goReview()}
              data-testid="env-to-review"
            >
              Review
            </Button>
          </>
        ) : undefined
      }
    >
      <div className="flex flex-col gap-4" data-testid="environment-dialog">
        {runnerOld && step !== 'form' && (
          <Callout tone="warning" title="This computer needs an update first" data-testid="runner-outdated">
            {runnerOld} Update it on the Computers page, or choose another way.
          </Callout>
        )}
        <p className="text-xs text-subtle" role="status" aria-live="polite" data-testid="wizard-step">
          Step {stepNo} of 3:{' '}
          {step === 'form' ? 'What it is' : step === 'details' ? 'What we found' : 'Review'}
        </p>

        {step === 'form' && (
          <div className="flex flex-col gap-5">
            <fieldset className="flex flex-col gap-2">
              <legend className="mb-1 text-sm font-medium text-fg">What is it for?</legend>
              {(['test', 'live', 'other'] as const).map((r) => (
                <Choice
                  key={r}
                  name="env-role"
                  checked={answers.role === r}
                  onSelect={() => setRole(r)}
                  icon={
                    r === 'test' ? (
                      <TestTube2 className="size-5" />
                    ) : r === 'live' ? (
                      <Sparkles className="size-5" />
                    ) : (
                      <Plus className="size-5" />
                    )
                  }
                  title={ROLE_COPY[r].title}
                  testId={`role-${r}`}
                >
                  {ROLE_COPY[r].text}
                </Choice>
              ))}
              {(answers.role === 'other' || editing) && (
                <TextInput
                  label={answers.role === 'other' ? 'Name it' : 'Name'}
                  value={answers.label}
                  placeholder="Demo"
                  onChange={(e) =>
                    set({
                      label: e.target.value,
                      ...(editing ? {} : { name: slugName(e.target.value, taken) }),
                    })
                  }
                  data-testid="env-label"
                />
              )}
              {answers.role === 'live' && (
                <p className="text-xs text-muted">
                  Live is never used for tests, and every release needs your approval. The test site must be
                  healthy on the same version first.
                </p>
              )}
            </fieldset>

            <fieldset className="flex flex-col gap-2" data-testid="choose-place">
              <legend className="mb-1 text-sm font-medium text-fg">Where does it run?</legend>
              {active.map((p) => (
                <Choice
                  key={p.id}
                  name="env-place"
                  checked={placeId === p.id}
                  onSelect={() => pickPlace(p.id)}
                  icon={p.kind === 'server' ? <Server className="size-5" /> : <Monitor className="size-5" />}
                  title={
                    <span className="flex flex-wrap items-center gap-2">
                      {p.name}
                      <span className="font-normal text-muted">
                        ({p.kind === 'server' ? 'server' : 'this computer'})
                      </span>
                      {p.computerRemoved && <span className="font-normal text-danger">computer removed</span>}
                      {p.kind === 'server' && !p.computerRemoved && (
                        <ReachabilityChip
                          reachability={
                            p.reach
                              ? { ...p.reach, method: 'existing_alias', workstationId: p.workstationId ?? '' }
                              : null
                          }
                        />
                      )}
                    </span>
                  }
                  testId={`place-choice-${p.key}`}
                />
              ))}
              {virtual.map((v) => (
                <Choice
                  key={v.id}
                  name="env-place"
                  checked={placeId === v.id}
                  onSelect={() => pickPlace(v.id)}
                  icon={<Monitor className="size-5" />}
                  title={
                    <>
                      {v.name} <span className="font-normal text-muted">(this computer)</span>
                    </>
                  }
                  testId={`place-choice-${v.name}`}
                />
              ))}
              <div className="flex flex-wrap gap-2">
                <Button size="sm" onClick={() => setAddingServer(true)} data-testid="choose-add-server">
                  <Plus aria-hidden="true" className="size-4" />
                  Add a server
                </Button>
                <Link
                  to="/settings/computers"
                  className="inline-flex min-h-8 items-center rounded-control border border-control px-3 text-sm font-medium hover:bg-sunken"
                >
                  <Plus aria-hidden="true" className="mr-1 size-4" />
                  Add a computer
                </Link>
              </div>
              {usable.length === 0 && (
                <Callout tone="warning" title="No computer can do this yet" data-testid="no-capable-computer">
                  {s.workstations.find((w) => w.blocked)?.blocked ??
                    'Connect Guildwise on a computer of this project first.'}
                </Callout>
              )}
            </fieldset>

            {placeId && place?.computerRemoved && (
              <Callout tone="warning" data-testid="place-computer-removed">
                The computer for {place.key} was removed, so nothing can be looked at there. Close this,
                choose another computer for it (the button on the environment), then edit it.
              </Callout>
            )}
            {placeId && !place?.computerRemoved && (
              <FoundApps
                group="env-start"
                server={server}
                placeName={placeName}
                loading={flow.loading}
                error={flow.error}
                errorText={probeRow?.error ? probeRow.errorText : null}
                notice={probeNoticeShown(flow) ? <ProbeWaitNotice flow={flow} /> : null}
                report={report}
                selected={choice}
                onSelect={onSelect}
                onLookIn={(dir) => {
                  setFolder(dir);
                  lookAt(dir);
                }}
                onAgain={() => lookAt(folder || undefined)}
                onScan={() => scan.mutate({}, { onSuccess: onClose })}
                canStartNew
                startNew={
                  <PrepareServer
                    projectId={projectId}
                    hosting={server ? 'ssh' : 'this_computer'}
                    workstationId={wsId}
                    workstationName={ws?.name}
                    {...(server && place ? { targetId: place.id } : {})}
                    report={report}
                    suggestedName={placeName}
                    onPrepared={(info) => {
                      setChoice(null);
                      flow.ask({
                        scope: server ? 'ssh_target' : 'local',
                        workstationId: wsId,
                        ...(server && place?.host ? { host: place.host } : {}),
                        hints: { composeFiles: [info.composeFile] },
                      });
                    }}
                  />
                }
              />
            )}
            <ErrorBox error={scan.error} />

            {server && answers.runtime === 'docker' && choice?.kind === 'stack' && (
              <fieldset className="flex flex-col gap-2" data-testid="update-method">
                <legend className="mb-1 text-sm font-medium text-fg">
                  How should new versions get onto the server?
                </legend>
                {(['ship', 'registry', 'build_on_server'] as const).map((m) => (
                  <Choice
                    key={m}
                    name="env-method"
                    checked={answers.method === m}
                    onSelect={() => set({ method: m })}
                    title={METHOD_TEXT[m].title}
                    testId={`method-${m}`}
                  >
                    {METHOD_TEXT[m].text}
                  </Choice>
                ))}
                {answers.method === 'registry' && (
                  <TextInput
                    label="Registry address"
                    value={answers.registry}
                    placeholder="ghcr.io"
                    hint="Where your images are published: the address only, for example ghcr.io. The login is stored on the server, not here."
                    onChange={(e) => set({ registry: e.target.value.trim() })}
                    autoCapitalize="none"
                    data-testid="method-registry-address"
                  />
                )}
                {answers.method === 'build_on_server' && (
                  <p className="text-xs text-warning">
                    The server needs build tools and enough memory; the first build can take several minutes.
                  </p>
                )}
              </fieldset>
            )}

            {editing && place && !place.production && (
              <Disclosure summary="Used for card tests (technical settings)" data-testid="env-testing">
                <TestingSettings projectId={projectId} placeId={place.id} />
              </Disclosure>
            )}

            {choice && (
              <fieldset className="flex flex-col gap-2" data-testid="when-update">
                <legend className="mb-1 text-sm font-medium text-fg">When should it update?</legend>
                {answers.role === 'live' ? (
                  <>
                    <Callout tone="info" title="Only when you press Release">
                      The live site never updates by itself, and every release needs your approval.
                    </Callout>
                    <label className="flex min-h-11 items-start gap-2 text-sm">
                      <input
                        type="checkbox"
                        className="mt-1 size-4"
                        checked={answers.requireTestFirst && hasTestEnv}
                        disabled={!hasTestEnv}
                        onChange={(e) => set({ requireTestFirst: e.target.checked })}
                        data-testid="when-test-first"
                      />
                      <span>
                        <strong>Only after the test site is healthy on the same version</strong>
                        <span className="block text-muted">
                          For 10 minutes. {hasTestEnv ? '' : 'Add the test site first to use this.'}
                        </span>
                      </span>
                    </label>
                  </>
                ) : (
                  <>
                    <Choice
                      name="env-when"
                      checked={answers.trigger === 'after_merge'}
                      onSelect={() => set({ trigger: 'after_merge' })}
                      title="Automatically after each merge"
                      testId="when-auto"
                    >
                      It waits 2 minutes, so a few merges become one update.
                    </Choice>
                    <Choice
                      name="env-when"
                      checked={answers.trigger === 'on_request'}
                      onSelect={() => set({ trigger: 'on_request' })}
                      title="Only when I press Release"
                      testId="when-manual"
                    >
                      Nothing changes until you decide.
                    </Choice>
                  </>
                )}
                {(anyCi || answers.requireCi) && (
                  <label className="flex min-h-11 items-start gap-2 text-sm">
                    <input
                      type="checkbox"
                      className="mt-1 size-4"
                      checked={answers.requireCi}
                      onChange={(e) => set({ requireCi: e.target.checked })}
                      data-testid="when-ci"
                    />
                    <span>
                      <strong>Wait for CI checks to pass before this updates</strong>
                      <span className="block text-muted">
                        {ciCovered
                          ? 'Guildwise runs the CI checks of every repository in the version, on its exact commit, and updates once they pass.'
                          : 'No repository has approved CI checks yet: this waits until one has.'}
                      </span>
                    </span>
                  </label>
                )}
                <p className="text-xs text-subtle">{whenText(answers.trigger)}.</p>
              </fieldset>
            )}
          </div>
        )}

        {step === 'details' &&
          (answers.runtime === 'native' ? (
            <NativeDetails
              answers={answers}
              set={set}
              setNative={setNative}
              changes={changes}
              urls={(report?.urls ?? []).filter((u) => u.status !== null)}
              onCheckUrl={(url) =>
                flow.ask({
                  scope: server ? 'ssh_target' : 'local',
                  workstationId: wsId,
                  ...(server && place?.host ? { host: place.host } : {}),
                  hints: { urls: [url] },
                })
              }
              checking={flow.loading}
              checkNotice={checkNotice}
            />
          ) : (
            <DockerDetails
              projectId={projectId}
              signedRunner={signedRunner}
              answers={answers}
              set={set}
              stack={chosenStack}
              report={report}
              healthOptions={healthOptions}
              changes={changes}
              onCheckUrl={(url) =>
                flow.ask({
                  scope: server ? 'ssh_target' : 'local',
                  workstationId: wsId,
                  ...(server && place?.host ? { host: place.host } : {}),
                  hints: { urls: [url] },
                })
              }
              checking={flow.loading}
              checkNotice={checkNotice}
            />
          ))}

        {step === 'review' && (
          <EnvReview
            answers={answers}
            preview={preview.data}
            previewing={preview.isPending}
            previewError={preview.error}
            changes={changes}
            publishError={publish.error ?? addTarget.error ?? patchTarget.error}
            saving={
              publish.isPending ||
              addTarget.isPending ||
              (!!published &&
                !written &&
                !failed &&
                (!wait || wait.state === 'sending' || wait.state === 'writing'))
            }
            written={written}
            // a refusal or an expiry is told by the wait notice, not twice
            failed={failed && !waitShown ? (pub?.error ?? 'The computer could not save the files.') : null}
            wait={waitShown}
            onSave={() => void save()}
            removeFiles={removeFiles}
            onToggleRemove={(path) => {
              const next = removeFiles.includes(path)
                ? removeFiles.filter((x) => x !== path)
                : [...removeFiles, path];
              setRemoveFiles(next);
              preview.mutate({ setup: finalSetup ?? proposed, removeFiles: next });
            }}
            onAgain={() => preview.mutate({ setup: finalSetup ?? proposed, removeFiles })}
            onDone={onClose}
            onAdvanced={onAdvanced}
          />
        )}
        {step === 'review' && !written && (
          <div>
            <Button variant="ghost" onClick={() => setStep('details')}>
              Back
            </Button>
          </div>
        )}
        {ws && step === 'form' && !placeId && (
          <p className="text-xs text-subtle">Guildwise uses {ws.name} to look at the place you choose.</p>
        )}
      </div>
      {addingServer && (
        <AddServerDialog
          projectId={projectId}
          state={s}
          onClose={() => setAddingServer(false)}
          onAdded={(id) => {
            setAddingServer(false);
            pickPlace(id);
          }}
        />
      )}
    </Dialog>
  );
}

/** The tester's settings for the place (merged here from the old target panel): may the tester use it, may tests change data. */
function TestingSettings({ projectId, placeId }: { projectId: string; placeId: string }) {
  const targets = useDeployTargets(projectId);
  const ws = useProjectWorkstations(projectId);
  const target = (targets.data ?? []).find((t) => t.id === placeId);
  if (!target) return null;
  return <TargetTesting projectId={projectId} target={target} workstations={ws.data ?? []} />;
}
