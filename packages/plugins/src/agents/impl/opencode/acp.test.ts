import { RequestError } from '@agentclientprotocol/sdk';
import { describe, expect, it } from 'vitest';
import { provider } from './index';

describe('OpenCode ACP session recovery', () => {
  const sessionId = 'ses_saved';
  const message = `Invalid params: session not found: ${sessionId}`;
  const isMissing = provider.behavior.acp?.isSessionNotFound;

  it('requires a nonempty requested session ID', () => {
    const error = new RequestError(-32602, 'Invalid params: session not found: ', {
      sessionId: '',
    });
    expect(isMissing?.(error, '')).toBe(false);
  });

  it('recognizes the missing session reported by OpenCode 2.5.1', () => {
    expect(isMissing?.(new RequestError(-32602, message, { sessionId }), sessionId)).toBe(true);
  });

  it.each([
    { code: -32603, message, data: { sessionId } },
    { code: '-32602', message, data: { sessionId } },
    { code: -32602, message, data: { sessionId: 'ses_other' } },
    { code: -32602, message, data: {} },
    { code: -32602, message },
    { code: -32602, message: `${message}_other`, data: { sessionId } },
    { code: -32602, message: 'Invalid params: session not found', data: { sessionId } },
    {
      code: -32602,
      message: `Invalid params: session ${sessionId} does not belong to cwd: /other`,
      data: { sessionId, cwd: '/other', directory: '/project' },
    },
  ])('rejects unrelated or ambiguous errors (%j)', (error) => {
    expect(isMissing?.(error, sessionId)).toBe(false);
  });
});
