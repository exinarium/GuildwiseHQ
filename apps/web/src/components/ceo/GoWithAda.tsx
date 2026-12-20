import {
  type DeskItemDto,
  GO_WITH_ADA_LABEL,
  type RecommendedChoice,
  recommendedChoiceOf,
} from '@aom/shared';
import { Button } from '../ui.tsx';

/**
 * The choice "Go with Ada's recommendation" stands for on this item, or null: the item still waits, the person may
 * decide it, and Ada's recommendation maps to one of the item's own choices (the server's reading, re-checked here).
 */
export function goWithAdaChoice(item: DeskItemDto): RecommendedChoice | null {
  const r = item.ceo?.recommendation;
  if (!r || item.status !== 'open' || !item.canAnswer) return null;
  return recommendedChoiceOf(item.subkind, { option: r.option, text: r.text }) ?? null;
}

/** One tap to do what Ada recommended; it runs the same handler as the matching normal button. */
export function GoWithAdaButton({
  onGo,
  loading,
  disabled,
  className,
}: {
  onGo: () => void;
  loading?: boolean | undefined;
  disabled?: boolean | undefined;
  className?: string | undefined;
}) {
  return (
    <Button
      variant="primary"
      className={className}
      loading={loading ?? false}
      disabled={disabled ?? false}
      onClick={onGo}
      data-testid="desk-go-with-ada"
    >
      {GO_WITH_ADA_LABEL}
    </Button>
  );
}
