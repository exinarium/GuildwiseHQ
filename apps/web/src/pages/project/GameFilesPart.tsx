import {
  GAME_FILE_ADD_KINDS,
  type GameFileAddKind,
  type GameFilesCompare,
  type GameFileVersionDto,
} from '@aom/shared';
import { useState } from 'react';
import { Link } from 'react-router';
import { ApiError } from '../../api/client.ts';
import { compareGameFiles, useConfirmGameFiles, useGameFiles } from '../../api/queries/game-files.ts';
import { useDeleteGameUpload, useGameUpload } from '../../api/queries/game-uploads.ts';
import { Badge, Button, Dialog, Spinner } from '../../components/ui.tsx';
import { GameDrop } from '../new-project/GameDrop.tsx';
import { UploadNotices } from '../new-project/GameSummary.tsx';
import {
  GF_ADD,
  GF_BUSY,
  GF_CANCEL,
  GF_CHANGED,
  GF_CHANGED_MEANWHILE,
  GF_CHOICE,
  GF_CHOOSE,
  GF_CLOSE,
  GF_DIALOG_TITLE,
  GF_DONE,
  GF_FAILED,
  GF_FILES,
  GF_KIND,
  GF_LEAD,
  GF_LOOKING,
  GF_MORE,
  GF_NEW,
  GF_NEXT,
  GF_NOTHING,
  GF_REASON,
  GF_REMOVED,
  GF_SAME,
  GF_SEE_WORK,
  GF_SEND,
  GF_STATE,
  GF_TITLE,
} from './game-files-words.ts';

const TONE = { adding: 'info', added: 'success', not_added: 'danger' } as const;
const FOLD = 20;

function when(iso: string): string {
  return new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

function VersionRow({ v }: { v: GameFileVersionDto }) {
  return (
    <li
      data-testid="game-files-version"
      className="flex flex-col gap-1 border-t border-line py-2 first:border-t-0"
    >
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="tnum text-muted">{when(v.at)}</span>
        {v.by && <span>· {v.by.name}</span>}
        <span>· {GF_KIND[v.kind]}</span>
        <span className="text-muted">· {GF_FILES(v.fileCount)}</span>
        <Badge tone={TONE[v.state]} data-testid="game-files-state">
          {GF_STATE[v.state]}
        </Badge>
      </div>
      {v.reason && (
        <p className="text-sm text-danger" data-testid="game-files-reason">
          {GF_REASON[v.reason]}
        </p>
      )}
      {v.card && (
        <Link to={`/cards/${v.card.ref}`} className="text-sm text-brand-text hover:underline">
          {GF_SEE_WORK}
        </Link>
      )}
    </li>
  );
}

/** The Game files part of a project page: every upload of the game, newest first, and Add files. */
export function GameFilesPart({ projectId }: { projectId: string }) {
  const q = useGameFiles(projectId);
  const [open, setOpen] = useState(false);
  if (!q.data?.fromFiles || !Array.isArray(q.data.versions)) return null;
  const busy = q.data.versions.some((v) => v.state === 'adding');
  return (
    <section data-testid="game-files" className="rounded-card border border-line bg-surface p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="font-semibold">{GF_TITLE}</h2>
          <p className="text-sm text-muted">{GF_LEAD}</p>
        </div>
        {(q.data.canAdd || busy) && (
          <div className="flex flex-col items-end gap-1">
            <Button
              variant="primary"
              disabled={!q.data.canAdd}
              onClick={() => setOpen(true)}
              data-testid="game-files-add"
            >
              {GF_ADD}
            </Button>
            {busy && (
              <p className="text-xs text-muted" data-testid="game-files-busy">
                {GF_BUSY}
              </p>
            )}
          </div>
        )}
      </div>
      <ol className="mt-2" aria-label={GF_TITLE}>
        {q.data.versions.map((v) => (
          <VersionRow key={v.n} v={v} />
        ))}
      </ol>
      {open && <AddGameFiles projectId={projectId} onClose={() => setOpen(false)} />}
    </section>
  );
}

type Step =
  | { at: 'choose' }
  | { at: 'pick'; kind: GameFileAddKind }
  | { at: 'looking'; kind: GameFileAddKind; uploadId: string }
  | { at: 'look'; kind: GameFileAddKind; uploadId: string; list: GameFilesCompare; note?: string }
  | { at: 'sent'; card: { ref: string } }
  | { at: 'error'; message: string };

function Folded({ title, paths, testId }: { title: string; paths: string[]; testId: string }) {
  if (paths.length === 0) return null;
  return (
    <div data-testid={testId}>
      <h3 className="text-sm font-semibold">{title}</h3>
      <ul className="mt-1 grid gap-0.5 text-sm">
        {paths.slice(0, FOLD).map((p) => (
          <li key={p} className="break-all">
            {p}
          </li>
        ))}
        {paths.length > FOLD && <li className="text-muted">{GF_MORE(paths.length - FOLD)}</li>}
      </ul>
    </div>
  );
}

/** APP-16's "Needs a look" and "Left out" lists for the picked files; a pictures-and-sounds upload has no page by design. */
function PickedNotices({ uploadId, kind }: { uploadId: string; kind: GameFileAddKind }) {
  const upload = useGameUpload(uploadId);
  if (!upload.data) return null;
  return <UploadNotices summary={upload.data.summary} hideNoPage={kind === 'add'} />;
}

/** S5: what is being added, the files, and what is new, changed and taken out before anything is sent. */
export function AddGameFiles({ projectId, onClose }: { projectId: string; onClose: () => void }) {
  const [step, setStep] = useState<Step>({ at: 'choose' });
  const [kind, setKind] = useState<GameFileAddKind | null>(null);
  const remove = useDeleteGameUpload();
  const confirm = useConfirmGameFiles(projectId);

  const look = async (k: GameFileAddKind, uploadId: string, note?: string) => {
    setStep({ at: 'looking', kind: k, uploadId });
    try {
      const list = await compareGameFiles(projectId, { uploadId, kind: k });
      if (list.nothing) remove.mutate(uploadId);
      setStep({ at: 'look', kind: k, uploadId, list, ...(note ? { note } : {}) });
    } catch (e) {
      remove.mutate(uploadId);
      setStep({
        at: 'error',
        message: e instanceof ApiError && e.code === 'game_files_busy' ? GF_BUSY : GF_FAILED,
      });
    }
  };

  const close = () => {
    // Nothing goes on before Send: the files picked so far are removed.
    if ((step.at === 'looking' || step.at === 'look') && !(step.at === 'look' && step.list.nothing))
      remove.mutate(step.uploadId);
    onClose();
  };

  const send = async () => {
    if (step.at !== 'look') return;
    try {
      const r = await confirm.mutateAsync({
        uploadId: step.uploadId,
        kind: step.kind,
        token: step.list.token,
        removed: step.list.removed.map((x) => x.path),
      });
      setStep({ at: 'sent', card: r.card });
    } catch (e) {
      if (e instanceof ApiError && e.code === 'list_changed')
        void look(step.kind, step.uploadId, GF_CHANGED_MEANWHILE);
      else
        setStep({
          at: 'error',
          message: e instanceof ApiError && e.code === 'game_files_busy' ? GF_BUSY : GF_FAILED,
        });
    }
  };

  const footer =
    step.at === 'choose' ? (
      <>
        <Button variant="ghost" onClick={close}>
          {GF_CANCEL}
        </Button>
        <Button
          variant="primary"
          disabled={!kind}
          onClick={() => kind && setStep({ at: 'pick', kind })}
          data-testid="gf-next"
        >
          {GF_NEXT}
        </Button>
      </>
    ) : step.at === 'look' && !step.list.nothing ? (
      <>
        <Button variant="ghost" onClick={close} data-testid="gf-cancel">
          {GF_CANCEL}
        </Button>
        <Button
          variant="primary"
          disabled={confirm.isPending}
          onClick={() => void send()}
          data-testid="gf-send"
        >
          {GF_SEND}
        </Button>
      </>
    ) : step.at === 'pick' ? undefined : (
      <Button variant="ghost" onClick={close} data-testid="gf-close">
        {step.at === 'looking' ? GF_CANCEL : GF_CLOSE}
      </Button>
    );

  return (
    <Dialog open onOpenChange={(o) => !o && close()} title={GF_DIALOG_TITLE} size="lg" footer={footer}>
      <div data-testid="add-game-files" aria-live="polite" className="flex flex-col gap-3">
        {step.at === 'choose' && (
          <fieldset className="flex flex-col gap-2" data-testid="gf-kind">
            <legend className="mb-1 text-fg">{GF_CHOOSE}</legend>
            {GAME_FILE_ADD_KINDS.map((k) => (
              <label key={k} className="flex items-start gap-2 rounded border border-line p-3">
                <input
                  type="radio"
                  name="gf-kind"
                  value={k}
                  checked={kind === k}
                  onChange={() => setKind(k)}
                  data-testid={`gf-kind-${k}`}
                  className="mt-1"
                />
                <span className="flex flex-col">
                  <span className="text-fg">{GF_CHOICE[k].title}</span>
                  <span className="text-sm text-muted">{GF_CHOICE[k].line}</span>
                </span>
              </label>
            ))}
          </fieldset>
        )}
        {step.at === 'pick' && (
          <GameDrop
            uploadId={null}
            onUploaded={(id) => void look(step.kind, id)}
            onBack={() => setStep({ at: 'choose' })}
          />
        )}
        {step.at === 'looking' && (
          <p className="flex items-center gap-2 text-sm" role="status">
            <Spinner /> {GF_LOOKING}
          </p>
        )}
        {step.at === 'look' &&
          (step.list.nothing ? (
            <p data-testid="gf-nothing">{GF_NOTHING}</p>
          ) : (
            <>
              {step.note && (
                <p className="text-sm text-warning" role="alert" data-testid="gf-changed-meanwhile">
                  {step.note}
                </p>
              )}
              <p className="font-semibold">{GF_CHOICE[step.kind].title}</p>
              <Folded
                testId="gf-new"
                title={GF_NEW(step.list.added.length)}
                paths={step.list.added.map((f) => f.path)}
              />
              <Folded
                testId="gf-changed"
                title={GF_CHANGED(step.list.changed.length)}
                paths={step.list.changed.map((f) => f.path)}
              />
              {step.kind === 'replace' && (
                <Folded
                  testId="gf-removed"
                  title={GF_REMOVED(step.list.removed.length)}
                  paths={step.list.removed.map((f) => f.path)}
                />
              )}
              {step.list.unchanged > 0 && (
                <p className="text-sm text-muted" data-testid="gf-same">
                  {GF_SAME(step.list.unchanged)}
                </p>
              )}
              <PickedNotices uploadId={step.uploadId} kind={step.kind} />
            </>
          ))}
        {step.at === 'sent' && (
          <div data-testid="gf-sent" className="flex flex-col gap-1">
            <p>{GF_DONE}</p>
            <Link to={`/cards/${step.card.ref}`} className="text-sm text-brand-text hover:underline">
              {GF_SEE_WORK}
            </Link>
          </div>
        )}
        {step.at === 'error' && (
          <p className="text-danger" role="alert" data-testid="gf-error">
            {step.message}
          </p>
        )}
      </div>
    </Dialog>
  );
}
