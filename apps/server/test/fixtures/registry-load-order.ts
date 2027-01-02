/**
 * Loads one server module first in a fresh process (`node --import tsx test/fixtures/registry-load-order.ts <module>`,
 * the module relative to `src`), then prints the CEO action names and the registered release prep finishers as JSON.
 * Used by test/ceo-registry-load-order.test.ts; it is not part of the product.
 */
const first = process.argv[2];
if (!first) throw new Error('usage: registry-load-order.ts <module under src>');
await import(new URL(`../../src/${first}`, import.meta.url).href);
const { ACTIONS } = await import('../../src/ceo/registry.ts');
const { phaseTasksFinisher } = await import('../../src/release/docs-prep-finishers.ts');
const finishers = ['changelog/write', 'guide/write', 'help/write', 'videos/author'].filter((k) =>
  phaseTasksFinisher(k),
);
process.stdout.write(JSON.stringify({ actions: Object.keys(ACTIONS), finishers }), () => process.exit(0));
