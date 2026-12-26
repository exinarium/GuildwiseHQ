import { z } from 'zod';

// zod 4 probes for eval with Function("") on the first z.object; the renderer CSP refuses it and logs an error.
z.config({ jitless: true });
