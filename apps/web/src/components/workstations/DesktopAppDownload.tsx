import type { DesktopLinkSession, InstallerOs } from '@aom/shared';
import { CircleCheck } from 'lucide-react';
import { useRef, useState } from 'react';
import {
  useCreateDesktopLink,
  useDesktopRelease,
  useInstallerStatus,
} from '../../api/queries/workstations.ts';
import { Button, ErrorBox, Spinner } from '../ui.tsx';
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
  const release = useDesktopRelease(os);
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
          links.current = { downloadUrl: r.downloadUrl, openUrl: r.openUrl };
          setSession({ id: r.id, code: r.code });
          navigate.to(r.downloadUrl);
        },
      },
    );

  const sizeMb = Math.max(1, Math.round((release.data.size ?? 0) / 1_000_000));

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
      <p className="text-sm text-muted">{W.sub(os, sizeMb)}</p>
      <Button variant="primary" size="sm" className="w-fit" onClick={start} disabled={create.isPending}>
        {W.download}
      </Button>
      {create.isPending && <Spinner inline label={W.download} />}
      <ErrorBox error={create.error} onRetry={start} />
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
