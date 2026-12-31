declare const __GUILDWISE_WINDOW_BACKGROUND__: WindowColours | undefined;

export interface WindowColours {
  light: string;
  dark: string;
}

const canvasIn = (block: string | undefined): string | undefined =>
  block ? /--canvas:\s*([^;]+);/.exec(block)?.[1]?.trim() : undefined;

const blockAfter = (css: string, selector: RegExp): string | undefined => {
  const m = selector.exec(css);
  if (!m) return undefined;
  const start = m.index + m[0].length;
  const end = css.indexOf('}', start);
  return end < 0 ? undefined : css.slice(start, end);
};

/** The page colour (--canvas) of tokens.css, light and dark; throws when either is missing. */
export function canvasColours(tokensCss: string): WindowColours {
  const light = canvasIn(blockAfter(tokensCss, /:root\s*\{/));
  const dark = canvasIn(blockAfter(tokensCss, /:root\[data-theme="dark"\]\s*\{/));
  if (!light || !dark) throw new Error('tokens.css has no --canvas for both light and dark');
  return { light, dark };
}

/** The tsup `define` that compiles the page colours into the main process. */
export function windowColourDefines(tokensCss: string): Record<string, string> {
  return { __GUILDWISE_WINDOW_BACKGROUND__: JSON.stringify(canvasColours(tokensCss)) };
}

const compiled: WindowColours | undefined =
  typeof __GUILDWISE_WINDOW_BACKGROUND__ === 'object' ? __GUILDWISE_WINDOW_BACKGROUND__ : undefined;

/** The window's background for the active scheme, so nothing flashes white; undefined in an unbuilt run. */
export function windowBackground(
  dark: boolean,
  built: WindowColours | undefined = compiled,
): string | undefined {
  if (!built) return undefined;
  return dark ? built.dark : built.light;
}
