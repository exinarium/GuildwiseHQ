import {
  CONNECTABLE_FORGES,
  type ConnectableForge,
  connectCommand,
  connectSteps,
  FORGE_LABELS,
  GIT_ACCESS_LABELS,
  type GitAccessMethod,
  type GitConnection,
  type GitSshPayload,
  SSH_CHECK_LABELS,
  type SshKeyMode,
  sshUploadHelp,
  type WorkstationDto,
} from '@aom/shared';
import { useState } from 'react';
import { Link } from 'react-router';
import { useGitReportWait, useGitSsh, useRecheckGit } from '../api/queries/forges.ts';
import { useWorkstations } from '../api/queries/workstations.ts';
import { focusOf, githubAccessUnconfirmed, integrationsLink } from '../lib/integrations.ts';
import { copyText } from '../lib/secure.ts';
import { GitHubConfirmLine } from './github/GitHubConfirmLine.tsx';
import { GitHubConnect } from './github/GitHubConnect.tsx';
import { HEALTH_WORDS, WAIT_WORDS } from './health/words.ts';
import { WaitStatus } from './ui/WaitStatus.tsx';
import { Badge, Button, ErrorBox, TextInput, useToast } from './ui.tsx';
import {
  RunnerCommand,
  runnerCommandHelp,
  runnerCommandString,
  useWorkstationCli,
} from './workstations/RunnerCommand.tsx';

/**
 * The host's own "add an SSH key" page. GitHub's new-key page takes no key in its address, so the key is copied first
 * and pasted there; null when the host has no fixed page (the help line says where).
 */
export function addKeyPage(provider: ConnectableForge, host?: string): string | null {
  const h = host && /^[A-Za-z0-9.-]+(:\d+)?$/.test(host) ? host : undefined;
  switch (provider) {
    case 'github':
      return `https://${h ?? 'github.com'}/settings/ssh/new`;
    case 'gitlab':
      return `https://${h ?? 'gitlab.com'}/-/user_settings/ssh_keys`;
    case 'bitbucket-cloud':
      return 'https://bitbucket.org/account/settings/ssh-keys/';
    default:
      return null;
  }
}

/** The connection of a workstation to a provider (the best one when several hosts are reported). */
export function connectionOf(
  w: Pick<WorkstationDto, 'git'> | undefined,
  provider: ConnectableForge,
): GitConnection | undefined {
  const list = (w?.git?.connections ?? []).filter((c) => c.provider === provider);
  return list.find((c) => c.state === 'connected') ?? list[0];
}

export function ConnectionBadge({ c }: { c: GitConnection | undefined }) {
  if (!c) return <Badge title="Not reported yet">Unknown</Badge>;
  if (c.state === 'connected')
    return (
      <Badge tone="green" {...(c.detail ? { title: c.detail } : {})}>
        {c.account ? `Connected as ${c.account}` : 'Connected'}
      </Badge>
    );
  if (c.problem === 'unreachable')
    return (
      <Badge tone="amber" {...(c.detail ? { title: c.detail } : {})}>
        Could not check
      </Badge>
    );
  if (c.state === 'unavailable') return <Badge tone="amber">Tool missing</Badge>;
  if (c.problem === 'token_refused')
    return (
      <Badge tone="amber" {...(c.detail ? { title: c.detail } : {})}>
        Token refused
      </Badge>
    );
  return (
    <Badge tone="neutral" {...(c.detail ? { title: c.detail } : {})}>
      Not connected
    </Badge>
  );
}

/**
 * The "Connect" helper: the steps and the one command to run on the workstation. Credentials are entered there and
 * stay there; this page only learns whether it worked ("Check again").
 */
export function ConnectHelper({
  provider,
  workstationId,
  host,
  ownerName,
}: {
  provider: ConnectableForge;
  workstationId: string;
  host?: string;
  /** The workstation belongs to another member: say who to ask instead of linking. */
  ownerName?: string;
}) {
  const toast = useToast();
  const recheck = useRecheckGit();
  const ws = useWorkstations().data?.find((x) => x.id === workstationId);
  const name = ws?.name;
  const wait = useGitReportWait(ws?.git?.checkedAt);
  const checkAgain = () => {
    wait.start();
    recheck.mutate(workstationId, { onError: wait.cancel });
  };
  const cw = useWorkstationCli(workstationId);
  const cmd = connectCommand(provider, cw?.localAuthority);
  const help = runnerCommandHelp(cw);
  return (
    <div
      className="mt-2 rounded-control border border-line bg-sunken p-3 text-sm"
      data-testid={`connect-${provider}`}
    >
      <p className="mb-2 font-medium text-fg">Connect {FORGE_LABELS[provider]} on this workstation</p>
      {ownerName ? (
        <p className="mb-2 text-muted" data-testid={`ask-owner-${provider}`}>
          Ask {ownerName} to connect {FORGE_LABELS[provider]} on this workstation.
        </p>
      ) : (
        <p className="mb-2">
          <Link
            to={integrationsLink(workstationId, focusOf(provider, host ?? ''), { connect: true })}
            className="text-brand-text underline"
            data-testid={`connect-on-integrations-${provider}`}
          >
            Connect on the Integrations page
          </Link>
        </p>
      )}
      <details data-testid={`from-terminal-${provider}`}>
        <summary className="mb-2 cursor-pointer font-medium text-muted hover:text-fg">
          From a terminal
        </summary>
        <p className="mb-2 text-muted">
          Run this in a terminal on the workstation. Your login or token stays on that machine; the server
          only learns whether it is connected. The DevOps engineer can walk you through it in chat.
        </p>
        <div className="mb-2 flex flex-wrap items-center gap-2">
          <code className="rounded bg-surface px-2 py-1 font-mono text-xs break-all">{cmd}</code>
          {help ? null : (
            <Button
              size="sm"
              variant="secondary"
              onClick={async () => {
                if (await copyText(cmd)) toast.success('Command copied');
              }}
            >
              Copy
            </Button>
          )}
        </div>
        {help ? (
          <p className="mb-2 text-muted" data-testid={`runner-command-help-${provider}`}>
            {help.trim()}
          </p>
        ) : null}
        <ol className="mb-3 list-none space-y-1 text-muted">
          {connectSteps(provider, host).map((s) => (
            <li key={s}>{s}</li>
          ))}
        </ol>
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" onClick={checkAgain} disabled={wait.phase === 'waiting'}>
            Check again
          </Button>
          <WaitStatus
            phase={wait.phase}
            label={HEALTH_WORDS.checking}
            {...(name ? { computer: name } : {})}
            answered={WAIT_WORDS.checkedNow}
            onTryAgain={checkAgain}
            data-testid={`git-check-status-${provider}`}
          />
        </div>
      </details>
      <ErrorBox error={recheck.error} />
    </div>
  );
}

/**
 * SSH instead of an API token for one git host: the default access method of this workstation, the key (generated by
 * the runner and shown here as a PUBLIC key to add on the host, a key file of your own, or the ssh-agent) and a check
 * with a clear state. Private keys never leave the workstation; this page only sees paths, the public key and the result.
 */
export function SshPanel({
  w,
  provider,
  c,
}: {
  w: WorkstationDto;
  provider: ConnectableForge;
  c: GitConnection | undefined;
}) {
  const toast = useToast();
  const run = useGitSsh();
  const wait = useGitReportWait(w.git?.checkedAt);
  const [what, setWhat] = useState<'save' | 'check'>('check');
  const waiting = wait.phase === 'waiting';
  const send = (kind: 'save' | 'check', body: GitSshPayload & { workstationId: string }) => {
    setWhat(kind);
    wait.start();
    run.mutate(body, { onError: wait.cancel });
  };
  const save = () =>
    send('save', {
      ...base,
      action: key === 'generated' ? 'prepare' : 'save',
      defaultMethod: method,
      key,
      ...(key === 'path' ? { keyPath: keyPath.trim() } : {}),
    });
  const checkSsh = () =>
    send('check', { ...base, action: 'check', ...(repoUrl.trim() ? { repoUrl: repoUrl.trim() } : {}) });
  const ssh = c?.ssh;
  const host = c?.host;
  const [method, setMethod] = useState<GitAccessMethod>(ssh?.defaultMethod ?? 'https');
  const [key, setKey] = useState<SshKeyMode>(ssh?.key ?? 'generated');
  const [keyPath, setKeyPath] = useState(ssh?.key === 'path' ? (ssh.keyPath ?? '') : '');
  const [repoUrl, setRepoUrl] = useState('');
  const base = { workstationId: w.id, provider, ...(host ? { host } : {}) };
  const check = ssh?.check;
  const cmd = runnerCommandString(w, `git-connect ${provider} --ssh`);
  const keyOk = key !== 'path' || keyPath.trim().length > 0;
  return (
    <div
      className="mt-2 rounded-control border border-line bg-sunken p-3 text-sm"
      data-testid={`ssh-${provider}`}
    >
      <p className="mb-1 font-medium text-fg">SSH for {FORGE_LABELS[provider]} on this workstation</p>
      <p className="mb-3 text-muted">
        Use an SSH key instead of an API token for clone, fetch and push. The key stays on the workstation.
        Pull requests, branch rules and the repository list still need the API token or CLI login; without
        them the branch is pushed and the manager opens the pull request.
      </p>
      <div className="mb-3 flex flex-wrap items-end gap-3">
        <label className="flex flex-col gap-1 text-xs text-subtle">
          Default for new clones
          <select
            aria-label={`Default access method for ${FORGE_LABELS[provider]}`}
            className="h-9 rounded-control border border-control bg-surface px-2 text-sm text-fg [@media(pointer:coarse)]:h-11"
            value={method}
            onChange={(e) => setMethod(e.target.value as GitAccessMethod)}
          >
            <option value="https">{GIT_ACCESS_LABELS.https}</option>
            <option value="ssh">{GIT_ACCESS_LABELS.ssh}</option>
          </select>
        </label>
        <label className="flex flex-col gap-1 text-xs text-subtle">
          Key
          <select
            aria-label={`SSH key of ${FORGE_LABELS[provider]}`}
            className="h-9 rounded-control border border-control bg-surface px-2 text-sm text-fg [@media(pointer:coarse)]:h-11"
            value={key}
            onChange={(e) => setKey(e.target.value as SshKeyMode)}
          >
            <option value="generated">A key made by the runner</option>
            <option value="path">A key file I already have</option>
            <option value="agent">My ssh-agent / ~/.ssh/config</option>
          </select>
        </label>
        {key === 'path' && (
          <TextInput
            label="Private key file on the workstation"
            hint="Written out in full, like /home/you/.ssh/id_ed25519"
            value={keyPath}
            onChange={(e) => setKeyPath(e.target.value)}
          />
        )}
        <Button size="sm" variant="primary" disabled={!w.connected || !keyOk || waiting} onClick={save}>
          {key === 'generated' ? 'Save and create key' : 'Save'}
        </Button>
      </div>
      {ssh?.publicKey && (
        <div className="mb-3" data-testid={`ssh-public-key-${provider}`}>
          <p className="mb-1 text-xs font-medium text-subtle">
            Public key: add it to your {FORGE_LABELS[provider]} account
          </p>
          <div className="flex flex-wrap items-start gap-2">
            <code className="min-w-0 flex-1 rounded bg-surface px-2 py-1 font-mono text-xs break-all">
              {ssh.publicKey}
            </code>
            <Button
              size="sm"
              variant="secondary"
              onClick={async () => {
                if (await copyText(ssh.publicKey ?? '')) toast.success('Public key copied');
              }}
            >
              Copy
            </Button>
            <Button
              size="sm"
              data-testid={`ssh-add-key-${provider}`}
              onClick={async () => {
                const copied = await copyText(ssh.publicKey ?? '');
                const page = addKeyPage(provider, host);
                if (page) window.open(page, '_blank', 'noopener,noreferrer');
                if (copied) toast.success('Public key copied: paste it on the page that opened');
              }}
            >
              Add the key on {FORGE_LABELS[provider]}
            </Button>
          </div>
          <p className="mt-1 text-xs text-muted">{sshUploadHelp(provider, host)}</p>
        </div>
      )}
      <div className="flex flex-wrap items-end gap-2">
        <TextInput
          label="Check against a repository (optional)"
          hint="Paste a repository URL to test with the real thing; empty tests the connection to the host"
          value={repoUrl}
          onChange={(e) => setRepoUrl(e.target.value)}
        />
        <Button size="sm" variant="secondary" disabled={!w.connected || waiting} onClick={checkSsh}>
          Check SSH
        </Button>
        {check ? (
          <Badge
            tone={check.state === 'ok' ? 'green' : 'amber'}
            {...(check.detail ? { title: check.detail } : {})}
          >
            {SSH_CHECK_LABELS[check.state]}
          </Badge>
        ) : (
          <Badge>Not checked</Badge>
        )}
      </div>
      {check && check.state !== 'ok' && check.detail && (
        <p className="mt-1 text-xs text-subtle" data-testid={`ssh-detail-${provider}`}>
          {check.detail}
        </p>
      )}
      <p className="mt-3 text-xs text-subtle">
        Prefer the terminal? Run <code className="font-mono">{cmd}</code> on the workstation (add{' '}
        <code className="font-mono">--key-file &lt;path&gt;</code> or{' '}
        <code className="font-mono">--agent</code>, and <code className="font-mono">--check</code> to test).
        {runnerCommandHelp(w)}
      </p>
      <WaitStatus
        phase={wait.phase}
        label={what === 'save' ? WAIT_WORDS.saving : HEALTH_WORDS.checking}
        computer={w.name}
        answered={what === 'save' ? WAIT_WORDS.savedOn(w.name) : WAIT_WORDS.checkedNow}
        onTryAgain={what === 'save' ? save : checkSsh}
        className="mt-2"
        data-testid={`ssh-status-${provider}`}
      />
      <ErrorBox error={run.error} />
    </div>
  );
}

/** One row per provider on the Workstations page, each with a Connect helper when it is not connected. */
export function GitConnectionsPanel({ w }: { w: WorkstationDto }) {
  const [open, setOpen] = useState<ConnectableForge | null>(null);
  const [sshOpen, setSshOpen] = useState<ConnectableForge | null>(null);
  return (
    <div className="mt-4 border-t border-line pt-3 text-sm" data-testid="git-connections">
      <p className="mb-2 flex items-center gap-3 text-xs font-medium text-subtle">
        Git hosts
        <Link
          to={integrationsLink(w.id, 'github')}
          className="font-normal text-brand-text underline"
          data-testid="git-open-integrations"
        >
          Open Integrations
        </Link>
      </p>
      {!w.git || w.git.connections.length === 0 ? (
        <p className="text-subtle">
          Not reported yet (needs a current runner). Run <RunnerCommand w={w} sub="git-connect github" /> to
          set one up.
        </p>
      ) : null}
      <ul className="flex flex-col gap-2">
        {CONNECTABLE_FORGES.map((p) => {
          const c = connectionOf(w, p);
          return (
            <li key={p} data-testid={`git-${p}`}>
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium text-fg max-sm:min-w-28 sm:w-40">{FORGE_LABELS[p]}</span>
                <ConnectionBadge c={c} />
                {c?.host &&
                  c.host !== 'github.com' &&
                  c.host !== 'gitlab.com' &&
                  c.host !== 'bitbucket.org' &&
                  c.host !== 'dev.azure.com' && (
                    <span className="font-mono text-xs text-subtle">{c.host}</span>
                  )}
                {(c?.state !== 'connected' || p === 'github') && w.connected && (
                  <Button size="sm" variant="secondary" onClick={() => setOpen(open === p ? null : p)}>
                    {open === p ? 'Hide' : c?.state === 'connected' ? 'Manage' : 'Connect'}
                  </Button>
                )}
                {c?.ssh && (
                  <Badge
                    tone={c.ssh.defaultMethod === 'ssh' ? 'blue' : 'neutral'}
                    title="The default for new clones on this workstation"
                  >
                    {c.ssh.defaultMethod === 'ssh' ? 'Default: SSH' : 'Default: token / CLI'}
                  </Badge>
                )}
                {p === 'github' && open !== 'github' && githubAccessUnconfirmed(c) && (
                  <GitHubConfirmLine onClick={() => setOpen('github')} />
                )}
                {w.connected && (
                  <Button size="sm" variant="ghost" onClick={() => setSshOpen(sshOpen === p ? null : p)}>
                    {sshOpen === p ? 'Hide SSH' : p === 'github' ? 'SSH (advanced)' : 'SSH'}
                  </Button>
                )}
              </div>
              {sshOpen === p && <SshPanel w={w} provider={p} c={c} />}
              {open === p && p === 'github' && <GitHubConnect w={w} {...(c ? { c } : {})} />}
              {open === p && p !== 'github' && (
                <ConnectHelper provider={p} workstationId={w.id} {...(c?.host ? { host: c.host } : {})} />
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
