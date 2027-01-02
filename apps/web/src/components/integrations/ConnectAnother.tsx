import type { IntegrationKind } from '@aom/shared';
import { useState } from 'react';
import type { PageCtx } from '../../lib/integrations.ts';
import { Button } from '../ui.tsx';
import { ConnectDialog } from './ConnectDialog.tsx';

/** "Connect another <host or organization>" for a kind that has instances. */
export function ConnectAnother({ ctx, kind }: { ctx: PageCtx; kind: IntegrationKind }) {
  const [open, setOpen] = useState(false);
  if (typeof kind.instances !== 'object') return null;
  return (
    <>
      <Button
        size="sm"
        variant="ghost"
        onClick={() => setOpen(true)}
        data-testid={`connect-another-${kind.id}`}
      >
        Connect another {kind.instances.label.toLowerCase()}
      </Button>
      {open && <ConnectDialog open={open} onOpenChange={setOpen} ctx={ctx} kind={kind} instance={null} />}
    </>
  );
}
