import type { Result } from '@emdash/shared';
import { createController } from '@emdash/wire/rpc';
import { tuiAgentsContract } from '#runtimes/tui-agents/api';
import type {
  TuiAgentStartInput,
  TuiInputError,
  TuiResumeError,
  TuiResumeOutcome,
  TuiSessionControlError,
  TuiStartError,
  TuiStartOutcome,
} from '#runtimes/tui-agents/api';
import type { TuiAgentsRuntime } from '#runtimes/tui-agents/node/runtime/runtime';

export function createTuiAgentsController(runtime: TuiAgentsRuntime) {
  return createController(tuiAgentsContract, {
    startSession: (
      input: TuiAgentStartInput
    ): Promise<Result<{ outcome: TuiStartOutcome }, TuiStartError>> => runtime.startSession(input),
    resume: (
      input: TuiAgentStartInput
    ): Promise<Result<{ outcome: TuiResumeOutcome }, TuiResumeError>> =>
      runtime.resumeSession(input),
    stop: (input: { conversationId: string }): Promise<Result<void, TuiSessionControlError>> =>
      runtime.stopSession(input.conversationId),
    delete: (input: { conversationId: string }): Promise<Result<void, TuiSessionControlError>> =>
      runtime.deleteSession(input.conversationId),
    kill: (input: { conversationId: string }): Promise<Result<void, TuiSessionControlError>> =>
      runtime.killSession(input.conversationId),
    sendInput: (input: { conversationId: string; data: string }): Result<void, TuiInputError> =>
      runtime.sendInput(input.conversationId, input.data),
    resize: (input: {
      conversationId: string;
      cols: number;
      rows: number;
    }): Result<void, TuiInputError> => runtime.resize(input.conversationId, input.cols, input.rows),
    output: (key) => runtime.outputLog(key),
    sessions: runtime.sessionsLiveModel,
    agentStates: runtime.agentStatesLiveModel,
  });
}
