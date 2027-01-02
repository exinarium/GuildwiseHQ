import type { PushDevice, PushPreferences, SignInPasskey, WristPolicy } from '@aom/shared';
import { Laptop, Smartphone, Watch } from 'lucide-react';
import { useState } from 'react';
import { errorMessage } from '../../api/client.ts';
import {
  useAnswerSetting,
  useInvalidatePushDevices,
  usePushDevices,
  usePushPreferences,
  useRemoveSignInPasskey,
  useSaveAnswerSetting,
  useSavePushPreferences,
  useSendPushTest,
} from '../../api/queries/push.ts';
import {
  Badge,
  Button,
  ButtonLink,
  cx,
  ErrorBox,
  PageHeader,
  PageSkeleton,
  Panel,
  useToast,
} from '../../components/ui.tsx';
import { usePushSubscription } from '../../hooks/usePushSubscription.ts';
import { DEVICE_WORDS as W } from '../../lib/device-words.ts';
import { removeDevice } from '../../lib/push.ts';
import { PhoneApp } from './PhoneApp.tsx';
import { WatchAnswers } from './WatchAnswers.tsx';

const day = (iso: string) => new Date(iso).toLocaleDateString();

/** The decide line of a device (s-08). */
export function mayDecideLine(d: Pick<PushDevice, 'mayDecide' | 'kind' | 'passkey'>): string {
  if (d.mayDecide === 'everything') return W.mayDecide.everythingComputer;
  if (d.passkey) return d.mayDecide === 'nothing' ? W.signInPasskeyNothing : W.signInPasskeyRoutine;
  return d.mayDecide === 'nothing' ? W.mayDecideNothing : W.mayDecide.routine;
}

/** Settings > Phones and watches (s-08): where decisions reach the person, and what each device may decide. */
export function Devices() {
  const devices = usePushDevices();
  const refresh = useInvalidatePushDevices();
  const push = usePushSubscription();
  const toast = useToast();
  const [removing, setRemoving] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  const remove = async (d: PushDevice) => {
    setRemoving(d.id);
    setProblem(null);
    try {
      await removeDevice(d.id, d.endpoint);
      await push.refresh();
      await refresh();
      toast.success('Device removed');
    } catch (e) {
      setProblem(errorMessage(e));
    } finally {
      setRemoving(null);
    }
  };

  const list = devices.data?.devices ?? [];
  return (
    <div className="mx-auto max-w-3xl" data-testid="devices-page">
      <PageHeader
        title={W.title}
        sub={W.sub}
        back={{ to: '/settings', label: 'Settings' }}
        actions={
          <ButtonLink to="/start/devices" variant="primary" data-testid="devices-add">
            {W.addDevice}
          </ButtonLink>
        }
      />
      {devices.isPending ? (
        <PageSkeleton label="Loading your devices" panels={2} />
      ) : devices.isError ? (
        <div data-testid="devices-failed">
          <p className="mb-2 text-base text-fg">{W.listFailed}</p>
          <ErrorBox error={devices.error} onRetry={() => void devices.refetch()} />
        </div>
      ) : (
        <div className="space-y-4">
          <Panel padding="none">
            {list.length === 0 ? (
              <EmptyRows />
            ) : (
              <ul className="divide-y divide-line" data-testid="devices-list">
                {list.map((d) => (
                  <DeviceRows key={d.id} d={d} removing={removing === d.id} onRemove={() => remove(d)} />
                ))}
              </ul>
            )}
          </Panel>
          {(devices.data?.signInPasskeys.length ?? 0) > 0 && (
            <SignInPasskeys passkeys={devices.data?.signInPasskeys ?? []} onProblem={setProblem} />
          )}
          {problem && (
            <p role="alert" className="text-sm text-danger">
              {problem}
            </p>
          )}
          <WatchAnswers keys={devices.data?.watchKeys ?? []} devices={list} />
          <PhoneApp />
          {list.some((d) => d.kind !== 'computer') && <WristPolicyCard />}
          <QuietHoursCard />
          <SendTest devices={list} />
        </div>
      )}
    </div>
  );
}

const kindIcon = (kind: PushDevice['kind']) => (kind === 'computer' ? Laptop : Smartphone);

function DeviceRows({ d, removing, onRemove }: { d: PushDevice; removing: boolean; onRemove: () => void }) {
  const Icon = kindIcon(d.kind);
  const used = d.lastSuccessAt ? ` · ${W.lastUsed(day(d.lastSuccessAt))}` : '';
  return (
    <>
      <li className="flex items-center gap-3 px-4 py-3" data-testid={`device-${d.id}`}>
        <Icon aria-hidden="true" className="size-5 shrink-0 text-muted" />
        <div className="min-w-0 flex-1">
          <p className="truncate text-base text-fg">{d.label}</p>
          <p className="text-sm text-muted" data-testid="device-may-decide">
            {mayDecideLine(d)}
          </p>
          <p className="text-sm text-muted">
            {W.added(day(d.createdAt))}
            {used}
          </p>
        </div>
        {d.failureCount === 0 ? (
          <Badge tone="success">{W.active}</Badge>
        ) : (
          <Badge tone="warning">{W.unreachable(d.failureCount)}</Badge>
        )}
        <Button size="sm" aria-label={`${W.remove} ${d.label}`} loading={removing} onClick={onRemove}>
          {W.remove}
        </Button>
      </li>
      {d.watch === 'wear_os' && (
        <li className="flex items-center gap-3 px-4 py-3" data-testid={`device-${d.id}-watch`}>
          <Watch aria-hidden="true" className="size-5 shrink-0 text-muted" />
          <div className="min-w-0 flex-1">
            <p className="truncate text-base text-fg">{W.wearOsWatch}</p>
            <p className="text-sm text-muted">
              {d.mayDecide === 'nothing' ? W.mayDecideNothing : W.mayDecide.routine}
            </p>
          </div>
        </li>
      )}
    </>
  );
}

/**
 * Sign-in passkeys that no device in the list carries (a phone that signed in but never allowed notifications, or whose
 * notifications another account took over). Not drawn: listed so a passkey that can still sign in is never hidden.
 */
function SignInPasskeys({
  passkeys,
  onProblem,
}: {
  passkeys: SignInPasskey[];
  onProblem: (p: string | null) => void;
}) {
  const remove = useRemoveSignInPasskey();
  const toast = useToast();
  return (
    <Panel title={W.signInOnlyTitle} padding="none" data-testid="sign-in-passkeys">
      <ul className="divide-y divide-line">
        {passkeys.map((k) => (
          <li
            key={k.id}
            className="flex items-center gap-3 px-4 py-3"
            data-testid={`sign-in-passkey-${k.id}`}
          >
            <Smartphone aria-hidden="true" className="size-5 shrink-0 text-muted" />
            <div className="min-w-0 flex-1">
              <p className="truncate text-base text-fg">{k.name}</p>
              <p className="text-sm text-muted">{W.signInOnlyLine}</p>
              <p className="text-sm text-muted">
                {W.added(day(k.createdAt))}
                {k.lastUsedAt ? ` · ${W.lastUsed(day(k.lastUsedAt))}` : ''}
              </p>
            </div>
            <Button
              size="sm"
              aria-label={`${W.remove} ${k.name}`}
              loading={remove.isPending && remove.variables === k.id}
              onClick={() => {
                onProblem(null);
                remove.mutate(k.id, {
                  onSuccess: () => toast.success('Device removed'),
                  onError: (e) => onProblem(errorMessage(e)),
                });
              }}
            >
              {W.remove}
            </Button>
          </li>
        ))}
      </ul>
    </Panel>
  );
}

/** The drawn empty rows: computer, phone and watch, each "Not added". */
function EmptyRows() {
  const rows = [
    { label: W.kinds.computer, Icon: Laptop },
    { label: W.kinds.phone, Icon: Smartphone },
    { label: W.kinds.watch, Icon: Watch },
  ];
  return (
    <ul className="divide-y divide-line" data-testid="devices-empty">
      {rows.map(({ label, Icon }) => (
        <li key={label} className="flex items-center gap-3 px-4 py-3">
          <Icon aria-hidden="true" className="size-5 shrink-0 text-muted" />
          <p className="flex-1 text-base text-fg">{label}</p>
          <span className="text-sm text-muted">{W.notAdded}</span>
          {label !== W.kinds.computer && (
            <ButtonLink size="sm" variant="secondary" to="/start/devices">
              {W.add}
            </ButtonLink>
          )}
        </li>
      ))}
    </ul>
  );
}

/** d-03: what a notification or a watch may decide. The same setting as "Answer from notifications". */
export function WristPolicyCard() {
  const setting = useAnswerSetting();
  const save = useSaveAnswerSetting();
  if (!setting.data) return null;
  const policy: WristPolicy = setting.data.wristPolicy;
  const choose = (p: WristPolicy) => save.mutate(p === 'routine');
  const option = (p: WristPolicy, title: string, hint: string, chip?: string) => (
    <label
      className={cx(
        'flex cursor-pointer items-start gap-3 rounded-card border p-3',
        policy === p ? 'border-brand' : 'border-line',
      )}
    >
      <input
        type="radio"
        name="wrist-policy"
        className="mt-1 size-4"
        data-testid={`wrist-${p}`}
        checked={policy === p}
        disabled={save.isPending}
        onChange={() => choose(p)}
      />
      <span>
        <span className="text-base font-medium text-fg">{title}</span>
        {chip && (
          <Badge tone="neutral" className="ml-2">
            {chip}
          </Badge>
        )}
        <span className="block text-sm text-muted">{hint}</span>
      </span>
    </label>
  );
  return (
    <Panel title={W.policyTitle} data-testid="wrist-policy">
      <div className="space-y-2">
        {option(
          'routine',
          W.routineTitle,
          W.routineHint,
          setting.data.explicit === null ? W.routineChip : undefined,
        )}
        {option('nothing', W.nothingTitle, W.nothingHint)}
      </div>
      <p className="mt-3 text-sm text-muted">{W.never}</p>
    </Panel>
  );
}

function QuietHoursCard() {
  const prefs = usePushPreferences();
  const save = useSavePushPreferences();
  const p = prefs.data;
  if (!p) return null;
  const setQuiet = (q: PushPreferences['quietHours']) => save.mutate({ quietHours: q, allOrgs: true });
  const time = (label: string, key: 'start' | 'end') => (
    <label className="text-sm text-muted">
      {label === 'start' ? W.from : W.to}
      <input
        type="time"
        aria-label={key === 'start' ? 'Quiet hours start' : 'Quiet hours end'}
        data-testid={`devices-quiet-${key}`}
        className="ml-2 h-11 rounded-control border border-control bg-surface px-2 text-base text-fg"
        value={p.quietHours[key]}
        onChange={(e) => e.target.value && setQuiet({ ...p.quietHours, [key]: e.target.value })}
      />
    </label>
  );
  return (
    <Panel data-testid="devices-quiet">
      <label className="flex items-start gap-3 text-base text-fg">
        <input
          type="checkbox"
          className="mt-0.5 size-5"
          data-testid="devices-quiet-enabled"
          checked={p.quietHours.enabled}
          disabled={save.isPending}
          onChange={(e) => setQuiet({ ...p.quietHours, enabled: e.target.checked })}
        />
        <span>
          {W.quietTitle}
          <span className="block text-sm text-muted">
            {W.quietSentence(p.quietHours.start, p.quietHours.end)}
          </span>
        </span>
      </label>
      {p.quietHours.enabled && (
        <div className="mt-3 flex flex-wrap items-center gap-3 pl-8">
          {time('start', 'start')}
          {time('end', 'end')}
        </div>
      )}
    </Panel>
  );
}

function SendTest({ devices }: { devices: PushDevice[] }) {
  const test = useSendPushTest();
  const toast = useToast();
  const [target, setTarget] = useState('');
  return (
    <div className="flex flex-wrap items-center gap-2">
      <select
        aria-label="Send the test to"
        data-testid="devices-test-target"
        className="h-11 rounded-control border border-control bg-surface px-2 text-base text-fg"
        value={target}
        onChange={(e) => setTarget(e.target.value)}
      >
        <option value="">{W.allDevices}</option>
        {devices.map((d) => (
          <option key={d.id} value={d.id}>
            {d.label}
          </option>
        ))}
      </select>
      <Button
        disabled={devices.length === 0 || test.isPending}
        loading={test.isPending}
        data-testid="devices-test"
        onClick={() =>
          test.mutate(target ? { deviceId: target } : undefined, {
            onSuccess: (r) => (r.sent > 0 ? toast.success(W.testSent(r.sent)) : toast.error(W.testFailed)),
            onError: () => toast.error(W.testFailed),
          })
        }
      >
        {W.sendTest}
      </Button>
    </div>
  );
}
