import type { ProjectDto } from '@aom/shared';
import {
  BUSINESS_CARD_TYPE_LABELS,
  BUSINESS_CARD_TYPES,
  BUSINESS_WORKFLOW_DESCRIPTION,
  BUSINESS_WORKFLOW_KEY,
  CommitAsSchema,
  CreateProjectRequestSchema,
  withCeoName,
  workflowUsesRepos,
} from '@aom/shared';
import {
  Archive,
  BellRing,
  ClipboardList,
  Code2,
  FileText,
  FlaskConical,
  FolderKanban,
  MessageCircleQuestion,
  Receipt,
  Repeat2,
  Rss,
  Settings,
} from 'lucide-react';
import { type FormEvent, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { errorMessage } from '../api/client.ts';
import { useWorkflows } from '../api/queries/agents.ts';
import { useMe } from '../api/queries/auth.ts';
import { type ProjectSetup, useProjectSetups } from '../api/queries/bootstrap.ts';
import {
  useArchivedProjects,
  useCreateProject,
  useProjects,
  useRankProjects,
  useRestoreProject,
} from '../api/queries/projects.ts';
import { useWorkstations } from '../api/queries/workstations.ts';
import { ContinueSetupOffer, ProjectSetupStatus } from '../components/bootstrap/ProjectSetup.tsx';
import { useCeoName } from '../components/ceo/useCeoName.ts';
import { DeleteProjectDialog } from '../components/DeleteProjectDialog.tsx';
import { NEW_PROJECT_PATH } from '../components/home/words.ts';
import { ProjectCounts } from '../components/ProjectCounts.tsx';
import { ProjectInvitations } from '../components/ProjectInvitations.tsx';
import { PausedBadge } from '../components/ProjectPause.tsx';
import { ProjectRankList } from '../components/ProjectRankList.tsx';
import { projectTypeLabel } from '../components/shell/ProjectSwitcher.tsx';
import { cx } from '../components/ui/cx.ts';
import { panelId, tabId } from '../components/ui/Tabs.tsx';
import {
  Badge,
  Button,
  ButtonLink,
  Dialog,
  Disclosure,
  EmptyState,
  ErrorBox,
  ListSkeleton,
  PageHeader,
  Select,
  Tabs,
  TextInput,
  useToast,
} from '../components/ui.tsx';
import {
  isOfficeOnly,
  isOfficeRefusalError,
  OfficeRefusalNotice,
} from '../components/workstations/OfficeOnly.tsx';
import { departmentsOf, inDepartment } from '../lib/designer.ts';
import { useBusinessView } from '../lib/orgMode.ts';
import { serviceLink } from '../lib/service-home.ts';
import { useOrgTerms } from '../lib/terms.ts';
import { CONNECT_IT, keepHere, NOT_CONNECTED_CALLOUT } from '../words/local-code.ts';
import { W_EMPTY_ACTION, W_EMPTY_LINE, W_EMPTY_TITLE } from './new-project/words.ts';

const TYPE_ICON = { code: Code2, research: FlaskConical, feed: Rss } as const;

function ProjectCard({
  p,
  activeOrgId,
  setup,
}: {
  p: ProjectDto;
  activeOrgId: string | null;
  setup: ProjectSetup | null;
}) {
  const guest = !!activeOrgId && p.orgId !== activeOrgId;
  const Icon = TYPE_ICON[p.workflowKey as keyof typeof TYPE_ICON] ?? FolderKanban;
  return (
    <li className="group relative rounded-card border border-line bg-surface p-4 transition-shadow hover:border-control hover:shadow-md">
      <div className="flex items-start gap-3">
        <span className="flex size-10 shrink-0 items-center justify-center rounded-control bg-brand-soft text-brand-soft-fg">
          <Icon aria-hidden="true" className="size-5" />
        </span>
        <div className="min-w-0 flex-1">
          <Link
            to={`/p/${p.key}/board`}
            className="block truncate text-lg font-semibold text-fg after:absolute after:inset-0 after:rounded-card"
          >
            {p.name}
          </Link>
          <p className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-subtle">
            <span className="font-mono font-semibold text-muted">{p.key}</span>
            <span aria-hidden="true">·</span>
            {projectTypeLabel(p.workflowKey)}
          </p>
        </div>
        <Link
          className="relative z-10 -mt-1 -mr-1 inline-flex size-10 items-center justify-center rounded-control text-muted hover:bg-sunken hover:text-fg"
          aria-label={`Settings for ${p.key}`}
          title="Project settings"
          to={`/projects/${p.id}/settings`}
        >
          <Settings aria-hidden="true" className="size-4" />
        </Link>
      </div>
      <p className="mt-3 flex flex-wrap items-center gap-1.5">
        <PausedBadge project={p} />
        <ProjectSetupStatus project={p} setup={setup} />
        <Badge>{p.workflowKey}</Badge>
        {p.department && <Badge tone="violet">{p.department}</Badge>}
        {guest ? (
          <Badge tone="amber" title="You are a guest of this project's organization">
            Guest{p.orgName ? ` · ${p.orgName}` : ''}
          </Badge>
        ) : (
          <Badge tone={p.myRole === 'owner' ? 'blue' : 'neutral'}>
            {p.myRole === 'owner' ? 'owner' : 'shared with you'}
          </Badge>
        )}
      </p>
      <ProjectCounts project={p} className="mt-2 md:hidden" />
    </li>
  );
}

export function Projects() {
  const me = useMe();
  const ceoName = useCeoName();
  const canCreate = me.data?.activeOrg?.role === 'owner' || me.data?.activeOrg?.role === 'admin';
  const projects = useProjects();
  // one open-jobs request for the whole list (only when the viewer may continue a setup), never one per project
  const setupOf = useProjectSetups(projects.data ?? []);
  const archived = useArchivedProjects();
  const [showArchived, setShowArchived] = useState(false);
  // `/projects?new=1` ("Fill in the form yourself" on /new) opens the New project form.
  const [params] = useSearchParams();
  const [open, setOpen] = useState(() => params.get('new') === '1' && canCreate);
  const [department, setDepartment] = useState('');
  const departments = departmentsOf(projects.data ?? []);
  const shown = inDepartment(projects.data ?? [], department);
  const rank = useRankProjects();
  const toast = useToast();
  const activeOrgId = me.data?.activeOrg?.id ?? null;
  // The organization's own projects are ranked; the ones shared by other organizations (a guest's) are not ours to order.
  const own = shown.filter((p) => !activeOrgId || p.orgId === activeOrgId);
  const shared = shown.filter((p) => !!activeOrgId && p.orgId !== activeOrgId);
  const ownAll = (projects.data ?? []).filter((p) => !activeOrgId || p.orgId === activeOrgId);
  return (
    <div className="mx-auto max-w-5xl">
      <PageHeader
        title="Projects"
        sub="Each project owns a board, its agents and, for code, its repositories."
        actions={
          canCreate && (
            <ButtonLink to={NEW_PROJECT_PATH} variant="primary" data-testid="projects-new">
              New project
            </ButtonLink>
          )
        }
      />
      <ProjectInvitations />
      <div className="flex flex-wrap items-end justify-between gap-3">
        <Tabs
          label="Project filter"
          prefix="projects"
          value={showArchived ? 'archived' : 'active'}
          onChange={(v) => setShowArchived(v === 'archived')}
          className="mb-4 basis-full sm:flex-1 sm:basis-0"
          tabs={[
            { id: 'active', label: 'Active', testId: 'filter-active' },
            {
              id: 'archived',
              label: `Archived${archived.data && archived.data.length > 0 ? ` (${archived.data.length})` : ''}`,
              testId: 'filter-archived',
            },
          ]}
        />
        {departments.length > 0 && !showArchived && (
          <div className="mb-4 w-52">
            <Select label="Department" value={department} onChange={(e) => setDepartment(e.target.value)}>
              <option value="">All departments</option>
              {departments.map((d) => (
                <option key={d} value={d}>
                  {d}
                </option>
              ))}
            </Select>
          </div>
        )}
      </div>
      <div
        role="tabpanel"
        id={panelId('projects', showArchived ? 'archived' : 'active')}
        aria-labelledby={tabId('projects', showArchived ? 'archived' : 'active')}
      >
        {showArchived && <ArchivedProjects />}
        {!showArchived && projects.isPending && <ListSkeleton label="Loading projects" />}
        {!showArchived && projects.isError && (
          <ErrorBox error={projects.error} onRetry={() => projects.refetch()} />
        )}
        {!showArchived && projects.data?.length === 0 && (
          <EmptyState
            icon={FolderKanban}
            title={W_EMPTY_TITLE}
            description={withCeoName(W_EMPTY_LINE, ceoName)}
            action={
              canCreate ? (
                <ButtonLink to={NEW_PROJECT_PATH} variant="primary" data-testid="start-first-project">
                  {W_EMPTY_ACTION}
                </ButtonLink>
              ) : undefined
            }
          />
        )}
        <div hidden={showArchived}>
          {own.length > 0 && (
            <section aria-labelledby="priority-heading" data-testid="ranked-projects">
              <div className="mb-3 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                <h2 id="priority-heading" className="text-base font-semibold text-fg">
                  Priority order
                </h2>
                <p className="text-sm text-muted">
                  The project at the top is served first: agents take the next card from the highest project
                  that has work.
                </p>
              </div>
              <ProjectRankList
                projects={own}
                canRank={canCreate}
                disabledReason={
                  canCreate && own.length < ownAll.length
                    ? 'Clear the department filter to change the order: it only makes sense for all projects.'
                    : undefined
                }
                setupOf={setupOf}
                onReorder={(ids) =>
                  rank.rank(ids).catch((e) => toast.error(`The order was not saved: ${errorMessage(e)}`))
                }
              />
            </section>
          )}
          {shared.length > 0 && (
            <section aria-labelledby="shared-heading" className={own.length > 0 ? 'mt-8' : ''}>
              <h2 id="shared-heading" className="mb-3 text-base font-semibold text-fg">
                Shared with you
              </h2>
              <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {shared.map((p) => (
                  <ProjectCard key={p.id} p={p} activeOrgId={activeOrgId} setup={setupOf(p)} />
                ))}
              </ul>
            </section>
          )}
        </div>
      </div>
      <NewProjectDialog open={open} onOpenChange={setOpen} />
    </div>
  );
}

/** Archived projects: Restore for any member, "Delete permanently" (type the key) for the project owner. */
function ArchivedProjects() {
  const archived = useArchivedProjects();
  const restore = useRestoreProject();
  const toast = useToast();
  const [deleting, setDeleting] = useState<ProjectDto | null>(null);
  return (
    <section aria-label="Archived projects" data-testid="archived-projects">
      {archived.isPending && <ListSkeleton label="Loading archived projects" rows={2} />}
      {archived.isError && <ErrorBox error={archived.error} onRetry={() => archived.refetch()} />}
      {archived.data?.length === 0 && (
        <EmptyState
          data-testid="archived-empty"
          icon={Archive}
          tone="neutral"
          title="No archived projects"
          description="Archiving a project stops its work and hides it from pickers. You can restore it here."
        />
      )}
      <ErrorBox error={restore.error} />
      <ul className="flex flex-col gap-2">
        {archived.data?.map((p) => (
          <li
            key={p.id}
            data-testid={`archived-${p.key}`}
            className="flex flex-wrap items-center justify-between gap-3 rounded-card border border-line bg-surface p-4"
          >
            <div className="min-w-0">
              <p className="truncate text-lg font-semibold text-fg">
                <span className="mr-2 font-mono text-sm font-medium text-subtle">{p.key}</span>
                {p.name}
              </p>
              <p className="mt-1 flex gap-1.5">
                <Badge tone="amber">Archived</Badge>
                <Badge tone="blue">{p.myRole}</Badge>
              </p>
            </div>
            <div className="flex gap-2">
              <Button
                variant="primary"
                aria-label={`Restore ${p.key}`}
                loading={restore.isPending}
                data-testid={`restore-${p.key}`}
                onClick={() => restore.mutate(p.id, { onSuccess: () => toast.success(`${p.name} restored`) })}
              >
                Restore
              </Button>
              {p.myRole === 'owner' && (
                <Button
                  variant="danger-ghost"
                  aria-label={`Delete ${p.key} permanently`}
                  data-testid={`delete-${p.key}`}
                  onClick={() => setDeleting(p)}
                >
                  Delete permanently
                </Button>
              )}
            </div>
          </li>
        ))}
      </ul>
      {deleting && (
        <DeleteProjectDialog
          project={deleting}
          open
          onOpenChange={(o) => {
            if (!o) setDeleting(null);
          }}
        />
      )}
    </section>
  );
}

const BUSINESS_WORKFLOW_ICON: Record<(typeof BUSINESS_CARD_TYPES)[number], typeof Code2> = {
  enquiry: MessageCircleQuestion,
  follow_up: Repeat2,
  document_request: FileText,
  reminder: BellRing,
  report: ClipboardList,
  quote: Receipt,
};

const WORKFLOW_BLURB: Record<string, { title: string; text: string; icon: typeof Code2 }> = {
  code: {
    title: 'Code',
    text: 'Build features with agents. Spec to Finalize, uses repositories.',
    icon: Code2,
  },
  research: {
    title: 'Research',
    text: 'Answer questions with cited sources. Results go to your vault.',
    icon: FlaskConical,
  },
  feed: { title: 'Feed', text: 'Scheduled scans and digests you rate.', icon: Rss },
  // The six shipped business workflows: title and text come from shared (also used by the help).
  ...Object.fromEntries(
    BUSINESS_CARD_TYPES.map((type) => [
      BUSINESS_WORKFLOW_KEY[type],
      {
        title: BUSINESS_CARD_TYPE_LABELS[type],
        text: BUSINESS_WORKFLOW_DESCRIPTION[type],
        icon: BUSINESS_WORKFLOW_ICON[type],
      },
    ]),
  ),
};

function NewProjectDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const t = useOrgTerms();
  const create = useCreateProject();
  const toast = useToast();
  const workflows = useWorkflows();
  const [key, setKey] = useState('');
  const [name, setName] = useState('');
  const [keyTouched, setKeyTouched] = useState(false);
  const [picked, setWorkflowKey] = useState('code');
  const [errors, setErrors] = useState<Record<string, string>>({});
  // uat-runner-fixes-3 finding 6: who the project's commits are made as, asked up front (prefilled with the account)
  const me = useMe().data?.user;
  const [commitName, setCommitName] = useState<string | null>(null);
  const [commitEmail, setCommitEmail] = useState<string | null>(null);
  const business = useBusinessView();
  // Every workflow is offered in every view. The Business view leads with the ones that need no repository and puts the
  // code workflows under "More project types".
  const allKeys = [...new Set(workflows.data?.map((w) => w.definition.key) ?? ['code'])];
  const usesRepo = (k: string) => {
    const d = workflows.data?.find((w) => w.definition.key === k)?.definition;
    return d ? workflowUsesRepos(d) : k === 'code';
  };
  const keys = business ? allKeys.filter((k) => !usesRepo(k)) : allKeys;
  const moreKeys = business ? allKeys.filter((k) => usesRepo(k)) : [];
  const workflowKey = business && picked === 'code' && keys.length ? (keys[0] ?? picked) : picked;
  const selected = workflows.data?.find((w) => w.definition.key === workflowKey)?.definition;
  const noRepo = selected ? !workflowUsesRepos(selected) : false;
  const nameOf = (k: string) => workflows.data?.find((w) => w.definition.key === k)?.definition.name ?? k;
  // Office work only: when every computer is office only, a code project cannot run anywhere: explain what is needed
  const stations = (useWorkstations().data ?? []).filter((w) => w.status === 'active');
  const officeBlocked = !noRepo && stations.length > 0 && stations.every((w) => isOfficeOnly(w));
  // "Keep it on {computer} for now": offered only while no git host is connected on any computer of the user
  const hostConnected = stations.some((w) => (w.git?.connections ?? []).some((c) => c.state === 'connected'));
  const keepers = stations.filter((w) => w.keepsCode && !isOfficeOnly(w));
  const offerKeep = !noRepo && !hostConnected && keepers.length > 0;
  const [keepOn, setKeepOn] = useState<string | null>(null);
  const keeper = keepers.find((w) => w.id === keepOn) ?? null;

  const onName = (v: string) => {
    setName(v);
    if (!keyTouched)
      setKey(
        v
          .replace(/[^A-Za-z0-9]/g, '')
          .slice(0, 4)
          .toUpperCase(),
      );
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (officeBlocked) return;
    const cName = (commitName ?? me?.displayName ?? '').trim();
    const cEmail = (commitEmail ?? me?.email ?? '').trim();
    const commit = noRepo ? null : CommitAsSchema.safeParse({ name: cName, email: cEmail });
    const parsed = CreateProjectRequestSchema.safeParse({
      key: key.trim(),
      name: name.trim(),
      workflowKey,
      ...(commit?.success ? { commitAs: commit.data } : {}),
      ...(offerKeep && keeper ? { code: { kind: 'local', workstationId: keeper.id } } : {}),
    });
    if (!parsed.success || (commit && !commit.success)) {
      const errs: Record<string, string> = {};
      for (const i of parsed.success ? [] : parsed.error.issues) {
        const k = String(i.path[0]);
        errs[k] =
          k === 'key' ? 'Key is 2-10 characters: A-Z and 0-9, starting with a letter' : 'Name is required';
      }
      if (commit && !commit.success)
        errs.commitAs = `Commit as: ${commit.error.issues[0]?.message ?? 'a name and an e-mail address are needed'}`;
      setErrors(errs);
      return;
    }
    setErrors({});
    create.mutate(parsed.data, {
      onSuccess: () => {
        toast.success(`Project ${parsed.data.name} created`);
        setKey('');
        setName('');
        setKeyTouched(false);
        setCommitName(null);
        setCommitEmail(null);
        setKeepOn(null);
        onOpenChange(false);
      },
    });
  };

  const renderWf = (k: string) => {
    const b = WORKFLOW_BLURB[k];
    const Icon = b?.icon ?? FolderKanban;
    return (
      <label
        key={k}
        className={cx(
          'flex cursor-pointer items-start gap-3 rounded-card border p-3 transition-colors',
          workflowKey === k ? 'border-brand bg-brand-soft' : 'border-control hover:bg-sunken',
        )}
      >
        <input
          type="radio"
          name="workflow"
          value={k}
          checked={workflowKey === k}
          onChange={() => setWorkflowKey(k)}
          className="mt-1 size-4"
        />
        <Icon aria-hidden="true" className="mt-0.5 size-5 shrink-0 text-muted" />
        <span className="min-w-0 flex-1">
          <span className="block text-base font-medium text-fg">{b?.title ?? nameOf(k)}</span>
          <span className="block text-sm text-muted">
            {t.reword(b?.text ?? 'A custom workflow of your organization.')}
          </span>
        </span>
      </label>
    );
  };

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="New project"
      description={
        business
          ? 'A project owns a board and agents. Software projects, with repositories, are under More project types.'
          : 'A project owns a board and agents. Code projects also own repositories.'
      }
    >
      <form onSubmit={submit} noValidate className="flex flex-col gap-4" aria-label="New project">
        <TextInput label="Name" value={name} onChange={(e) => onName(e.target.value)} error={errors.name} />
        <ContinueSetupOffer name={name} />
        <TextInput
          label="Key"
          value={key}
          onChange={(e) => {
            setKeyTouched(true);
            setKey(e.target.value.toUpperCase());
          }}
          error={errors.key}
          hint="Used in card refs, for example TOY-1"
          maxLength={10}
        />
        <fieldset className="flex flex-col gap-2">
          <legend className="mb-1.5 text-sm font-medium text-fg">Workflow</legend>
          {keys.map(renderWf)}
          {moreKeys.length > 0 && (
            <Disclosure
              summary="More project types"
              data-testid="more-project-types"
              defaultOpen={moreKeys.includes(workflowKey)}
            >
              <div className="flex flex-col gap-2">{moreKeys.map(renderWf)}</div>
            </Disclosure>
          )}
        </fieldset>
        {!noRepo && (
          <fieldset className="flex flex-col gap-2" data-testid="new-project-commit-as">
            <legend className="mb-1.5 text-sm font-medium text-fg">Commit as</legend>
            <p className="-mt-1 text-sm text-muted">
              Every commit made for this project carries this name and e-mail address, so the work reads as
              yours. You can change it later in the project settings.
            </p>
            <div className="grid gap-3 sm:grid-cols-2">
              <TextInput
                label="Name"
                value={commitName ?? me?.displayName ?? ''}
                onChange={(e) => setCommitName(e.target.value)}
                autoComplete="name"
              />
              <TextInput
                label="E-mail"
                type="email"
                value={commitEmail ?? me?.email ?? ''}
                onChange={(e) => setCommitEmail(e.target.value)}
                autoComplete="email"
                error={errors.commitAs}
              />
            </div>
          </fieldset>
        )}
        {offerKeep && (
          <fieldset className="flex flex-col gap-2" data-testid="new-project-code-lives">
            <legend className="mb-1.5 text-sm font-medium text-fg">Code lives in</legend>
            <p className="-mt-1 text-sm text-muted" data-testid="github-not-connected">
              {NOT_CONNECTED_CALLOUT}{' '}
              <Link className="underline" to={serviceLink(keepers[0]?.id, 'github', { connect: true })}>
                {CONNECT_IT}
              </Link>
            </p>
            <label className="flex cursor-pointer items-start gap-3 rounded-card border border-control p-3">
              <input
                type="checkbox"
                className="mt-1 size-4"
                checked={!!keeper}
                onChange={(e) => setKeepOn(e.target.checked ? (keepers[0]?.id ?? null) : null)}
              />
              <span className="min-w-0 flex-1">
                <span className="block text-base font-medium text-fg">
                  {keepHere(keeper?.name ?? keepers[0]?.name ?? 'this computer').title}
                </span>
                <span className="block text-sm text-muted">
                  {keepHere(keeper?.name ?? keepers[0]?.name ?? 'this computer').text}
                </span>
              </span>
            </label>
            {keeper && keepers.length > 1 && (
              <select
                aria-label="Computer"
                className="rounded-card border border-control bg-surface p-2 text-sm"
                value={keeper.id}
                onChange={(e) => setKeepOn(e.target.value)}
              >
                {keepers.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.name}
                  </option>
                ))}
              </select>
            )}
          </fieldset>
        )}
        <p className="-mt-2 text-xs text-subtle" data-testid="workflow-hint">
          {noRepo || business
            ? t.reword("No repository needed; results go to the project's vault folder.")
            : 'Add repositories in project settings.'}
        </p>
        {officeBlocked && <OfficeRefusalNotice kind="code_project" reason={stations[0]?.officeReason} />}
        {isOfficeRefusalError(create.error) ? (
          <OfficeRefusalNotice kind="code_project" reason={stations[0]?.officeReason} />
        ) : (
          <ErrorBox error={create.error} />
        )}
        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end [&>button]:max-sm:w-full">
          <Button onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button type="submit" variant="primary" loading={create.isPending} disabled={officeBlocked}>
            Create project
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
