/**
 * How to switch on firmware virtualization (fr-09's guide), per computer maker. Every guide has exactly 4 steps; the
 * last one always ends with "Windows starts and Guildwise setup carries on." because the resume entry is armed while the
 * guide is open. The Dell guide is the drawn one (GW2-prototype); the others are undrawn and follow its shape.
 */

export interface FirmwareGuideInput {
  maker?: string | null;
  model?: string | null;
  /** Win32_ComputerSystemProduct.Version: Lenovo keeps its friendly model name there. */
  modelName?: string | null;
  cpuVendor?: string | null;
}

export interface FirmwareGuide {
  /** The maker's key ('generic' when not recognised). */
  maker: string;
  /** "Dell XPS 15", or null when the model is a placeholder, a virtual machine or unknown. */
  displayName: string | null;
  steps: [string, string, string, string];
}

const FINISH = 'Windows starts and Guildwise setup carries on.';

function settingFor(cpuVendor: string | null | undefined): string {
  return /amd/i.test(cpuVendor ?? '') ? 'SVM Mode' : 'Intel Virtualization Technology';
}

type Steps = (setting: string) => [string, string, string, string];

const GUIDES: Record<string, { match: RegExp; name: string; steps: Steps }> = {
  dell: {
    match: /^dell/i,
    name: 'Dell',
    // drawn (GW2-prototype MODALS.bios), verbatim for an Intel PC
    steps: (s) => [
      'Restart this PC. When the Dell logo appears, tap F2 a few times.',
      'Open “Virtualization Support”.',
      s === 'SVM Mode' ? 'Tick “Enable AMD SVM”.' : 'Tick “Enable Intel Virtualization Technology”.',
      `Choose “Apply”, then “Exit”. ${FINISH}`,
    ],
  },
  hp: {
    match: /^(hp|hewlett)/i,
    name: 'HP',
    steps: (s) => [
      'Restart this PC. When the HP logo appears, tap F10 a few times.',
      'Open “Advanced”, then “System Options” (on some models “Configuration”).',
      `Tick “${s === 'SVM Mode' ? 'SVM CPU Virtualization' : 'Virtualization Technology (VTx)'}”.`,
      `Press F10 to save and exit. ${FINISH}`,
    ],
  },
  lenovo: {
    match: /^lenovo/i,
    name: 'Lenovo',
    steps: (s) => [
      'Restart this PC. When the Lenovo logo appears, tap F1 or F2 a few times.',
      'Open “Security” or “Configuration”, then “Virtualization”.',
      `Set “${s === 'SVM Mode' ? 'AMD V(TM) Technology' : 'Intel Virtualization Technology'}” to Enabled.`,
      `Press F10 to save and exit. ${FINISH}`,
    ],
  },
  asus: {
    match: /^asus/i,
    name: 'ASUS',
    steps: (s) => [
      'Restart this PC. When the ASUS logo appears, tap F2 or Delete a few times.',
      'Press F7 for the Advanced Mode, then open “Advanced” and “CPU Configuration”.',
      `Set “${s}” to Enabled.`,
      `Press F10 to save and exit. ${FINISH}`,
    ],
  },
  acer: {
    match: /^acer/i,
    name: 'Acer',
    steps: (s) => [
      'Restart this PC. When the Acer logo appears, tap F2 a few times.',
      'Open “Advanced” or “Configuration”.',
      `Set “${s}” to Enabled.`,
      `Press F10 to save and exit. ${FINISH}`,
    ],
  },
  msi: {
    match: /^(msi|micro-star)/i,
    name: 'MSI',
    steps: (s) => [
      'Restart this PC. When the MSI logo appears, tap Delete a few times.',
      'Open “OC”, then “CPU Features” (on laptops “Advanced”).',
      `Set “${s === 'SVM Mode' ? 'SVM Mode' : 'Intel Virtualization Tech'}” to Enabled.`,
      `Press F10 to save and exit. ${FINISH}`,
    ],
  },
  gigabyte: {
    match: /^gigabyte/i,
    name: 'Gigabyte',
    steps: (s) => [
      'Restart this PC. When the Gigabyte logo appears, tap Delete a few times.',
      'Open “Tweaker”, then “Advanced CPU Settings”.',
      `Set “${s === 'SVM Mode' ? 'SVM Mode' : 'Intel Virtualization Technology'}” to Enabled.`,
      `Press F10 to save and exit. ${FINISH}`,
    ],
  },
  asrock: {
    match: /^asrock/i,
    name: 'ASRock',
    steps: (s) => [
      'Restart this PC. When the ASRock logo appears, tap F2 or Delete a few times.',
      'Open “Advanced”, then “CPU Configuration”.',
      `Set “${s === 'SVM Mode' ? 'SVM Mode' : 'Intel Virtualization Technology'}” to Enabled.`,
      `Press F10 to save and exit. ${FINISH}`,
    ],
  },
  samsung: {
    match: /^samsung/i,
    name: 'Samsung',
    steps: (s) => [
      'Restart this PC. When the Samsung logo appears, tap F2 a few times.',
      'Open “Advanced”.',
      `Set “${s}” to On.`,
      `Press F10 to save and exit. ${FINISH}`,
    ],
  },
  microsoft: {
    match: /^microsoft/i,
    name: 'Surface',
    steps: () => [
      'Shut down this Surface. Hold the volume-up button and press the power button once.',
      'Let go of volume-up when the Surface UEFI screen appears.',
      'Open “Devices” or “Security” and make sure virtualization is on.',
      `Choose “Exit”, then “Restart now”. ${FINISH}`,
    ],
  },
};

const GENERIC: Steps = (s) => [
  'Open Settings > System > Recovery, choose “Restart now” next to Advanced startup.',
  'Choose Troubleshoot > Advanced options > UEFI Firmware Settings, then Restart.',
  `Find “${s}” (often under Advanced or CPU) and set it to Enabled.`,
  `Save and exit (usually F10). ${FINISH}`,
];

/** Names a model must not be shown by: placeholders and virtual machines. */
const PLACEHOLDER =
  /^(|system product name|to be filled by o\.?e\.?m\.?|default string|not applicable|none|virtual machine|vmware.*|virtualbox|kvm|standard pc.*|hvm domu|o\.?e\.?m\.?)$/i;

function clean(v: string | null | undefined): string {
  return (v ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
}

/** The guide for this PC; the generic one (no model shown) when the maker is not recognised or the model is a placeholder. */
export function firmwareGuideFor(input: FirmwareGuideInput): FirmwareGuide {
  const maker = clean(input.maker);
  const setting = settingFor(input.cpuVendor);
  const key = Object.keys(GUIDES).find((k) => GUIDES[k]?.match.test(maker));
  const g = key ? GUIDES[key] : undefined;
  if (!key || !g) return { maker: 'generic', displayName: null, steps: GENERIC(setting) };
  const model = clean(key === 'lenovo' && clean(input.modelName) ? input.modelName : input.model);
  // a placeholder or a virtual machine: the maker's own screens may not be there at all
  if (!model || PLACEHOLDER.test(model))
    return { maker: 'generic', displayName: null, steps: GENERIC(setting) };
  const displayName = model.toLowerCase().startsWith(g.name.toLowerCase()) ? model : `${g.name} ${model}`;
  return { maker: key, displayName, steps: g.steps(setting) };
}
