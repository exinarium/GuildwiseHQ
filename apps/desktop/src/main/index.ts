import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { homedir, tmpdir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { WIN_SETUP_TEXT, type WinFacts } from '@aom/shared';
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  safeStorage,
  shell,
  Tray,
} from 'electron';
import { AppApiClient, appLinkPath, parseAppLink, pickAppLink } from '../core/app-api-client.ts';
import { serverConfig, updateServer } from '../core/build-config.ts';
import { Controller, type ControllerState } from '../core/controller.ts';
import {
  type Command,
  elevate,
  elevatedCommand,
  type OsKind,
  privileged,
  WSL_DISTRO,
  wslRootCommand,
} from '../core/elevate.ts';
import { TRAY_ICON, WINDOW_ICON } from '../core/icons.ts';
import { autostartEntry, installerUrl, progressPath } from '../core/installer.ts';
import {
  linkFromArgv,
  type PendingLink,
  trustedServers,
  URL_HANDLER_DESKTOP_FILE,
  urlHandlerEntry,
} from '../core/link-pairing.ts';
import { prepareInstall as makePrepareInstall } from '../core/prepare-install.ts';
import { type CaStore, caStore, MAX_CA_FILE_BYTES } from '../core/server-ca.ts';
import { probeServer, serverFetch } from '../core/server-fetch.ts';
import { parseLaunchctlPrint, parseSystemctlShow, readCommand, type ServiceState } from '../core/service.ts';
import {
  forgetSetupState,
  type LinkCrypto,
  type SetupStateStore,
  saveSetupState,
  takeSetupState,
} from '../core/setup-state.ts';
import { trayModel } from '../core/tray-model.ts';
import { DESKTOP_VERSION } from '../core/update/trust.ts';
import type { UpdateView } from '../core/update/updater.ts';
import { armResumeCommand, disarmResumeCommand, isResumeStart } from '../core/win-resume.ts';
import {
  CONTINUE_TIMEOUT_MS,
  PREFLIGHT_TIMEOUT_MS,
  phaseCommand,
  phaseResult,
  phaseStdin,
  preflightFacts,
  type WinScriptPhase,
} from '../core/win-script.ts';
import { windowBackground } from '../core/window-colours.ts';
import {
  elevateWindowsAdmin,
  isAdminStart,
  runAdminFix,
  WINDOWS_ADMIN_FIXES,
  windowsDir,
} from '../core/windows-admin.ts';
import { WindowsFlow, type WinReport } from '../core/windows-flow.ts';
import type { WinAction } from '../core/windows-setup.ts';
import { WORDS } from '../core/words.ts';
import { startUpdates } from './updates.ts';

const os: OsKind =
  process.platform === 'darwin' ? 'darwin' : process.platform === 'win32' ? 'win32' : 'linux';
const ADMIN_TOOL = '/usr/local/lib/guildwise/guildwise-admin';
const SERVERS = serverConfig(process.env);
const DEFAULT_SERVER = SERVERS.GUILDWISE_DEFAULT_SERVER;

function run(cmd: Command): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      cmd.file,
      cmd.args,
      { timeout: 30 * 60_000, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0;
        resolve({ exitCode: code, stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });
}

function apiClient(): AppApiClient | null {
  try {
    const link = parseAppLink(readFileSync(appLinkPath(os, homedir()), 'utf8'));
    return link ? new AppApiClient(link, (url, init) => fetch(url, init)) : null;
  } catch {
    return null;
  }
}

async function readService(): Promise<ServiceState> {
  const r = await run(
    readCommand(os, { unit: 'guildwise-runner', label: 'com.guildwisehq.runner', distro: WSL_DISTRO }),
  );
  const api = apiClient();
  const answers = api
    ? await api.status().then(
        () => true,
        () => false,
      )
    : false;
  if (os === 'darwin') return parseLaunchctlPrint(r.stdout, r.exitCode ?? 1, answers);
  return parseSystemctlShow(r.stdout, answers);
}

/**
 * The certificate authorities people saved per server, in the app's own data folder (never the system's trust list).
 * Made on first use: the data folder is known once the app is ready.
 */
let caStoreValue: CaStore | undefined;
const caSaved = (): CaStore => (caStoreValue ??= caStore(join(app.getPath('userData'), 'server-ca')));

/** Every call to the server goes through here: a saved authority is used for its own server only. */
const sfetch = serverFetch({
  caFor: (origin) => caSaved().get(origin),
  now: () => new Date(),
  fetch: (url, init) => fetch(url, init),
});

const prepareInstall = makePrepareInstall({
  os,
  fetch: sfetch,
  caFileFor: (origin) => caSaved().get(origin)?.file ?? null,
  tmpdir,
  user: () => userInfo().username,
  random: (n) => randomBytes(n),
});

/** Opens the app at login, hidden in the tray, once the runner is installed. */
function startAtLogin(): void {
  if (os === 'linux') {
    const dir = join(homedir(), '.config', 'autostart');
    mkdirSync(dir, { recursive: true });
    // an AppImage runs from a mount that changes each start: APPIMAGE is the file itself
    const exe = process.env.APPIMAGE || process.execPath;
    writeFileSync(join(dir, 'guildwise.desktop'), autostartEntry(exe), { mode: 0o644 });
  } else app.setLoginItemSettings({ openAtLogin: true, args: ['--hidden'] });
}

/**
 * Windows: the runner's link is made inside its WSL distribution (no prompt) and kept in the person's own profile,
 * 0600 where Windows honours it. Other systems get theirs from the installer's `app-link --for-user`.
 */
async function windowsLink(): Promise<boolean> {
  // A6: the admin tool opens the one safety choice only on the runner's first link; an older one without the flag
  // refuses it, so the link is made again without it (that runner has no safety choice in the app)
  let r = await run(wslRootCommand({ file: ADMIN_TOOL, args: ['app-link', '--stdout', '--first-choice'] }));
  if (r.exitCode !== 0) r = await run(wslRootCommand({ file: ADMIN_TOOL, args: ['app-link', '--stdout'] }));
  const link = r.exitCode === 0 ? pickAppLink(r.stdout) : null;
  if (!link) return false;
  const file = appLinkPath(os, homedir());
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(link)}\n`, { mode: 0o600 });
  return true;
}

// ---- Windows setup: one prompt, one restart, resume after sign-in ----

/** The server Windows setup runs for: the flow's (the Set up form's or the link's, or the saved one after the restart). */
const winServer = (): string => windowsFlow.server() || controller.linkServer() || DEFAULT_SERVER;

/** The app itself: the one elevated step and the resume entry start it again. */
const exePath = (): string => process.execPath;

/** One hidden windows.ps1 phase, unelevated; stdin only for office (the link token). */
function runPhase(
  script: string,
  phase: WinScriptPhase,
  o: { stdin?: string | null; timeoutMs: number; reason?: 'no_admin' | 'virtualization_off' },
): Promise<{ exitCode: number | null; stdout: string }> {
  const cmd = phaseCommand(script, phase, o.reason);
  return new Promise((resolve) => {
    const child = spawn(cmd.file, cmd.args, { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    let stdout = '';
    const timer = setTimeout(() => child.kill(), o.timeoutMs);
    child.stdout.on('data', (b: Buffer) => {
      if (stdout.length < 4 * 1024 * 1024) stdout += b.toString('utf8');
    });
    child.on('error', () => {
      clearTimeout(timer);
      resolve({ exitCode: 1, stdout });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code, stdout });
    });
    child.stdin.end(o.stdin ?? '');
    app.once('before-quit', () => child.kill());
  });
}

/** The app copy of windows.ps1, fetched again for every phase into a fresh folder (it holds no secret). */
async function fetchWindowsScript(server: string): Promise<string> {
  const res = await sfetch(installerUrl(server, 'win32'));
  if (!res.ok) throw new Error(`the server answered ${res.status}`);
  const dir = mkdtempSync(join(tmpdir(), 'guildwise-'));
  const script = join(dir, 'windows.ps1');
  writeFileSync(script, await res.text(), { mode: 0o600 });
  return script;
}

async function windowsPhase(
  server: string,
  phase: WinScriptPhase,
  o: { stdin?: string | null; timeoutMs: number; reason?: 'no_admin' | 'virtualization_off' },
) {
  const script = await fetchWindowsScript(server);
  try {
    return await runPhase(script, phase, o);
  } finally {
    rmSync(dirname(script), { recursive: true, force: true });
  }
}

const setupStore: SetupStateStore = {
  read: () => {
    try {
      return readFileSync(setupStatePath(), 'utf8');
    } catch {
      return null;
    }
  },
  write: (text) => {
    mkdirSync(dirname(setupStatePath()), { recursive: true });
    writeFileSync(setupStatePath(), text, { mode: 0o600 });
  },
  remove: () => rmSync(setupStatePath(), { force: true }),
};

function setupStatePath(): string {
  return join(process.env.LOCALAPPDATA || app.getPath('userData'), 'Guildwise', 'setup-state.json');
}

const linkCrypto: LinkCrypto = {
  available: () => safeStorage.isAsyncEncryptionAvailable(),
  encrypt: async (text) => (await safeStorage.encryptStringAsync(text)).toString('base64'),
  decrypt: async (b64) => (await safeStorage.decryptStringAsync(Buffer.from(b64, 'base64'))).result,
};

/** Tells the server what setup found, with the download link's token (never spent); true when the guide was sent. */
async function reportProgress(kind: WinReport, facts: WinFacts | null): Promise<boolean> {
  const link = controller.pendingLink();
  if (!link) return false;
  const body =
    kind === 'continuing'
      ? { step: 'linux-feature', status: 'info' }
      : kind === 'restart'
        ? { step: 'linux-feature', status: 'needs_you', restart: true }
        : {
            step: 'linux-feature',
            status: 'needs_you',
            reason: kind,
            ...(facts
              ? {
                  maker: facts.maker.slice(0, 80),
                  model: facts.model.slice(0, 80),
                  modelName: facts.modelName.slice(0, 80),
                  cpuVendor: facts.cpuVendor.slice(0, 80),
                }
              : {}),
          };
  try {
    const res = await sfetch(`${link.server}/desktop/progress`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${link.token}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(6_000),
    });
    if (!res.ok) return false;
    const r = (await res.json()) as { guideSent?: unknown };
    return r.guideSent === true;
  } catch {
    return false;
  }
}

const windowsFlow = new WindowsFlow({
  preflight: async (server) =>
    preflightFacts((await windowsPhase(server, 'preflight', { timeoutMs: PREFLIGHT_TIMEOUT_MS })).stdout),
  elevate: () =>
    elevateWindowsAdmin(exePath(), WINDOWS_ADMIN_FIXES, run, (c) => elevatedCommand('win32', c, '')),
  build: async (server) => {
    const r = await windowsPhase(server, 'continue', { timeoutMs: CONTINUE_TIMEOUT_MS });
    return phaseResult(r.stdout, r.exitCode, WIN_SETUP_TEXT.featureNotFinished);
  },
  arm: async () => {
    await run(armResumeCommand(exePath()));
  },
  disarm: async () => {
    await run(disarmResumeCommand());
  },
  save: async (state, server) =>
    saveSetupState(setupStore, linkCrypto, state, server, controller.pendingLink()),
  forget: async () => forgetSetupState(setupStore),
  report: reportProgress,
  hasLink: () => controller.pendingLink() !== null,
  onChange: (view) => controller.showWindows(view),
});

/** "Start with office work only": the office phase pairs with the link token on stdin; without one, the web page. */
async function startOffice(server: string, reason: 'no_admin' | 'virtualization_off'): Promise<void> {
  const link = controller.pendingLink();
  if (!link) {
    void shell.openExternal(`${server}/settings/computers`);
    return;
  }
  // a waiting screen while the office runner installs, and a banner when it did not
  await controller.runOffice(async () => {
    const r = await windowsPhase(server, 'office', {
      timeoutMs: CONTINUE_TIMEOUT_MS,
      reason,
      stdin: phaseStdin('office', link.token),
    });
    return phaseResult(r.stdout, r.exitCode, '');
  });
}

/** The Windows setup screens' buttons. */
async function windowsButton(action: unknown): Promise<void> {
  const view = controller.get().windows;
  if (!view) return;
  const act = (a: WinAction) => controller.windowsAction(a);
  switch (action) {
    case 'retry-admin':
      return act({ type: 'retry-admin' });
    case 'check-again':
      return act({ type: 'check-again' });
    case 'cancel':
      return act({ type: 'cancel' });
    case 'restart-now':
      if (view.phase === 'restart-needed') await run({ file: 'shutdown.exe', args: ['/r', '/t', '0'] });
      return;
    case 'later':
      win?.hide();
      return;
    case 'ask-it':
      await clipboard.writeText(WIN_SETUP_TEXT.itNote);
      return;
    case 'other-computer':
    case 'server':
      void shell.openExternal(`${winServer()}/start`);
      return act({ type: 'other-way' });
    case 'office': {
      const reason = view.phase === 'virtualization-off' ? 'virtualization_off' : 'no_admin';
      const server = winServer();
      await act({ type: 'other-way' });
      return startOffice(server, reason);
    }
  }
}

/** Setup reopened after sign-in by the resume entry: the entry goes, the saved state and link are read once. */
async function resumeSetup(): Promise<void> {
  if (os !== 'win32') return;
  await run(disarmResumeCommand());
  const saved = await takeSetupState(setupStore, linkCrypto);
  if (!saved) return;
  showWindow();
  await controller.resumeWindows(
    saved.state,
    saved.link,
    saved.server || saved.link?.server || DEFAULT_SERVER,
  );
}

let controller: Controller;

function makeController(): Controller {
  return new Controller({
    os,
    adminTool: ADMIN_TOOL,
    elevate: (cmd, prompt) => privileged(os, run, cmd, prompt, ADMIN_TOOL),
    ...(os === 'win32'
      ? {
          link: windowsLink,
          windowsSetup: windowsFlow,
          windowsAdmin: (ids) =>
            elevateWindowsAdmin(exePath(), ids, run, (c) => elevatedCommand('win32', c, '')),
        }
      : {}),
    readService,
    openUrl: (url) => shell.openExternal(url),
    api: apiClient,
    prepareInstall,
    readProgress: (name) => readFile(progressPath(name), 'utf8').catch(() => ''),
    onInstalled: startAtLogin,
    trusted: trustedServers(SERVERS),
    serverCa: {
      pick: async () => {
        const r = await dialog.showOpenDialog(win as BrowserWindow, {
          properties: ['openFile'],
          filters: [
            { name: 'Certificate', extensions: ['pem', 'crt', 'cer', 'der'] },
            { name: 'All files', extensions: ['*'] },
          ],
        });
        const file = r.filePaths[0];
        if (r.canceled || !file) return null;
        const st = await stat(file);
        if (!st.isFile()) return { bytes: new Uint8Array() };
        // a large file is never read
        if (st.size > MAX_CA_FILE_BYTES) return 'too-large';
        return { bytes: await readFile(file) };
      },
      probe: (origin, pem) => probeServer(origin, pem ?? caSaved().get(origin)?.pem),
      list: () => caSaved().list(),
      save: (origin, ca) => caSaved().save(origin, ca),
      remove: (origin) => caSaved().remove(origin),
    },
  });
}

/**
 * `guildwise://` links open this app (the web page's "Open the Guildwise app"). The link and its token are never logged
 * and never sent to the window: the controller keeps them.
 */
function registerLinkScheme(): void {
  if (process.defaultApp && process.argv[1])
    app.setAsDefaultProtocolClient('guildwise', process.execPath, [process.argv[1]]);
  else app.setAsDefaultProtocolClient('guildwise');
  // an AppImage has no package to declare the scheme: a per-user handler entry, made the default for the scheme
  if (os === 'linux' && process.env.APPIMAGE) {
    try {
      const dir = join(homedir(), '.local', 'share', 'applications');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, URL_HANDLER_DESKTOP_FILE), urlHandlerEntry(process.env.APPIMAGE), {
        mode: 0o644,
      });
      void run({
        file: 'xdg-mime',
        args: ['default', URL_HANDLER_DESKTOP_FILE, 'x-scheme-handler/guildwise'],
      });
    } catch {
      // the code field stays the way to connect
    }
  }
}

let earlyLink: PendingLink | null = null;
function takeLink(link: PendingLink | null): void {
  if (!link) return;
  if (!app.isReady()) {
    earlyLink = link;
    return;
  }
  showWindow();
  void controller.acceptLink(link);
}

let win: BrowserWindow | null = null;
let tray: Tray | null = null;
let quitting = false;
let startHidden = false;

function showWindow(): void {
  if (!win) createWindow();
  win?.show();
  win?.focus();
  if (os === 'darwin') void app.dock?.show();
}

/** A file packed at the same place under apps/desktop and in the app (dist/main/../../<path>). */
const appFile = (p: string): string => join(__dirname, '../..', p);

function createWindow(): void {
  win = new BrowserWindow({
    width: 460,
    height: 640,
    minWidth: 460,
    minHeight: 640,
    title: WORDS.windowTitle,
    icon: appFile(WINDOW_ICON),
    // the page colour of the active scheme, so the window never flashes white before the first paint
    backgroundColor: windowBackground(nativeTheme.shouldUseDarkColors),
    show: false,
    webPreferences: {
      preload: join(__dirname, '../preload/index.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.setMenuBarVisibility(false);
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  void win.loadFile(join(__dirname, '../renderer/index.html'));
  // opened at login: stay in the tray until the person opens the window
  win.once('ready-to-show', () => {
    if (startHidden) startHidden = false;
    else win?.show();
  });
  // closing the window keeps the app in the tray or menu bar
  win.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    win?.hide();
    if (os === 'darwin') app.dock?.hide();
  });
}

let updateView: UpdateView = { state: 'unmanaged' };
let applyUpdate: () => Promise<void> = async () => {};
let checkUpdate: () => Promise<unknown> = async () => undefined;

function updateTray(s: ControllerState): void {
  if (!tray) return;
  const model = trayModel(s.service, updateView.state === 'ready');
  tray.setToolTip(model.tooltip);
  tray.setContextMenu(
    Menu.buildFromTemplate(
      model.items.map((i) =>
        i.separator
          ? { type: 'separator' as const }
          : {
              label: i.label,
              enabled: i.enabled,
              click: () => {
                if (i.action === 'open') showWindow();
                else if (i.action === 'start' || i.action === 'stop') void controller.service(i.action);
                else if (i.action === 'update') void applyUpdate();
                else if (i.action === 'quit') {
                  quitting = true;
                  app.quit();
                }
              },
            },
      ),
    ),
  );
}

function wireIpc(): void {
  ipcMain.handle('state', () => ({
    state: controller.get(),
    os,
    defaultServer: DEFAULT_SERVER,
    version: DESKTOP_VERSION,
  }));
  ipcMain.handle('fix', (_e, sel: unknown) => (typeof sel === 'string' ? controller.fix(sel) : undefined));
  ipcMain.handle('runner', (_e, verb: unknown) =>
    verb === 'start' || verb === 'stop' || verb === 'restart' ? controller.service(verb) : undefined,
  );
  ipcMain.handle('install', (_e, server: unknown, code: unknown) =>
    typeof server === 'string'
      ? controller.install(server, typeof code === 'string' ? code : undefined)
      : undefined,
  );
  ipcMain.handle('pair', (_e, server: unknown, code: unknown) =>
    typeof server === 'string' && typeof code === 'string' ? controller.pair(server, code) : undefined,
  );
  ipcMain.handle('passkey', () => controller.createPasskey());
  // A6: only a preset the window names; anything else is ignored (no default)
  ipcMain.handle('safety', (_e, preset: unknown) =>
    preset === 'balanced' || preset === 'strict' ? controller.chooseSafety(preset) : undefined,
  );
  // The involvement question: only a level the window names; "Not now" sends nothing
  ipcMain.handle('involvement', (_e, answer: unknown) => {
    if (answer === 'dismiss') return controller.dismissInvolvement();
    const a = answer as {
      level?: unknown;
      kinds?: unknown;
      goWithRecommendations?: unknown;
      devopsRequests?: unknown;
    } | null;
    if (!a || (a.level !== 'hands_off' && a.level !== 'check_ins' && a.level !== 'hands_on'))
      return undefined;
    return controller.chooseInvolvement({
      level: a.level,
      ...(a.kinds && typeof a.kinds === 'object' ? { kinds: a.kinds as Record<string, string> } : {}),
      ...(typeof a.goWithRecommendations === 'boolean'
        ? { goWithRecommendations: a.goWithRecommendations }
        : {}),
      // only exactly 'auto' or 'ask' goes on to the runner (which decides again whether the offer applies)
      ...(a.devopsRequests === 'auto' || a.devopsRequests === 'ask'
        ? { devopsRequests: a.devopsRequests }
        : {}),
    });
  });
  // A later computer's row-2 answer: only exactly 'auto' or 'ask'; anything else is ignored
  ipcMain.handle('devops-offer', (_e, a: unknown) =>
    a === 'auto' || a === 'ask' ? controller.answerDevopsOffer(a) : undefined,
  );
  ipcMain.handle('refresh', () => controller.refresh());
  ipcMain.handle('update', (_e, a: unknown) =>
    a === 'restart' ? applyUpdate() : a === 'check' ? checkUpdate() : updateView,
  );
  ipcMain.handle('windows', (_e, a: unknown) => windowsButton(a));
  ipcMain.handle('link', (_e, d: unknown) =>
    d === 'connect' || d === 'cancel' ? controller.linkDecision(d) : undefined,
  );
  // The certificate authority choice: only these words, and a server's address to remove; there is no way to skip
  ipcMain.handle('server-ca', (_e, a: unknown) => {
    if (a === 'choose') return controller.chooseServerCa();
    if (a === 'confirm') return controller.confirmServerCa();
    if (a === 'cancel') return controller.cancelServerCa();
    const remove = (a as { remove?: unknown } | null)?.remove;
    return typeof remove === 'string' ? controller.removeServerCa(remove) : undefined;
  });
  controller.subscribe((s) => {
    win?.webContents.send('state', s);
    updateTray(s);
  });
}

/** The app: everything the headless --admin process must not do (lock, protocol, tray, window, polling). */
function startApp(): void {
  controller = makeController();
  earlyLink = linkFromArgv(process.argv);
  startHidden = process.argv.includes('--hidden');
  // macOS hands links over as an event, possibly before the app is ready
  app.on('will-finish-launching', () => {
    app.on('open-url', (e, url) => {
      e.preventDefault();
      takeLink(linkFromArgv([url]));
    });
  });
  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }
  // Windows and Linux start a second instance with the link in its argv
  app.on('second-instance', (_e, argv) => {
    showWindow();
    takeLink(linkFromArgv(argv));
    if (isResumeStart(argv)) void resumeSetup();
  });
  app.on('before-quit', () => {
    quitting = true;
  });
  // the app lives in the tray: no quit when the window closes
  app.on('window-all-closed', () => {});
  void app.whenReady().then(() => {
    wireIpc();
    registerLinkScheme();
    tray = new Tray(nativeImage.createFromPath(appFile(TRAY_ICON)));
    tray.on('click', showWindow);
    // the computer switched light or dark: the window's own background follows the page
    nativeTheme.on('updated', () => {
      const colour = windowBackground(nativeTheme.shouldUseDarkColors);
      if (colour) win?.setBackgroundColor(colour);
    });
    updateTray(controller.get());
    const updates = startUpdates({
      os,
      server: () => updateServer(SERVERS),
      fetch: sfetch,
      run: async (cmd) => {
        const r = await run(cmd);
        return { code: r.exitCode ?? 1, stdout: r.stdout, stderr: r.stderr };
      },
      elevate: async (cmd) => {
        const r = await elevate(os, run, cmd, WORDS.updateReadyTitle);
        return r.ok ? { ok: true } : { ok: false, refused: r.reason === 'refused' };
      },
      windowHidden: () => !win?.isVisible(),
      busy: () => controller.get().busy,
      onChange: (v) => {
        updateView = v;
        win?.webContents.send('update', v);
        updateTray(controller.get());
      },
      quit: () => {
        quitting = true;
        app.quit();
      },
    });
    applyUpdate = updates.applyNow;
    checkUpdate = () => updates.updater.check();
    createWindow();
    void controller.refresh().then(() => {
      const first = earlyLink;
      earlyLink = null;
      if (first) {
        startHidden = false;
        takeLink(first);
      }
      if (isResumeStart(process.argv)) {
        startHidden = false;
        void resumeSetup();
      }
    });
    const poll = () => controller.refresh().catch(() => {});
    setInterval(() => (win?.isVisible() ? poll() : undefined), 5_000);
    setInterval(() => (win?.isVisible() ? undefined : poll()), 30_000);
  });
}

/**
 * `Guildwise.exe --admin fix …` is the one elevated step of Windows setup: it runs the fixed Windows steps and exits
 * with their code, before (and instead of) anything the app does.
 */
if (os === 'win32' && isAdminStart(process.argv)) {
  app.disableHardwareAcceleration();
  void runAdminFix(process.argv, run, windowsDir(process.env.SystemRoot)).then(
    (code) => app.exit(code),
    () => app.exit(1),
  );
} else startApp();
