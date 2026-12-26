import { type InstallerStep, OFFICE_TEXT, WIN_SETUP_TEXT } from '@aom/shared';

/**
 * What Windows setup in the desktop app reported, shown on the download page that follows it (read-only: the buttons
 * are in the app): fr-09 with the model, fr-10, or the fr-05 restart callout. Nothing for any other step.
 */
export function DesktopSetupNotice({ steps }: { steps: readonly InstallerStep[] }) {
  const last = [...steps].reverse().find((s) => s.step === 'linux-feature');
  if (!last || last.status !== 'needs_you') return null;
  const box =
    'flex flex-col gap-1 rounded-control border border-warning-fill bg-warning-soft px-3 py-2 text-sm text-warning-soft-fg';
  if (last.restart)
    return (
      <div className={box} role="status" data-testid="desktop-restart">
        <strong>{WIN_SETUP_TEXT.restart.title}</strong>
        <span>{WIN_SETUP_TEXT.restart.body}</span>
      </div>
    );
  if (last.reason === 'virtualization_off')
    return (
      <div className={box} role="status" data-testid="desktop-virtualization-off">
        <strong>{OFFICE_TEXT.virtualization.title}</strong>
        <span>
          {OFFICE_TEXT.virtualization.body}
          {last.model ? ` ${WIN_SETUP_TEXT.virtualization.foundModel(last.model)}` : ''}
        </span>
      </div>
    );
  if (last.reason === 'no_admin')
    return (
      <div className={box} role="status" data-testid="desktop-no-admin">
        <strong>{OFFICE_TEXT.noAdmin.title}</strong>
        <span>{OFFICE_TEXT.noAdmin.body}</span>
      </div>
    );
  return null;
}
