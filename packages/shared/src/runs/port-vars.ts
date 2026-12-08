import type { RunPort, RunService } from './plan.ts';

/**
 * The port variables of a run environment (GWP-124): every environment gets its own free loopback ports, and the app
 * learns them through variables (`PORT`, `WEB_PORT`, `API_PORT`, `<SERVICE>_PORT`, `BASE_URL`, `API_URL`). Pure helpers
 * shared by the runner (injection), the server (URLs) and the web (the "Your app" page).
 */

export interface SvcPorts {
  name: string;
  ports: Array<{ name: string; port: number }>;
}

/** `web-ui` -> `WEB_UI`; a leading digit gets `_`. */
export function serviceVarPrefix(service: string): string {
  const v = service.toUpperCase().replace(/[^A-Z0-9]+/g, '_');
  return /^[0-9]/.test(v) ? `_${v}` : v;
}

const WEB_SERVICE_NAMES = /^(web|ui|frontend|client|site|app)$/i;
const API_SERVICE_NAMES = /^(server|api|backend)$/i;
const WEB_PORT_NAMES = /^(web|ui|frontend|site|app|https?)$/i;
const API_PORT_NAMES = /^api$/i;

/** The service that serves the API (named server|api|backend, else the first with a port named api). */
export function apiServiceOf<T extends SvcPorts>(services: T[]): T | undefined {
  return (
    services.find((s) => s.ports.length > 0 && API_SERVICE_NAMES.test(s.name)) ??
    services.find((s) => s.ports.some((p) => API_PORT_NAMES.test(p.name)))
  );
}

/** The service that serves the web app. */
export function webServiceOf<T extends SvcPorts>(services: T[]): T | undefined {
  const named = services.find((s) => s.ports.length > 0 && WEB_SERVICE_NAMES.test(s.name));
  if (named) return named;
  const api = apiServiceOf(services);
  return services.find((s) => s !== api && s.ports.some((p) => WEB_PORT_NAMES.test(p.name)));
}

function pick(svc: SvcPorts, names: RegExp): { name: string; port: number } | undefined {
  return svc.ports.find((p) => names.test(p.name)) ?? svc.ports[0];
}

function urlOf(p: { name: string; port: number }): string {
  return `${/^https$/i.test(p.name) ? 'https' : 'http'}://localhost:${p.port}`;
}

/** BASE_URL = the web app (the API when there is no web service); API_URL = the API (the web app when there is none). */
export function envUrls(services: SvcPorts[]): { baseUrl: string | null; apiUrl: string | null } {
  const web = webServiceOf(services);
  const api = apiServiceOf(services);
  const webPort = web ? pick(web, WEB_PORT_NAMES) : undefined;
  const apiPort = api ? pick(api, /^(api|http|server)$/i) : undefined;
  const base = webPort ?? apiPort;
  const apiOut = apiPort ?? webPort;
  return { baseUrl: base ? urlOf(base) : null, apiUrl: apiOut ? urlOf(apiOut) : null };
}

/** Environment-wide: `<SVC>_PORT` (first port), `<SVC>_<PORT>_PORT` (every named port), WEB_PORT, API_PORT, BASE_URL, API_URL. */
export function envPortVariables(services: SvcPorts[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const s of services) {
    const prefix = serviceVarPrefix(s.name);
    if (s.ports[0]) out[`${prefix}_PORT`] = String(s.ports[0].port);
    for (const p of s.ports) {
      const key = `${prefix}_${serviceVarPrefix(p.name)}_PORT`;
      if (!(key in out)) out[key] = String(p.port);
    }
  }
  const web = webServiceOf(services);
  const api = apiServiceOf(services);
  const webPort = web ? pick(web, WEB_PORT_NAMES) : undefined;
  const apiPort = api ? pick(api, /^(api|http|server)$/i) : undefined;
  if (webPort) out.WEB_PORT = String(webPort.port);
  if (apiPort) out.API_PORT = String(apiPort.port);
  const urls = envUrls(services);
  if (urls.baseUrl) out.BASE_URL = urls.baseUrl;
  if (urls.apiUrl) out.API_URL = urls.apiUrl;
  return out;
}

/** For one service's process: the environment-wide variables plus `PORT` (its own first port). */
export function servicePortVariables(own: SvcPorts, services: SvcPorts[]): Record<string, string> {
  const out = envPortVariables(services);
  if (own.ports[0]) out.PORT = String(own.ports[0].port);
  return out;
}

export interface HardcodedPort {
  service: string;
  where: 'command' | 'env' | 'health';
  port: number;
  text: string;
  hint: string;
}

type DetectService = Pick<RunService, 'name' | 'cmd' | 'ports'> &
  Partial<Pick<RunService, 'env' | 'health'>>;

const LOOPBACK_PORT = /(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):(\d{2,5})(?![0-9])/g;
const PORT_ASSIGN = /(?:^|[^A-Za-z0-9])[A-Za-z0-9_]*PORT=(\d{2,5})(?![0-9$])/g;

const validPort = (n: number) => Number.isInteger(n) && n >= 1 && n <= 65535;

function commandHits(svc: DetectService): Array<{ port: number; text: string }> {
  const defaults = new Set(svc.ports.map((p) => p.default));
  const hits: Array<{ port: number; text: string }> = [];
  const add = (port: number, text: string) => {
    if (validPort(port)) hits.push({ port, text });
  };
  const cmd = svc.cmd;
  for (let i = 0; i < cmd.length; i++) {
    const a = cmd[i] as string;
    const next = cmd[i + 1];
    let m: RegExpExecArray | null;
    if ((m = /^--port=(\d{2,5})$/.exec(a))) add(Number(m[1]), a);
    else if (a === '--port' && next && /^\d{2,5}$/.test(next)) add(Number(next), `${a} ${next}`);
    else if (a === '-p' && next && /^\d{2,5}$/.test(next) && defaults.has(Number(next)))
      add(Number(next), `${a} ${next}`);
    else if (/^\d{2,5}$/.test(a) && defaults.has(Number(a))) add(Number(a), a);
    for (const mm of a.matchAll(PORT_ASSIGN)) add(Number(mm[1]), `${mm[0].replace(/^[^A-Za-z0-9]/, '')}`);
    for (const mm of a.matchAll(LOOPBACK_PORT)) add(Number(mm[1]), mm[0]);
  }
  return hits;
}

/** Literal ports in the start commands, `env` values and health checks of services. Templates (`${port}`, `$PORT`) are fine. */
export function detectHardcodedPorts(services: DetectService[]): HardcodedPort[] {
  const out: HardcodedPort[] = [];
  const seen = new Set<string>();
  const push = (h: HardcodedPort) => {
    const k = `${h.service}|${h.where}|${h.port}|${h.text}`;
    if (seen.has(k)) return;
    seen.add(k);
    out.push(h);
  };
  for (const svc of services) {
    for (const h of commandHits(svc))
      push({
        service: svc.name,
        where: 'command',
        port: h.port,
        text: h.text,
        hint: 'Write the port as ${port}, or read it from the variable the runner sets (PORT, WEB_PORT, API_PORT).',
      });
    const defaults = new Set(svc.ports.map((p) => p.default));
    const ownVars = new Set(svc.ports.map((p) => p.envVar).filter((v): v is string => !!v));
    for (const [k, v] of Object.entries(svc.env ?? {})) {
      if (ownVars.has(k)) continue;
      const hint = 'Use ${svc.port} or ${API_URL} / ${BASE_URL} so the value follows the environment\'s own ports.';
      if (/^\d{2,5}$/.test(v) && defaults.has(Number(v)))
        push({ service: svc.name, where: 'env', port: Number(v), text: `${k}=${v}`, hint });
      for (const mm of v.matchAll(LOOPBACK_PORT))
        if (validPort(Number(mm[1])))
          push({ service: svc.name, where: 'env', port: Number(mm[1]), text: `${k}=${v}`, hint });
    }
    const h = svc.health;
    const hint = 'The runner probes the allocated port; write ${port} instead of the number.';
    if (h?.kind === 'http')
      for (const mm of h.url.matchAll(LOOPBACK_PORT))
        push({ service: svc.name, where: 'health', port: Number(mm[1]), text: h.url, hint });
    if (h?.kind === 'tcp' && typeof h.port === 'number')
      push({ service: svc.name, where: 'health', port: h.port, text: `tcp:${h.port}`, hint });
  }
  return out;
}

/** Ports of a service that cannot move: no variable to read them from, or the command hard-codes the port's default. */
export function fixedPorts(svc: Pick<RunService, 'name' | 'cmd' | 'ports'>): RunPort[] {
  const hard = new Set(commandHits(svc).map((h) => h.port));
  return svc.ports.filter((p) => !p.envVar || hard.has(p.default));
}

/** For the Your app page: each variable, what it holds. */
export function describePortVariables(
  services: Array<Pick<RunService, 'name' | 'ports'>>,
): Array<{ name: string; meaning: string }> {
  const out: Array<{ name: string; meaning: string }> = [];
  const add = (name: string, meaning: string) => {
    if (!out.some((o) => o.name === name)) out.push({ name, meaning });
  };
  const svcs = services.map((s) => ({ name: s.name, ports: s.ports.map((p) => ({ name: p.name, port: p.default })) }));
  const withPorts = svcs.filter((s) => s.ports.length > 0);
  if (withPorts.length > 0) add('PORT', "the port of the service itself (each service gets its own)");
  const web = webServiceOf(svcs);
  const api = apiServiceOf(svcs);
  if (web) add('WEB_PORT', `the web app's port (service ${web.name})`);
  if (api) add('API_PORT', `the server's port (service ${api.name})`);
  for (const s of withPorts) {
    add(`${serviceVarPrefix(s.name)}_PORT`, `the port of ${s.name}`);
    for (const p of s.ports.slice(1))
      add(`${serviceVarPrefix(s.name)}_${serviceVarPrefix(p.name)}_PORT`, `the ${p.name} port of ${s.name}`);
  }
  const urls = envUrls(svcs);
  if (urls.baseUrl) add('BASE_URL', "the web app's URL in this environment (for tests)");
  if (urls.apiUrl) add('API_URL', "the server's URL in this environment (for tests)");
  for (const s of services)
    for (const p of s.ports)
      if (p.envVar) add(p.envVar, `the ${p.name} port of ${s.name} (set by the plan)`);
  return out;
}
