import {
  DEFAULT_DISK_STOP_GB,
  DEFAULT_DISK_WARN_GB,
  formatDiskGb,
  validateDiskLimitsGb,
  type WorkstationDto,
} from '@aom/shared';
import { type FormEvent, useState } from 'react';
import { useSetDiskLimits } from '../../api/queries/workstations.ts';
import { Button, ErrorBox, TextInput, useToast } from '../ui.tsx';

const gb = (n: number | null) => (n === null ? '?' : formatDiskGb(n));

/**
 * Low disk space on a workstation: while its runner starts no new shift, a banner with the free space and the stop
 * limit; below the warning limit a quiet line. Unknown (offline, an older runner) shows nothing: it is never low.
 */
export function DiskSpaceStatus({ w }: { w: WorkstationDto }) {
  const d = w.disk;
  if (!d) return null;
  if (d.state === 'paused')
    return (
      <p role="status" className="mt-1 text-xs text-warning" data-testid="workstation-disk-paused">
        Not starting new shifts: low disk space. {gb(d.freeBytes)} free, stop limit {gb(d.stopBytes)}. Running
        shifts go on; shifts start again by themselves at {gb(d.resumeBytes)}.
      </p>
    );
  if (d.state === 'warning')
    return (
      <p className="mt-1 text-xs text-muted" data-testid="workstation-disk-warning">
        Low disk space: {gb(d.freeBytes)} free, warning limit {gb(d.warnBytes)}.
      </p>
    );
  return null;
}

/** The owner's low-disk limits (GB): empty uses the default. Checked here with the server's own rule and messages. */
export function DiskLimits({ w }: { w: WorkstationDto }) {
  const d = w.disk;
  const toast = useToast();
  const set = useSetDiskLimits(w.id);
  const [warn, setWarn] = useState(d?.setting.warnGb != null ? String(d.setting.warnGb) : '');
  const [stop, setStop] = useState(d?.setting.stopGb != null ? String(d.setting.stopGb) : '');
  const [err, setErr] = useState('');
  if (!d) return null;

  const parse = (v: string): number | null | 'bad' => {
    const t = v.trim();
    if (t === '') return null;
    const n = Number(t);
    return Number.isFinite(n) ? n : 'bad';
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const warnGb = parse(warn);
    const stopGb = parse(stop);
    if (warnGb === 'bad' || stopGb === 'bad') return setErr('Limits must be numbers of at least 1 GB.');
    const problem = validateDiskLimitsGb(warnGb ?? DEFAULT_DISK_WARN_GB, stopGb ?? DEFAULT_DISK_STOP_GB);
    if (problem) return setErr(problem);
    setErr('');
    set.mutate({ warnGb, stopGb }, { onSuccess: () => toast.success('Disk limits saved') });
  };

  return (
    <form
      onSubmit={submit}
      aria-label={`Disk limits of ${w.name}`}
      className="mt-3 flex flex-col gap-2"
      noValidate
      data-testid="computer-disk-limits"
    >
      <div className="flex flex-wrap items-end gap-2">
        <div className="w-36">
          <TextInput
            label="Warn below (GB)"
            inputMode="decimal"
            placeholder={String(DEFAULT_DISK_WARN_GB)}
            value={warn}
            onChange={(e) => setWarn(e.target.value)}
          />
        </div>
        <div className="w-36">
          <TextInput
            label="Stop below (GB)"
            inputMode="decimal"
            placeholder={String(DEFAULT_DISK_STOP_GB)}
            value={stop}
            onChange={(e) => setStop(e.target.value)}
          />
        </div>
        <Button type="submit" variant="primary" loading={set.isPending}>
          Save
        </Button>
        <Button
          type="button"
          onClick={() => {
            setWarn('');
            setStop('');
            setErr('');
            set.mutate(
              { warnGb: null, stopGb: null },
              { onSuccess: () => toast.success('Disk limits reset') },
            );
          }}
        >
          Use defaults
        </Button>
      </div>
      {err && (
        <p role="alert" className="text-xs text-danger" data-testid="computer-disk-limits-error">
          {err}
        </p>
      )}
      {set.error && <ErrorBox error={set.error} />}
      {d.supported === false && (
        <p className="text-xs text-warning">Update the Guildwise app on this computer to use disk limits.</p>
      )}
    </form>
  );
}
