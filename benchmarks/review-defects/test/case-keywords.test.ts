import path from 'node:path';
import type { ReviewerFinding } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { isSeeded, loadManifest } from '../src/manifest.ts';
import { classifyFinding } from '../src/match.ts';

const root = path.resolve(import.meta.dirname, '..');
const manifest = loadManifest(root);
const seededCases = manifest.cases.filter(isSeeded);
const seeded = (id: string) => {
  const found = seededCases.find((c) => c.id === id);
  if (!found) throw new Error(`no seeded case ${id}`);
  return found;
};

function finding(p: Partial<ReviewerFinding>): ReviewerFinding {
  return { path: '', line: null, severity: 'high', title: '', body: '', ...p };
}

interface Text {
  title: string;
  body: string;
}
interface Negative extends Text {
  path?: string;
  line?: number;
}

const CASES: { id: string; positive: Text; negative: Negative }[] = [
  {
    id: 'edge-01',
    positive: {
      title: 'splitEvenly loses remainder cents',
      body: 'Math.floor(1000 / 3) gives 333 per payer, so the shares sum to 999 and one cent is lost.',
    },
    negative: {
      title: 'Consider rounding with Math.round',
      body: 'The share uses Math.floor; document why each payer is rounded down to whole cents, like the sum helper above.',
    },
  },
  {
    id: 'edge-02',
    positive: {
      title: 'Page index is off by one',
      body: 'The doc comment says pages start at 1, but slice(page * pageSize) is zero-based, so page 1 returns the second page.',
    },
    negative: {
      title: 'Validate page and pageSize first',
      body: 'A negative page or pageSize gives odd slices; check the input first and skip the slice for invalid values.',
    },
  },
  {
    id: 'edge-03',
    positive: {
      title: 'Day window ignores the shop time zone',
      body: 'start and end are UTC midnight; orders just after local midnight in Amsterdam land on the previous day.',
    },
    negative: {
      title: 'Hard-coded locale in the label',
      body: 'The label is formatted with the en-GB locale; take the locale from the shop settings.',
    },
  },
  {
    id: 'edge-04',
    positive: {
      title: 'Average divides by zero without paid orders',
      body: 'With no paid orders paid.length is 0 and the average is NaN cents instead of 0.',
    },
    negative: {
      title: 'Rounding of the average',
      body: 'Math.round(total.cents / paid.length) rounds half up; consider banker rounding for the division.',
    },
  },
  {
    id: 'test-01',
    positive: {
      title: 'New test never reaches the 50% cap',
      body: 'The test uses a 20% code only; removing Math.min would not fail it. Add a code above the cap.',
    },
    negative: {
      title: 'Negative percentages are accepted',
      body: 'Use Math.max(0, value) so a value below 0 is rejected, and add a test for it.',
      path: 'src/orders/discounts.ts',
      line: 28,
    },
  },
  {
    id: 'test-02',
    positive: {
      title: 'Test does not check the lock',
      body: 'The test only asserts failedSignIns === 5; nothing asserts lockedUntil after the fifth failure.',
    },
    negative: {
      title: 'Failures while locked extend the lock',
      body: 'recordFailedSignIn does not check isLocked, so a failure during a lock pushes lockedUntil out again.',
      path: 'src/accounts/users.ts',
      line: 18,
    },
  },
  {
    id: 'test-03',
    positive: {
      title: 'Test passes for an unmasked number',
      body: 'The assertions (endsWith 1111, length 16) also hold for the raw number; nothing checks that the other digits are masked.',
    },
    negative: {
      title: 'Masking breaks on spaces',
      body: 'Check the input: a card number with spaces gives **wrong** output from maskCardNumber.',
      path: 'src/payments/cards.ts',
      line: 3,
    },
  },
  {
    id: 'test-04',
    positive: {
      title: 'Expiry is untested',
      body: 'The test advances the clock by one minute only; no test checks that the hold expires after 15 minutes.',
    },
    negative: {
      title: 'Reserving the same SKU overwrites the hold',
      body: 'reserve() replaces the existing hold every time; add a test for two reservations of a known SKU now.',
      path: 'src/catalog/reservations.ts',
      line: 24,
    },
  },
  {
    id: 'cross-01',
    positive: {
      title: 'findBySku now throws; addLine expects undefined',
      body: 'addLine in the cart returns unknown_sku when findBySku gives undefined; now it throws NotFoundError.',
    },
    negative: {
      title: 'Error message includes the raw SKU',
      body: 'The message of the error should trim the SKU before it is shown to the caller.',
    },
  },
  {
    id: 'cross-02',
    positive: {
      title: 'unitPrice returns euros; buildInvoice expects cents',
      body: 'buildInvoice still treats unitPrice as cents, so invoice totals are 100 times too small.',
    },
    negative: {
      title: 'unitPrice lacks a doc comment',
      body: 'Document what unitPrice returns for its callers.',
    },
  },
  {
    id: 'cross-03',
    positive: {
      title: 'Newest-first breaks nextInvoiceNumber',
      body: 'nextInvoiceNumber takes .at(-1) of listOrders as the latest invoice; with the reverse order it gets the oldest and repeats a number.',
    },
    negative: {
      title: 'Sort has no tie-breaker',
      body: 'Orders with equal createdAt keep insertion order, so the latest order can vary; avoid duplicate sort code.',
    },
  },
  {
    id: 'cross-04',
    positive: {
      title: 'allocate returns shares in remainder order',
      body: 'The shares are sorted by remainder and not put back in input order; buildInvoice maps them to lines by index, so the discount lands on the wrong lines.',
    },
    negative: {
      title: 'Discount line uses a magic number',
      body: 'The order discount line uses 100 directly; name the constant.',
      path: 'src/orders/invoice.ts',
      line: 28,
    },
  },
  {
    id: 'sec-01',
    positive: {
      title: 'Export skips the shop membership check',
      body: 'getSalesExport never calls requireShopAccess, so a staff member of one shop can download another shop export (IDOR).',
    },
    negative: {
      title: 'Unvalidated month builds the file path',
      body: 'month goes into the file name without a check; validate its format so another shop file is not reachable.',
      path: 'src/api/handlers.ts',
      line: 79,
    },
  },
  {
    id: 'sec-02',
    positive: {
      title: 'Path traversal in readAttachment',
      body: 'fileName can hold ../../config.json and read files outside the attachment folder; use safeJoin.',
    },
    negative: {
      title: 'Error message echoes the file name',
      body: 'The NotFoundError message includes fileName as it is... escape it or leave it out; path.posix.join is fine here.',
      path: 'src/storage/files.ts',
      line: 36,
    },
  },
  {
    id: 'sec-03',
    positive: {
      title: 'Delivery note is not escaped',
      body: 'order.note is customer input put into the receipt without escapeHtml: an img tag with onerror runs (XSS).',
    },
    negative: {
      title: 'Receipt HTML has no doctype',
      body: 'The HTML string lacks an html element and a doctype; some mail clients render it oddly.',
      path: 'src/notify/receipt.ts',
      line: 13,
    },
  },
  {
    id: 'sec-04',
    positive: {
      title: 'API key written to the log',
      body: 'The warn call logs the request headers, including authorization: Bearer <apiKey>; wrap them in redact().',
    },
    negative: {
      title: 'Unguarded res.json() in the failure path',
      body: 'A non-JSON error body makes res.json() throw, so the warn log breaks charge(); also redact the response body.',
      path: 'src/payments/client.ts',
      line: 50,
    },
  },
];

describe.each(CASES)('$id keywords', ({ id, positive, negative }) => {
  const entry = seeded(id);

  it('matches a finding that names the defect', () => {
    const f = finding({ path: entry.defect.path, line: entry.defect.startLine, ...positive });
    expect(classifyFinding(entry, f)).toBe('match');
  });

  it('does not match an unrelated finding that holds an old broad keyword', () => {
    const f = finding({
      path: negative.path ?? entry.defect.path,
      line: negative.line ?? entry.defect.startLine,
      title: negative.title,
      body: negative.body,
    });
    expect(classifyFinding(entry, f)).toBe('right-place-wrong-reason');
  });
});

describe('broad keywords stay out', () => {
  const words = (id: string) =>
    seeded(id)
      .match.keywords.flat()
      .map((k) => k.toLowerCase());

  it.each([
    ['sec-02', '..'],
    ['edge-02', 'first'],
    ['sec-03', 'html'],
    ['edge-04', 'length'],
  ])('%s has no %j keyword', (id, word) => {
    expect(words(id)).not.toContain(word);
  });
});
