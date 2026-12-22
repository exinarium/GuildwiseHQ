import { z } from 'zod';

// zod 4 probes for eval with Function("") on the first z.object; the server CSP (no 'unsafe-eval') refuses it and logs a violation.
// The build puts this module in zod's own chunk (zod-chunk.ts), so it runs as soon as zod loads, before any schema is built.
z.config({ jitless: true });
