import { CEO_NAME_MAX } from '@aom/shared';
import { useState } from 'react';
import { errorMessage } from '../../api/client.ts';
import { useRenameCeo } from '../../api/queries/ceo.ts';
import { Button, Dialog, TextInput } from '../ui.tsx';
import {
  RENAME,
  RENAME_CANCEL,
  RENAME_LABEL,
  RENAME_SAVE,
  RENAME_TEXT,
  renameTitle,
} from './words.ts';

/** The owner's "Rename" for the CEO: a small dialog with the name, the server's plain error shown in it. */
export function RenameCeo({ name }: { name: string }) {
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState(name);
  const rename = useRenameCeo();
  const trimmed = value.trim();

  const change = (o: boolean) => {
    setOpen(o);
    if (o) {
      setValue(name);
      rename.reset();
    }
  };
  const save = () => {
    if (!trimmed) return;
    rename.mutate({ name: value }, { onSuccess: () => setOpen(false) });
  };

  return (
    <>
      <Button onClick={() => change(true)} data-testid="team-ceo-rename">
        {RENAME}
      </Button>
      <Dialog
        open={open}
        onOpenChange={change}
        title={renameTitle(name)}
        description={RENAME_TEXT}
        footer={
          <>
            <Button onClick={() => setOpen(false)}>{RENAME_CANCEL}</Button>
            <Button
              variant="primary"
              onClick={save}
              disabled={!trimmed || rename.isPending}
              data-testid="team-ceo-rename-save"
            >
              {RENAME_SAVE}
            </Button>
          </>
        }
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            save();
          }}
        >
          <TextInput
            label={RENAME_LABEL}
            value={value}
            maxLength={CEO_NAME_MAX}
            onChange={(e) => setValue(e.target.value)}
            error={rename.isError ? errorMessage(rename.error) : undefined}
            data-testid="team-ceo-rename-input"
            autoFocus
          />
        </form>
      </Dialog>
    </>
  );
}
