import { expect, it } from 'vitest';
import {
  advertisedCommandProvider,
  registerConversationCommands,
  unregisterConversationCommands,
} from './advertised-command-provider';

it('retiring the source chat after a move does not unregister the destination chat', () => {
  const uri = 'moved-conversation';
  const source = () => ['old'];
  const destination = () => ['new'];
  registerConversationCommands(uri, source);
  registerConversationCommands(uri, destination);
  try {
    unregisterConversationCommands(uri, source);
    expect(advertisedCommandProvider.resolve('new', uri)).toEqual({ name: 'new' });
  } finally {
    unregisterConversationCommands(uri, destination);
  }
  expect(advertisedCommandProvider.resolve('new', uri)).toBeNull();
});

it('keeps commands if the chat moves back before the source store is released', () => {
  const uri = 'returned-conversation';
  const source = () => ['source'];
  const destination = () => ['destination'];
  registerConversationCommands(uri, source);
  registerConversationCommands(uri, destination);
  try {
    unregisterConversationCommands(uri, destination);
    expect(advertisedCommandProvider.resolve('source', uri)).toEqual({ name: 'source' });
  } finally {
    unregisterConversationCommands(uri, source);
  }
});
