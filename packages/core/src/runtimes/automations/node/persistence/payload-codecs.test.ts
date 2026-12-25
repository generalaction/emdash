import { describe, expect, it } from 'vitest';
import type { AutomationRun } from '../../api/run';
import { deployment } from '../testing/deployment';
import {
  parseDeploymentPayload,
  parseRunPayload,
  serializeDeploymentPayload,
  serializeRunPayload,
} from './payload-codecs';

function run(): AutomationRun {
  const deployed = deployment();
  return {
    id: 'run-1',
    seq: 1,
    automationId: deployed.automationId,
    status: 'scheduled',
    triggerKind: 'cron',
    configSnapshot: {
      name: deployed.name,
      schedule: deployed.schedule,
      agent: deployed.agent,
      workspace: deployed.workspace,
    },
    generatedName: 'automation-1',
    scheduledAt: Date.UTC(2026, 0, 2),
    deadlineAt: Date.UTC(2026, 0, 3),
    startedAt: null,
    finishedAt: null,
    workspace: null,
    branchName: null,
    conversationId: null,
    sessionId: null,
    error: null,
  };
}
describe('stored automation payloads', () => {
  it('round-trips runs without leaking the storage version', () => {
    const value = run();
    const serialized = serializeRunPayload(value);
    expect(JSON.parse(serialized)).toMatchObject({ version: '1', id: value.id });
    expect(parseRunPayload(serialized)).toEqual(value);
  });
  it('round-trips deployments without leaking the storage version', () => {
    const value = deployment();
    const serialized = serializeDeploymentPayload(value);
    expect(JSON.parse(serialized)).toMatchObject({
      version: '1',
      automationId: value.automationId,
    });
    expect(parseDeploymentPayload(serialized)).toEqual(value);
  });
  it('rejects version-less and future-version payloads', () => {
    expect(() => parseRunPayload(JSON.stringify(run()))).toThrow(/Missing 'version'/);
    expect(() => parseRunPayload(JSON.stringify({ ...run(), version: '2' }))).toThrow(
      /future-version '2'/
    );
    expect(() => parseDeploymentPayload(JSON.stringify(deployment()))).toThrow(/Missing 'version'/);
    expect(() => parseDeploymentPayload(JSON.stringify({ ...deployment(), version: '2' }))).toThrow(
      /future-version '2'/
    );
  });
  it('requires resolved placement fields in v1 worktree payloads', () => {
    const invalidDeployment = deployment();
    if (invalidDeployment.workspace.kind !== 'worktree') throw new Error('Expected worktree');
    const {
      worktreePoolPath: _worktreePoolPath,
      baseRemote: _baseRemote,
      ...invalidWorkspace
    } = invalidDeployment.workspace;
    expect(() =>
      parseDeploymentPayload(
        JSON.stringify({ ...invalidDeployment, workspace: invalidWorkspace, version: '1' })
      )
    ).toThrow(/Validation failed for version '1'/);
    const invalidRun = run();
    expect(() =>
      parseRunPayload(
        JSON.stringify({
          ...invalidRun,
          configSnapshot: { ...invalidRun.configSnapshot, workspace: invalidWorkspace },
          version: '1',
        })
      )
    ).toThrow(/Validation failed for version '1'/);
  });
  it('reports malformed JSON explicitly', () => {
    expect(() => parseRunPayload('{')).toThrow('Stored automation run contains invalid JSON');
    expect(() => parseDeploymentPayload('{')).toThrow(
      'Stored automation deployment contains invalid JSON'
    );
  });
});
