import { oneShotServiceNames } from '@aom/shared';
import type { Answers, Stack } from './answers.ts';

/**
 * This computer: the other services of the compose file that are started when they are not running (a proxy next to
 * the app). Default: every service that is not under a profile and does not run once and stop (a migration or init
 * job: `restart: "no"`, or waited for until it completes). They are never rebuilt or recreated. A ticked one-time service
 * is a job: it runs once for each new version, before the app of that version starts.
 */
export function CompanionServices({
  answers,
  set,
  stack,
}: {
  answers: Answers;
  set: (p: Partial<Answers>) => void;
  stack: Stack | undefined;
}) {
  const others = (stack?.services ?? []).filter((s) => s.name !== answers.appService);
  const chosen = answers.companions;
  for (const n of chosen ?? [])
    if (!others.some((s) => s.name === n)) others.push({ name: n } as (typeof others)[number]);
  if (others.length === 0) return null;
  // from every service of the file: the app itself is often the one that waits for a one-time service
  const oneShot = oneShotServiceNames(stack?.services ?? []);
  const isOn = (name: string, profiled: boolean) =>
    chosen ? chosen.includes(name) : !profiled && !oneShot.has(name);
  const toggle = (name: string, on: boolean) => {
    const now = others
      .filter((s) => (s.name === name ? on : isOn(s.name, !!s.profiles?.length)))
      .map((s) => s.name);
    set({ companions: now });
  };
  return (
    <div className="flex flex-col gap-2" data-testid="companion-services">
      <span className="text-sm font-medium text-fg">Other services this computer starts</span>
      <p className="text-sm text-fg-muted">
        Services that keep running are started when they are not running, after the app is up (never rebuilt,
        never restarted). Services that belong to a profile are not started unless you tick them. Services
        that run once and stop (restart "no", or waited for until they complete) never run unless you tick
        them; a ticked one runs before the app, once for each new version.
      </p>
      {others.map((s) => {
        const profiled = !!s.profiles?.length;
        const once = oneShot.has(s.name);
        const hintId = `companion-hint-${s.name}`;
        return (
          <div key={s.name} className="flex flex-col">
            <label className="flex min-h-11 items-center gap-2 text-sm">
              <input
                type="checkbox"
                className="size-4"
                checked={isOn(s.name, profiled)}
                onChange={(e) => toggle(s.name, e.target.checked)}
                data-testid={`companion-${s.name}`}
                aria-describedby={once ? hintId : undefined}
              />
              <span>
                {s.name}
                {profiled ? ' (under a profile)' : ''}
                {once ? ' (runs once)' : ''}
              </span>
            </label>
            {once ? (
              <span id={hintId} className="pl-6 text-xs text-fg-muted" data-testid={hintId}>
                Runs once on each new version, before the app starts. If it fails, the update stops and the
                current version keeps running.
              </span>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
