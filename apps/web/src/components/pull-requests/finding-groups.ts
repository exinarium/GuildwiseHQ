export type FindingKindName = 'defect' | 'criteria' | 'scope' | 'bloat' | 'test';

/** The order of the review summary on GitHub. */
export const FINDING_KIND_ORDER: readonly FindingKindName[] = [
  'defect',
  'criteria',
  'scope',
  'bloat',
  'test',
];

export const FINDING_KIND_LABEL: Record<FindingKindName, string> = {
  defect: 'Defects',
  criteria: 'Criteria',
  scope: 'Scope',
  bloat: 'Bloat',
  test: 'Tests',
};

type Groupable = {
  kind?: FindingKindName | undefined;
  secondOpinion?: boolean | undefined;
  status?: 'open' | 'fixed' | undefined;
};

export type FindingGroup<T> = {
  key: 'second_look' | FindingKindName | 'fixed';
  title: string;
  findings: T[];
};

/**
 * The findings in the order the review shows them: open findings worth a second look first, then the other open
 * findings by kind (defect, criteria, scope, bloat, test), then the ones a later round found fixed. Empty groups are
 * left out; the order inside a group is kept.
 */
export function groupFindings<T extends Groupable>(findings: readonly T[]): FindingGroup<T>[] {
  const open = findings.filter((f) => f.status !== 'fixed');
  const groups: FindingGroup<T>[] = [
    {
      key: 'second_look',
      title: 'Worth a second look',
      findings: open.filter((f) => f.secondOpinion === true),
    },
    ...FINDING_KIND_ORDER.map((kind) => ({
      key: kind,
      title: FINDING_KIND_LABEL[kind],
      findings: open.filter((f) => f.secondOpinion !== true && (f.kind ?? 'defect') === kind),
    })),
    { key: 'fixed', title: 'Fixed in a later round', findings: findings.filter((f) => f.status === 'fixed') },
  ];
  return groups.filter((g) => g.findings.length > 0);
}
