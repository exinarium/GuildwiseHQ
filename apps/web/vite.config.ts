import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { loadEnv } from 'vite';
import { defineConfig, type Plugin } from 'vitest/config';
import { BRAND } from './src/brand.ts';
import { resolveProxyTarget } from './src/proxy-target.ts';
import { zodChunkGroup } from './src/zod-chunk.ts';

/** What "Contact us" tells support about the build: the package version and the commit (APP_VERSION_SHA in a Docker build, where there is no .git). */
const appVersion = (): string => {
  const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as {
    version: string;
  };
  let sha = process.env.APP_VERSION_SHA ?? '';
  if (!sha)
    try {
      sha = execSync('git rev-parse --short HEAD', { stdio: ['ignore', 'pipe', 'ignore'] })
        .toString()
        .trim();
    } catch {
      sha = 'dev';
    }
  return `${pkg.version}+${sha}`;
};

/** index.html cannot import TS: the brand constants are substituted here so a rename stays one edit. */
const brandHtml = (): Plugin => ({
  name: 'brand-html',
  transformIndexHtml: (html) =>
    html
      .replaceAll('%BRAND_NAME%', BRAND.name)
      .replaceAll('%BRAND_DESCRIPTOR%', BRAND.descriptor)
      .replaceAll('%BRAND_DOMAIN%', BRAND.domain),
});

const webRoot = fileURLToPath(new URL('.', import.meta.url));

/** In development `/f/<id>` is the small public form page (the server sends form.html in production). */
const publicFormDev = (): Plugin => ({
  name: 'public-form-dev',
  configureServer(server) {
    server.middlewares.use((req, _res, next) => {
      if (req.url && /^\/f\/[^/?#]+/.test(req.url)) req.url = '/form.html';
      next();
    });
  },
});

/**
 * A hosted build adds its own web extension (src/extension/types.ts): `AOM_WEB_EXTENSION` names the module that default-exports
 * it. Its directory is added to Tailwind's sources, so the classes it uses are generated too. Unset: no extension.
 */
const extensionEntry = process.env.AOM_WEB_EXTENSION ? resolve(process.env.AOM_WEB_EXTENSION) : null;
const extensionAlias = extensionEntry ?? resolve(webRoot, 'src/extension/none.ts');
const extensionSources = (): Plugin => ({
  name: 'web-extension-sources',
  enforce: 'pre',
  transform(code, id) {
    if (!extensionEntry || !/\/src\/index\.css($|\?)/.test(id)) return null;
    return `${code}\n@source "${dirname(extensionEntry)}";\n`;
  },
});

export default defineConfig(({ mode }) => {
  // API_PROXY_TARGET (default http://127.0.0.1:4600) points the dev/preview proxy at another server. AOM_API_TARGET is the
  // screenshot harness's older alias. API_PROXY_REWRITE_ORIGIN=true also sends Origin: <target> (test environments on moved
  // ports). Read here only (no VITE_ prefix, no define): none of them reaches the client bundle.
  const { target, headers } = resolveProxyTarget({
    ...loadEnv(mode, webRoot, ['API_PROXY_TARGET', 'API_PROXY_REWRITE_ORIGIN']),
    AOM_API_TARGET: process.env.AOM_API_TARGET,
  });
  return {
    define: { __APP_VERSION__: JSON.stringify(appVersion()) },
    plugins: [extensionSources(), react(), tailwindcss(), brandHtml(), publicFormDev()],
    resolve: { alias: { '@aom/web-extension': extensionAlias } },
    build: {
      rolldownOptions: {
        input: { main: resolve(webRoot, 'index.html'), form: resolve(webRoot, 'form.html') },
        output: { codeSplitting: { groups: [zodChunkGroup] } },
      },
    },
    server: {
      port: Number(process.env.AOM_WEB_PORT ?? 5173),
      proxy: {
        '/api': { target, changeOrigin: false, ws: true, ...(headers ? { headers } : {}) },
        '/ws': { target, changeOrigin: false, ws: true, ...(headers ? { headers } : {}) },
        // The public blog is rendered by the server (it changes every few hours; the landing page is prerendered).
        '^/blog(/|$)': { target, changeOrigin: false },
        '/sitemap.xml': { target, changeOrigin: false },
        '/robots.txt': { target, changeOrigin: false },
        // The help videos are served by the media container, through the app server (AOM_MEDIA_URL).
        '/videos': { target, changeOrigin: false },
      },
    },
    test: {
      environment: 'jsdom',
      setupFiles: ['./src/test/setup.ts'],
      globals: false,
      css: false,
      // jsdom renders are CPU-bound and the packages' suites run side by side: the 5 s default is a guess at an idle
      // machine, not a property of the tests (they wait on conditions, never on fixed sleeps).
      testTimeout: 30_000,
      hookTimeout: 30_000,
    },
  };
});
