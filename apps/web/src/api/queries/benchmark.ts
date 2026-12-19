import {
  type BuilderBenchmarkQuery,
  type BuilderBenchmarkReport,
  BuilderBenchmarkReportSchema,
} from '@aom/shared';
import { useQuery } from '@tanstack/react-query';
import { get, qs } from '../client.ts';

/** The builder benchmark (Owner and Admin, read only). */
export function useBuilderBenchmark(q: BuilderBenchmarkQuery) {
  return useQuery({
    queryKey: ['costs', 'benchmark', q.from ?? '', q.to ?? '', q.projectId ?? '', q.riskTier ?? ''],
    queryFn: () =>
      get(`/costs/benchmark${qs({ ...q })}`, BuilderBenchmarkReportSchema) as Promise<BuilderBenchmarkReport>,
  });
}

/** The export link of the same filters. */
export const builderBenchmarkCsvUrl = (q: BuilderBenchmarkQuery): string =>
  `/api/costs/benchmark/export.csv${qs({ ...q })}`;
