import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { firmwareGuideFor } from '../src/setup/firmware-guides.ts';
import { parseWinAppLine, WIN_SETUP_TEXT } from '../src/setup/windows.ts';

const doc = (name: string) =>
  readFileSync(fileURLToPath(new URL(`../../../docs/design/v2/${name}`, import.meta.url)), 'utf8');
const screens = doc('GW2-02-SCREENS.md');
const prototype = doc('GW2-prototype.html');

describe('Windows setup words', () => {
  it('uses the drawn words of fr-04, fr-05 and fr-09 verbatim', () => {
    for (const w of [
      WIN_SETUP_TEXT.askedOnce,
      WIN_SETUP_TEXT.restart.title,
      WIN_SETUP_TEXT.restart.body,
      WIN_SETUP_TEXT.restart.now,
      WIN_SETUP_TEXT.virtualization.showMeHowDetail,
    ])
      expect(screens, w).toContain(w);
    for (const w of [
      WIN_SETUP_TEXT.restart.later,
      WIN_SETUP_TEXT.restart.laterToast,
      WIN_SETUP_TEXT.guide.sentToPhone,
      WIN_SETUP_TEXT.guide.done,
      WIN_SETUP_TEXT.guide.title('Dell XPS 15'),
    ])
      expect(prototype, w).toContain(w);
  });
});

describe('firmware guides', () => {
  it('gives the drawn Dell guide with the model', () => {
    const g = firmwareGuideFor({ maker: 'Dell Inc.', model: 'XPS 15 9530', cpuVendor: 'GenuineIntel' });
    expect(g.maker).toBe('dell');
    expect(g.displayName).toBe('Dell XPS 15 9530');
    expect(g.steps[0]).toBe('Restart this PC. When the Dell logo appears, tap F2 a few times.');
    expect(g.steps[2]).toBe('Tick “Enable Intel Virtualization Technology”.');
    for (const s of g.steps.slice(0, 3)) expect(prototype).toContain(s);
  });

  it('gives the generic guide, with no model, for an unknown maker, a placeholder or a virtual machine', () => {
    for (const input of [
      { maker: 'Unknown Maker', model: 'Box 1' },
      { maker: 'Dell Inc.', model: 'To be filled by O.E.M.' },
      { maker: 'Microsoft Corporation', model: 'Virtual Machine' },
      {},
    ]) {
      const g = firmwareGuideFor(input);
      expect(g.maker).toBe('generic');
      expect(g.displayName).toBeNull();
      expect(g.steps[1]).toContain('UEFI Firmware Settings');
    }
  });

  it('names the setting by CPU vendor and uses Lenovo’s friendly model name', () => {
    expect(firmwareGuideFor({ maker: 'ASUSTeK', model: 'X1', cpuVendor: 'AuthenticAMD' }).steps[2]).toContain(
      'SVM Mode',
    );
    expect(firmwareGuideFor({ cpuVendor: 'GenuineIntel' }).steps[2]).toContain(
      'Intel Virtualization Technology',
    );
    expect(
      firmwareGuideFor({ maker: 'LENOVO', model: '21CB0012US', modelName: 'ThinkPad T14 Gen 3' }).displayName,
    ).toBe('Lenovo ThinkPad T14 Gen 3');
  });

  it('has exactly 4 steps everywhere, the last one saying setup carries on', () => {
    for (const maker of [
      'Dell',
      'HP',
      'LENOVO',
      'ASUSTeK',
      'Acer',
      'Micro-Star',
      'Gigabyte',
      'ASRock',
      'Samsung',
      'Microsoft',
      'x',
    ])
      for (const cpuVendor of ['GenuineIntel', 'AuthenticAMD']) {
        const g = firmwareGuideFor({ maker, model: 'M 1', cpuVendor });
        expect(g.steps).toHaveLength(4);
        expect(g.steps[3]).toMatch(/Windows starts and Guildwise setup carries on\.$/);
      }
  });
});

describe('GWAPP lines', () => {
  it('reads only GWAPP lines that match the schema', () => {
    expect(parseWinAppLine('GWAPP {"type":"done","detail":"guildwise-runner"}')).toEqual({
      type: 'done',
      detail: 'guildwise-runner',
    });
    expect(parseWinAppLine('GWAPP {"type":"step","step":"Checking WSL2","status":"ok"}')?.type).toBe('step');
    expect(parseWinAppLine('    [ok] WSL2 is on')).toBeNull();
    expect(parseWinAppLine('GWAPP {broken')).toBeNull();
    expect(parseWinAppLine('GWAPP {"type":"other"}')).toBeNull();
  });
});
