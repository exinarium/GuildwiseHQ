import { GAME_UPLOAD_ACCEPT } from '@aom/shared';
import { Upload } from 'lucide-react';
import { type DragEvent, useRef, useState } from 'react';
import { createGameUpload, sendGameFile, useDeleteGameUpload } from '../../api/queries/game-uploads.ts';
import { Button, Spinner } from '../../components/ui.tsx';
import { fromDrop, fromInput, type PickedFile, tooLarge } from './game-files.ts';
import {
  G_BACK,
  G_CHOOSE_FILES,
  G_CHOOSE_FOLDER,
  G_DROP_LEAD,
  G_DROP_TITLE,
  G_LOOKING,
  G_NOTHING_KEPT,
  G_PHONE_HELP,
  G_STATE,
  G_TRY_AGAIN,
} from './game-words.ts';

type Row = { id: number; path: string; state: keyof typeof G_STATE; message?: string };

/** S2: choose or drop the files of a game; they are sent one by one into one private upload. */
export function GameDrop({
  uploadId,
  onUploaded,
  onBack,
}: {
  /** Add to this upload ("Add more files"); a new one is made otherwise. */
  uploadId: string | null;
  onUploaded: (id: string) => void;
  onBack: () => void;
}) {
  const files = useRef<HTMLInputElement>(null);
  const folder = useRef<HTMLInputElement>(null);
  const [rows, setRows] = useState<Row[]>([]);
  const [busy, setBusy] = useState(false);
  const [over, setOver] = useState(false);
  const [emptyId, setEmptyId] = useState<string | null>(null);
  const remove = useDeleteGameUpload();

  const send = async (picked: PickedFile[]) => {
    if (picked.length === 0 || busy) return;
    setBusy(true);
    const list: Row[] = picked.map((p, n) => ({ id: n, path: p.path, state: 'waiting' }));
    setRows([...list]);
    const update = (i: number, r: Partial<Row>) => {
      list[i] = { ...(list[i] as Row), ...r };
      setRows([...list]);
    };
    let id = uploadId;
    let kept = 0;
    try {
      if (!id) id = (await createGameUpload()).id;
      for (const [i, p] of picked.entries()) {
        const big = tooLarge(p.file);
        if (big) {
          update(i, { state: 'refused', message: big });
          continue;
        }
        update(i, { state: 'sending' });
        try {
          const dto = await sendGameFile(id, p.file, p.path !== p.file.name ? p.path : undefined);
          kept = dto.summary.files.length;
          update(i, { state: 'done' });
        } catch (e) {
          update(i, { state: 'refused', message: e instanceof Error ? e.message : String(e) });
        }
      }
    } catch (e) {
      setBusy(false);
      setRows([{ id: 0, path: '', state: 'refused', message: e instanceof Error ? e.message : String(e) }]);
      return;
    }
    setBusy(false);
    if (kept > 0 || uploadId) onUploaded(id);
    else setEmptyId(id);
  };

  const drop = async (e: DragEvent) => {
    e.preventDefault();
    setOver(false);
    await send(await fromDrop(e.dataTransfer));
  };

  const tryAgain = () => {
    if (emptyId) remove.mutate(emptyId);
    setEmptyId(null);
    setRows([]);
  };

  const sending = busy && rows.length > 0 && rows.every((r) => r.state !== 'waiting');

  return (
    <section className="flex flex-col gap-4" data-testid="game-drop">
      <div className="flex flex-col gap-2">
        <h1 className="text-2xl font-semibold text-fg">{G_DROP_TITLE}</h1>
        <p className="text-muted">{G_DROP_LEAD}</p>
      </div>
      <div
        role="group"
        aria-label={G_DROP_TITLE}
        className={`flex flex-col items-center gap-3 rounded-card border-2 border-dashed p-6 text-center ${over ? 'border-brand bg-brand/5' : 'border-line'}`}
        data-testid="game-drop-zone"
        onDragOver={(e) => {
          e.preventDefault();
          setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => void drop(e)}
      >
        <Upload aria-hidden className="size-8 text-subtle" />
        <input
          ref={files}
          type="file"
          multiple
          accept={GAME_UPLOAD_ACCEPT}
          className="sr-only"
          data-testid="game-file-input"
          aria-label={G_CHOOSE_FILES}
          onChange={(e) => {
            void send(fromInput(e.target.files ?? []));
            e.target.value = '';
          }}
        />
        <input
          ref={folder}
          type="file"
          multiple
          className="sr-only"
          data-testid="game-folder-input"
          aria-label={G_CHOOSE_FOLDER}
          {...{ webkitdirectory: '' }}
          onChange={(e) => {
            void send(fromInput(e.target.files ?? []));
            e.target.value = '';
          }}
        />
        <div className="flex flex-col gap-2 sm:flex-row">
          <Button
            variant="primary"
            disabled={busy}
            onClick={() => files.current?.click()}
            data-testid="game-choose-files"
          >
            {G_CHOOSE_FILES}
          </Button>
          {/* A phone browser cannot pick folders. The wrapper hides the button:
              on the button itself "hidden" loses to the inline-flex of Button. */}
          <div className="hidden sm:flex" data-testid="game-choose-folder-wrap">
            <Button
              variant="secondary"
              disabled={busy}
              onClick={() => folder.current?.click()}
              data-testid="game-choose-folder"
            >
              {G_CHOOSE_FOLDER}
            </Button>
          </div>
        </div>
      </div>
      <p className="text-sm text-muted sm:hidden" data-testid="game-phone-help">
        {G_PHONE_HELP}
      </p>
      {rows.length > 0 && (
        <ul className="flex flex-col gap-1" data-testid="game-file-rows">
          {rows.map((r) => (
            <li
              key={r.id}
              className="flex flex-col gap-0.5 rounded border border-line px-3 py-2 text-sm"
              data-testid="game-file-row"
              data-state={r.state}
            >
              <span className="flex justify-between gap-2">
                <span className="break-all text-fg">{r.path}</span>
                <span className="shrink-0 text-subtle">{G_STATE[r.state]}</span>
              </span>
              {r.message && <span className="text-danger">{r.message}</span>}
            </li>
          ))}
        </ul>
      )}
      {sending && <Spinner label={G_LOOKING} inline />}
      {emptyId && (
        <div className="flex flex-col gap-2" data-testid="game-nothing-kept">
          <p className="text-fg">{G_NOTHING_KEPT}</p>
          <div>
            <Button variant="secondary" onClick={tryAgain} data-testid="game-try-again">
              {G_TRY_AGAIN}
            </Button>
          </div>
        </div>
      )}
      <div>
        <Button variant="ghost" onClick={onBack} disabled={busy} data-testid="game-back">
          {G_BACK}
        </Button>
      </div>
    </section>
  );
}
