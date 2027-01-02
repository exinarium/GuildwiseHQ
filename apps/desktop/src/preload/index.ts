import { contextBridge, ipcRenderer } from 'electron';

/** The renderer's only door to the app: a few typed calls, no Node, no Electron. */
const api = {
  getState: () => ipcRenderer.invoke('state'),
  subscribe(fn: (state: unknown) => void): () => void {
    const h = (_e: unknown, s: unknown) => fn(s);
    ipcRenderer.on('state', h);
    return () => ipcRenderer.removeListener('state', h);
  },
  fix: (selection: string) => ipcRenderer.invoke('fix', selection),
  runner: (verb: 'start' | 'stop' | 'restart') => ipcRenderer.invoke('runner', verb),
  install: (server: string, code?: string) => ipcRenderer.invoke('install', server, code),
  pair: (server: string, code: string) => ipcRenderer.invoke('pair', server, code),
  passkey: () => ipcRenderer.invoke('passkey'),
  safety: (preset: string) => ipcRenderer.invoke('safety', preset),
  involvement: (answer: unknown) => ipcRenderer.invoke('involvement', answer),
  devopsOffer: (answer: unknown) => ipcRenderer.invoke('devops-offer', answer),
  refresh: () => ipcRenderer.invoke('refresh'),
  link: (decision: 'connect' | 'cancel') => ipcRenderer.invoke('link', decision),
  serverCa: (action: unknown) => ipcRenderer.invoke('server-ca', action),
  windows: (action: string) => ipcRenderer.invoke('windows', action),
  update: (action: 'restart' | 'check' | 'view') => ipcRenderer.invoke('update', action),
  onUpdate(fn: (view: unknown) => void): () => void {
    const h = (_e: unknown, v: unknown) => fn(v);
    ipcRenderer.on('update', h);
    return () => ipcRenderer.removeListener('update', h);
  },
};

contextBridge.exposeInMainWorld('guildwise', api);

export type GuildwiseBridge = typeof api;
