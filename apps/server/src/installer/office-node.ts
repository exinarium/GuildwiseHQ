/**
 * The Node build the Windows installer unpacks for office work only (a native runner with no WSL), per CPU.
 *
 * Each sha256 is read from nodejs.org's own SHASUMS256.txt of the release with a verified fetch; never typed in by hand.
 * While a CPU has no verified digest it is null: the installer then lists "Start with office work only" as not
 * available on this server yet (never hidden, never a broken download).
 */

export interface OfficeNodePin {
  url: string;
  sha256: string;
}

export interface OfficeNodePins {
  x64: OfficeNodePin | null;
  arm64: OfficeNodePin | null;
}

export const OFFICE_NODE_PINS: OfficeNodePins = {
  x64: null,
  arm64: null,
};

const SHA256 = /^[0-9a-f]{64}$/;
const NODE_WIN_ZIP =
  /^https:\/\/nodejs\.org\/dist\/v\d+\.\d+\.\d+\/node-v\d+\.\d+\.\d+-win-(x64|arm64)\.zip$/;

/** A pin the installer may use: an https nodejs.org Windows zip and a real sha256; anything else counts as none. */
export function usableOfficeNode(pin: OfficeNodePin | null | undefined): OfficeNodePin | null {
  if (!pin) return null;
  return NODE_WIN_ZIP.test(pin.url) && SHA256.test(pin.sha256) ? pin : null;
}
