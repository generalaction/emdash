import { describe, expect, it } from 'vitest';
import { OPEN_IN_APPS, type PlatformConfig } from './open-in-apps';

describe('OPEN_IN_APPS', () => {
  it('tries the default Linux terminal before distro-specific fallbacks', () => {
    expect(OPEN_IN_APPS.terminal.platforms.linux?.openCommands).toEqual([
      'xdg-terminal-exec --dir={{path}}',
      '([ -n "$TERMINAL" ] && "$TERMINAL")',
      'x-terminal-emulator --working-directory={{path}}',
      'gnome-terminal --working-directory={{path}}',
      'konsole --workdir {{path}}',
    ]);
  });

  it('configures Kaku launch commands for supported desktop platforms', () => {
    expect(OPEN_IN_APPS.kaku.platforms.darwin?.appNames).toContain('Kaku');
    expect(OPEN_IN_APPS.kaku.platforms.darwin?.openCommands).toContain(
      'command -v kaku >/dev/null 2>&1 && kaku start --cwd {{path}}'
    );
    expect(OPEN_IN_APPS.kaku.platforms.darwin?.openCommands).toContain(
      'open -na "Kaku" --args start --cwd {{path}}'
    );
    expect(OPEN_IN_APPS.kaku.platforms.linux?.openCommands).toEqual(['kaku start --cwd {{path}}']);
  });

  it('configures Alacritty launch commands for supported desktop platforms', () => {
    expect(OPEN_IN_APPS.alacritty.platforms.darwin?.bundleIds).toContain('org.alacritty');
    expect(OPEN_IN_APPS.alacritty.platforms.darwin?.openCommands).toContain(
      'open -n -b org.alacritty --args --working-directory {{path}}'
    );
    expect(OPEN_IN_APPS.alacritty.platforms.linux?.openCommands).toEqual([
      'alacritty --working-directory {{path}}',
    ]);
    expect(OPEN_IN_APPS.alacritty.platforms.win32?.openCommands).toContain(
      'start "" alacritty --working-directory "{{path_raw}}"'
    );
  });

  it.each(['hyper', 'athas'] as const)('does not offer %s for remote workspaces', (id) => {
    expect(OPEN_IN_APPS[id].supportsRemote).toBeUndefined();
  });

  it('configures Hyper launch commands for supported desktop platforms', () => {
    expect(OPEN_IN_APPS.hyper.platforms.darwin?.appNames).toEqual(['Hyper']);
    // Hyper has no cwd flag, so a path argument would be silently ignored; launch
    // plainly and rely on the exec cwd for best-effort directory on linux/win32.
    expect(OPEN_IN_APPS.hyper.platforms.darwin?.openCommands).toEqual(['open -na "Hyper"']);
    expect(OPEN_IN_APPS.hyper.platforms.win32?.openCommands).toEqual(['hyper']);
    expect(OPEN_IN_APPS.hyper.platforms.linux?.openCommands).toEqual(['hyper']);
  });
});

// Opens the path with the system default handler, not with the app itself.
const DEFAULT_HANDLER_FALLBACKS = new Set(['xdg-open']);

function launchTargets(config: PlatformConfig) {
  const appNames = new Set<string>();
  const bundleIds = new Set<string>();
  const checkCommands = new Set<string>();
  for (const command of config.openCommands ?? []) {
    for (const [, quoted, bare] of command.matchAll(/\bopen (?:-\w+ )*-n?a (?:"([^"]+)"|(\S+))/g)) {
      const name = quoted ?? bare!;
      if (!name.startsWith('$')) appNames.add(name);
    }
    for (const [, id] of command.matchAll(/\bopen (?:-\w+ )*-b (\S+)/g)) bundleIds.add(id!);
    for (const [, cli] of command.matchAll(/command -v (\S+)/g)) checkCommands.add(cli!);
    if (!/^(open |command -v |\w+=)/.test(command)) {
      const cli = command.replace(/^start "" /, '').split(' ')[0]!;
      if (!DEFAULT_HANDLER_FALLBACKS.has(cli)) checkCommands.add(cli);
    }
  }
  return {
    appNames: [...appNames].sort(),
    bundleIds: [...bundleIds].sort(),
    checkCommands: [...checkCommands].sort(),
  };
}

// Always-available apps skip detection; URL-scheme apps launch through openUrls.
const detectedLaunches = Object.values(OPEN_IN_APPS).flatMap((app) =>
  app.alwaysAvailable
    ? []
    : Object.entries(app.platforms)
        .filter(([, config]) => !config.openUrls)
        .map(([platform, config]) => ({ name: `${app.id} on ${platform}`, config }))
);

describe('open-in detection', () => {
  it.each(detectedLaunches)('checks exactly what $name launches', ({ config }) => {
    expect({
      appNames: [...(config.appNames ?? [])].sort(),
      bundleIds: [...(config.bundleIds ?? [])].sort(),
      checkCommands: [...(config.checkCommands ?? [])].sort(),
    }).toEqual(launchTargets(config));
  });
});
