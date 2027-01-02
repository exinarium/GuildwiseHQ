import {
  DESKTOP_FILE_NAME_PATTERN,
  type DesktopLinkSession,
  type DesktopReleaseResponse,
  type InstallerOs,
} from '@aom/shared';
import { CircleCheck } from 'lucide-react';
import { useRef, useState } from 'react';
import { isStepUpRefused } from '../../api/client.ts';
import {
  useCreateDesktopLink,
  useDesktopRelease,
  useInstallerStatus,
} from '../../api/queries/workstations.ts';
import { Button, ErrorBox, Spinner } from '../ui.tsx';
import { DesktopSetupNotice } from './DesktopSetupNotice.tsx';
import { DESKTOP_WORDS as W } from './desktop-app-words.ts';

const SYSTEMS: InstallerOs[] = ['windows', 'macos', 'linux'];

/** Where the browser goes: a seam for tests (the token-carrying address is never rendered). */
export const navigate = { to: (url: string) => window.location.assign(url) };

/**
 * The desktop app download (fr-03): one press mints a one-time link for this sign-in and starts the download; the page
 * then waits for the app (fr-04), offers "Open the Guildwise app", always shows the code as the fallback, and turns to
 * connected (fr-08) without a reload. The link token lives in memory only: never in the page, an attribute or an href.
 */
export function DesktopAppDownload({
  os,
  onOsChange,
  name,
}: {
  os: InstallerOs;
  onOsChange: (os: InstallerOs) => void;
  name?: string;
}) {
  const [pick, setPick] = useState<DesktopPick>({});
  const release = useDesktopRelease(os, os === 'linux' ? pick : {});
  const create = useCreateDesktopLink();
  const [session, setSession] = useState<{ id: string; code: DesktopLinkSession['code'] } | null>(null);
  // the links stay out of React state, so nothing that renders can ever show them
  const links = useRef<{ downloadUrl: string; openUrl: string } | null>(null);
  const status = useInstallerStatus(session?.id);
  const s = status.data;

  if (!release.data?.available) return null;

  const start = () =>
    create.mutate(
      { os, ...(name?.trim() ? { name: name.trim() } : {}) },
      {
        onSuccess: (r) => {
          const downloadUrl = withPick(r.downloadUrl, os === 'linux' ? pick : {});
          links.current = { downloadUrl, openUrl: r.openUrl };
          setSession({ id: r.id, code: r.code });
          navigate.to(downloadUrl);
        },
      },
    );

  const sizeMb = Math.max(1, Math.round((release.data.size ?? 0) / 1_000_000));
  const verified = release.data.verified === true;
  // from the server only, never from the file name; no signing record counts as unsigned (Linux packages carry none)
  const osUnsigned = os !== 'linux' && release.data.signed !== true;
  const sha256 = verified ? (release.data.sha256 ?? null) : null;
  const windowsHelp = os === 'windows' && osUnsigned;

  if (session && s?.workstationConnected)
    return (
      <section
        className="flex flex-col gap-2 rounded-card border border-line bg-surface p-4"
        data-testid="desktop-connected"
      >
        <h3 className="flex items-center gap-2 text-base font-semibold text-fg">
          <CircleCheck aria-hidden className="size-5 text-ok" />
          {W.connected(s.workstationName ?? '')}
        </h3>
        <span className="w-fit rounded-full bg-ok-soft px-2 py-0.5 text-xs text-ok">{W.online}</span>
      </section>
    );

  if (session && s && s.state !== 'waiting' && s.state !== 'expired')
    return (
      <section className="rounded-card border border-line bg-surface p-4" data-testid="desktop-connecting">
        <Spinner inline label={W.connecting(s.workstationName ?? '')} />
      </section>
    );

  if (session && s?.state === 'expired')
    return (
      <section
        className="flex flex-col gap-2 rounded-card border border-line bg-surface p-4"
        data-testid="desktop-expired"
      >
        <p className="text-sm text-fg">{W.expired}</p>
        <Button variant="primary" size="sm" onClick={start} disabled={create.isPending}>
          {W.again}
        </Button>
      </section>
    );

  if (session) {
    const fb = W.fallback(session.code.code);
    return (
      <section
        className="flex flex-col gap-3 rounded-card border border-line bg-surface p-4"
        data-testid="desktop-waiting"
      >
        <h3 className="text-base font-semibold text-fg">{W.waitingTitle}</h3>
        <DesktopSetupNotice steps={s?.steps ?? []} />
        {s?.downloadedAt && (
          <span className="flex items-center gap-1 text-xs text-ok" data-testid="desktop-downloaded">
            <CircleCheck aria-hidden className="size-4" /> {W.downloaded}
          </span>
        )}
        <ol className="flex flex-col gap-1 text-sm text-fg">
          {W.waitingSteps.map((t) => (
            <li key={t}>{t}</li>
          ))}
        </ol>
        <Button
          variant="primary"
          size="sm"
          className="w-fit"
          onClick={() => links.current && navigate.to(links.current.openUrl)}
        >
          {W.open}
        </Button>
        <p className="text-sm text-muted">{W.follows}</p>
        <p className="text-sm text-muted" data-testid="desktop-fallback">
          {fb.before} <strong className="font-mono text-fg">{fb.code}</strong>. {fb.after}
        </p>
      </section>
    );
  }

  return (
    <section
      className="flex flex-col gap-3 rounded-card border border-line bg-surface p-4"
      data-testid="desktop-download"
    >
      <h3 className="text-base font-semibold text-fg">{W.title(os)}</h3>
      <p className="text-sm text-muted">
        {!verified ? W.subTest(os, sizeMb) : osUnsigned ? W.subUnsigned(os, sizeMb) : W.sub(os, sizeMb)}
      </p>
      {os === 'linux' && <LinuxChoice data={release.data} pick={pick} onPick={setPick} />}
      {windowsHelp && <WindowsUnsignedHelp fileName={release.data.fileName ?? null} sha256={sha256} />}
      <Button variant="primary" size="sm" className="w-fit" onClick={start} disabled={create.isPending}>
        {W.download}
      </Button>
      {create.isPending && <Spinner inline label={W.download} />}
      <ErrorBox error={isStepUpRefused(create.error) ? null : create.error} onRetry={start} />
      {!windowsHelp && sha256 && <Checksum sha256={sha256} />}
      <p className="flex flex-wrap items-center gap-2 text-sm text-muted">
        {W.otherSystem}
        {SYSTEMS.filter((o) => o !== os).map((o) => (
          <button key={o} type="button" className="underline" onClick={() => onOsChange(o)}>
            {W.title(o).replace('Guildwise for ', '')}
          </button>
        ))}
      </p>
      <ul className="grid gap-2 sm:grid-cols-3">
        {W.tiles(os).map((t) => (
          <li key={t.title} className="text-sm">
            <span className="block font-semibold text-fg">{t.title}</span>
            <span className="block text-muted">{t.body}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

export interface DesktopPick {
  arch?: 'x64' | 'arm64';
  pkg?: 'deb' | 'rpm';
}

/** The download address with the Linux package and architecture chosen (the token stays where it was). */
export function withPick(downloadUrl: string, pick: DesktopPick): string {
  const extra = [pick.arch && `arch=${pick.arch}`, pick.pkg && `pkg=${pick.pkg}`].filter(Boolean).join('&');
  if (!extra) return downloadUrl;
  return `${downloadUrl}${downloadUrl.includes('?') ? '&' : '?'}${extra}`;
}

function LinuxChoice({
  data,
  pick,
  onPick,
}: {
  data: DesktopReleaseResponse;
  pick: DesktopPick;
  onPick: (p: DesktopPick) => void;
}) {
  const choices = data.choices ?? [];
  const kinds = (['deb', 'rpm'] as const).filter((k) => choices.some((c) => c.kind === k));
  const arches = (['x64', 'arm64'] as const).filter((a) => choices.some((c) => c.arch === a));
  if (kinds.length < 2 && arches.length < 2) return null;
  const pkg = pick.pkg ?? 'deb';
  const arch = pick.arch ?? 'x64';
  return (
    <div className="flex flex-wrap gap-3 text-sm" data-testid="desktop-linux-choice">
      {kinds.map((k) => (
        <label key={k} className="flex items-center gap-1">
          <input
            type="radio"
            name="desktop-pkg"
            checked={pkg === k}
            onChange={() => onPick({ ...pick, pkg: k })}
          />
          {W.linuxPackage[k]}
        </label>
      ))}
      {arches.length > 1 &&
        arches.map((a) => (
          <label key={a} className="flex items-center gap-1">
            <input
              type="radio"
              name="desktop-arch"
              checked={arch === a}
              onChange={() => onPick({ ...pick, arch: a })}
            />
            {W.linuxArch[a]}
          </label>
        ))}
    </div>
  );
}

/**
 * What Windows shows for a file that is not signed by a publisher, and how to check the file, before the download. The
 * PowerShell line is built only from a file name and checksum of the expected shape, so nothing else ends up in it.
 */
function WindowsUnsignedHelp({ fileName, sha256 }: { fileName: string | null; sha256: string | null }) {
  const U = W.windowsUnsigned;
  const command =
    sha256 && SHA256_PATTERN.test(sha256) && fileName && DESKTOP_FILE_NAME_PATTERN.test(fileName)
      ? U.command(fileName, sha256)
      : null;
  return (
    <div
      role="note"
      className="flex flex-col gap-2 rounded-card border border-line p-3 text-sm text-fg"
      data-testid="desktop-windows-unsigned"
    >
      <span className="font-semibold">{U.title}</span>
      <p>{U.warn}</p>
      <ol className="flex flex-col gap-1">
        {U.steps.map((t) => (
          <li key={t}>{t}</li>
        ))}
      </ol>
      {command && sha256 && (
        <>
          <p>{U.check}</p>
          <p className="flex flex-wrap items-center gap-2">
            <code className="break-all font-mono text-xs" data-testid="desktop-windows-check">
              {command}
            </code>
            <button
              type="button"
              className="text-xs underline"
              onClick={() => void navigator.clipboard?.writeText(command)}
            >
              {W.copy}
            </button>
          </p>
          <p className="text-muted">{U.elsewhere}</p>
          <Checksum sha256={sha256} />
        </>
      )}
    </div>
  );
}

const SHA256_PATTERN = /^[0-9a-f]{64}$/;

function Checksum({ sha256 }: { sha256: string }) {
  return (
    <p className="flex flex-wrap items-center gap-2 text-xs text-muted" data-testid="desktop-sha256">
      <span>{W.checksum(sha256)}</span>
      <button type="button" className="underline" onClick={() => void navigator.clipboard?.writeText(sha256)}>
        {W.copy}
      </button>
    </p>
  );
}
