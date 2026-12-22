import { z } from 'zod';

// zod 4 probes for eval with Function("") on the first z.object; the server CSP (no 'unsafe-eval') refuses it and logs a violation.
z.config({ jitless: true });
