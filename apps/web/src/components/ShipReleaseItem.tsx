import {
  type BumpLevel,
  type ComponentBump,
  componentLine,
  composeReleaseSection,
  type DeskItemDto,
  RELEASE_SUBMODULE_GATE_CODE,
  type ReleaseProposalView,
  type ReleaseSubmoduleFacts,
  releaseIntro,
  releasePointerGate,
  submoduleLine,
  validateReleaseVersion,
} from '@aom/shared';
import { useMemo, useRef, useState } from 'react';
import { Link } from 'react-router';
import { ApiError } from '../api/client.ts';
import { useResolveDeskItem } from '../api/queries/desk.ts';
import { usePrepareRelease } from '../api/queries/forges.ts';
import { useIsMobile } from '../hooks/useIsMobile.ts';
import { PASSKEY_WORDS } from '../lib/passkey-words.ts';
import { PasskeyApprove } from './desk/PasskeyApprove.tsx';
import { Button, Callout, ErrorBox, TextArea, TextInput } from './ui.tsx';

const LEVELS: BumpLevel[] = ['patch', 'minor', 'major'];

/** The text colour of a submodule line: refused states in danger, unverified ones in warning. */
function pointerTone(s: ReleaseSubmoduleFacts): string {
  if (s.state === 'behind' || s.state === 'not_on_release_tag') return 'text-danger-soft-fg';
  if (s.state === 'unknown') return 'text-warning-soft-fg';
  return 'text-subtle';
}

/** How old a read of the repository is, in plain words. */
function age(at: string | null): string {
  if (!at) return 'not read yet';
  const min = Math.max(0, Math.round((Date.now() - Date.parse(at)) / 60_000));
  return min < 1 ? 'read just now' : min < 60 ? `read ${min} min ago` : `read ${Math.round(min / 60)} h ago`;
}

/** The release the recommendation starts from: the newest release tag, a newer CHANGELOG.md version, or none. */
export function baseLabel(rel: Pick<ReleaseProposalView, 'base' | 'baseSource' | 'lastTag'>): string {
  if (rel.baseSource === 'changelog')
    return `Last release: ${rel.base} (from CHANGELOG.md; ${rel.lastTag ? `newest tag ${rel.lastTag}` : 'no tag yet'})`;
  if (rel.lastTag) return `Last release: ${rel.lastTag}`;
  return 'No release yet (starting from 0.0.0)';
}

/**
 * "Ship release": the recommended version with its reason, the changelog as it will read, and the component bumps. The
 * owner can type another version (refused inline, never as a toast) or raise a component. Approving prepares the release commit;
 * nothing is pushed, tagged or published by this step.
 */
export function ShipReleaseItem({ item }: { item: DeskItemDto }) {
  const rel = item.release;
  const resolve = useResolveDeskItem();
  const prepare = usePrepareRelease(rel?.projectId ?? '');
  const mobile = useIsMobile();
  const [version, setVersion] = useState(rel?.recommended.version ?? '');
  const [levels, setLevels] = useState<Record<string, BumpLevel>>({});
  const [notes, setNotes] = useState<string | null>(null);
  const input = useRef<HTMLInputElement | null>(null);

  const check = useMemo(
    () =>
      validateReleaseVersion(version, rel?.lastTag ?? null, rel?.existingTags ?? [], {
        ...(rel?.base ? { base: rel.base } : {}),
      }),
    [version, rel?.lastTag, rel?.existingTags, rel?.base],
  );
  const bumps: ComponentBump[] = useMemo(
    () =>
      (rel?.componentVariants.patch ?? []).map(
        (_, i) =>
          rel?.componentVariants[levels[rel.componentVariants.patch[i]?.name ?? ''] ?? 'patch'][
            i
          ] as ComponentBump,
      ),
    [rel, levels],
  );
  if (!rel)
    return <p className="mt-3 text-sm text-subtle">This release proposal is not available any more.</p>;

  const intro = releaseIntro(rel.changelog?.intro ?? '', bumps);
  const fromChangelog = rel.changelog !== null && !rel.changelog.empty;
  const noteText = notes ?? rel.notes;
  const preview = fromChangelog
    ? composeReleaseSection(
        check.ok ? check.version : version.trim() || '?',
        rel.today,
        intro,
        rel.changelog?.body ?? '',
      )
    : composeReleaseSection(check.ok ? check.version : version.trim() || '?', rel.today, '', noteText);
  const shown = version.trim() === '' ? undefined : check.ok ? undefined : check.message;
  const gateErr =
    resolve.error instanceof ApiError && resolve.error.code === 'release_docs_prep_required'
      ? resolve.error
      : undefined;
  // Release prep (docs and videos): the server refuses the ship; the same reason is shown here in advance.
  const gateMessage = rel.docsPrep?.blocked ? rel.docsPrep.message : gateErr?.message;
  const gateLink = rel.docsPrep?.link ?? `/releases?tab=prep#release-docs-prep-${rel.projectId}`;
  // Submodule pointers: the server refuses a pointer behind the latest release; the same reason is shown here in advance.
  const pointer = releasePointerGate(rel.submodules, rel.repoName);
  const pointerErr =
    resolve.error instanceof ApiError && resolve.error.code === RELEASE_SUBMODULE_GATE_CODE
      ? resolve.error
      : undefined;
  const pointerMessage = pointer.blocked ? pointer.message : pointerErr?.message;
  const serverMsg =
    resolve.error instanceof Error && !gateErr && !pointerErr ? resolve.error.message : undefined;
  const reading = rel.factsState === 'pending';

  // what the owner chose: the passkey signs exactly this version, these components and these notes
  const releaseBody = {
    version: version.trim(),
    components: bumps.filter((b) => b.state === 'bump').map((b) => ({ name: b.name, level: b.level })),
    ...(rel.notesEditable ? { notes: noteText } : {}),
    factsHeadSha: rel.headSha,
  };
  const approve = () =>
    resolve.mutate({ id: item.id, body: { resolution: 'approved', release: releaseBody } });

  return (
    <div className="mt-3 flex flex-col gap-4" data-testid="ship-release">
      <div className="flex flex-wrap items-center gap-2 text-sm text-subtle">
        <span className="break-words" data-testid="ship-base">
          {baseLabel(rel)}
        </span>
        <span aria-hidden="true">·</span>
        <span>{rel.ahead} commits ahead of the main branch</span>
        <span aria-hidden="true">·</span>
        <span>{reading ? 'reading the repository…' : age(rel.factsAt)}</span>
        <Button
          size="sm"
          className="min-h-11 sm:min-h-0"
          loading={prepare.isPending}
          onClick={() => prepare.mutate(rel.repoId)}
        >
          Refresh
        </Button>
      </div>
      {rel.factsState === 'failed' && rel.factsMessage && (
        <p className="text-sm text-danger-soft-fg" role="alert">
          {rel.factsMessage}
        </p>
      )}
      {rel.commitsTruncated && <p className="text-xs text-subtle">Only the newest 1000 commits were read.</p>}
      {gateMessage && (
        <Callout tone="warning" role="alert" data-testid="ship-docs-prep-blocked">
          {gateMessage}{' '}
          <Link to={gateLink} className="underline">
            See release prep
          </Link>
        </Callout>
      )}
      {rel.submodules && rel.submodules.length > 0 && (
        <div data-testid="ship-submodules">
          <h4 className="text-sm font-medium">Submodules</h4>
          <ul className="mt-1 flex flex-col gap-1">
            {rel.submodules.map((s) => (
              <li key={s.path} className={`font-mono text-xs break-words ${pointerTone(s)}`}>
                {submoduleLine(s)}
                {s.state === 'unknown' && <span className="font-sans"> (not verified, does not block)</span>}
              </li>
            ))}
          </ul>
        </div>
      )}
      {pointerMessage && (
        <Callout tone="warning" role="alert" data-testid="ship-submodule-blocked">
          {pointerMessage} After the bump, press Refresh.
        </Callout>
      )}

      <div>
        <TextInput
          ref={input}
          label="Version"
          value={version}
          error={shown ?? serverMsg}
          onChange={(e) => {
            resolve.reset();
            setVersion(e.target.value);
          }}
          onFocus={() => {
            if (mobile) input.current?.scrollIntoView({ block: 'center' });
          }}
          type="text"
          inputMode="text"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          enterKeyHint="done"
          className="min-h-11 font-mono"
          data-testid="ship-version"
        />
        <p className="mt-1 text-sm text-subtle" data-testid="ship-reason">
          {rel.recommended.reason}
        </p>
        {version.trim() !== rel.recommended.version && (
          <Button
            variant="link"
            className="mt-1 min-h-11 text-sm sm:min-h-0"
            onClick={() => {
              resolve.reset();
              setVersion(rel.recommended.version);
            }}
          >
            Use the recommended {rel.recommended.version}
          </Button>
        )}
      </div>

      <div data-testid="ship-components">
        <h4 className="text-sm font-medium text-fg">Component versions</h4>
        {bumps.length === 0 ? (
          <p className="text-sm text-subtle">This repository has no component version rules.</p>
        ) : (
          <ul className="mt-1 flex flex-col gap-2">
            {bumps.map((b) => (
              <li key={b.name} className="flex flex-col gap-1 sm:flex-row sm:items-center sm:gap-3">
                <span className="break-words font-mono text-xs text-fg">{componentLine(b)}</span>
                {b.state === 'bump' && (
                  <label className="flex items-center gap-2 text-xs text-subtle">
                    Bump
                    <select
                      aria-label={`${b.name} bump level`}
                      className="min-h-11 rounded-control border border-control bg-surface px-2 text-sm text-fg sm:min-h-8"
                      value={b.level}
                      onChange={(e) => setLevels((l) => ({ ...l, [b.name]: e.target.value as BumpLevel }))}
                    >
                      {LEVELS.map((l) => (
                        <option key={l} value={l}>
                          {l}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>

      <div>
        <h4 className="text-sm font-medium text-fg">Changelog preview</h4>
        {rel.changelog?.empty && (
          <p className="text-xs text-subtle">
            The Unreleased section is empty; the recommendation uses the commits.
          </p>
        )}
        {rel.changelog === null && (
          <p className="text-xs text-subtle">
            This repository has no CHANGELOG.md; the notes come from the commit titles.
          </p>
        )}
        {rel.notesEditable ? (
          <TextArea
            label="Release notes"
            value={noteText}
            onChange={(e) => setNotes(e.target.value)}
            rows={6}
            className="font-mono text-xs"
            data-testid="ship-notes"
          />
        ) : null}
        <pre
          className="mt-1 max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-control border border-border bg-sunken p-3 font-mono text-xs"
          data-testid="ship-preview"
        >
          {preview}
        </pre>
      </div>

      <p className="text-xs text-subtle">
        Approving prepares the release commit (changelog and component versions) and pushes it to the working
        branch. Nothing is tagged or published yet.
      </p>
      <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap [&>button]:max-sm:w-full">
        {item.passkeyApproval ? (
          <PasskeyApprove
            itemId={item.id}
            title={item.title}
            label={PASSKEY_WORDS.approveRelease}
            versionLabel={item.passkeyApproval.versionLabel}
            release={releaseBody}
            disabled={!check.ok || reading || rel.docsPrep?.blocked === true || pointer.blocked}
            submit={(passkey) =>
              resolve.mutateAsync({
                id: item.id,
                body: { resolution: 'approved', release: releaseBody, passkey },
              })
            }
            testId="ship-approve"
          />
        ) : (
          <Button
            variant="primary"
            className="min-h-11 sm:min-h-0"
            disabled={!check.ok || reading || rel.docsPrep?.blocked === true || pointer.blocked}
            loading={resolve.isPending}
            onClick={approve}
          >
            Approve release {check.ok ? check.version : ''}
          </Button>
        )}
        <Button
          className="min-h-11 sm:min-h-0"
          disabled={resolve.isPending}
          onClick={() => resolve.mutate({ id: item.id, body: { resolution: 'rejected' } })}
        >
          Reject
        </Button>
      </div>
      {!serverMsg && <ErrorBox error={prepare.error} />}
    </div>
  );
}
