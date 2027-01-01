import type { JourneyWarning } from '../../api/queries/journeys.ts';
import { Callout } from '../ui.tsx';

export const UPLOAD_SCAN_OFF_TEXT =
  'This journey asks for a virus check of uploaded files, but the computer that keeps the files does not have it turned on.';

/** The journey-level choice: uploaded files must be checked for viruses (a warning shows when the scanner is off). */
export function UploadScanSetting({
  checked,
  disabled,
  onChange,
}: {
  checked: boolean;
  disabled?: boolean | undefined;
  onChange: (on: boolean) => void;
}) {
  return (
    <label className="flex items-center gap-2 text-sm">
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        data-testid="journey-requires-upload-scan"
        onChange={(e) => onChange(e.target.checked)}
      />
      Uploaded files must be checked for viruses
    </label>
  );
}

/** Shown in the designer and on a run when the journey needs the virus check and it is off. */
export function UploadScanWarning({ warnings }: { warnings: readonly JourneyWarning[] }) {
  if (!warnings.some((w) => w.code === 'upload_scan_off')) return null;
  return (
    <Callout tone="warning" className="mb-4" role="status">
      <span data-testid="upload-scan-off">{UPLOAD_SCAN_OFF_TEXT}</span>
    </Callout>
  );
}
