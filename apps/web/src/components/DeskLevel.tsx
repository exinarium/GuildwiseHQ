import {
  DESK_LEVEL_LABEL,
  DESK_LEVEL_TEXT,
  type DeskItemDto,
  DeskLevel,
  type DeskLevel as DeskLevelValue,
} from '@aom/shared';
import { Fingerprint, Watch } from 'lucide-react';
import { Badge } from './ui.tsx';

export interface DeskLevelView {
  level: DeskLevelValue;
  label: string;
  text: string;
}

/**
 * The level the server worked out for an item, and its sentence. The web never classifies: an item without a level
 * (or with one it cannot read) is shown as needing a passkey, with the "could not tell" sentence.
 */
export function deskLevelView(item: Pick<DeskItemDto, 'level' | 'levelText'>): DeskLevelView {
  const parsed = DeskLevel.safeParse(item.level);
  const text = typeof item.levelText === 'string' ? item.levelText.trim() : '';
  if (!parsed.success || !text)
    return { level: 'passkey', label: DESK_LEVEL_LABEL.passkey, text: DESK_LEVEL_TEXT.unreadable };
  return { level: parsed.data, label: DESK_LEVEL_LABEL[parsed.data], text };
}

function LevelIcon({ level }: { level: DeskLevelValue }) {
  return level === 'routine' ? <Watch aria-hidden="true" /> : <Fingerprint aria-hidden="true" />;
}

/** The item footer: the level chip, then the sentence that says why. */
export function DeskLevelLine({ item }: { item: Pick<DeskItemDto, 'level' | 'levelText'> }) {
  const v = deskLevelView(item);
  return (
    <div className="mt-3 flex flex-wrap items-center gap-x-2 gap-y-1 border-t border-line pt-3">
      <span data-testid="desk-level" data-level={v.level}>
        <Badge tone={v.level === 'routine' ? 'success' : 'warning'} icon={<LevelIcon level={v.level} />}>
          {v.label}
        </Badge>
      </span>
      <span data-testid="desk-level-text" className="min-w-0 text-xs [overflow-wrap:anywhere] text-muted">
        {v.text}
      </span>
    </div>
  );
}

/** The small level icon of a list row; its label is the level. */
export function DeskLevelIcon({ item }: { item: Pick<DeskItemDto, 'level' | 'levelText'> }) {
  const v = deskLevelView(item);
  return (
    <span
      data-testid="desk-level-icon"
      data-level={v.level}
      role="img"
      aria-label={v.label}
      title={v.label}
      className={
        v.level === 'routine'
          ? 'inline-flex text-subtle [&>svg]:size-4'
          : 'inline-flex text-warning [&>svg]:size-4'
      }
    >
      <LevelIcon level={v.level} />
    </span>
  );
}
