/**
 * Fixture-driven snapshot tests for Claude ACP transcript parsing.
 *
 * The fixture stores raw ACP output; use the same enrichment as the live provider.
 */

import {
  agentStateSchema,
  planStateSchema,
  sessionConfigStateSchema,
  sessionUsageSchema,
  transcriptTurnSchema,
} from '@emdash/core/runtimes/acp/api';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  driveParser,
  driveSubagents,
  loadFixture,
} from '../../../../tooling/fixtures/acp/drive-parser';
import { enrichClaudeUpdate } from './acp-transform';

const fixture = loadFixture(new URL('./fixtures/acp-transcript.json', import.meta.url));

function createParser() {
  return driveParser(fixture, { enrich: enrichClaudeUpdate });
}

beforeAll(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2020-01-01T00:00:00.000Z'));
});

afterAll(() => {
  vi.useRealTimers();
});

describe('Claude ACP fixture parsing', () => {
  it('subagents', () => {
    const subagents = driveSubagents(fixture, { enrich: enrichClaudeUpdate });
    const announced = createParser()
      .history.flatMap((turn) => turn.items)
      .filter((item) => item.kind === 'subagent-session')
      .map((item) => item.sessionId);
    expect(subagents.map((subagent) => subagent.sessionId)).toEqual(announced);
    for (const subagent of subagents) {
      const turns = [...subagent.committed, ...(subagent.active ? [subagent.active] : [])];
      for (const turn of turns) transcriptTurnSchema.parse(turn);
      expect(turns.flatMap((turn) => turn.items).length).toBeGreaterThan(0);
    }
    expect(subagents).toMatchSnapshot();
  });

  it('transcript', () => {
    const parser = createParser();
    expect({ committed: parser.history, active: parser.activeTurn }).toMatchSnapshot();
  });

  it('config', () => {
    const parser = createParser();
    expect(parser.config).toMatchSnapshot();
  });

  it('usage', () => {
    const parser = createParser();
    expect(parser.usage).toMatchSnapshot();
  });

  it('title', () => {
    const parser = createParser();
    expect(parser.title).toMatchSnapshot();
  });

  it('plan', () => {
    const parser = createParser();
    expect(parser.plan).toMatchSnapshot();
  });

  it('agents', () => {
    const parser = createParser();
    expect(parser.agents).toMatchSnapshot();
  });

  it('validates public model schemas', () => {
    const parser = createParser();
    expect(() => transcriptTurnSchema.array().parse(parser.history)).not.toThrow();
    expect(() => transcriptTurnSchema.nullable().parse(parser.activeTurn)).not.toThrow();
    expect(() => sessionConfigStateSchema.parse(parser.config)).not.toThrow();
    expect(() => sessionUsageSchema.nullable().parse(parser.usage)).not.toThrow();
    expect(() => planStateSchema.nullable().parse(parser.plan)).not.toThrow();
    expect(() => agentStateSchema.array().parse(parser.agents)).not.toThrow();
  });
});
