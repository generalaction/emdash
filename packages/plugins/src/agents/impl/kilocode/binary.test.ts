import { describe, expect, it } from 'vitest';
import { provider } from './index';

// Guards 477f3ac9aa (fix(kilocode): switch primary command to kilo), binary half: the Kilo
// CLI ships as `kilo`; detecting/launching `kilocode` finds nothing on current installs.
// Its settings-override migration half has no counterpart today and is not tested.
describe('Kilocode provider', () => {
  it('detects and launches the `kilo` binary', () => {
    expect(provider.capabilities.hostDependency.binaryNames).toEqual(['kilo']);
  });
});
