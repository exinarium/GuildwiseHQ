import type { AomApp } from '../app.ts';
import type { Config } from '../config.ts';
import { createCopyListener } from './listener.ts';

/**
 * Prepares the separate copy listener when AOM_COPY_DOMAIN is set. Registers the close hooks now (Fastify refuses hooks
 * once the instance listens, so call this BEFORE app.listen) and returns the function that starts listening.
 */
export function prepareCopyListener(app: AomApp, config: Config): (() => Promise<void>) | null {
  if (!config.copy.domain) return null;
  const copyServer = createCopyListener(app.ctx);
  const sweep = setInterval(
    () => void app.ctx.services.copyAccess.sweep().catch(() => undefined),
    10 * 60_000,
  );
  sweep.unref();
  app.addHook('onClose', async () => {
    clearInterval(sweep);
    copyServer.closeAllConnections();
    copyServer.close();
  });
  return async () => {
    await new Promise<void>((resolve, reject) => {
      copyServer.once('error', reject);
      copyServer.listen(config.copy.port, config.host, () => resolve());
    });
    app.log.info({ domain: config.copy.domain, port: config.copy.port }, 'test copy addresses are on');
  };
}
