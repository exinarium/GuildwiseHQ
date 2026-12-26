import { type Evaluated, single } from '../types.ts';

export const VIRTUALIZATION_TITLE = 'Windows feature that keeps agents separate';

export interface VirtualizationInput {
  platform: NodeJS.Platform;
  /** `/proc/sys/kernel/osrelease`, null when unreadable. */
  osRelease(): string | null;
  env: Record<string, string | undefined>;
  /** Native Windows only: hypervisor present, firmware virtualization on, WSL installed. Null when it could not be asked. */
  windows(): Promise<{ hypervisor: boolean; firmware: boolean | null; wsl: boolean } | null>;
}

export const isWsl = (i: Pick<VirtualizationInput, 'platform' | 'osRelease' | 'env'>): boolean =>
  i.platform === 'linux' && (!!i.env.WSL_DISTRO_NAME || /microsoft/i.test(i.osRelease() ?? ''));

const SWITCHED_OFF =
  'A setting inside this PC is switched off. It is called virtualization and only you can switch it on, in the screen that appears before Windows starts.';

/** Windows/WSL only: can agents be kept separate? Null (no record) on native Linux and macOS. */
export async function virtualizationCheck(input: VirtualizationInput): Promise<Evaluated | null> {
  const ev = (
    state: 'ok' | 'needs_you' | 'waiting',
    detail: string,
    fixId?: 'turn-on-virtualization' | 'turn-on-windows-feature' | 'upgrade-to-wsl2',
  ) => single('virtualization', VIRTUALIZATION_TITLE, 'virtualization', state, detail, fixId);
  if (input.platform === 'linux') {
    if (!isWsl(input)) return null;
    const rel = input.osRelease() ?? '';
    if (/microsoft-standard|wsl2/i.test(rel) || (!/microsoft/i.test(rel) && !!input.env.WSL_DISTRO_NAME))
      return ev('ok', 'On: agents work in their own Linux space (WSL 2).');
    return ev(
      'needs_you',
      'This Linux space runs WSL 1, which cannot keep agents separate. Convert it to WSL 2.',
      'upgrade-to-wsl2',
    );
  }
  if (input.platform !== 'win32') return null;
  const w = await input.windows().catch(() => null);
  if (!w) return ev('waiting', 'Windows did not say whether virtualization is on; check again.');
  if (w.hypervisor && w.wsl) return ev('ok', 'On: agents work in their own Linux space (WSL 2).');
  if (!w.hypervisor && w.firmware === false) return ev('needs_you', SWITCHED_OFF, 'turn-on-virtualization');
  return ev(
    'needs_you',
    'Windows needs the feature that keeps agents separate. Turning it on needs one restart.',
    'turn-on-windows-feature',
  );
}
