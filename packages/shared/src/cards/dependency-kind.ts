import { z } from 'zod';

/**
 * The kind of an order between two cards. `code`: the dependent card needs the other card's code, so it waits for it to
 * land at every stage except planning and design (the rule before kinds existed). `order`: it only has to land after the
 * other card; it is designed, built, reviewed and tested at once and waits before Finalize. A missing kind means `code`.
 */
export const DependencyKind = z.enum(['code', 'order']);
export type DependencyKind = z.infer<typeof DependencyKind>;

export const DEFAULT_DEPENDENCY_KIND: DependencyKind = 'code';

export const DEPENDENCY_KIND_LABEL: Record<DependencyKind, string> = {
  code: 'needs the code',
  order: 'only the order',
};

/** The kind of a dependency, with anything missing or unknown read as `code` (the safe default). */
export function dependencyKindOf(kind: unknown): DependencyKind {
  return kind === 'order' ? 'order' : DEFAULT_DEPENDENCY_KIND;
}
