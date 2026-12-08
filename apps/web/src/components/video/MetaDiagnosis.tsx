import type { MetaDiagnosis as MetaDiagnosisData } from '@aom/shared';

/** What Meta answered when it refused a video, as plain text (no hover needed, so it reads the same on touch). */
export function MetaDiagnosis({ diagnosis: d, network }: { diagnosis: MetaDiagnosisData; network: string }) {
  const rows: Array<[string, string | number | null | undefined]> = [
    ['Stage', d.stage],
    ['HTTP status', d.httpStatus],
    ['Error type', d.errorType],
    ['Error code', d.errorCode],
    ['Message', d.message],
    ['Trace id', d.fbtraceId],
    ['Container status code', d.container?.statusCode],
    ['Container status', d.container?.status],
  ];
  return (
    <details className="mt-1 text-xs" data-testid="meta-diagnosis">
      <summary className="cursor-pointer">{network}: Meta's answer</summary>
      <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-2">
        {rows
          .filter(([, v]) => v !== null && v !== undefined && v !== '')
          .map(([k, v]) => (
            <div key={k} className="contents">
              <dt className="font-medium">{k}</dt>
              <dd className="break-all">{String(v)}</dd>
            </div>
          ))}
      </dl>
      {d.body && <pre className="mt-1 whitespace-pre-wrap break-all text-xs">{d.body}</pre>}
    </details>
  );
}
