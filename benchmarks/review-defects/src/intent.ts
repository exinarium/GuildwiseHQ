import fs from 'node:fs';
import path from 'node:path';
import type { BenchmarkCase } from './manifest.ts';

/** A linked card as the reviewer sees it: what `card.md` says, nothing else. */
export interface ParsedCard {
  title: string;
  description: string;
  acceptanceCriteria: string[];
}

/** The intent context of a case: the PR body (pr.md) and the linked card (card.md). Visible material only. */
export interface CaseIntent {
  prBody: string | null;
  card: ParsedCard;
}

/**
 * Reads a card in the set's format: `# title`, a `## Description` section, and `## Acceptance criteria` with
 * `- [ ] ` items. Other sections are left out.
 */
export function parseCard(text: string): ParsedCard {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const title = (lines[0] ?? '').replace(/^#\s+/, '').trim();
  const section = (name: string): string[] => {
    const start = lines.indexOf(`## ${name}`);
    if (start < 0) return [];
    const rest = lines.slice(start + 1);
    const end = rest.findIndex((l) => l.startsWith('## '));
    return end < 0 ? rest : rest.slice(0, end);
  };
  const description = section('Description').join('\n').trim();
  const acceptanceCriteria = section('Acceptance criteria')
    .filter((l) => l.startsWith('- [ ] '))
    .map((l) => l.slice(6).trim())
    .filter((l) => l.length > 0);
  return { title, description, acceptanceCriteria };
}

/** The intent of a case, read only from its card and PR body files (never from a manifest field). */
export function intentOf(root: string, entry: Pick<BenchmarkCase, 'card' | 'pr'>): CaseIntent {
  const card = parseCard(fs.readFileSync(path.join(root, entry.card), 'utf8'));
  const prBody = entry.pr ? fs.readFileSync(path.join(root, entry.pr), 'utf8').trim() : null;
  return { prBody, card };
}

/** The intent as one text, for leak checks. */
export function intentText(intent: CaseIntent): string {
  return [
    intent.prBody ?? '',
    intent.card.title,
    intent.card.description,
    ...intent.card.acceptanceCriteria,
  ].join('\n');
}
