import { describe, expect, it } from 'vitest';
import { provider } from './index';

describe('OMH terminal capabilities', () => {
  it('validates the real plugin without claiming ACP, bypass permissions, or model flags', () => {
    expect(provider.validate()).toEqual([]);
    expect(provider.metadata.id).toBe('omh');
    expect(provider.capabilities.acp.kind).not.toBe('supported');
    expect(provider.capabilities.autoApprove.kind).not.toBe('supported');
    expect(provider.capabilities.prompt.kind).toBe('pty-only');
    expect(provider.capabilities.hostDependency.binaryNames).toEqual(['omh']);
  });
});
