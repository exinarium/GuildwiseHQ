/** One standing order as the prompts carry it. */
export interface PromptStandingOrder {
  title: string;
  body: string;
}

/** Two order bodies are the same order when they differ only in white space. */
export const normalizeOrderBody = (s: string): string => s.trim().replace(/\s+/g, ' ');

/** One `## ` block of a vault `standing-orders.md` (the shape of `renderStandingOrderBlock`). */
export interface VaultOrderBlock {
  title: string;
  /** The body without the heading and without the trailing date lines. */
  body: string;
  /** The block exactly as it is in the file (heading, body and date lines). */
  raw: string;
  added?: string;
  reviewBy?: string;
}

const ADDED_LINE = /^_Added (\d{4}-\d{2}-\d{2})\._$/;
const REVIEW_LINE = /^_Review by ([^_]+)\._$/;

/**
 * Splits a vault standing-orders file into its `## ` blocks (headings inside code fences do not count). Text before
 * the first heading is the file's `head`. Each block's trailing `_Added <day>._` and `_Review by <date>._` lines are
 * taken off its body.
 */
export function splitVaultOrderBlocks(text: string): { head: string; blocks: VaultOrderBlock[] } {
  const lines = text.split('\n');
  const head: string[] = [];
  const raws: string[][] = [];
  let fence = false;
  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    if (!fence && line.startsWith('## ')) raws.push([line]);
    else if (raws.length > 0) raws[raws.length - 1]!.push(line);
    else head.push(line);
  }
  const blocks = raws.map((r): VaultOrderBlock => {
    const bodyLines = r.slice(1);
    let added: string | undefined;
    let reviewBy: string | undefined;
    for (;;) {
      while (bodyLines.length > 0 && bodyLines[bodyLines.length - 1]!.trim() === '') bodyLines.pop();
      const last = bodyLines[bodyLines.length - 1]?.trim() ?? '';
      const a = ADDED_LINE.exec(last);
      const v = REVIEW_LINE.exec(last);
      if (a && added === undefined) added = a[1];
      else if (v && reviewBy === undefined) reviewBy = v[1];
      else break;
      bodyLines.pop();
    }
    return {
      title: r[0]!.slice(3).trim(),
      body: bodyLines.join('\n').trim(),
      raw: r.join('\n'),
      ...(added ? { added } : {}),
      ...(reviewBy ? { reviewBy } : {}),
    };
  });
  return { head: head.join('\n'), blocks };
}

/**
 * Each standing order once. The vault file is a copy of the ledger (one `## ` block per order, with an `_Added_` date
 * and maybe a `_Review by_` date), so every ledger order would otherwise be told twice. The ledger copy wins: a vault
 * block whose body (white space normalized, date lines left out) equals a ledger order's body is dropped, and its
 * `_Review by_` line is added to that ledger order. One vault block removes one ledger match only. Vault text that
 * matches nothing stays as it is; a vault order whose blocks all matched (and that has no header text) disappears.
 * Vault orders that repeat an earlier vault order's body (two vaults holding the same file) are dropped too.
 */
export function dedupeStandingOrders(
  vault: readonly PromptStandingOrder[],
  ledger: readonly PromptStandingOrder[],
): { vault: PromptStandingOrder[]; ledger: PromptStandingOrder[] } {
  const outLedger = ledger.map((o) => ({ ...o }));
  const taken = new Set<number>();
  const seen = new Set<string>();
  const outVault: PromptStandingOrder[] = [];
  for (const order of vault) {
    const whole = normalizeOrderBody(order.body);
    if (seen.has(whole)) continue;
    seen.add(whole);
    const { head, blocks } = splitVaultOrderBlocks(order.body);
    const kept: string[] = [];
    for (const block of blocks) {
      const body = normalizeOrderBody(block.body);
      const match = body
        ? outLedger.findIndex((l, i) => !taken.has(i) && normalizeOrderBody(l.body) === body)
        : -1;
      if (match < 0) {
        kept.push(block.raw);
        continue;
      }
      taken.add(match);
      if (block.reviewBy) {
        const l = outLedger[match]!;
        l.body = `${l.body.trimEnd()}\n\n_Review by ${block.reviewBy}._`;
      }
    }
    if (kept.length === blocks.length) {
      outVault.push(order);
      continue;
    }
    const rest = [head.trim(), ...kept.map((k) => k.trim())].filter(Boolean).join('\n\n');
    if (rest) outVault.push({ title: order.title, body: rest });
  }
  return { vault: outVault, ledger: outLedger };
}

/**
 * The "Standing orders" section of an agent prompt that is not a card shift (DevOps, chats, BA tasks). They bind the
 * agent: they override the role's defaults and its own habits, and only the manager's current instruction in the same
 * conversation can outrank them. Card shifts render theirs in `renderInstructions` (backlog #75).
 */
export function renderBindingStandingOrders(
  orders: readonly PromptStandingOrder[] | undefined,
  heading = '# Standing orders',
): string {
  if (!orders || orders.length === 0) return `${heading}\n\nNone.`;
  return [
    heading,
    "These are the owner's binding rules for this organization and the projects involved. Follow them in everything you do here. Where one conflicts with your role instructions or your usual way of working, the standing order wins; if a request would break one, say so instead of breaking it. Do not ask the owner again for something a standing order already decides.",
    orders.map((s) => `## ${s.title}\n${s.body.trim()}`).join('\n\n'),
  ].join('\n\n');
}
