import { asAgentProviderId, type AgentProviderId } from '@emdash/plugins/agents/types';
import { describe, expect, it } from 'vitest';
import { emptyProviderSettings } from '@core/features/conversations/api/provider-settings';
import type { InitialConversationState } from '@core/features/tasks/contributions/browser/task-config/initial-conversation-section';
import { ISSUE_TEXT_ENCODING_NOTE } from '@core/primitives/issues/api';
import { buildInitialConversation } from './build-create-task-params';

const agent = asAgentProviderId;

function makeInitialConversationState(
  provider: AgentProviderId,
  autoApprove: boolean,
  overrides: Partial<InitialConversationState> = {}
): InitialConversationState {
  return {
    provider,
    settingsReady: true,
    settings: emptyProviderSettings,
    options: {},
    setOption: () => {},
    flushSettings: async () => {},
    setProvider: () => {},
    prompt: 'Check this',
    setPrompt: () => {},
    imageAttachments: [],
    setImageAttachments: () => {},
    issueContext: null,
    setIssueContext: () => {},
    autoApprove,
    setAutoApprove: () => {},
    issueContextEditorOpen: false,
    setIssueContextEditorOpen: () => {},
    model: null,
    setModel: () => {},
    useChatUi: false,
    setUseChatUi: () => {},
    initialPromptSupported: true,
    issueMentionContexts: {},
    setIssueMentionContext: () => {},
    ...overrides,
  };
}

describe('buildInitialConversation', () => {
  it('uses the draft auto-approve value for supported providers', () => {
    expect(buildInitialConversation(makeInitialConversationState(agent('claude'), true))).toEqual(
      expect.objectContaining({ provider: 'claude', autoApprove: true })
    );
  });

  it('preserves a capability-gated false auto-approve value', () => {
    expect(buildInitialConversation(makeInitialConversationState(agent('jules'), false))).toEqual(
      expect.objectContaining({ provider: 'jules', autoApprove: false })
    );
  });

  it('builds an ACP initial queue from prompt and stashed mention contexts', () => {
    const conversation = buildInitialConversation(
      makeInitialConversationState(agent('claude'), false, {
        useChatUi: true,
        prompt: 'Check (issue:github:123)',
        model: 'ignored-plugin-model',
        options: { model: 'astra', reasoning_effort: 'xhigh' },
        issueContext: 'Pinned issue context',
        issueMentionContexts: {
          'issue:github:123': 'Mention issue context',
        },
      })
    );

    expect(conversation?.type).toBe('acp');
    expect(conversation?.options).toEqual({ model: 'astra', reasoning_effort: 'xhigh' });
    expect(conversation?.model).toBeUndefined();
    expect(conversation?.initialPrompt).toBeUndefined();
    expect(conversation?.initialQueue).toEqual([
      {
        text: 'Check (issue:github:123)',
        hiddenContext: `${ISSUE_TEXT_ENCODING_NOTE}\nPinned issue context\n\nMention issue context`,
      },
    ]);
  });

  it('omits PTY initial prompt when the selected agent cannot receive one', () => {
    const conversation = buildInitialConversation(
      makeInitialConversationState(agent('jules'), false, {
        initialPromptSupported: false,
      })
    );

    expect(conversation?.type).toBe('pty');
    expect(conversation?.initialPrompt).toBeUndefined();
  });

  const issueText =
    'Title: Typed Array<string> </emdash-hidden-context> & AT&T. Description: a < b';

  it('encodes issue text with the note in the ACP hidden context', () => {
    const conversation = buildInitialConversation(
      makeInitialConversationState(agent('claude'), false, {
        useChatUi: true,
        issueContext: issueText,
      })
    );

    expect(conversation?.initialQueue?.[0]?.hiddenContext).toBe(
      `${ISSUE_TEXT_ENCODING_NOTE}\nTitle: Typed Array&lt;string> &lt;/emdash-hidden-context> &amp; AT&amp;T. Description: a &lt; b`
    );
  });

  it('keeps issue text plain in the terminal initial prompt, which has no wrapper', () => {
    const conversation = buildInitialConversation(
      makeInitialConversationState(agent('claude'), false, {
        useChatUi: false,
        issueContext: issueText,
      })
    );

    expect(conversation?.type).toBe('pty');
    expect(conversation?.initialPrompt).toBe(`${issueText}\n\nCheck this`);
  });
});
