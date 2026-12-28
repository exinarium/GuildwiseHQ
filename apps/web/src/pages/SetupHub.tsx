import { useEffect, useRef } from 'react';
import { Navigate } from 'react-router';
import { useMarkSetupStartSeen, useSetupChecklist } from '../api/queries/setup.ts';
import { HubStepRow } from '../components/setup/HubStepRow.tsx';
import { HUB_COPY, hubLead } from '../components/setup/hubCopy.ts';
import { SetupFrame } from '../components/setup/SetupFrame.tsx';
import { ButtonLink, ErrorBox, PageSkeleton } from '../components/ui.tsx';
import { detectOs } from '../lib/installer-guide.ts';
import { usePageTitle } from '../lib/usePageTitle.ts';

/**
 * `/start`: the setup hub. Four steps (computer, AI, code, first project) and the optional phone and watch. The state
 * is the server's, so leaving and coming back resumes at the first step not done (`resumeAt`); the page follows live
 * events and polls while a step is under way.
 */
export function SetupHub() {
  usePageTitle('Setup');
  const q = useSetupChecklist(true, { live: true });
  const hub = q.data?.hub;
  const currentRef = useRef<HTMLAnchorElement>(null);
  const resumeAt = hub?.resumeAt ?? null;
  // Resume: bring the step to carry on with into view and focus, once per resume step.
  useEffect(() => {
    if (!resumeAt) return;
    const el = currentRef.current;
    if (!el) return;
    el.focus({ preventScroll: true });
    el.scrollIntoView?.({ block: 'nearest' });
  }, [resumeAt]);
  // The setup opens by itself only once per person: say so as soon as the hub shows while `/` would send them here.
  const markSeen = useMarkSetupStartSeen();
  const marked = useRef(false);
  const landOnStart = hub?.landOnStart === true;
  useEffect(() => {
    if (!landOnStart || marked.current) return;
    marked.current = true;
    markSeen.mutate();
  }, [landOnStart, markSeen]);

  if (q.isPending)
    return (
      <SetupFrame>
        <PageSkeleton label="Loading setup" />
      </SetupFrame>
    );
  if (q.isError)
    return (
      <SetupFrame>
        <ErrorBox error={q.error} onRetry={() => void q.refetch()} />
      </SetupFrame>
    );
  if (!hub) return <Navigate to="/" replace />;

  const required = hub.steps.filter((s) => s.id !== 'devices' && s.id !== 'involvement');
  const unnumbered = hub.steps.filter((s) => s.id === 'involvement' || s.id === 'devices');
  const done = hub.allRequiredDone;
  return (
    <SetupFrame>
      <div data-testid="setup-hub" data-all-done={done ? 'true' : 'false'}>
        <h1 className="text-2xl font-semibold tracking-tight text-fg">
          {done ? HUB_COPY.doneHeading : HUB_COPY.heading}
        </h1>
        <p className="mt-1 text-base text-muted">
          {done ? HUB_COPY.doneLead : hubLead(hub.desktopSystems, detectOs(navigator))}
        </p>
        <ol className="mt-6 space-y-3" aria-label="Setup steps">
          {required.map((s, i) => (
            <HubStepRow
              key={s.id}
              ref={s.id === resumeAt ? currentRef : undefined}
              step={s}
              number={i + 1}
              current={s.id === resumeAt}
            />
          ))}
        </ol>
        {unnumbered.length > 0 && (
          <ul className="mt-3 space-y-3">
            {unnumbered.map((s) => (
              <HubStepRow
                key={s.id}
                ref={s.id === resumeAt ? currentRef : undefined}
                step={s}
                number={null}
                current={s.id === resumeAt}
              />
            ))}
          </ul>
        )}
        {/* The person can leave at any step: Home then shows "Finish setting up" until the four are done. */}
        <div className="mt-6">
          <ButtonLink to="/home" variant={done ? 'primary' : 'link'} data-testid="hub-go-home">
            {HUB_COPY.goHome}
          </ButtonLink>
        </div>
        <section
          aria-labelledby="hub-installed-h"
          className="mt-8 rounded-card border border-line bg-surface p-4"
        >
          <h2 id="hub-installed-h" className="font-semibold text-fg">
            {HUB_COPY.installedTitle}
          </h2>
          <dl className="mt-3 grid gap-3 sm:grid-cols-3">
            {HUB_COPY.installed.map((r) => (
              <div key={r.term}>
                <dt className="text-sm font-medium text-fg">{r.term}</dt>
                <dd className="mt-0.5 text-sm text-muted">{r.text}</dd>
              </div>
            ))}
          </dl>
        </section>
      </div>
    </SetupFrame>
  );
}
