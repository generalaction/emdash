import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readAgentEnvPassthrough } from './agent-env-passthrough';

describe('readAgentEnvPassthrough', () => {
  let root: string;
  let settingsPath: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'agent-env-passthrough-'));
    settingsPath = path.join(root, 'host-settings.json');
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('returns the names in the host settings file and sees later edits', async () => {
    await writeFile(settingsPath, JSON.stringify({ tmux: true, agentEnvPassthrough: ['A_PAT'] }));
    expect(await readAgentEnvPassthrough(settingsPath)).toEqual(['A_PAT']);

    await writeFile(settingsPath, JSON.stringify({ agentEnvPassthrough: ['B_PAT'] }));
    expect(await readAgentEnvPassthrough(settingsPath)).toEqual(['B_PAT']);
  });

  it('returns no names without a path, a file, or the key', async () => {
    expect(await readAgentEnvPassthrough(undefined)).toEqual([]);
    expect(await readAgentEnvPassthrough(settingsPath)).toEqual([]);

    await writeFile(settingsPath, JSON.stringify({ tmux: true }));
    expect(await readAgentEnvPassthrough(settingsPath)).toEqual([]);
  });

  it.each(['{not json', 'null', '{"agentEnvPassthrough":"A_PAT"}', '{"agentEnvPassthrough":[1]}'])(
    'returns no names for invalid content %s',
    async (content) => {
      await writeFile(settingsPath, content);
      expect(await readAgentEnvPassthrough(settingsPath)).toEqual([]);
    }
  );

  it('returns no names when the path cannot be read as a file', async () => {
    expect(await readAgentEnvPassthrough(root)).toEqual([]);
  });
});
