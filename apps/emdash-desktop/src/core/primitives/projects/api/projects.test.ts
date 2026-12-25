import { describe, expect, it } from 'vitest';
import { projectHostRef } from './projects';

describe('projectHostRef', () => {
  it('maps bare host params to their Host', () => {
    expect(projectHostRef({ type: 'ssh', connectionId: 'ssh-1' })).toEqual({
      type: 'remote',
      id: 'ssh-1',
    });
    expect(projectHostRef({ type: 'local' })).toEqual({ type: 'local', id: 'local' });
  });
});
