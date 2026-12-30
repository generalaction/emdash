import { buildLoopbackHookPost } from '../../helpers/loopback-hook-post';

// This file is intentionally kept as plain TypeScript so it can be inlined at runtime
// without a bundler asset pipeline.
export const AMP_PLUGIN_CONTENT = `\
import net from 'node:net';
import type { PluginAPI } from '@ampcode/plugin';

async function notifyEmdash(eventType: 'start' | 'stop' | 'session', body: Record<string, unknown> = {}) {
  const port = process.env.EMDASH_HOOK_PORT;
  const token = process.env.EMDASH_HOOK_NONCE ?? process.env.EMDASH_HOOK_TOKEN;
  const ptyId = process.env.EMDASH_PTY_ID;

  if (!port || !token || !ptyId) return;

  await postToEmdash({ port, token, ptyId, type: eventType, body });
}

${buildLoopbackHookPost('Amp')}
export default function (amp: PluginAPI) {
  amp.on('session.start', async (event) => {
    await notifyEmdash('session', { session_id: event.thread.id });
  });

  amp.on('agent.start', async (event) => {
    await notifyEmdash('start', { session_id: event.thread.id });
  });

  amp.on('agent.end', async (event) => {
    await notifyEmdash('stop', { message: 'Task completed', session_id: event.thread.id });
  });
}
`;
