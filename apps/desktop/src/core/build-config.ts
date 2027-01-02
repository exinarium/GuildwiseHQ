declare const __GUILDWISE_DEFAULT_SERVER__: string | undefined;
declare const __GUILDWISE_TRUSTED_SERVERS__: string | undefined;

export interface ServerConfig {
  GUILDWISE_DEFAULT_SERVER?: string;
  GUILDWISE_TRUSTED_SERVERS?: string;
}

/** The values the release build compiles in (tsup `define`); a packaged app opened from the menu has no env. */
export function buildDefines(env: ServerConfig): Record<string, string> {
  return {
    __GUILDWISE_DEFAULT_SERVER__: JSON.stringify(env.GUILDWISE_DEFAULT_SERVER?.trim() ?? ''),
    __GUILDWISE_TRUSTED_SERVERS__: JSON.stringify(env.GUILDWISE_TRUSTED_SERVERS?.trim() ?? ''),
  };
}

const compiled: ServerConfig = {
  GUILDWISE_DEFAULT_SERVER:
    typeof __GUILDWISE_DEFAULT_SERVER__ === 'string' ? __GUILDWISE_DEFAULT_SERVER__ : undefined,
  GUILDWISE_TRUSTED_SERVERS:
    typeof __GUILDWISE_TRUSTED_SERVERS__ === 'string' ? __GUILDWISE_TRUSTED_SERVERS__ : undefined,
};

/** The build's servers; each falls back to the environment when the build named none (development). */
export function serverConfig(runtime: ServerConfig, built: ServerConfig = compiled): Required<ServerConfig> {
  return {
    GUILDWISE_DEFAULT_SERVER:
      built.GUILDWISE_DEFAULT_SERVER?.trim() || runtime.GUILDWISE_DEFAULT_SERVER?.trim() || '',
    GUILDWISE_TRUSTED_SERVERS:
      built.GUILDWISE_TRUSTED_SERVERS?.trim() || runtime.GUILDWISE_TRUSTED_SERVERS?.trim() || '',
  };
}

/** Where the app checks for its own updates: the build's default server, or none (then it does not check). */
export function updateServer(config: ServerConfig): string | null {
  const s = config.GUILDWISE_DEFAULT_SERVER?.trim() ?? '';
  return s ? s.replace(/\/+$/, '') : null;
}
