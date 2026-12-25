import { describe, expect, it } from 'vitest';
import { provider } from './index';

describe('Continue installation', () => {
  it('uses the npm dependency helper for every supported platform', () => {
    const dependency = provider.capabilities.hostDependency;

    expect(dependency.id).toBe('continue');
    expect(dependency.binaryNames).toEqual(['cn']);
    for (const platform of ['macos', 'linux', 'windows'] as const) {
      expect(dependency.installCommands?.[platform]).toEqual([
        {
          method: 'npm',
          command: 'npm install -g @continuedev/cli',
          elevation: 'on-failure',
        },
      ]);
    }
  });
});
