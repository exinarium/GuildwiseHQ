/** The icon files the main process loads, relative to apps/desktop. electron-builder.yml packs them (files:) at the same
 *  place in the app, so `dist/main/../../<path>` resolves in a dev run and in app.asar. */
export const WINDOW_ICON = 'build/icons/256x256.png';
/** tray@2x.png next to it is picked on HiDPI screens. */
export const TRAY_ICON = 'build/tray.png';
