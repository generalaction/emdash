import { buildLoopbackHookPost } from '../../helpers/loopback-hook-post';

export const OH_MY_PI_EXTENSION_CONTENT = `\
import net from 'node:net';

async function notifyEmdash(eventType, body = {}) {
  const port = process.env.EMDASH_HOOK_PORT;
  const token = process.env.EMDASH_HOOK_NONCE ?? process.env.EMDASH_HOOK_TOKEN;
  const ptyId = process.env.EMDASH_PTY_ID;

  if (!port || !token || !ptyId) return;

  await postToEmdash({ port, token, ptyId, type: eventType, body });
}

${buildLoopbackHookPost('Oh My Pi')}
function errorMessage(error) {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  return 'Oh My Pi exited with an error';
}

let stopNotified = false;

async function notifyStopOnce(message) {
  if (stopNotified) return;
  stopNotified = true;
  await notifyEmdash('stop', { message });
}

export default function (pi) {
  pi.on('session_start', async (_event, ctx) => {
    stopNotified = false;
    const sessionFile = ctx.sessionManager?.getSessionFile?.();
    if (!sessionFile) return;
    await notifyEmdash('session', { providerSessionId: sessionFile });
  });

  pi.on('agent_start', async () => {
    stopNotified = false;
  });

  pi.on('session_stop', async (event) => {
    if (typeof event.session_file === 'string' && event.session_file.trim()) {
      await notifyEmdash('session', { providerSessionId: event.session_file });
    }
    await notifyStopOnce('Task completed');
  });

  pi.on('agent_end', async () => {
    await notifyStopOnce('Task completed');
  });

  pi.on('session_shutdown', async () => {
    await notifyStopOnce('Session ended');
  });

  process.once('uncaughtException', (error) => {
    void notifyEmdash('error', { message: errorMessage(error) });
  });

  process.once('unhandledRejection', (reason) => {
    void notifyEmdash('error', { message: errorMessage(reason) });
  });
}
`;
