import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir, tmpdir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { app, BrowserWindow, ipcMain, Menu, nativeImage, shell, Tray } from 'electron';
import { AppApiClient, appLinkPath, parseAppLink, pickAppLink } from '../core/app-api-client.ts';
import { serverConfig, updateServer } from '../core/build-config.ts';
import { Controller, type ControllerState } from '../core/controller.ts';
import {
  type Command,
  elevate,
  type OsKind,
  privileged,
  WSL_DISTRO,
  wslRootCommand,
} from '../core/elevate.ts';
import {
  autostartEntry,
  installCommand,
  installerUrl,
  progressName,
  progressPath,
} from '../core/installer.ts';
import {
  linkFromArgv,
  type PendingLink,
  trustedServers,
  URL_HANDLER_DESKTOP_FILE,
  urlHandlerEntry,
} from '../core/link-pairing.ts';
import { parseLaunchctlPrint, parseSystemctlShow, readCommand, type ServiceState } from '../core/service.ts';
import { trayModel } from '../core/tray-model.ts';
import { DESKTOP_VERSION } from '../core/update/trust.ts';
import type { UpdateView } from '../core/update/updater.ts';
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

async function prepareInstall(o: {
  server: string;
  pairingCode?: string;
}): Promise<{ command: Command; progress: string }> {
  const res = await fetch(installerUrl(o.server, os));
  if (!res.ok) throw new Error(`the server answered ${res.status}`);
  const dir = mkdtempSync(join(tmpdir(), 'guildwise-'));
  const script = join(dir, os === 'win32' ? 'windows.ps1' : 'install.sh');
  writeFileSync(script, await res.text(), { mode: 0o600 });
  // windows.ps1 writes no progress file: its lines wait until the runner answers
  const progress = os === 'win32' ? '' : progressName((n) => randomBytes(n));
  const command = installCommand(os, {
    script,
    forUser: userInfo().username,
    progress,
    server: o.server,
    ...(o.pairingCode ? { pairingCode: o.pairingCode } : {}),
  });
  return { command, progress };
}

/** Opens the app at login, hidden in the tray, once the runner is installed. */
function startAtLogin(): void {
  if (os === 'linux') {
    const dir = join(homedir(), '.config', 'autostart');
    mkdirSync(dir, { recursive: true });
    // an AppImage runs from a mount that changes each start: APPIMAGE is the file itself
    const exe = process.env.APPIMAGE || process.execPath;
    writeFileSync(join(dir, 'guildwise.desktop'), autostartEntry(exe), { mode: 0o644 });
  } else app.setLoginItemSettings({ openAtLogin: true, openAsHidden: true, args: ['--hidden'] });
}

/**
 * Windows: the runner's link is made inside its WSL distribution (no prompt) and kept in the person's own profile,
 * 0600 where Windows honours it. Other systems get theirs from the installer's `app-link --for-user`.
 */
async function windowsLink(): Promise<boolean> {
  const r = await run(wslRootCommand({ file: ADMIN_TOOL, args: ['app-link', '--stdout'] }));
  const link = r.exitCode === 0 ? pickAppLink(r.stdout) : null;
  if (!link) return false;
  const file = appLinkPath(os, homedir());
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(link)}\n`, { mode: 0o600 });
  return true;
}

/** The passkey command: its output lines as they come (the runner prints one JSON state per line). */
function runPasskey(cmd: Command, onLine: (line: string) => void): Promise<number | null> {
  return new Promise((resolve) => {
    try {
      const child = spawn(cmd.file, cmd.args, { stdio: ['ignore', 'pipe', 'ignore'] });
      let buf = '';
      child.stdout.on('data', (d: Buffer) => {
        buf += d.toString('utf8');
        const lines = buf.split('\n');
        buf = lines.pop() ?? '';
        for (const l of lines) onLine(l);
      });
      child.on('error', () => resolve(null));
      child.on('close', (code) => {
        if (buf.trim()) onLine(buf);
        resolve(code);
      });
    } catch {
      resolve(null);
    }
  });
}

const controller = new Controller({
  os,
  adminTool: ADMIN_TOOL,
  elevate: (cmd, prompt) => privileged(os, run, cmd, prompt, ADMIN_TOOL),
  ...(os === 'win32' ? { link: windowsLink } : {}),
  readService,
  runPasskey,
  openUrl: (url) => shell.openExternal(url),
  api: apiClient,
  prepareInstall,
  readProgress: (name) => readFile(progressPath(name), 'utf8').catch(() => ''),
  onInstalled: startAtLogin,
  trusted: trustedServers(SERVERS),
});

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

let earlyLink: PendingLink | null = linkFromArgv(process.argv);
function takeLink(link: PendingLink | null): void {
  if (!link) return;
  if (!app.isReady()) {
    earlyLink = link;
    return;
  }
  showWindow();
  void controller.acceptLink(link);
}
// macOS hands links over as an event, possibly before the app is ready
app.on('will-finish-launching', () => {
  app.on('open-url', (e, url) => {
    e.preventDefault();
    takeLink(linkFromArgv([url]));
  });
});

let win: BrowserWindow | null = null;
let tray: Tray | null = null;
let quitting = false;
let startHidden =
  process.argv.includes('--hidden') ||
  (os === 'darwin' && app.getLoginItemSettings().wasOpenedAsHidden === true);

function showWindow(): void {
  if (!win) createWindow();
  win?.show();
  win?.focus();
  if (os === 'darwin') void app.dock?.show();
}

function createWindow(): void {
  win = new BrowserWindow({
    width: 460,
    height: 640,
    minWidth: 460,
    minHeight: 640,
    title: WORDS.windowTitle,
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
  ipcMain.handle('refresh', () => controller.refresh());
  ipcMain.handle('update', (_e, a: unknown) =>
    a === 'restart' ? applyUpdate() : a === 'check' ? checkUpdate() : updateView,
  );
  ipcMain.handle('link', (_e, d: unknown) =>
    d === 'connect' || d === 'cancel' ? controller.linkDecision(d) : undefined,
  );
  controller.subscribe((s) => {
    win?.webContents.send('state', s);
    updateTray(s);
  });
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  // Windows and Linux start a second instance with the link in its argv
  app.on('second-instance', (_e, argv) => {
    showWindow();
    takeLink(linkFromArgv(argv));
  });
  app.on('before-quit', () => {
    quitting = true;
  });
  // the app lives in the tray: no quit when the window closes
  app.on('window-all-closed', () => {});
  void app.whenReady().then(() => {
    wireIpc();
    registerLinkScheme();
    tray = new Tray(nativeImage.createFromPath(join(__dirname, '../../build/tray.png')));
    tray.on('click', showWindow);
    updateTray(controller.get());
    const updates = startUpdates({
      os,
      server: () => updateServer(SERVERS),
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
    });
    const poll = () => controller.refresh().catch(() => {});
    setInterval(() => (win?.isVisible() ? poll() : undefined), 5_000);
    setInterval(() => (win?.isVisible() ? undefined : poll()), 30_000);
  });
}
