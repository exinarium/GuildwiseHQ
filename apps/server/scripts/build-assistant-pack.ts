import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  buildIndexPack,
  buildTopicFiles,
  INDEX_FILE,
  OPEN_SOURCE_LIVE,
  PACK_DIR,
  packDrift,
  REPO_ROOT,
  TOPICS_DIR,
} from '../src/assistant/pack-builder.ts';

// Rebuilds the landing-page assistant's knowledge from the help articles and docs/assistant/product-facts.md:
// the always-on index and one chunk per help topic.
const live = OPEN_SOURCE_LIVE || process.argv.includes('--open-source-live');
if (process.argv.includes('--check')) {
  // writes nothing: names every pack file the generator would change; exit 1 only when there is drift
  const drift = packDrift(REPO_ROOT, PACK_DIR, live);
  for (const d of drift) console.log(`assistant-pack: ${d.kind} ${d.file}`);
  if (drift.length === 0) console.log('assistant-pack: up to date');
  else
    console.log(
      `assistant-pack: ${drift.length} file(s) out of date; run pnpm --filter @aom/server assistant:pack and commit the result`,
    );
  process.exit(drift.length === 0 ? 0 : 1);
}
const index = buildIndexPack(REPO_ROOT, live);
const topics = buildTopicFiles();
mkdirSync(TOPICS_DIR, { recursive: true });
writeFileSync(INDEX_FILE, index);
for (const f of readdirSync(TOPICS_DIR)) if (!(f in topics)) rmSync(join(TOPICS_DIR, f));
for (const [f, text] of Object.entries(topics)) writeFileSync(join(TOPICS_DIR, f), text);
const size = Object.values(topics).reduce((n, t) => n + t.length, 0);
console.log(
  `wrote ${INDEX_FILE} (${index.length} characters, about ${Math.round(index.length / 4)} tokens) and ${Object.keys(topics).length} topics (${size} characters)`,
);
