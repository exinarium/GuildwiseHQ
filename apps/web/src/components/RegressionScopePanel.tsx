import {
  NAME_TOO_LONG_TEXT,
  normalizeRegressionScope,
  type ProjectDetailResponse,
  planRegression,
  REGRESSION_CATALOG_LIMITS,
  REGRESSION_PART_LABEL,
  REGRESSION_SCOPE_DEFAULT,
  type RegressionScope,
  sameRegressionScope,
} from '@aom/shared';
import { useMemo, useState } from 'react';
import { useSetRegressionScope } from '../api/queries/projects.ts';
import { Button, ErrorBox, Panel } from './ui.tsx';

type Catalog = ProjectDetailResponse['regressionCatalogs'][number];

const eqi = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * "What the regression runs": the parts a regression or full-suite run executes (end-to-end areas, Docker journeys, hosted
 * build, unit suites, desktop app). The areas are listed from the repository by the last full-suite run. Defaults: all
 * end-to-end areas and Docker journeys on; hosted build, unit suites and desktop app off (CI runs those on every merge).
 */
export function RegressionScopePanel({
  projectId,
  project,
  catalogs,
  canChange,
}: {
  projectId: string;
  project: ProjectDetailResponse['project'];
  catalogs: Catalog[];
  canChange: boolean;
}) {
  const stored = project.regressionScope ?? REGRESSION_SCOPE_DEFAULT;
  const [scope, setScope] = useState<RegressionScope>(stored);
  // what the server holds: the last save's answer, until the project is fetched again
  const [saved, setSaved] = useState<RegressionScope>(stored);
  const save = useSetRegressionScope(projectId);
  const areas = catalogs.flatMap((c) => c.areas.filter((a) => !a.teardownOf));
  const of = (part: string) => areas.filter((a) => a.part === part);
  const setup = useMemo(() => {
    const plan = planRegression(
      scope,
      { areas: catalogs.flatMap((c) => c.areas) },
      { docker: { ok: true }, areas: {} },
    );
    return new Map(plan.report.ranAsSetup.map((s) => [s.name.toLowerCase(), s.neededBy]));
  }, [scope, catalogs]);
  const known = new Set(of('e2e').map((a) => a.name.toLowerCase()));
  const gone = scope.e2eAreasOff.filter((n) => !known.has(n.toLowerCase()));
  const changed = !sameRegressionScope(scope, saved);
  const dis = !canChange || save.isPending;
  const toggleArea = (name: string, on: boolean) =>
    setScope((s) => ({
      ...s,
      e2eAreasOff: on ? s.e2eAreasOff.filter((x) => !eqi(x, name)) : [...s.e2eAreasOff, name],
    }));
  const part = (key: 'docker' | 'hosted' | 'desktop') => (
    <div className="mt-3" data-testid={`scope-part-${key}`}>
      <label className="flex items-center gap-2 text-sm text-fg">
        <input
          type="checkbox"
          checked={scope[key]}
          disabled={dis}
          data-testid={`scope-${key}`}
          onChange={(e) => setScope((s) => ({ ...s, [key]: e.target.checked }))}
        />
        {REGRESSION_PART_LABEL[key]}
      </label>
      <p className="ml-6 text-xs text-muted">
        {of(key).length
          ? of(key)
              .map((a) =>
                a.nameTooLong
                  ? `${a.name} (name over ${REGRESSION_CATALOG_LIMITS.name} characters: not run)`
                  : a.name,
              )
              .join(', ')
          : 'none declared in this repository'}
        {key === 'desktop' && ' (the desktop unit suite is chosen in the unit suites of the project)'}
      </p>
    </div>
  );
  const lastCatalog = catalogs[0];

  return (
    <Panel>
      <h2 className="mb-3 text-lg font-semibold text-fg">What the regression runs</h2>
      <p className="mb-2 text-sm text-muted">
        Choose what a regression or full-suite run executes. The report names every part and area it left out,
        and why.
      </p>
      <label className="flex items-center gap-2 text-sm text-fg">
        <input
          type="checkbox"
          checked={scope.e2e}
          disabled={dis}
          data-testid="scope-e2e"
          onChange={(e) => setScope((s) => ({ ...s, e2e: e.target.checked }))}
        />
        {REGRESSION_PART_LABEL.e2e}
      </label>
      {scope.e2e && (
        <ul className="ml-6 mt-1 space-y-1" data-testid="scope-areas">
          {of('e2e').map((a) => {
            const off = scope.e2eAreasOff.some((x) => eqi(x, a.name));
            const needed = setup.get(a.name.toLowerCase());
            return (
              <li key={`${a.name}`} className="text-sm text-fg">
                <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={!off && !a.nameTooLong}
                    disabled={dis || a.nameTooLong}
                    data-testid={`scope-area-${a.name}`}
                    onChange={(e) => toggleArea(a.name, e.target.checked)}
                  />
                  {a.name}
                  {typeof a.tests === 'number' && (
                    <span className="text-xs text-subtle">{a.tests} tests</span>
                  )}
                </label>
                {a.nameTooLong && (
                  <span className="ml-6 text-xs text-warning" data-testid={`scope-too-long-${a.name}`}>
                    Not run: {NAME_TOO_LONG_TEXT}
                  </span>
                )}
                {off && needed && (
                  <span className="ml-6 text-xs text-warning" data-testid={`scope-setup-${a.name}`}>
                    runs anyway as setup for: {needed.join(', ')}
                  </span>
                )}
              </li>
            );
          })}
          {gone.map((n) => (
            <li key={n} className="text-sm text-muted" data-testid={`scope-gone-${n}`}>
              {n}: no longer in the repository{' '}
              <button type="button" className="underline" disabled={dis} onClick={() => toggleArea(n, true)}>
                remove
              </button>
            </li>
          ))}
        </ul>
      )}
      {part('docker')}
      {part('hosted')}
      <div className="mt-3">
        <label className="flex items-center gap-2 text-sm text-fg">
          <input
            type="checkbox"
            checked={scope.units}
            disabled={dis}
            data-testid="scope-units"
            onChange={(e) => setScope((s) => ({ ...s, units: e.target.checked }))}
          />
          {REGRESSION_PART_LABEL.units}
        </label>
        <p className="ml-6 text-xs text-muted">CI runs these on every merge.</p>
      </div>
      {part('desktop')}
      <p className="mt-3 text-xs text-subtle" data-testid="scope-listed">
        {lastCatalog
          ? `Listed from ${lastCatalog.repoName} at ${lastCatalog.commit.slice(0, 8)}, ${lastCatalog.listedAt.slice(0, 10)}.`
          : 'The list of areas appears after the first full-suite run. Until then all areas run.'}
        {project.regressionScopeChanged &&
          ` Last changed by ${project.regressionScopeChanged.byName}, ${project.regressionScopeChanged.at.slice(0, 10)}.`}
      </p>
      {!canChange && (
        <p className="mt-2 text-sm text-subtle" data-testid="scope-readonly">
          Only the project Owner and the organization's Owners and Admins can change this setting.
        </p>
      )}
      <div className="mt-3">
        <Button
          variant="secondary"
          loading={save.isPending}
          disabled={dis || !changed}
          data-testid="scope-save"
          onClick={() =>
            save.mutate(scope, {
              // show exactly what the server stored (normalized); a failed save keeps the edits
              onSuccess: (detail) => {
                const next = detail?.project
                  ? (detail.project.regressionScope ?? REGRESSION_SCOPE_DEFAULT)
                  : normalizeRegressionScope(scope);
                setScope(next);
                setSaved(next);
              },
            })
          }
        >
          Save
        </Button>
      </div>
      <ErrorBox error={save.error} />
    </Panel>
  );
}
